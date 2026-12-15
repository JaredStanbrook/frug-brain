import type { FC } from "hono/jsx";
import type { Note } from "../brain";
import { KINDS } from "../brain";
import { otherArgs, type Approval, type BusinessStatus } from "../business";
import type { Budget } from "../costs";
import { formatUsd } from "../costs";
import type { Handled } from "../inbox";

export interface PendingAction {
  id: number;
  to: string;
  subject: string;
  body: string;
  /** Sending started but never finished: it may or may not have gone out. */
  stuck: boolean;
}

const routeLabel = (route: string, models: Record<string, string>) =>
  route.startsWith("rule:") ? "rules, no model" : `${route} rung · ${models[route] ?? route}`;

export const Reply: FC<{ handled: Handled; models: Record<string, string> }> = ({
  handled,
  models,
}) => (
  <>
    <div class="reply">{handled.reply}</div>
    <div class="meta">
      {routeLabel(handled.route, models)} · {formatUsd(handled.costMicros)}
      {handled.status !== "ok" ? ` · ${handled.status}` : ""}
    </div>
  </>
);

const Tags: FC<{ tags: string }> = ({ tags }) => (
  <>
    {tags
      .split(" ")
      .filter(Boolean)
      .map((t) => (
        <a class="pill" href={`/notes?tag=${encodeURIComponent(t)}`}>
          #{t}
        </a>
      ))}
  </>
);

export const TaskList: FC<{ tasks: Note[]; today: string }> = ({ tasks, today }) => (
  <div id="tasks" hx-get="/fragments/tasks" hx-trigger="refresh from:body" hx-swap="outerHTML">
    {tasks.length === 0 ? (
      <p class="muted">No open tasks. Send "todo: …" to add one.</p>
    ) : (
      <ul class="list">
        {tasks.map((t) => (
          <li>
            <span class="id">#{t.id}</span>
            <span class="body">{t.body}</span>
            {t.due && (
              <span class={`pill${t.due < today ? " overdue" : ""}`}>
                {t.due === today ? "today" : t.due}
              </span>
            )}
            <form
              class="inline"
              method="post"
              action={`/tasks/${t.id}/done`}
              hx-post={`/tasks/${t.id}/done`}
              hx-target="#tasks"
              hx-swap="outerHTML"
            >
              <button class="quiet" type="submit" aria-label={`Mark #${t.id} done`}>
                Done
              </button>
            </form>
          </li>
        ))}
      </ul>
    )}
  </div>
);

const Meter: FC<{ label: string; spent: number; cap: number }> = ({ label, spent, cap }) => (
  <div class="stat">
    <span class="muted small">{label}</span>
    <strong>
      {formatUsd(spent)} <span class="muted small">of {formatUsd(cap)}</span>
    </strong>
    <meter min={0} max={Math.max(cap, 1)} value={spent} high={cap * 0.8} optimum={0}></meter>
  </div>
);

