/**
 * WhatsApp Cloud API (Meta). Meta calls GET /whatsapp once to verify the
 * webhook, then POSTs every message. Each POST is signed with the app secret;
 * one that isn't is refused before anything is parsed or stored.
 *
 * Replies are free-form text, which WhatsApp allows within 24 hours of the
 * owner's last message. Replies inside that window are not charged by Meta.
 */
import { hmacHex, sameString } from "../crypto";
import type { AppEnv } from "../env";

/** X-Hub-Signature-256: "sha256=" + hex(HMAC-SHA256(app secret, raw body)). */
export async function validSignature(
  secret: string | undefined,
  body: string,
  header: string | null,
) {
  if (!secret || !header?.startsWith("sha256=")) return false;
  return sameString(`sha256=${await hmacHex(secret, body)}`, header);
}

export function verifyChallenge(env: AppEnv, url: URL): string | null {
  const ok =
    url.searchParams.get("hub.mode") === "subscribe" &&
    Boolean(env.WHATSAPP_VERIFY_TOKEN) &&
    url.searchParams.get("hub.verify_token") === env.WHATSAPP_VERIFY_TOKEN;
  return ok ? url.searchParams.get("hub.challenge") : null;
}

export interface WaMessage {
  id: string;
  from: string;
  /** Null for anything that isn't text (voice notes, images, stickers). */
  text: string | null;
}

/** The messages in a webhook payload. Delivery receipts ("statuses") are ignored. */
export function parseWebhook(payload: unknown): WaMessage[] {
  const out: WaMessage[] = [];
  const entries = (payload as { entry?: unknown[] })?.entry ?? [];
  for (const entry of entries) {
    for (const change of (entry as { changes?: unknown[] })?.changes ?? []) {
      const value = (change as { value?: { messages?: unknown[] } })?.value;
      for (const m of value?.messages ?? []) {
        const msg = m as { id?: string; from?: string; type?: string; text?: { body?: string } };
        if (!msg.id || !msg.from) continue;
        out.push({
          id: msg.id,
          from: msg.from,
          text: msg.type === "text" ? (msg.text?.body ?? "") : null,
        });
      }
    }
  }
  return out;
}

/** WhatsApp caps a text message at 4096 characters; longer replies go in parts. */
export function chunks(text: string, size = 4000) {
  const parts: string[] = [];
  for (let rest = text; rest.length;) {
    let cut = rest.length <= size ? rest.length : rest.lastIndexOf("\n", size);
    if (cut <= 0) cut = size;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut);
  }
  return parts.filter(Boolean);
}

export async function sendWhatsApp(env: AppEnv, to: string, text: string): Promise<boolean> {
  if (!env.WHATSAPP_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) {
    console.warn("[whatsapp] not sent: set WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID.");
    return false;
  }
  const url = `https://graph.facebook.com/${env.WHATSAPP_API_VERSION || "v23.0"}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
  for (const body of chunks(text)) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.WHATSAPP_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body } }),
    }).catch(() => null);
    if (!res?.ok) {
      console.error(`[whatsapp] send failed: ${res?.status ?? "network"}`);
      return false;
    }
  }
  return true;
}
