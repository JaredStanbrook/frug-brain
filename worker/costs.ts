/**
 * Money. Every model call is priced from its real usage and written to the
 * ledger (llm_calls); every call is checked against what is left of the day's
 * and month's caps *before* it is made, using its worst case: the prompt
 * estimated generously plus every output token max_tokens allows (thinking
 * counts as output, so max_tokens bounds it too).
 *
 * Amounts are integer micro-dollars (millionths of a US dollar). A price in
 * dollars per million tokens is then exactly micro-dollars per token.
 */
import type { AppEnv } from "./env";
import { config } from "./env";

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * USD per million tokens, from Anthropic's price list. Check it when you
 * change models (https://platform.claude.com/docs/en/about-claude/pricing).
 * Haiku's rate is for prompts up to 100K tokens; MAX_INPUT_CHARS keeps every
 * prompt here far below that.
 */
export const PRICES: Record<string, Price> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
};

/** A model missing from the table is priced as the dearest one, so caps still hold. */
export const priceOf = (model: string): Price =>
  PRICES[model] ?? Object.values(PRICES).reduce((a, b) => (b.output > a.output ? b : a));

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export const costMicros = (model: string, u: Usage) => {
  const p = priceOf(model);
  return Math.ceil(
    u.input_tokens * p.input +
      u.output_tokens * p.output +
      (u.cache_read_input_tokens ?? 0) * p.cacheRead +
      (u.cache_creation_input_tokens ?? 0) * p.cacheWrite,
  );
};

/**
 * The most a call can cost. `promptChars` includes the tool definitions.
 * Three characters a token over-counts English and JSON, and 1,500 tokens
 * covers what the API adds around them, on purpose.
 */
export const worstCaseMicros = (model: string, promptChars: number, maxTokens: number) => {
  const p = priceOf(model);
  return Math.ceil((promptChars / 3 + 1500) * p.input + maxTokens * p.output);
};

export const formatUsd = (micros: number) =>
  micros === 0
    ? "$0"
    : micros < 10_000
      ? `$${(micros / 1e6).toFixed(4)}`
      : `$${(micros / 1e6).toFixed(2)}`;

export async function getSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(db: D1Database, key: string, value: string) {
  await db
    .prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    )
    .bind(key, value)
    .run();
}

export interface Budget {
  aiEnabled: boolean;
  dayCapMicros: number;
  monthCapMicros: number;
  daySpentMicros: number;
  monthSpentMicros: number;
  /** What the next call may spend: the smaller of the two remainders. */
  leftMicros: number;
}

/** Caps come from Settings when set there, else from wrangler.jsonc vars. */
export async function getBudget(db: D1Database, env: AppEnv, today: string): Promise<Budget> {
  const cfg = config(env);
  const [enabled, daily, monthly, spent] = await Promise.all([
    getSetting(db, "ai_enabled"),
    getSetting(db, "daily_cents"),
    getSetting(db, "monthly_cents"),
    db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN day = ? THEN cost_micros END), 0) AS day,
                COALESCE(SUM(cost_micros), 0) AS month
         FROM llm_calls WHERE day >= ?`,
      )
      .bind(today, `${today.slice(0, 7)}-01`)
      .first<{ day: number; month: number }>(),
  ]);
  const dayCapMicros = Number(daily ?? cfg.dailyCents) * 10_000;
  const monthCapMicros = Number(monthly ?? cfg.monthlyCents) * 10_000;
  const daySpentMicros = spent?.day ?? 0;
  const monthSpentMicros = spent?.month ?? 0;
  return {
    aiEnabled: enabled !== "0",
    dayCapMicros,
    monthCapMicros,
    daySpentMicros,
    monthSpentMicros,
    leftMicros: Math.max(
      0,
      Math.min(dayCapMicros - daySpentMicros, monthCapMicros - monthSpentMicros),
    ),
  };
}

export async function recordCall(
  db: D1Database,
  call: {
    runId: number | null;
    day: string;
    tier: string;
    model: string;
    usage: Usage;
    stopReason: string | null;
  },
): Promise<number> {
  const micros = costMicros(call.model, call.usage);
  await db
    .prepare(
      `INSERT INTO llm_calls (run_id, day, tier, model, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, cost_micros, stop_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      call.runId,
      call.day,
      call.tier,
      call.model,
      call.usage.input_tokens,
      call.usage.output_tokens,
      call.usage.cache_read_input_tokens ?? 0,
      call.usage.cache_creation_input_tokens ?? 0,
      micros,
      call.stopReason,
    )
    .run();
  return micros;
}

/** Model-backed runs in the last hour, for the hourly rate cap. */
export async function aiRunsLastHour(db: D1Database, now: Date): Promise<number> {
  const since = new Date(now.getTime() - 3_600_000).toISOString();
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM runs WHERE created_at >= ? AND route NOT LIKE 'rule:%'")
    .bind(since)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
