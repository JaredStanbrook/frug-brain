/**
 * The knowledge layer: notes, tasks, journal entries, ideas and links in one
 * table, searched with SQLite full-text search. Everything here is plain SQL
 * and costs nothing per call, so the router and the agent lean on it first.
 */

export const KINDS = ["note", "task", "journal", "idea", "link"] as const;
export type Kind = (typeof KINDS)[number];

export interface Note {
  id: number;
  kind: Kind;
  body: string;
  tags: string;
  due: string | null;
  done_at: string | null;
  source: string;
  created_at: string;
}

export interface NewNote {
  kind: Kind;
  body: string;
  tags?: string[];
  due?: string | null;
  source: string;
}

const COLUMNS = "id, kind, body, tags, due, done_at, source, created_at";

/** "#Health #work/plan" -> ["health", "work/plan"]. */
export const hashtags = (text: string) => [
  ...new Set([...text.matchAll(/#([\p{L}\p{N}_/-]+)/gu)].map((m) => m[1].toLowerCase())),
];

export async function saveNote(db: D1Database, note: NewNote): Promise<number> {
  const tags = [...new Set([...(note.tags ?? []), ...hashtags(note.body)])]
    .map((t) => t.replace(/^#/, "").toLowerCase())
    .filter(Boolean)
    .join(" ");
  const row = await db
    .prepare(
      "INSERT INTO notes (kind, body, tags, due, source) VALUES (?, ?, ?, ?, ?) RETURNING id",
    )
    .bind(note.kind, note.body.trim(), tags, note.due ?? null, note.source)
    .first<{ id: number }>();
  return row!.id;
}

const STOPWORDS = new Set(
  (
    "the and for with what when where who why how which does did can could should would will " +
    "about from this that there their our your you any have has had been than then just are " +
    "was were not but all into out get got its it's i'm me my mine note notes task tasks find " +
    "search show tell know " +
    // Two-letter words are kept (tv, uk, 42), except these.
    "is it to of in on at an or be we so if as by up no do go am us he me my"
  ).split(" "),
);

/**
 * Natural language -> an FTS5 query. Each word is quoted (so punctuation can't
 * break the query syntax), prefix-matched from three letters (two-letter words
 * match whole, so "tv" doesn't pull in every "tvs…") and ORed; bm25 ranks the
 * rows that match most words first. Null when nothing searchable is left.
 */
export function ftsQuery(text: string): string | null {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (w) => w.length > 1 && !STOPWORDS.has(w),
  );
  const unique = [...new Set(words)].slice(0, 8);
  return unique.length
    ? unique.map((w) => (w.length > 2 ? `"${w}"*` : `"${w}"`)).join(" OR ")
    : null;
}

export async function searchNotes(db: D1Database, text: string, limit = 8): Promise<Note[]> {
  const query = ftsQuery(text);
  if (!query) return [];
  const { results } = await db
    .prepare(
      `SELECT n.id, n.kind, n.body, n.tags, n.due, n.done_at, n.source, n.created_at
       FROM notes_fts JOIN notes n ON n.id = notes_fts.rowid
       WHERE notes_fts MATCH ? AND n.deleted_at IS NULL
       ORDER BY bm25(notes_fts) LIMIT ?`,
    )
    .bind(query, limit)
    .all<Note>();
  return results;
}

export async function listNotes(
  db: D1Database,
  opts: { tag?: string; kind?: Kind; limit?: number } = {},
): Promise<Note[]> {
  const where = ["deleted_at IS NULL"];
  const params: unknown[] = [];
  if (opts.kind) {
    where.push("kind = ?");
    params.push(opts.kind);
  }
  if (opts.tag) {
    where.push("(' ' || tags || ' ') LIKE ?");
    params.push(`% ${opts.tag.toLowerCase()} %`);
  }
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM notes WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`)
    .bind(...params, opts.limit ?? 50)
    .all<Note>();
  return results;
}

/** Open tasks: overdue and dated first, then undated, oldest first. */
export async function openTasks(db: D1Database, limit = 50): Promise<Note[]> {
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS} FROM notes
       WHERE kind = 'task' AND done_at IS NULL AND deleted_at IS NULL
       ORDER BY due IS NULL, due, id LIMIT ?`,
    )
    .bind(limit)
    .all<Note>();
  return results;
}

export async function completeTask(db: D1Database, id: number): Promise<Note | null> {
  return db
    .prepare(
      `UPDATE notes SET done_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND kind = 'task' AND done_at IS NULL AND deleted_at IS NULL
       RETURNING ${COLUMNS}`,
    )
    .bind(id)
    .first<Note>();
}

export async function deleteNote(db: D1Database, id: number): Promise<boolean> {
  const row = await db
    .prepare(
      `UPDATE notes SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND deleted_at IS NULL RETURNING id`,
    )
    .bind(id)
    .first();
  return Boolean(row);
}

/** Notes created since an ISO timestamp, oldest first: the weekly review's input. */
export async function notesSince(db: D1Database, sinceIso: string, limit = 80): Promise<Note[]> {
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS} FROM notes WHERE created_at >= ? AND deleted_at IS NULL
       ORDER BY id LIMIT ?`,
    )
    .bind(sinceIso, limit)
    .all<Note>();
  return results;
}

/** One line per note, for replies and for model context. */
export function noteLine(n: Note, maxChars = 200) {
  const body = n.body.length > maxChars ? `${n.body.slice(0, maxChars)}…` : n.body;
  const due = n.due ? ` (due ${n.due})` : "";
  const done = n.done_at ? " [done]" : "";
  return `#${n.id} ${n.kind}${due}${done}: ${body.replace(/\s+/g, " ")}`;
}
