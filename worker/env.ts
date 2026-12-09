/**
 * What the Worker reads from its environment. Written out by hand rather than
 * taken from the generated `Env`, so tests can build one from plain strings.
 * Vars are in wrangler.jsonc; secrets in .dev.vars.example.
 */
import type { BrainAgent } from "./brain-agent";

export interface AppEnv {
  DB: D1Database;
  EMAIL?: SendEmail;
  /** The owner's Agent (Durable Object): MCP connection, approvals, the model loop. */
  BRAIN?: DurableObjectNamespace<BrainAgent>;

  APP_NAME?: string;
  TIMEZONE?: string;
  OWNER_EMAILS?: string;
  OWNER_WHATSAPP?: string;
  EMAIL_FROM?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_API_VERSION?: string;
  MODEL_CHEAP?: string;
  MODEL_SMART?: string;
  MODEL_HEAVY?: string;
  ESCALATE_TO_HEAVY?: string;
  AI_GATEWAY_URL?: string;
  DAILY_BUDGET_CENTS?: string;
  MONTHLY_BUDGET_CENTS?: string;
  MAX_RUNS_PER_HOUR?: string;
  MAX_INPUT_CHARS?: string;
  WEEKLY_REVIEW?: string;
  /** frug-template's Streamable HTTP endpoint, e.g. https://biz.example.com/mcp. Empty: off. */
  BUSINESS_MCP_URL?: string;
  /** This Worker's public origin, for the OAuth callback when sign-in starts from chat. */
  APP_URL?: string;
  /** Extra tool names to treat as read-only, for servers without readOnlyHint annotations. */
  MCP_READ_TOOLS?: string;
  /** "cheap" queues tomorrow's client reminders at the morning cron; "off" (default) doesn't. */
  BOOKING_CHECK?: string;

  // Secrets
  ANTHROPIC_API_KEY?: string;
  OWNER_PASSWORD?: string;
  SESSION_SECRET?: string;
  WHATSAPP_TOKEN?: string;
  WHATSAPP_APP_SECRET?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
}

const int = (value: string | undefined, fallback: number) => {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

/** Parsed configuration with defaults. Cheap enough to call per request. */
export const config = (env: AppEnv) => ({
  appName: env.APP_NAME || "Frugal Brain",
  timezone: env.TIMEZONE || "UTC",
  ownerEmails: list(env.OWNER_EMAILS),
  // WhatsApp sends numbers as digits only ("61400111222"); accept "+61 400..." here.
  ownerWhatsApp: list(env.OWNER_WHATSAPP).map((n) => n.replace(/\D/g, "")),
  models: {
    cheap: env.MODEL_CHEAP || "claude-haiku-5-5",
    smart: env.MODEL_SMART || "claude-sonnet-5-5",
    heavy: env.MODEL_HEAVY || "claude-opus-5-5",
  },
  escalateToHeavy: env.ESCALATE_TO_HEAVY === "true",
  dailyCents: int(env.DAILY_BUDGET_CENTS, 50),
  monthlyCents: int(env.MONTHLY_BUDGET_CENTS, 500),
  maxRunsPerHour: int(env.MAX_RUNS_PER_HOUR, 20),
  maxInputChars: int(env.MAX_INPUT_CHARS, 4000),
  weeklyReview: (["cheap", "smart", "off"].includes(env.WEEKLY_REVIEW ?? "")
    ? env.WEEKLY_REVIEW
    : "cheap") as "cheap" | "smart" | "off",
  bookingCheck: env.BOOKING_CHECK === "cheap",
});

export type Config = ReturnType<typeof config>;
