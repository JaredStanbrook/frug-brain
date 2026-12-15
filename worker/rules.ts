/**
 * Rung 0 of the ladder: plain pattern matching. Most messages to a second
 * brain are captures ("todo: ...", "note: ...", a link, a thought), lookups
 * ("find ...", "tasks") or commands, and none of those needs a model. Only
 * questions go further, and only explicit prefixes skip straight to the
 * dearer models.
 */
import type { Kind } from "./brain";
import { DUE_WORDS, parseDue } from "./time";
import { resolveVoice } from "./voice";

export type Tier = "cheap" | "smart" | "heavy";

/** The question behind "check bookings" and the scheduled check. Tool names stay the server's business. */
export const BOOKING_CHECK =
  'Check tomorrow\'s bookings with the business tools. For each client booked tomorrow, queue a short WhatsApp reminder with propose_action: voice whatsapp-clients, the booking id as record_id, the day, time and address from the booking. Then reply with one line per queued item (its id and the client), or just "No bookings tomorrow."';

export type Route =
  | { kind: "help" }
  | { kind: "capture"; note: { kind: Kind; body: string; due: string | null } }
  | { kind: "tasks" }
  | { kind: "done"; id: number }
  | { kind: "search"; query: string }
  | { kind: "budget" }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "approve"; id: number }
  | { kind: "cancel"; id: number }
  | { kind: "voices" }
  | { kind: "approvals" }
  /** Business actions: ids are m<n>. `text` is the owner's edit, sent instead of the draft. */
  | { kind: "approveItem"; id: number; text?: string }
  | { kind: "rejectItem"; id: number }
  | { kind: "business"; connect: boolean }
  /** `voice` set: draft a message in that channel's voice instead of answering. */
  | { kind: "ask"; tier: Tier; question: string; voice?: string };

const DUE_AT_END = new RegExp(`^(.*?)(?:\\s+(?:by|due|on))?\\s+(${DUE_WORDS})[.!]?$`, "i");

/** "call mum tomorrow" -> { body: "call mum", due: <tomorrow> }. */
export function splitDue(text: string, today: string) {
  const m = text.match(DUE_AT_END);
  if (m && m[1].trim()) {
    const due = parseDue(m[2], today);
    if (due) return { body: m[1].trim(), due };
  }
  return { body: text.trim(), due: null };
}

const PREFIXES: [RegExp, (rest: string, today: string) => Route][] = [
  [
    /^(?:todo|task|t)\s*:\s*/i,
    (rest, today) => ({ kind: "capture", note: { kind: "task", ...splitDue(rest, today) } }),
  ],
  [
    /^remind me to\s+/i,
    (rest, today) => ({ kind: "capture", note: { kind: "task", ...splitDue(rest, today) } }),
  ],
  [
    /^(?:note|n)\s*:\s*/i,
    (rest) => ({ kind: "capture", note: { kind: "note", body: rest, due: null } }),
  ],
  [
    /^(?:journal|j)\s*:\s*/i,
    (rest) => ({ kind: "capture", note: { kind: "journal", body: rest, due: null } }),
  ],
  [/^idea\s*:\s*/i, (rest) => ({ kind: "capture", note: { kind: "idea", body: rest, due: null } })],
  [/^link\s*:\s*/i, (rest) => ({ kind: "capture", note: { kind: "link", body: rest, due: null } })],
  [/^(?:find|search|s)\s*[: ]\s*/i, (rest) => ({ kind: "search", query: rest })],
  [/^(?:think|deep|smart)\s*:\s*/i, (rest) => ({ kind: "ask", tier: "smart", question: rest })],
  [/^(?:opus|max|heavy)\s*:\s*/i, (rest) => ({ kind: "ask", tier: "heavy", question: rest })],
  [/^(?:ask|ai|q)\s*:\s*/i, (rest) => ({ kind: "ask", tier: "cheap", question: rest })],
];

/** Opens with a command prefix ("todo:", "think:", "draft clients:"...): an email subject that is the instruction. */
export const hasPrefix = (text: string) =>
  /^(draft|voice)\s+[a-z0-9-]+\s*:/i.test(text) || PREFIXES.some(([re]) => re.test(text));

