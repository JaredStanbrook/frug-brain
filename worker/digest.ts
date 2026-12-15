/**
 * The daily cron. The morning digest is built from the database alone and
 * costs nothing; on the owner's Sunday it adds a weekly review written by the
 * model rung named in WEEKLY_REVIEW (the cheap one by default).
 */
import { ask, type Deps } from "./agent";
import { noteLine, notesSince, openTasks } from "./brain";
import { sendEmail } from "./channels/email";
import { sendWhatsApp } from "./channels/whatsapp";
import { formatUsd, getBudget } from "./costs";
import { config } from "./env";
import { BOOKING_CHECK } from "./rules";
import { addDays, localDate, weekday } from "./time";

export async function dailyDigest(deps: Deps): Promise<string | null> {
  const { db, env, now } = deps;
  const cfg = config(env);
  const today = localDate(cfg.timezone, now);
  const tomorrow = addDays(today, 1);
  const tasks = await openTasks(db, 200);
  const overdue = tasks.filter((t) => t.due && t.due < today);
  const dueToday = tasks.filter((t) => t.due === today);
  const dueTomorrow = tasks.filter((t) => t.due === tomorrow);
  const undated = tasks.filter((t) => !t.due).length;
  const captured = await db
    .prepare("SELECT COUNT(*) AS n FROM notes WHERE created_at >= ? AND deleted_at IS NULL")
    .bind(new Date(now.getTime() - 86_400_000).toISOString())
    .first<{ n: number }>();

  if (!overdue.length && !dueToday.length && !dueTomorrow.length && !captured?.n) return null;

  const section = (title: string, list: typeof tasks) =>
    list.length ? [`${title} (${list.length}):`, ...list.map((t) => noteLine(t, 120)), ""] : [];
  const budget = await getBudget(db, env, today);
  const spentYesterday = await db
    .prepare("SELECT COALESCE(SUM(cost_micros), 0) AS m FROM llm_calls WHERE day = ?")
    .bind(addDays(today, -1))
    .first<{ m: number }>();

  return [
    `Good morning. ${today}.`,
    "",
    ...section("Overdue", overdue),
    ...section("Today", dueToday),
    ...section("Tomorrow", dueTomorrow),
    undated ? `Plus ${undated} task${undated === 1 ? "" : "s"} with no date.` : "",
    `Captured in the last day: ${captured?.n ?? 0}.`,
    `AI spend yesterday ${formatUsd(spentYesterday?.m ?? 0)}; this month ${formatUsd(budget.monthSpentMicros)} of ${formatUsd(budget.monthCapMicros)}.`,
  ]
    .filter((line, i, all) => line || all[i - 1])
    .join("\n")
    .trim();
}

export async function weeklyReview(deps: Deps, deadline: number) {
  const { db, env, now } = deps;
  const cfg = config(env);
  if (cfg.weeklyReview === "off") return null;
  const week = await notesSince(db, new Date(now.getTime() - 7 * 86_400_000).toISOString());
  if (!week.length) return null;

  const question =
    "Weekly review. From this week's notes: what themes stand out, what got done, which loose " +
    "ends need a next step, and three priorities for next week. Under 200 words. Don't save anything.";
  const tasks = await openTasks(db, 30);
  const context = [
    "Notes from the last 7 days:",
    ...week.map((n) => noteLine(n, 300)),
    "",
    "Open tasks:",
    tasks.length ? tasks.map((n) => noteLine(n, 120)).join("\n") : "(none)",
  ].join("\n");

  const runId = (await db
    .prepare(
      "INSERT INTO runs (trigger, route, question) VALUES ('cron', ?, 'weekly review') RETURNING id",
    )
    .bind(cfg.weeklyReview)
    .first<{ id: number }>())!.id;
  const result = await ask(deps, { question, tier: cfg.weeklyReview, runId, deadline, context });
  await db
    .prepare(
      "UPDATE runs SET route = ?, answer = ?, status = ?, steps = ?, cost_micros = ? WHERE id = ?",
    )
    .bind(
      result.tier ?? cfg.weeklyReview,
      result.answer,
      result.status,
      result.steps,
      result.costMicros,
      runId,
    )
    .run();
  return result.status === "ok" ? result.answer : null;
}

/**
 * Queues tomorrow's client reminders for approval. The same question as the
 * "check bookings" command, so chat and the cron share one path. Returns a
 * line for the digest, or null when it's off.
 */
export async function bookingCheck(deps: Deps, deadline: number): Promise<string | null> {
  const { db, env, business } = deps;
  if (!config(env).bookingCheck || !business || !env.BUSINESS_MCP_URL) return null;
  const status = business.status();
  if (status.state !== "ready") {
    return status.authUrl
      ? `Bookings not checked: business data needs you to sign in: ${status.authUrl}`
      : `Bookings not checked: business data is ${status.state}.`;
  }
  const runId = (await db
    .prepare(
      "INSERT INTO runs (trigger, route, question) VALUES ('cron', 'cheap', 'booking check') RETURNING id",
    )
    .first<{ id: number }>())!.id;
  const result = await ask(deps, { question: BOOKING_CHECK, tier: "cheap", runId, deadline });
  await db
    .prepare(
      "UPDATE runs SET route = ?, answer = ?, status = ?, steps = ?, cost_micros = ? WHERE id = ?",
    )
    .bind(
      result.tier ?? "rule:fallback",
      result.answer,
      result.status,
      result.steps,
      result.costMicros,
      runId,
    )
    .run();
  const waiting = business.list("pending").length;
  return `Bookings\n${result.answer}${waiting ? `\n${waiting} waiting for approval: send "approvals".` : ""}`;
}

/** Each model step of the cron gets its own minute, so a slow booking check can't starve the review. */
const STEP_MS = 60_000;

export async function runScheduled(deps: Deps) {
  const { db, env, now } = deps;
  const cfg = config(env);
  const today = localDate(cfg.timezone, now);
  const parts = [await dailyDigest(deps), await bookingCheck(deps, Date.now() + STEP_MS)];
  if (weekday(today) === 0) {
    const review = await weeklyReview(deps, Date.now() + STEP_MS);
    if (review) parts.push(`Weekly review\n\n${review}`);
  }
  const text = parts.filter(Boolean).join("\n\n");
  if (!text) return;

  const log = (channel: string, peer: string) =>
    db
      .prepare("INSERT INTO messages (channel, direction, peer, body) VALUES (?, 'out', ?, ?)")
      .bind(channel, peer, text)
      .run();

  const email = cfg.ownerEmails[0];
  if (email && (await sendEmail(env, { to: email, subject: `${cfg.appName}: ${today}`, text }))) {
    await log("email", email);
  }
  // Free-form WhatsApp messages are only allowed within 24 hours of the
  // owner's last message; outside that window Meta needs a paid template.
  const phone = cfg.ownerWhatsApp[0];
  if (phone) {
    const recent = await db
      .prepare(
        "SELECT 1 FROM messages WHERE channel = 'whatsapp' AND direction = 'in' AND peer = ? AND created_at >= ? LIMIT 1",
      )
      .bind(phone, new Date(now.getTime() - 23.5 * 3_600_000).toISOString())
      .first();
    if (recent && (await sendWhatsApp(env, phone, text))) await log("whatsapp", phone);
  }
}
