/**
 * Frugal Brain: a second brain you talk to over WhatsApp, email or the web,
 * on one Cloudflare Worker and one D1 database.
 *
 *   fetch     -> web pages, the WhatsApp webhook
 *   email     -> Email Routing hands owner emails here
 *   scheduled -> the morning digest (and the Sunday review)
 *
 * Messages and the cron run inside BrainAgent (a Durable Object) when the
 * BRAIN binding exists, so the model loop can reach business data over MCP.
 */
import { getAgentByName, routeAgentRequest } from "agents";
import { Hono, type Context } from "hono";
import type { Child } from "hono/jsx";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { secureHeaders } from "hono/secure-headers";
import type { Deps } from "./agent";
import {
  authConfigured,
  checkPassword,
  COOKIE,
  issueSession,
  lockedOut,
  SESSION_DAYS,
  validSession,
} from "./auth";
import {
  completeTask,
  deleteNote,
  KINDS,
  listNotes,
  openTasks,
  searchNotes,
  type Kind,
} from "./brain";
import { handleEmail } from "./channels/email";
import { parseWebhook, sendWhatsApp, validSignature, verifyChallenge } from "./channels/whatsapp";
import { getBudget, setSetting } from "./costs";
import { BRAIN_NAME, BrainAgent } from "./brain-agent";
import type { Approval, BusinessStatus } from "./business";
import { runScheduled } from "./digest";
import { config, type AppEnv } from "./env";
import {
  decideAction,
  handleInbound,
  OPEN_DRAFT,
  recordInbound,
  stuckBefore,
  type Inbound,
} from "./inbox";
import { anthropicLlm } from "./llm";
import { localDate } from "./time";
import { Layout } from "./views/layout";
import {
  HomePage,
  LoginPage,
  NotesPage,
  Reply,
  SettingsPage,
  TaskList,
  UsagePage,
  type CallRow,
  type PendingAction,
  type RouteRow,
  type RunRow,
} from "./views/pages";

/** Replies have to be back inside the 30 seconds waitUntil allows after a webhook returns. */
const DEADLINE_MS = 25_000;

const deps = (env: AppEnv): Deps => ({ db: env.DB, env, llm: anthropicLlm(env), now: new Date() });

/** The owner's Agent, or null without the BRAIN binding (tests, or a Worker deployed without it). */
const brain = (env: AppEnv) => (env.BRAIN ? getAgentByName(env.BRAIN, BRAIN_NAME) : null);

/** Every channel's way in: through the Agent when there is one. */
async function inbound(env: AppEnv, msg: Inbound, deadline: number) {
  const agent = await brain(env);
  return agent ? agent.inbound(msg, deadline) : handleInbound(deps(env), msg, deadline);
}

type App = { Bindings: AppEnv };
const app = new Hono<App>();
app.use(secureHeaders());

app.get("/health", (c) => c.text("ok"));

// --- WhatsApp: outside the login and CSRF checks; the signature is the check ---

app.get("/whatsapp", (c) => {
  const challenge = verifyChallenge(c.env, new URL(c.req.url));
  return challenge ? c.text(challenge) : c.text("Forbidden", 403);
});

app.post("/whatsapp", async (c) => {
  const raw = await c.req.text();
  if (
    !(await validSignature(
      c.env.WHATSAPP_APP_SECRET,
      raw,
      c.req.header("x-hub-signature-256") ?? null,
    ))
  ) {
    return c.text("Bad signature", 401);
  }
  const owners = config(c.env).ownerWhatsApp;
  const messages = parseWebhook(JSON.parse(raw)).filter((m) => owners.includes(m.from));
  if (messages.length) {
    // Answer Meta at once; do the work after, so slow models never cause retries.
    c.executionCtx.waitUntil(
      (async () => {
        const d = deps(c.env);
        const deadline = Date.now() + DEADLINE_MS;
        for (const m of messages) {
          if (m.text === null) {
            const fresh = await recordInbound(d.db, {
              channel: "whatsapp",
              peer: m.from,
              text: "[not text]",
              externalId: m.id,
            });
            if (fresh)
              await sendWhatsApp(
                c.env,
                m.from,
                "I can only read text for now. Try your keyboard's dictation.",
              );
            continue;
          }
          const handled = await inbound(
            c.env,
            { channel: "whatsapp", peer: m.from, text: m.text, externalId: m.id },
            deadline,
          );
          if (handled) await sendWhatsApp(c.env, m.from, handled.reply);
        }
      })(),
    );
  }
  return c.text("ok");
});

