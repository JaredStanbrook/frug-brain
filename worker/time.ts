/** Calendar dates as YYYY-MM-DD strings in the owner's time zone. */

export const localDate = (timezone: string, at: Date = new Date()) =>
  // en-CA formats as YYYY-MM-DD.
  new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);

export const addDays = (ymd: string, days: number) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** A real calendar date: "2026-02-30" parses in JS, but isn't one. */
export const isYmd = (v: unknown): v is string =>
  typeof v === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(Date.parse(v)) &&
  new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

/** 0 = Sunday. */
export const weekday = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getUTCDay();

const DAYS: [RegExp, number][] = [
  [/^sun(day)?$/, 0],
  [/^mon(day)?$/, 1],
  [/^tue(s|sday)?$/, 2],
  [/^wed(nesday)?$/, 3],
  [/^thu(r|rs|rsday)?$/, 4],
  [/^fri(day)?$/, 5],
  [/^sat(urday)?$/, 6],
];

/** The words `parseDue` understands, for matching at the end of a task. */
export const DUE_WORDS =
  "today|tonight|tomorrow|tmrw?|tmr|next week|in \\d{1,3} days?|\\d{4}-\\d{2}-\\d{2}|" +
  "sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?";

/**
 * "tomorrow", "fri", "in 3 days", "2026-12-24" -> a date. A weekday means the
 * next one after today ("mon" on a Monday is a week away). Null if unknown.
 */
export function parseDue(phrase: string, today: string): string | null {
  const p = phrase.trim().toLowerCase();
  if (p === "today" || p === "tonight") return today;
  if (/^(tomorrow|tmrw?|tmr)$/.test(p)) return addDays(today, 1);
  if (p === "next week") return addDays(today, 7);
  if (/^\d{4}-\d{2}-\d{2}$/.test(p)) return isYmd(p) ? p : null;
  const inDays = p.match(/^in (\d{1,3}) days?$/);
  if (inDays) return addDays(today, Number(inDays[1]));
  const day = DAYS.find(([re]) => re.test(p));
  if (day) {
    const ahead = (day[1] - weekday(today) + 7) % 7 || 7;
    return addDays(today, ahead);
  }
  return null;
}
