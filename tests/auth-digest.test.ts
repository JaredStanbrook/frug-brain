import { describe, expect, it } from "vitest";
import { checkPassword, issueSession, lockedOut, validSession } from "../worker/auth";
import { saveNote } from "../worker/brain";
import { setSetting } from "../worker/costs";
import { dailyDigest, weeklyReview } from "../worker/digest";
import { addDays, localDate } from "../worker/time";
import { deps, fakeLlm, later, makeEnv, text } from "./helpers";

describe("owner session", () => {
  it("accepts its own cookie until it expires, and nothing else", async () => {
    const env = makeEnv();
    const now = Date.now();
    const cookie = await issueSession(env, now);
    expect(await validSession(env, cookie, now)).toBe(true);
    expect(await validSession(env, cookie, now + 31 * 86_400_000)).toBe(false);
    const [exp, mac] = cookie.split(".");
    expect(await validSession(env, `${Number(exp) + 1}.${mac}`, now)).toBe(false);
    expect(await validSession({ ...env, SESSION_SECRET: "other" }, cookie, now)).toBe(false);
    expect(await validSession(env, undefined, now)).toBe(false);
  });

  it("locks out an address after five wrong passwords, not everyone", async () => {
    const env = makeEnv();
    expect(await checkPassword(env.DB, env, "correct horse", "1.1.1.1")).toBe(true);
    for (let i = 0; i < 5; i++)
      expect(await checkPassword(env.DB, env, "guess", "6.6.6.6")).toBe(false);
    expect(await lockedOut(env.DB, "6.6.6.6")).toBe(true);
    expect(await lockedOut(env.DB, "1.1.1.1")).toBe(false);
    expect(await lockedOut(env.DB, "6.6.6.6", Date.now() + 16 * 60_000)).toBe(false);
    expect(await checkPassword(env.DB, { ...env, OWNER_PASSWORD: undefined }, "", "1.1.1.1")).toBe(
      false,
    );
  });
});

describe("cron", () => {
  it("sends no digest on an empty day, and lists what's due otherwise", async () => {
    const env = makeEnv();
    const d = deps(env, fakeLlm(text("x")));
    expect(await dailyDigest(d)).toBeNull();
    const today = localDate("UTC");
    await saveNote(env.DB, {
      kind: "task",
      body: "late thing",
      due: addDays(today, -2),
      source: "web",
    });
    await saveNote(env.DB, { kind: "task", body: "today thing", due: today, source: "web" });
    const digest = (await dailyDigest(d))!;
    expect(digest).toContain("Overdue (1):\n#1 task");
    expect(digest).toContain("Today (1):\n#2 task");
    expect(digest).toContain("AI spend yesterday $0");
  });

  it("writes the weekly review on the configured rung from this week's notes", async () => {
    const env = makeEnv({ WEEKLY_REVIEW: "cheap" });
    await saveNote(env.DB, { kind: "journal", body: "ran 5k on tuesday", source: "web" });
    const llm = fakeLlm(text("Good week."));
    expect(await weeklyReview(deps(env, llm), later())).toBe("Good week.");
    expect(llm.calls[0].model).toBe("claude-haiku-5-5");
    expect(JSON.stringify(llm.calls[0].messages)).toContain("ran 5k on tuesday");
    expect(await weeklyReview(deps(makeEnv({ WEEKLY_REVIEW: "off" }), llm), later())).toBeNull();
  });

  it("reviews the whole of a busy week", async () => {
    const env = makeEnv();
    for (let i = 0; i < 175; i++) {
      await saveNote(env.DB, { kind: "note", body: `thought ${i}`, source: "web" });
    }
    const llm = fakeLlm(text("Busy week."));
    await weeklyReview(deps(env, llm), later());
    const prompt = JSON.stringify(llm.calls[0].messages);
    expect(prompt).toContain("thought 174");
    expect(prompt).not.toContain("not shown");
  });

  it("records a review that no model wrote as free", async () => {
    const env = makeEnv();
    await saveNote(env.DB, { kind: "note", body: "x", source: "web" });
    await setSetting(env.DB, "ai_enabled", "0");
    expect(await weeklyReview(deps(env, fakeLlm(text("never"))), later())).toBeNull();
    const row = await env.DB.prepare("SELECT route, status FROM runs").first();
    expect(row).toEqual({ route: "rule:fallback", status: "paused" });
  });
});
