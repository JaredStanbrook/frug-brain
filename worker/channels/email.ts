/**
 * Email in (Cloudflare Email Routing -> this Worker's `email` handler) and out
 * (Email Service, the EMAIL binding). Bodies are never logged: they are the
 * owner's private notes.
 */
import PostalMime, { type Email } from "postal-mime";
import type { AppEnv } from "../env";
import { config } from "../env";
import type { Handled, Inbound } from "../inbox";

export async function sendEmail(
  env: AppEnv,
  mail: { to: string; subject: string; text: string },
): Promise<boolean> {
  const from = env.EMAIL_FROM?.trim();
  if (!env.EMAIL || !from) {
    console.warn(`[email] "${mail.subject}" not sent: set EMAIL_FROM and the EMAIL binding.`);
    return false;
  }
  try {
    await env.EMAIL.send({ from: { email: from, name: config(env).appName }, ...mail });
    return true;
  } catch (e) {
    const code = (e as { code?: string })?.code ?? "unknown";
    console.error(`[email] "${mail.subject}" failed (${code})`);
    return false;
  }
}

/**
 * Whether Cloudflare's own mail server saw DMARC pass for this message. Only
 * the topmost authentication header counts: Cloudflare adds its header above
 * the ones already in the message, and a sender can write any header below.
 * DMARC pass means the From domain itself signed or sent it, which a plain
 * From-address check can't tell (gmail.com's policy is p=none, so Email
 * Routing alone would let a forged one through).
 */
export function dmarcPassed(parsed: Pick<Email, "headers">) {
  const top = parsed.headers.find(
    (h) => h.key === "authentication-results" || h.key === "arc-authentication-results",
  );
  return Boolean(
    top && /\bmx\.cloudflare\.net\b/i.test(top.value) && /\bdmarc=pass\b/i.test(top.value),
  );
}

/** The new part of a reply: everything above the quoted history. */
export function freshText(text: string) {
  const lines: string[] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (/^>/.test(line) || /^On .+wrote:\s*$/.test(line) || /^-{2,}\s*Original Message/i.test(line))
      break;
    if (/^--\s*$/.test(line)) break; // signature
    lines.push(line);
  }
  return lines.join("\n").trim();
}

const COMMAND = /^(todo|task|t|note|n|journal|j|idea|link|find|search|think|deep|opus|ask)\s*:/i;

/** What the owner meant: the subject when the body is empty or the subject is a command. */
export function messageText(parsed: Pick<Email, "subject" | "text" | "html">) {
  const subject = (parsed.subject ?? "").replace(/^(re|fwd?):\s*/i, "").trim();
  const body = freshText(parsed.text ?? (parsed.html ?? "").replace(/<[^>]+>/g, " "));
  if (!body) return subject;
  return COMMAND.test(subject) ? `${subject}\n\n${body}` : body;
}

export async function handleEmail(
  message: ForwardableEmailMessage,
  env: AppEnv,
  handle: (msg: Inbound) => Promise<Handled | null>,
): Promise<void> {
  const cfg = config(env);
  const sender = message.from.toLowerCase();
  if (!cfg.ownerEmails.includes(sender)) {
    // Not the owner: drop it without spending anything or saying why.
    console.log("[email] dropped: sender not in OWNER_EMAILS");
    return;
  }
  const parsed = await PostalMime.parse(message.raw);
  if (parsed.from?.address?.toLowerCase() !== sender || !dmarcPassed(parsed)) {
    console.log(
      "[email] dropped: From doesn't match the envelope, or no DMARC pass from Cloudflare",
    );
    return;
  }

  const text = messageText(parsed);
  if (!text) return;
  const handled = await handle({
    channel: "email",
    peer: sender,
    text,
    externalId: parsed.messageId ?? undefined,
  });
  if (!handled) return;
  await message.reply({
    from: { email: message.to, name: cfg.appName },
    subject: `Re: ${parsed.subject ?? cfg.appName}`,
    text: handled.reply,
  });
}
