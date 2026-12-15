import { describe, expect, it } from "vitest";
import { handleInbound } from "../worker/inbox";
import { deps, fakeLlm, later, makeEnv, text } from "./helpers";

const runs = (env: ReturnType<typeof makeEnv>) =>
  env.DB.prepare("SELECT route, status, cost_micros FROM runs ORDER BY id").all<{
    route: string;
    status: string;
    cost_micros: number;
  }>();

describe("handleInbound", () => {
  it("captures for free and records the route", async () => {
    const env = makeEnv();
    const llm = fakeLlm(text("never"));
    const h = await handleInbound(
      deps(env, llm),
      { channel: "web", peer: "owner", text: "todo: call mum today" },
      later(),
    );
    expect(h?.reply).toMatch(/^Saved task #1, due \d{4}-\d{2}-\d{2}\.$/);
    expect(llm.calls).toHaveLength(0);
    expect((await runs(env)).results).toEqual([
      { route: "rule:capture", status: "ok", cost_micros: 0 },
    ]);
  });

  it("handles a retried webhook once", async () => {
    const env = makeEnv();
    const llm = fakeLlm(text("hi"));
    const msg = {
      channel: "whatsapp" as const,
      peer: "61400111222",
      text: "what's up?",
      externalId: "wamid.1",
    };
    expect(await handleInbound(deps(env, llm), msg, later())).not.toBeNull();
    expect(await handleInbound(deps(env, llm), msg, later())).toBeNull();
    expect(llm.calls).toHaveLength(1);
  });

  it("still replies when handling a message throws", async () => {
    const env = makeEnv();
    const broken = fakeLlm(() => {
      throw new Error("boom");
    });
    const h = await handleInbound(
      deps(env, broken),
      { channel: "web", peer: "owner", text: "why?" },
      later(),
    );
    expect(h).toMatchObject({ route: "rule:error", status: "error" });
    expect(h!.reply).toContain("Something broke");
  });

  it("records the rung and cost of a model answer", async () => {
    const env = makeEnv();
    const h = await handleInbound(
      deps(env, fakeLlm(text("42"))),
      { channel: "web", peer: "owner", text: "why?" },
      later(),
    );
    expect(h).toMatchObject({ reply: "42", route: "cheap", costMicros: 150 });
    expect((await runs(env)).results).toEqual([{ route: "cheap", status: "ok", cost_micros: 150 }]);
  });

  it("stores an over-long message instead of cutting it for the model", async () => {
    const env = makeEnv({ MAX_INPUT_CHARS: "20" });
    const llm = fakeLlm(text("never"));
    const h = await handleInbound(
      deps(env, llm),
      { channel: "web", peer: "owner", text: `what ${"x".repeat(30)}?` },
      later(),
    );
    expect(h?.reply).toContain("over the 20 limit");
    expect(llm.calls).toHaveLength(0);
  });

  it("caps model answers per hour", async () => {
    const env = makeEnv({ MAX_RUNS_PER_HOUR: "1" });
    const llm = fakeLlm(text("ok"));
    const d = deps(env, llm);
    await handleInbound(d, { channel: "web", peer: "owner", text: "one?" }, later());
    const h = await handleInbound(d, { channel: "web", peer: "owner", text: "two?" }, later());
    expect(h?.status).toBe("rate");
    expect(llm.calls).toHaveLength(1);
  });

  it("pauses and resumes the AI by message", async () => {
    const env = makeEnv();
    const llm = fakeLlm(text("ok"));
    const d = deps(env, llm);
    await handleInbound(d, { channel: "web", peer: "owner", text: "pause" }, later());
    expect(
      (await handleInbound(d, { channel: "web", peer: "owner", text: "why?" }, later()))?.status,
    ).toBe("paused");
    await handleInbound(d, { channel: "web", peer: "owner", text: "resume" }, later());
    expect(
      (await handleInbound(d, { channel: "web", peer: "owner", text: "why?" }, later()))?.status,
    ).toBe("ok");
    const budget = await handleInbound(
      d,
      { channel: "web", peer: "owner", text: "budget" },
      later(),
    );
    expect(budget?.reply).toContain("AI is on.");
    expect(budget?.reply).toMatch(/\d of \d messages in the last 30 days were handled free/);
  });
});
