/**
 * One way in for every channel. WhatsApp, email and the web page all hand a
 * message here and send back whatever comes out. The rules answer first, for
 * free; only an "ask" reaches a model, and only past the pause switch, the
 * hourly cap and the budget.
 */
import { ask, type Deps } from "./agent";
import { completeTask, noteLine, openTasks, saveNote, searchNotes } from "./brain";
import { sendEmail } from "./channels/email";
import { aiRunsLastHour, formatUsd, getBudget, setSetting } from "./costs";
import { config } from "./env";
import { HELP, route, type Route } from "./rules";
import { localDate } from "./time";
import { approvalLine, label } from "./business";
import { VOICE_NAMES } from "./voice";

export type Channel = "whatsapp" | "email" | "web";

export interface Inbound {
  channel: Channel;
  /** Phone number, email address, or "owner" on the web. */
  peer: string;
  text: string;
  /** The provider's message id: a retried webhook with the same id is dropped. */
  externalId?: string;
}

export interface Handled {
  reply: string;
  /** rule:<name>, or the rung that answered (cheap | smart | heavy). */
  route: string;
  status: string;
  costMicros: number;
}

interface Outcome extends Handled {
  steps?: number;
}

const free = (reply: string, name: string): Outcome => ({
  reply,
  route: `rule:${name}`,
  status: "ok",
  costMicros: 0,
});

/** Logs an incoming message. False when its external id was seen before. */
export async function recordInbound(db: D1Database, msg: Inbound): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT OR IGNORE INTO messages (channel, direction, peer, external_id, body)
       VALUES (?, 'in', ?, ?, ?) RETURNING id`,
    )
    .bind(msg.channel, msg.peer, msg.externalId ?? null, msg.text)
    .first();
  return row !== null;
}

export async function handleInbound(
  deps: Deps,
  msg: Inbound,
  deadline: number,
): Promise<Handled | null> {
  const { db } = deps;
  if (!(await recordInbound(db, msg))) return null; // seen before: a webhook retry costs nothing

  let out: Outcome;
  try {
    out = await decide(deps, msg, deadline);
  } catch (e) {
    // The message is already logged; the owner still gets an answer, and a
    // WhatsApp batch carries on with the next message.
    console.error(
      `[inbox] ${msg.channel} message failed: ${e instanceof Error ? e.name : "error"}`,
    );
    out = {
      reply: "Something broke on my side, so that may not have been saved. Try again in a minute.",
      route: "rule:error",
      status: "error",
      costMicros: 0,
    };
  }
  await db
    .prepare(`INSERT INTO messages (channel, direction, peer, body) VALUES (?, 'out', ?, ?)`)
    .bind(msg.channel, msg.peer, out.reply)
    .run();
  return out;
}

async function decide(deps: Deps, msg: Inbound, deadline: number): Promise<Outcome> {
  const { db, env, now } = deps;
  const cfg = config(env);
  const today = localDate(cfg.timezone, now);
  const text = msg.text.trim();

  let outcome: Outcome;
  let question = text;
  let runId: number | null = null;

  if (text.length > cfg.maxInputChars) {
    // Never cut a message silently: keep all of it, and say why no model saw it.
    const id = await saveNote(db, { kind: "note", body: text, source: msg.channel });
    outcome = free(
      `Saved as note #${id}. At ${text.length} characters it's over the ${cfg.maxInputChars} limit for AI, so I only stored it.`,
      "long",
    );
  } else {
    const r = route(text, today);
    if (r.kind !== "ask") {
      outcome = await runRule(deps, r, msg);
    } else if ((await aiRunsLastHour(db, now)) >= cfg.maxRunsPerHour) {
      question = r.question;
      outcome = {
        ...free(
          `That's ${cfg.maxRunsPerHour} AI answers this hour, the limit. Try again later; captures and commands still work.`,
          "rate",
        ),
        status: "rate",
      };
    } else {
      question = r.question;
      // The run row exists before the first model call, so the ledger can point at it.
      runId = (await db
        .prepare("INSERT INTO runs (trigger, route, question) VALUES (?, ?, ?) RETURNING id")
        .bind(msg.channel, r.voice ? `${r.tier}:${r.voice}` : r.tier, question)
        .first<{ id: number }>())!.id;
      const result = await ask(deps, { question, tier: r.tier, voice: r.voice, runId, deadline });
      outcome = {
        reply: result.answer,
        // No model ran (paused, no budget, no key): the keyword fallback was free.
        route: result.tier ?? "rule:fallback",
        status: result.status,
        costMicros: result.costMicros,
        steps: result.steps,
      };
    }
  }

  if (runId === null) {
    await db
      .prepare("INSERT INTO runs (trigger, route, question, answer, status) VALUES (?, ?, ?, ?, ?)")
      .bind(msg.channel, outcome.route, question, outcome.reply, outcome.status)
      .run();
  } else {
    await db
      .prepare(
        "UPDATE runs SET route = ?, answer = ?, status = ?, steps = ?, cost_micros = ? WHERE id = ?",
      )
      .bind(
        outcome.route,
        outcome.reply,
        outcome.status,
        outcome.steps ?? 0,
        outcome.costMicros,
        runId,
      )
      .run();
  }
  return outcome;
}

