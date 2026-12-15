import { describe, expect, it } from "vitest";
import {
  completeTask,
  deleteNote,
  ftsQuery,
  hashtags,
  listNotes,
  saveNote,
  searchNotes,
} from "../worker/brain";
import { createD1 } from "./helpers";

describe("the knowledge layer", () => {
  it("tags from hashtags and finds notes by keyword", async () => {
    const db = createD1();
    const id = await saveNote(db, {
      kind: "note",
      body: "Dentist is Dr Chen on Hay St #health",
      source: "web",
    });
    await saveNote(db, { kind: "note", body: "Garden needs mulch", source: "web" });
    const [n] = await listNotes(db, { tag: "health" });
    expect(n.id).toBe(id);
    expect(n.tags).toBe("health");
    const hits = await searchNotes(db, "who is my dentist?");
    expect(hits.map((h) => h.id)).toEqual([id]);
  });

  it("leaves soft-deleted notes out of search", async () => {
    const db = createD1();
    const id = await saveNote(db, { kind: "note", body: "secret recipe", source: "web" });
    expect(await deleteNote(db, id)).toBe(true);
    expect(await searchNotes(db, "recipe")).toEqual([]);
    expect(await deleteNote(db, id)).toBe(false);
  });

  it("completes a task once, and only tasks", async () => {
    const db = createD1();
    const task = await saveNote(db, { kind: "task", body: "call mum", source: "web" });
    const note = await saveNote(db, { kind: "note", body: "not a task", source: "web" });
    expect((await completeTask(db, task))?.id).toBe(task);
    expect(await completeTask(db, task)).toBeNull();
    expect(await completeTask(db, note)).toBeNull();
  });

  it("builds FTS queries that punctuation can't break", async () => {
    expect(ftsQuery('what about "OR" NEAR(x) * ?')).toBe('"near"*');
    expect(ftsQuery("the and of")).toBeNull();
    expect(hashtags("#Work #work/plan x#y")).toEqual(["work", "work/plan", "y"]);
    const db = createD1();
    await saveNote(db, { kind: "note", body: 'quote " in body', source: "web" });
    await expect(searchNotes(db, 'quote " AND (')).resolves.toHaveLength(1);
  });

  it("finds two-letter words and short numbers, whole", async () => {
    expect(ftsQuery("find tv")).toBe('"tv"');
    expect(ftsQuery("is it in my notes?")).toBeNull();
    const db = createD1();
    await saveNote(db, { kind: "note", body: "room 42 at the hotel", source: "web" });
    await saveNote(db, { kind: "note", body: "new TV for the lounge", source: "web" });
    await saveNote(db, { kind: "note", body: "room 420 is the other one", source: "web" });
    expect((await searchNotes(db, "42")).map((n) => n.id)).toEqual([1]);
    expect((await searchNotes(db, "tv")).map((n) => n.id)).toEqual([2]);
  });
});