export const HomePage: FC<{
  today: string;
  tasks: Note[];
  recent: Note[];
  pending: PendingAction[];
  approvals: Approval[];
  budget: Budget;
  aiMissing: boolean;
  models: Record<string, string>;
  reply?: Handled;
}> = (p) => (
  <>
    <section class="card">
      <form
        method="post"
        action="/inbox"
        hx-post="/inbox"
        hx-target="#reply"
        hx-on--after-request="if (event.detail.successful) this.reset()"
      >
        <label for="text" class="muted">
          Capture a thought, add a task, or ask a question
        </label>
        <textarea
          id="text"
          name="text"
          required
          placeholder="todo: renew passport by fri"
        ></textarea>
        <div class="row" style="margin-top:8px">
          <span class="grow muted small">
            Same commands as WhatsApp and email. Send "help" for the list.
          </span>
          <button type="submit">Send</button>
        </div>
      </form>
      <div class="chips">
        <code>todo: call mum tomorrow</code>
        <code>find passport</code>
        <code>what's due this week?</code>
        <code>think: plan my week</code>
      </div>
      <div id="reply" class="card" style="margin-top:12px" aria-live="polite">
        {p.reply && <Reply handled={p.reply} models={p.models} />}
      </div>
    </section>

    {p.aiMissing && (
      <section class="card notice">
        AI answers are off until ANTHROPIC_API_KEY is set. Captures, tasks and search work now.
      </section>
    )}

    {p.pending.length > 0 && (
      <section class="card">
        <h2>Waiting for your yes</h2>
        <ul class="list">
          {p.pending.map((a) => (
            <li>
              <span class="id">#{a.id}</span>
              <span class="body">
                <strong>To {a.to}:</strong> {a.subject}
                <br />
                <span class="muted small">
                  {a.body.length > 280 ? `${a.body.slice(0, 280)}…` : a.body}
                </span>
                {a.stuck && (
                  <>
                    <br />
                    <span class="warn small">
                      Sending didn't finish, so it may not have gone out. Check your sent mail.
                    </span>
                  </>
                )}
              </span>
              <form class="inline" method="post" action={`/actions/${a.id}/approve`}>
                <button type="submit">{a.stuck ? "Send again" : "Send"}</button>
              </form>
              <form class="inline" method="post" action={`/actions/${a.id}/cancel`}>
                <button class="quiet danger" type="submit">
                  Discard
                </button>
              </form>
            </li>
          ))}
        </ul>
      </section>
    )}

    {p.approvals.length > 0 && (
      <section class="card">
        <h2>Business actions waiting for you</h2>
        <ul class="list">
          {p.approvals.map((a) => (
            <li>
              <span class="id">m{a.id}</span>
              <span class="body">
                <strong>{a.summary}</strong>
                <br />
                <span class="muted small">Runs {a.action.tool} with:</span>
                {otherArgs(a).map((line) => (
                  <>
                    <br />
                    <code class="small">{line}</code>
                  </>
                ))}
                <form method="post" action={`/approvals/${a.id}/approve`}>
                  {a.textField && (
                    <label>
                      <span class="muted small">{a.textField}:</span>
                      <textarea name="text" rows={4}>
                        {a.text ?? ""}
                      </textarea>
                    </label>
                  )}
                  <button type="submit">Approve and send</button>
                </form>
              </span>
              <form class="inline" method="post" action={`/approvals/${a.id}/reject`}>
                <button class="quiet danger" type="submit">
                  Reject
                </button>
              </form>
            </li>
          ))}
        </ul>
      </section>
    )}

    <section class="card">
      <h2>Open tasks</h2>
      <TaskList tasks={p.tasks} today={p.today} />
    </section>

    <section class="card">
      <div class="row">
        <h2 class="grow">AI spend</h2>
        <span class={p.budget.aiEnabled ? "ok small" : "warn small"}>
          {p.budget.aiEnabled ? "AI on" : "AI paused"}
        </span>
      </div>
      <div class="stats">
        <Meter label="Today" spent={p.budget.daySpentMicros} cap={p.budget.dayCapMicros} />
        <Meter label="This month" spent={p.budget.monthSpentMicros} cap={p.budget.monthCapMicros} />
      </div>
      <p class="small muted">
        <a href="/usage">Where it went</a> · <a href="/settings">Change the caps</a>
      </p>
    </section>

    <section class="card">
      <h2>Recently captured</h2>
      <NoteList notes={p.recent} />
      <p class="small">
        <a href="/notes">All notes</a>
      </p>
    </section>
  </>
);

const NoteList: FC<{ notes: Note[]; deletable?: boolean }> = ({ notes, deletable }) =>
  notes.length === 0 ? (
    <p class="muted">Nothing yet.</p>
  ) : (
    <ul class="list">
      {notes.map((n) => (
        <li>
          <span class="id">#{n.id}</span>
          <span class="body">
            {n.body}
            <span class="row small" style="margin-top:4px">
              <span class="pill">{n.kind}</span>
              {n.due && <span class="pill">due {n.due}</span>}
              {n.done_at && <span class="pill ok">done</span>}
              <Tags tags={n.tags} />
              <span class="muted">
                {n.created_at.slice(0, 10)} · {n.source}
              </span>
            </span>
          </span>
          {deletable && (
            <form class="inline" method="post" action={`/notes/${n.id}/delete`}>
              <button class="quiet danger" type="submit" aria-label={`Delete #${n.id}`}>
                Delete
              </button>
            </form>
          )}
        </li>
      ))}
    </ul>
  );