// Words that open a question or a request for work, as opposed to a thought to keep.
const ASKING =
  /^(what|what's|whats|when|where|who|whom|whose|why|how|which|can|could|should|would|is|are|do|does|did|summari[sz]e|plan|draft|write|help me|compare|review|suggest|explain|give me|tell me|remind me what|prioriti[sz]e|analy[sz]e|brainstorm)\b/i;

export function route(raw: string, today: string): Route {
  const text = raw.trim();
  const lower = text.toLowerCase();

  if (/^(help|menu|\?|commands)$/.test(lower)) return { kind: "help" };
  if (/^(tasks|todo|todos|today|list|open)$/.test(lower)) return { kind: "tasks" };
  if (/^(budget|spend|usage|cost|costs)$/.test(lower)) return { kind: "budget" };
  if (/^(pause|stop ai|ai off)$/.test(lower)) return { kind: "pause" };
  if (/^(resume|start ai|ai on)$/.test(lower)) return { kind: "resume" };
  if (/^voices$/.test(lower)) return { kind: "voices" };
  if (/^(approvals|pending|queue)$/.test(lower)) return { kind: "approvals" };
  if (/^business$/.test(lower)) return { kind: "business", connect: false };
  if (/^(connect business|business connect|sign in)$/.test(lower))
    return { kind: "business", connect: true };
  if (/^check bookings$/.test(lower))
    return { kind: "ask", tier: "cheap", question: BOOKING_CHECK };

  // "yes m3", "yes m3: <edited text>", "no m3": the business approval queue.
  const yesItem = text.match(/^(?:yes|approve|send)\s+m(\d+)(?:\s*:\s*([\s\S]*\S))?\s*$/i);
  if (yesItem) {
    return yesItem[2]
      ? { kind: "approveItem", id: Number(yesItem[1]), text: yesItem[2] }
      : { kind: "approveItem", id: Number(yesItem[1]) };
  }
  const noItem = lower.match(/^(?:no|reject|cancel|discard)\s+m(\d+)$/);
  if (noItem) return { kind: "rejectItem", id: Number(noItem[1]) };

  // "draft clients: move Sam to Fri" -> drafted in the whatsapp-clients voice.
  // "draft <unknown>: ..." falls through (it may be an ordinary request); "voice <unknown>:" lists them.
  const voice = text.match(/^(draft|voice)\s+([a-z0-9-]+)\s*:\s*([\s\S]+)$/i);
  if (voice) {
    const channel = resolveVoice(voice[2]);
    if (channel) return { kind: "ask", tier: "cheap", question: voice[3].trim(), voice: channel };
    if (voice[1].toLowerCase() === "voice") return { kind: "voices" };
  }

  const done = lower.match(/^(?:done|did|✓|✅)\s*#?(\d+)$/);
  if (done) return { kind: "done", id: Number(done[1]) };
  const approve = lower.match(/^(?:yes|approve|send)\s*#?(\d+)$/);
  if (approve) return { kind: "approve", id: Number(approve[1]) };
  const cancel = lower.match(/^(?:no|cancel|discard)\s*#?(\d+)$/);
  if (cancel) return { kind: "cancel", id: Number(cancel[1]) };

  for (const [re, make] of PREFIXES) {
    const m = text.match(re);
    if (m) {
      const rest = text.slice(m[0].length).trim();
      if (rest) return make(rest, today);
    }
  }

  if (/^https?:\/\/\S+/i.test(text)) {
    return { kind: "capture", note: { kind: "link", body: text, due: null } };
  }
  if (text.endsWith("?") || ASKING.test(text)) {
    return { kind: "ask", tier: "cheap", question: text };
  }
  // Anything else is a thought worth keeping: capture it, for free.
  return { kind: "capture", note: { kind: "note", body: text, due: null } };
}

export const HELP = `Send me anything and I'll keep it. Free commands:
todo: call mum tomorrow    (task; today, fri, in 3 days, 2026-12-24)
note: / j: / idea: ...     (or just send a thought or a link)
tasks                      (open tasks)    done 12
find dentist               (keyword search)
budget  ·  pause  ·  resume
draft clients: move Sam to Fri   (a message in your voice; "voices" lists them)
Questions (end with ? or start with what/how/plan...) use the cheap model.
think: ...  for the smarter model, opus: ... for the strongest.
Drafted emails wait for "yes 3" (send) or "no 3".
Business: approvals · yes m3 · yes m3: edited text · no m3
business (status) · connect business · check bookings`;