// --- Owner pages ---

app.use(csrf());

const page = (c: Context<App>, title: string, path: string | undefined, body: Child) =>
  c.html(
    <Layout title={title} appName={config(c.env).appName} path={path}>
      {body}
    </Layout>,
  );

app.get("/login", (c) =>
  page(c, "Log in", undefined, <LoginPage configured={authConfigured(c.env)} />),
);

app.post("/login", async (c) => {
  const configured = authConfigured(c.env);
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  if (await lockedOut(c.env.DB, ip)) {
    return page(
      c,
      "Log in",
      undefined,
      <LoginPage configured={configured} error="Too many tries. Wait 15 minutes." />,
    );
  }
  const { password } = await c.req.parseBody();
  if (typeof password !== "string" || !(await checkPassword(c.env.DB, c.env, password, ip))) {
    return page(
      c,
      "Log in",
      undefined,
      <LoginPage configured={configured} error="Wrong password." />,
    );
  }
  setCookie(c, COOKIE, await issueSession(c.env), {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_DAYS * 86_400,
  });
  return c.redirect("/");
});

app.post("/logout", (c) => {
  deleteCookie(c, COOKIE, { path: "/" });
  return c.redirect("/login");
});

// The OAuth callback from frug-template's sign-in. Outside the login check: the
// sign-in may finish in a browser that isn't logged in here (a phone, after a
// WhatsApp link). The SDK only accepts a callback whose state matches a
// sign-in this Agent started, so a forged one changes nothing.
app.get(`/agents/brain-agent/${BRAIN_NAME}/callback`, async (c) =>
  c.env.BRAIN ? ((await routeAgentRequest(c.req.raw, c.env)) ?? c.notFound()) : c.notFound(),
);

app.use(async (c, next) => {
  if (await validSession(c.env, getCookie(c, COOKIE))) return next();
  return c.req.header("hx-request")
    ? c.text("Logged out", 401, { "hx-redirect": "/login" })
    : c.redirect("/login");
});

const models = (env: AppEnv) => config(env).models;

async function home(c: Context<App>, reply?: Awaited<ReturnType<typeof handleInbound>>) {
  const db = c.env.DB;
  const today = localDate(config(c.env).timezone);
  const [tasks, recent, pendingRows, budget] = await Promise.all([
    openTasks(db, 30),
    listNotes(db, { limit: 5 }),
    db
      .prepare(`SELECT id, payload, status FROM actions WHERE ${OPEN_DRAFT} ORDER BY id`)
      .bind(stuckBefore(new Date()))
      .all<{ id: number; payload: string; status: string }>(),
    getBudget(db, c.env, today),
  ]);
  const agent = await brain(c.env);
  const approvals: Approval[] = agent ? await agent.listApprovals("pending") : [];
  const pending: PendingAction[] = pendingRows.results.map((r) => ({
    id: r.id,
    stuck: r.status === "sending",
    ...JSON.parse(r.payload),
  }));
  return page(
    c,
    "Today",
    "/",
    <HomePage
      today={today}
      tasks={tasks}
      recent={recent}
      pending={pending}
      approvals={approvals}
      budget={budget}
      aiMissing={!c.env.ANTHROPIC_API_KEY}
      models={models(c.env)}
      reply={reply ?? undefined}
    />,
  );
}