export const NotesPage: FC<{ notes: Note[]; q: string; tag: string; kind: string }> = (p) => (
  <section class="card">
    <h1>Notes</h1>
    <form method="get" action="/notes" class="row" style="margin-bottom:12px">
      <input
        class="grow"
        type="search"
        name="q"
        value={p.q}
        placeholder="Search everything"
        style="width:auto"
      />
      <select name="kind" style="width:auto">
        <option value="">All kinds</option>
        {KINDS.map((k) => (
          <option value={k} selected={p.kind === k}>
            {k}
          </option>
        ))}
      </select>
      {p.tag && <input type="hidden" name="tag" value={p.tag} />}
      <button type="submit">Search</button>
    </form>
    {p.tag && (
      <p class="small">
        Tagged #{p.tag} · <a href="/notes">clear</a>
      </p>
    )}
    <NoteList notes={p.notes} deletable />
  </section>
);

export interface RouteRow {
  route: string;
  runs: number;
  cost: number;
}
export interface RunRow {
  id: number;
  trigger: string;
  route: string;
  status: string;
  steps: number;
  cost_micros: number;
  question: string;
  created_at: string;
}
export interface CallRow {
  id: number;
  tier: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_micros: number;
  stop_reason: string | null;
  created_at: string;
}

const when = (iso: string) => iso.slice(5, 16).replace("T", " ");