async function runRule(deps: Deps, r: Exclude<Route, { kind: "ask" }>, msg: Inbound) {
  const { db, env, now } = deps;
  const cfg = config(env);
  const today = localDate(cfg.timezone, now);

  switch (r.kind) {
    case "help":
      return free(HELP, "help");

    case "capture": {
      const id = await saveNote(db, { ...r.note, source: msg.channel });
      const due = r.note.due ? `, due ${r.note.due}` : "";
      return free(`Saved ${r.note.kind} #${id}${due}.`, "capture");
    }

    case "tasks": {
      const tasks = await openTasks(db, 25);
      if (!tasks.length) return free("No open tasks.", "tasks");
      const lines = tasks.map((t) => (t.due && t.due < today ? "! " : "") + noteLine(t, 120));
      return free(
        `Open tasks:\n${lines.join("\n")}\n\nReply "done <id>" to tick one off.`,
        "tasks",
      );
    }

    case "done": {
      const task = await completeTask(db, r.id);
      return free(task ? `Done: #${task.id} ${task.body}` : `No open task #${r.id}.`, "done");
    }

    case "search": {
      const hits = await searchNotes(db, r.query, 8);
      return free(
        hits.length
          ? hits.map((n) => noteLine(n, 160)).join("\n")
          : `Nothing found for "${r.query}". Ask it as a question to let the AI look.`,
        "search",
      );
    }

    case "budget": {
      const b = await getBudget(db, env, today);
      const month = await db
        .prepare(
          `SELECT COUNT(*) AS total, SUM(route LIKE 'rule:%') AS free FROM runs WHERE created_at >= ?`,
        )
        .bind(`${today.slice(0, 7)}-01`)
        .first<{ total: number; free: number | null }>();
      return free(
        `AI is ${b.aiEnabled ? "on" : "paused"}.\n` +
          `Today: ${formatUsd(b.daySpentMicros)} of ${formatUsd(b.dayCapMicros)}\n` +
          `This month: ${formatUsd(b.monthSpentMicros)} of ${formatUsd(b.monthCapMicros)}\n` +
          `${month?.free ?? 0} of ${month?.total ?? 0} messages this month were handled free.`,
        "budget",
      );
    }

    case "pause":
      await setSetting(db, "ai_enabled", "0");
      return free(
        'AI paused. Captures and commands still work. Send "resume" to switch it back on.',
        "pause",
      );

    case "resume":
      await setSetting(db, "ai_enabled", "1");
      return free("AI back on.", "resume");

    case "voices":
      return free(
        `Voices: ${VOICE_NAMES.join(", ")}.\nSend "draft <voice>: what to say". A unique start of the name works, e.g. "draft friends: ...".`,
        "voices",
      );

    case "approvals":
    case "approveItem":
    case "rejectItem":
    case "business": {
      const biz = deps.business;
      if (!biz || !env.BUSINESS_MCP_URL) {
        return free("Business data isn't set up (BUSINESS_MCP_URL).", r.kind);
      }
      if (r.kind === "approveItem") return free(await biz.approve(r.id, r.text), r.kind);
      if (r.kind === "rejectItem") return free(biz.reject(r.id), r.kind);
      if (r.kind === "approvals") {
        const items = biz.list("pending");
        return free(
          items.length
            ? `${items.map(approvalLine).join("\n\n")}\n\nReply "yes ${label(items[0].id)}", "yes ${label(items[0].id)}: <your edit>" or "no ${label(items[0].id)}".`
            : "Nothing waiting for approval.",
          r.kind,
        );
      }
      const s = r.connect ? await biz.connect() : biz.status();
      const line =
        s.state === "authenticating" && s.authUrl
          ? `Sign in once with your passkey or code: ${s.authUrl}`
          : s.state === "ready"
            ? "Business data is connected."
            : `Business data: ${s.state}${s.error ? ` (${s.error})` : ""}.${r.connect ? "" : ' Send "connect business".'}`;
      return free(line, r.kind);
    }

    case "approve":
    case "cancel":
      return free(await decideAction(deps, r.id, r.kind === "approve"), r.kind);
  }
}

/**
 * The owner's yes or no on a drafted action. Claimed with a conditional update
 * first, so two "yes" messages arriving together send one email, not two.
 */
export async function decideAction(deps: Deps, id: number, approve: boolean): Promise<string> {
  const { db, env } = deps;
  const claimed = await db
    .prepare(
      `UPDATE actions SET status = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND status = 'pending' RETURNING kind, payload`,
    )
    .bind(approve ? "sending" : "cancelled", id)
    .first<{ kind: string; payload: string }>();
  if (!claimed) return `No pending draft #${id}.`;
  if (!approve) return `Discarded draft #${id}.`;

  const { to, subject, body } = JSON.parse(claimed.payload) as Record<string, string>;
  const sent = await sendEmail(env, { to, subject, text: body });
  await db
    .prepare("UPDATE actions SET status = ? WHERE id = ?")
    .bind(sent ? "done" : "failed", id)
    .run();
  return sent
    ? `Sent draft #${id} to ${to}.`
    : `Couldn't send draft #${id}: email isn't set up (EMAIL_FROM).`;
}