app.get("/", (c) => home(c));

app.post("/inbox", async (c) => {
  const { text } = await c.req.parseBody();
  if (typeof text !== "string" || !text.trim()) return c.text("Type something first.", 400);
  const handled = await inbound(
    c.env,
    { channel: "web", peer: "owner", text },
    Date.now() + DEADLINE_MS,
  );
  if (!c.req.header("hx-request")) return home(c, handled);
  c.header("hx-trigger", "refresh");
  return c.html(handled ? <Reply handled={handled} models={models(c.env)} /> : <></>);
});

app.get("/fragments/tasks", async (c) =>
  c.html(
    <TaskList tasks={await openTasks(c.env.DB, 30)} today={localDate(config(c.env).timezone)} />,
  ),
);

app.post("/tasks/:id/done", async (c) => {
  await completeTask(c.env.DB, Number(c.req.param("id")));
  if (!c.req.header("hx-request")) return c.redirect("/");
  return c.html(
    <TaskList tasks={await openTasks(c.env.DB, 30)} today={localDate(config(c.env).timezone)} />,
  );
});

app.post("/actions/:id/:decision{approve|cancel}", async (c) => {
  await decideAction(deps(c.env), Number(c.req.param("id")), c.req.param("decision") === "approve");
  return c.redirect("/");
});

app.get("/notes", async (c) => {
  const q = c.req.query("q")?.trim() ?? "";
  const tag = c.req.query("tag")?.trim().toLowerCase() ?? "";
  const kind = KINDS.includes(c.req.query("kind") as Kind)
    ? (c.req.query("kind") as Kind)
    : undefined;
  let notes = q
    ? await searchNotes(c.env.DB, q, 50)
    : await listNotes(c.env.DB, { tag, kind, limit: 100 });
  if (q && kind) notes = notes.filter((n) => n.kind === kind);
  return page(c, "Notes", "/notes", <NotesPage notes={notes} q={q} tag={tag} kind={kind ?? ""} />);
});

app.post("/notes/:id/delete", async (c) => {
  await deleteNote(c.env.DB, Number(c.req.param("id")));
  return c.redirect(c.req.header("referer")?.includes("/notes") ? "/notes" : "/");
});

app.get("/usage", async (c) => {
  const db = c.env.DB;
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const [budget, routes, runs, calls] = await Promise.all([
    getBudget(db, c.env, localDate(config(c.env).timezone)),
    db
      .prepare(
        "SELECT route, COUNT(*) AS runs, SUM(cost_micros) AS cost FROM runs WHERE created_at >= ? GROUP BY route ORDER BY runs DESC",
      )
      .bind(since)
      .all<RouteRow>(),
    db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT 30").all<RunRow>(),
    db.prepare("SELECT * FROM llm_calls ORDER BY id DESC LIMIT 20").all<CallRow>(),
  ]);
  return page(
    c,
    "Usage",
    "/usage",
    <UsagePage budget={budget} routes={routes.results} runs={runs.results} calls={calls.results} />,
  );
});