export const UsagePage: FC<{
  budget: Budget;
  routes: RouteRow[];
  runs: RunRow[];
  calls: CallRow[];
}> = (p) => {
  const total = p.routes.reduce((n, r) => n + r.runs, 0);
  const free = p.routes.filter((r) => r.route.startsWith("rule:")).reduce((n, r) => n + r.runs, 0);
  return (
    <>
      <section class="card">
        <h1>Usage</h1>
        <div class="stats">
          <Meter label="Today" spent={p.budget.daySpentMicros} cap={p.budget.dayCapMicros} />
          <Meter
            label="This month"
            spent={p.budget.monthSpentMicros}
            cap={p.budget.monthCapMicros}
          />
          <div class="stat">
            <span class="muted small">Handled without a model (30 days)</span>
            <strong>{total ? Math.round((free / total) * 100) : 0}%</strong>
            <span class="muted small">
              {free} of {total} messages
            </span>
          </div>
        </div>
      </section>

      <section class="card">
        <h2>By route, last 30 days</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Route</th>
                <th class="num">Messages</th>
                <th class="num">Cost</th>
                <th class="num">Per message</th>
              </tr>
            </thead>
            <tbody>
              {p.routes.map((r) => (
                <tr>
                  <td>{r.route}</td>
                  <td class="num">{r.runs}</td>
                  <td class="num">{formatUsd(r.cost)}</td>
                  <td class="num">{formatUsd(Math.round(r.cost / Math.max(r.runs, 1)))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section class="card">
        <h2>Recent messages</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When (UTC)</th>
                <th>Via</th>
                <th>Route</th>
                <th>Status</th>
                <th class="num">Steps</th>
                <th class="num">Cost</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {p.runs.map((r) => (
                <tr>
                  <td class="num">{when(r.created_at)}</td>
                  <td>{r.trigger}</td>
                  <td>{r.route}</td>
                  <td class={r.status === "ok" ? "" : "warn"}>{r.status}</td>
                  <td class="num">{r.steps}</td>
                  <td class="num">{formatUsd(r.cost_micros)}</td>
                  <td class="q" title={r.question}>
                    {r.question}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section class="card">
        <h2>Model calls</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When (UTC)</th>
                <th>Model</th>
                <th class="num">In</th>
                <th class="num">Out</th>
                <th class="num">Cache read/write</th>
                <th class="num">Cost</th>
                <th>Stop</th>
              </tr>
            </thead>
            <tbody>
              {p.calls.map((c) => (
                <tr>
                  <td class="num">{when(c.created_at)}</td>
                  <td>{c.model}</td>
                  <td class="num">{c.input_tokens}</td>
                  <td class="num">{c.output_tokens}</td>
                  <td class="num">
                    {c.cache_read_tokens}/{c.cache_write_tokens}
                  </td>
                  <td class="num">{formatUsd(c.cost_micros)}</td>
                  <td>{c.stop_reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {p.calls.length === 0 && <p class="muted">No model calls yet.</p>}
        </div>
      </section>
    </>
  );
};

export interface SetupCheck {
  label: string;
  ok: boolean;
  detail: string;
}

export const SettingsPage: FC<{
  budget: Budget;
  defaults: { daily: number; monthly: number };
  checks: SetupCheck[];
  webhook: string;
  business: BusinessStatus | null;
  saved?: boolean;
}> = (p) => (
  <>
    <section class="card">
      <h1>Settings</h1>
      {p.saved && <p class="ok">Saved.</p>}
      <form method="post" action="/settings" style="display:grid;gap:12px">
        <label class="row" style="display:flex">
          <input type="checkbox" name="ai_enabled" value="1" checked={p.budget.aiEnabled} /> AI
          answers on
          <span class="muted small">(off: rules only, $0)</span>
        </label>
        <div class="stats">
          <label>
            Daily cap, US cents
            <input
              type="number"
              name="daily_cents"
              min="0"
              value={String(p.budget.dayCapMicros / 10_000)}
            />
            <span class="muted small">Default {p.defaults.daily}</span>
          </label>
          <label>
            Monthly cap, US cents
            <input
              type="number"
              name="monthly_cents"
              min="0"
              value={String(p.budget.monthCapMicros / 10_000)}
            />
            <span class="muted small">Default {p.defaults.monthly}</span>
          </label>
        </div>
        <div>
          <button type="submit">Save</button>
        </div>
      </form>
    </section>

    <section class="card">
      <h2>Setup</h2>
      <ul class="list">
        {p.checks.map((c) => (
          <li>
            <span class={c.ok ? "ok" : "warn"}>{c.ok ? "✓" : "!"}</span>
            <span class="body">
              <strong>{c.label}</strong> <span class="muted small">{c.detail}</span>
            </span>
          </li>
        ))}
      </ul>
      <p class="small muted">
        WhatsApp webhook URL: <code>{p.webhook}</code>
      </p>
    </section>

    {p.business && p.business.state !== "off" && (
      <section class="card">
        <h2>Business data</h2>
        <p>
          {p.business.state === "ready"
            ? "Connected. Read-only tools run freely; anything that sends or changes waits for your approval."
            : p.business.state === "authenticating"
              ? "Waiting for you to sign in with your passkey or code."
              : `Status: ${p.business.state}${p.business.error ? ` (${p.business.error})` : ""}`}
        </p>
        {p.business.state === "authenticating" && p.business.authUrl ? (
          <p>
            <a href={p.business.authUrl}>Sign in to the business</a>
          </p>
        ) : (
          p.business.state !== "ready" && (
            <form method="post" action="/business/connect">
              <button type="submit">Connect</button>
            </form>
          )
        )}
      </section>
    )}
  </>
);

export const LoginPage: FC<{ error?: string; configured: boolean }> = ({ error, configured }) => (
  <section class="card" style="max-width:420px">
    <h1>Log in</h1>
    {!configured ? (
      <p class="notice">
        Set the OWNER_PASSWORD and SESSION_SECRET secrets first (see .dev.vars.example).
      </p>
    ) : (
      <form method="post" action="/login" style="display:grid;gap:12px">
        {error && (
          <p class="warn" role="alert">
            {error}
          </p>
        )}
        <label>
          Password
          <input
            type="password"
            name="password"
            autocomplete="current-password"
            required
            autofocus
          />
        </label>
        <div>
          <button type="submit">Log in</button>
        </div>
      </form>
    )}
  </section>
);
