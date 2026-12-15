import { describe, expect, it } from "vitest";
import { route, splitDue } from "../worker/rules";
import { parseDue } from "../worker/time";

const today = "2026-12-04"; // a Friday

describe("route: the free rung", () => {
  it("captures tasks with due dates", () => {
    expect(route("todo: call mum tomorrow", today)).toEqual({
      kind: "capture",
      note: { kind: "task", body: "call mum", due: "2026-12-05" },
    });
    expect(route("remind me to renew passport by mon", today)).toEqual({
      kind: "capture",
      note: { kind: "task", body: "renew passport", due: "2026-12-07" },
    });
    expect(route("t: buy milk", today)).toMatchObject({ note: { kind: "task", due: null } });
  });

  it("keeps plain thoughts and links as notes, for free", () => {
    expect(route("The cafe on 5th has great wifi #work", today)).toMatchObject({
      kind: "capture",
      note: { kind: "note" },
    });
    expect(route("https://example.com/article", today)).toMatchObject({ note: { kind: "link" } });
    expect(route("j: slept badly", today)).toMatchObject({
      note: { kind: "journal", body: "slept badly" },
    });
  });

  it("answers commands without a model", () => {
    expect(route("tasks", today)).toEqual({ kind: "tasks" });
    expect(route("done #12", today)).toEqual({ kind: "done", id: 12 });
    expect(route("yes 3", today)).toEqual({ kind: "approve", id: 3 });
    expect(route("no 3", today)).toEqual({ kind: "cancel", id: 3 });
    expect(route("find dentist", today)).toEqual({ kind: "search", query: "dentist" });
    expect(route("Budget", today)).toEqual({ kind: "budget" });
    expect(route("pause", today)).toEqual({ kind: "pause" });
  });

  it("sends questions to the cheap rung, and prefixes higher", () => {
    expect(route("what's due this week?", today)).toEqual({
      kind: "ask",
      tier: "cheap",
      question: "what's due this week?",
    });
    expect(route("summarise my notes on the garden", today)).toMatchObject({ tier: "cheap" });
    expect(route("think: plan my quarter", today)).toEqual({
      kind: "ask",
      tier: "smart",
      question: "plan my quarter",
    });
    expect(route("opus: hard one", today)).toMatchObject({ tier: "heavy" });
  });

  it("does not mistake a reminder question for a task", () => {
    expect(route("remind me what the wifi password is", today)).toMatchObject({ kind: "ask" });
  });
});

describe("dates", () => {
  it("parses due phrases relative to today", () => {
    expect(parseDue("today", today)).toBe(today);
    expect(parseDue("in 3 days", today)).toBe("2026-12-07");
    expect(parseDue("fri", today)).toBe("2026-12-11"); // the next Friday, not today
    expect(parseDue("Thursday", today)).toBe("2026-12-10");
    expect(parseDue("2026-12-24", today)).toBe("2026-12-24");
    expect(parseDue("someday", today)).toBeNull();
    // JS parses these, but they aren't days: they'd sort as overdue without ever being "today".
    expect(parseDue("2026-02-30", today)).toBeNull();
    expect(parseDue("2026-13-01", today)).toBeNull();
    expect(splitDue("pay rent 2026-02-30", today).due).toBeNull();
  });

  it("only takes a due date from the end of the task", () => {
    expect(splitDue("water plants on sat", today)).toEqual({
      body: "water plants",
      due: "2026-12-05",
    });
    expect(splitDue("plan friday dinner", today)).toEqual({
      body: "plan friday dinner",
      due: null,
    });
  });
});