async function settings(c: Context<App>, saved = false) {
  const env = c.env;
  const cfg = config(env);
  const budget = await getBudget(env.DB, env, localDate(cfg.timezone));
  const agent = await brain(env);
  const business: BusinessStatus | null = agent ? await agent.businessStatus() : null;
  const set = (v?: string) => Boolean(v?.trim());
  const checks = [
    {
      label: "Claude API key",
      ok: set(env.ANTHROPIC_API_KEY),
      detail: set(env.ANTHROPIC_API_KEY) ? "set" : "ANTHROPIC_API_KEY secret missing: rules only",
    },
    {
      label: "Model ladder",
      ok: true,
      detail: `${cfg.models.cheap} → ${cfg.models.smart} → ${cfg.models.heavy}${cfg.escalateToHeavy ? "" : " (on request only)"}`,
    },
    {
      label: "AI Gateway",
      ok: true,
      detail: set(env.AI_GATEWAY_URL) ? "routing through AI Gateway" : "off (optional)",
    },
    {
      label: "WhatsApp",
      ok:
        set(env.WHATSAPP_TOKEN) &&
        set(env.WHATSAPP_APP_SECRET) &&
        set(env.WHATSAPP_VERIFY_TOKEN) &&
        set(env.WHATSAPP_PHONE_NUMBER_ID),
      detail: `token, app secret, verify token, phone number id${cfg.ownerWhatsApp.length ? `; owner ${cfg.ownerWhatsApp.join(", ")}` : "; OWNER_WHATSAPP empty"}`,
    },
    {
      label: "Email",
      ok: set(env.EMAIL_FROM) && cfg.ownerEmails.length > 0,
      detail: `EMAIL_FROM ${env.EMAIL_FROM || "unset"}; owners ${cfg.ownerEmails.join(", ") || "none"}`,
    },
    {
      label: "Time zone",
      ok: true,
      detail: `${cfg.timezone}; weekly review: ${cfg.weeklyReview}`,
    },
  ];
  return page(
    c,
    "Settings",
    "/settings",
    <SettingsPage
      budget={budget}
      defaults={{ daily: cfg.dailyCents, monthly: cfg.monthlyCents }}
      checks={checks}
      webhook={`${new URL(c.req.url).origin}/whatsapp`}
      business={business}
      saved={saved}
    />,
  );
}

app.get("/settings", (c) => settings(c));

app.post("/settings", async (c) => {
  const body = await c.req.parseBody();
  const cents = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? String(Math.floor(n)) : null;
  };
  await setSetting(c.env.DB, "ai_enabled", body.ai_enabled === "1" ? "1" : "0");
  for (const key of ["daily_cents", "monthly_cents"] as const) {
    const v = cents(body[key]);
    if (v !== null) await setSetting(c.env.DB, key, v);
  }
  return settings(c, true);
});

// --- The Agent: its OAuth callback and websocket (@callable RPC), owner only ---

app.all("/agents/*", async (c) => {
  // A websocket handshake carries cookies but no CSRF token: only accept our own pages.
  // One Agent, one owner: no other instance names.
  if (!new URL(c.req.url).pathname.startsWith(`/agents/brain-agent/${BRAIN_NAME}`)) {
    return c.notFound();
  }
  const origin = c.req.header("origin");
  if (c.req.header("upgrade") && origin !== new URL(c.req.url).origin) {
    return c.text("Forbidden", 403);
  }
  return (await routeAgentRequest(c.req.raw, c.env)) ?? c.notFound();
});

// --- Business approvals (the same calls the chat commands make) ---

app.post("/business/connect", async (c) => {
  const agent = await brain(c.env);
  const s = agent ? await agent.connectBusiness(new URL(c.req.url).origin) : null;
  return s?.authUrl ? c.redirect(s.authUrl) : c.redirect("/settings");
});

app.post("/approvals/:id/:decision{approve|reject}", async (c) => {
  const agent = await brain(c.env);
  if (agent) {
    const id = Number(c.req.param("id"));
    if (c.req.param("decision") === "reject") await agent.reject(id);
    else {
      const { text } = await c.req.parseBody();
      await agent.approve(id, typeof text === "string" && text.trim() ? text : undefined);
    }
  }
  return c.redirect("/");
});

export { app, BrainAgent };

export default {
  fetch: app.fetch,

  async email(message, env) {
    const deadline = Date.now() + DEADLINE_MS;
    await handleEmail(message, env, (msg) => inbound(env, msg, deadline));
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const agent = await brain(env);
        await (agent ? agent.scheduledRun() : runScheduled(deps(env)));
      })(),
    );
  },
} satisfies ExportedHandler<AppEnv>;
