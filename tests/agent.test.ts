import { describe, expect, it, vi } from "vitest";
import { ask, systemPrompt } from "../worker/agent";
import { openTasks, saveNote } from "../worker/brain";
import { setSetting } from "../worker/costs";
import type { Business } from "../worker/business";
import { decideAction } from "../worker/inbox";
import { deps, fakeLlm, later, makeEnv, text, tool } from "./helpers";

const run = async (env: ReturnType<typeof makeEnv>) =>
  (await env.DB.prepare(
    "INSERT INTO runs (trigger, route, question) VALUES ('web', 'cheap', 'q') RETURNING id",
  ).first<{ id: number }>())!.id;

const ledger = (env: ReturnType<typeof makeEnv>) =>
  env.DB.prepare("SELECT model, tier, cost_micros FROM llm_calls ORDER BY id").all<{
    model: string;
    tier: string;
    cost_micros: number;
  }>();

describe("ask: the model rungs", () => {
  it("answers on the cheap rung in one call, with retrieved notes in the prompt", async () => {
    const env = makeEnv();
    await saveNote(env.DB, { kind: "note", body: "Wifi password is hunter2", source: "web" });
    const llm = fakeLlm(text("It's hunter2."));
    const r = await ask(deps(env, llm), {
      question: "what is the wifi password?",
      tier: "cheap",
      runId: await run(env),
      deadline: later(),
    });
    expect(r).toMatchObject({
      answer: "It's hunter2.",
      status: "ok",
      tier: "cheap",
      steps: 1,
      costMicros: 150,
    });
    const [call] = llm.calls;
    expect(call.model).toBe("claude-haiku-5-5");
    expect(call.output_config).toEqual({ effort: "low" });
    expect(JSON.stringify(call.messages)).toContain("Wifi password is hunter2");
    // Haiku has no server-side fallback; the system prompt carries nothing that changes per request.
    expect(call.fallbacks).toBeUndefined();
    expect(call.system).toBe(systemPrompt("Frugal Brain"));
    expect((await ledger(env)).results).toEqual([
      { model: "claude-haiku-5-5", tier: "cheap", cost_micros: 150 },
    ]);
  });

  it("runs tools and sends the results back", async () => {
    const env = makeEnv();
    const llm = fakeLlm(
      tool("add_task", { title: "book flights", due: "2026-12-10" }),
      text("Added."),
    );
    const r = await ask(deps(env, llm), {
      question: "add book flights for the 10th",
      tier: "cheap",
      runId: await run(env),
      deadline: later(),
    });
    expect(r.answer).toBe("Added.");
    expect((await openTasks(env.DB)).map((t) => [t.body, t.due, t.source])).toEqual([
      ["book flights", "2026-12-10", "agent"],
    ]);
    const second = JSON.stringify(llm.calls[1].messages);
    expect(second).toContain('"type":"tool_result"');
    expect(second).toContain("Added task #1");
  });

  it("escalates a rung when the cheap model asks, telling it what is done", async () => {
    const env = makeEnv();
    const llm = fakeLlm(
      tool("save_note", { kind: "idea", body: "app for plant care", tags: [] }),
      tool("escalate", { reason: "needs a real plan" }),
      text("Here's the plan."),
    );
    const r = await ask(deps(env, llm), {
      question: "plan my plant app",
      tier: "cheap",
      runId: await run(env),
      deadline: later(),
    });
    expect(r).toMatchObject({ answer: "Here's the plan.", tier: "smart", steps: 3 });
    const smart = llm.calls[2];
    expect(smart.model).toBe("claude-sonnet-5-5");
    expect(smart.fallbacks).toBe("default");
    expect(smart.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(JSON.stringify(smart.messages)).toContain(
      "because: needs a real plan. Already done: saved idea #1",
    );
    expect((await ledger(env)).results.map((c) => c.tier)).toEqual(["cheap", "cheap", "smart"]);
  });

  it("keeps the strongest model for when it's asked for", async () => {
    const env = makeEnv();
    const llm = fakeLlm(tool("escalate", { reason: "hard" }), text("Done my best."));
    const r = await ask(deps(env, llm), {
      question: "q",
      tier: "smart",
      runId: await run(env),
      deadline: later(),
    });
    expect(r.tier).toBe("smart");
    expect(llm.calls.map((c) => c.model)).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5"]);
    expect(JSON.stringify(llm.calls[1].messages)).toContain(
      "Escalation unavailable (the strongest model is reserved)",
    );
  });

  it("drops to a cheaper rung the budget can pay for", async () => {
    // Opus' worst case (8000 output tokens at $20/MTok) is over 16 cents; Haiku's is about a tenth of a cent.
    const env = makeEnv({ DAILY_BUDGET_CENTS: "1" });
    const llm = fakeLlm(text("cheap answer"));
    const r = await ask(deps(env, llm), {
      question: "q",
      tier: "heavy",
      runId: await run(env),
      deadline: later(),
    });
    expect(r).toMatchObject({ tier: "cheap", status: "ok" });
  });

  it("counts the business tool list in the worst case before calling", async () => {
    // 3 cents covers one Sonnet call with the built-in tools, not with 30 large business tools.
    const env = makeEnv({ DAILY_BUDGET_CENTS: "3", MODEL_CHEAP: "claude-sonnet-5-5" });
    const big = Array.from({ length: 30 }, (_, i) => ({
      name: `biz_tool_${i}`,
      description: "x".repeat(1000),
      input_schema: { type: "object" as const },
    }));
    const business = { llmTools: () => big } as unknown as Business;
    const input = { question: "q", tier: "cheap" as const, deadline: later() };

    const plain = fakeLlm(text("fits"));
    expect(await ask(deps(env, plain), { ...input, runId: await run(env) })).toMatchObject({
      status: "ok",
    });
    const withBiz = fakeLlm(text("never"));
    const r = await ask({ ...deps(env, withBiz), business }, { ...input, runId: await run(env) });
    expect(r.status).toBe("budget");
    expect(withBiz.calls).toHaveLength(0);
  });

  it("answers from keyword search, for free, when the budget is gone or AI is paused", async () => {
    const env = makeEnv({ DAILY_BUDGET_CENTS: "0" });
    await saveNote(env.DB, { kind: "note", body: "passport is in the top drawer", source: "web" });
    const llm = fakeLlm(text("never"));
    const r = await ask(deps(env, llm), {
      question: "where is my passport?",
      tier: "cheap",
      runId: await run(env),
      deadline: later(),
    });
    expect(r.status).toBe("budget");
    expect(r.answer).toContain("top drawer");
    expect(llm.calls).toHaveLength(0);

    const env2 = makeEnv();
    await setSetting(env2.DB, "ai_enabled", "0");
    expect(
      (
        await ask(deps(env2, llm), {
          question: "q",
          tier: "cheap",
          runId: await run(env2),
          deadline: later(),
        })
      ).status,
    ).toBe("paused");
    expect(llm.calls).toHaveLength(0);
  });

  it("stops at the step limit", async () => {
    const env = makeEnv();
    const llm = fakeLlm(tool("list_tasks", {}));
    const r = await ask(deps(env, llm), {
      question: "q",
      tier: "cheap",
      runId: await run(env),
      deadline: later(),
    });
    expect(r.status).toBe("steps");
    expect(llm.calls).toHaveLength(4);
  });

  it("stops before the deadline and on refusals", async () => {
    const env = makeEnv();
    const llm = fakeLlm(text("x"));
    const late = await ask(deps(env, llm), {
      question: "q",
      tier: "cheap",
      runId: await run(env),
      deadline: Date.now() + 1000,
    });
    expect(late.status).toBe("deadline");
    expect(llm.calls).toHaveLength(0);

    const refusing = fakeLlm(() => ({ stop_reason: "refusal", content: [] }));
    const r = await ask(deps(env, refusing), {
      question: "q",
      tier: "cheap",
      runId: await run(env),
      deadline: later(),
    });
    expect(r.status).toBe("refused");
  });

  it("never runs a tool call cut off by max_tokens", async () => {
    const env = makeEnv();
    const llm = fakeLlm(() => ({
      stop_reason: "max_tokens",
      content: [{ type: "tool_use", id: "t1", name: "add_task", input: { title: "half" } }],
    }));
    await ask(deps(env, llm), {
      question: "q",
      tier: "cheap",
      runId: await run(env),
      deadline: later(),
    });
    expect(await openTasks(env.DB)).toEqual([]);
  });

  it("says the AI is not set up when there is no key", async () => {
    const env = makeEnv();
    const llm = { ...fakeLlm(text("x")), unavailable: "ANTHROPIC_API_KEY is not set" };
    const r = await ask(deps(env, llm), {
      question: "q",
      tier: "cheap",
      runId: await run(env),
      deadline: later(),
    });
    expect(r.answer).toContain("ANTHROPIC_API_KEY");
  });
});

describe("external actions wait for the owner", () => {
  it("drafts an email, sends it once on yes", async () => {
    const send = vi.fn(async () => ({ messageId: "x" }));
    const env = makeEnv({
      EMAIL: { send } as unknown as SendEmail,
      EMAIL_FROM: "brain@example.com",
    });
    const llm = fakeLlm(
      tool("draft_email", { to: "sam@example.com", subject: "Hi", body: "Lunch?" }),
      text("Draft #1 ready."),
    );
    await ask(deps(env, llm), {
      question: "email sam about lunch",
      tier: "cheap",
      runId: await run(env),
      deadline: later(),
    });
    expect(send).not.toHaveBeenCalled();

    const d = deps(env, llm);
    expect(await decideAction(d, 1, true)).toBe("Sent draft #1 to sam@example.com.");
    expect(await decideAction(d, 1, true)).toBe("No pending draft #1.");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toEqual([
      {
        from: { email: "brain@example.com", name: "Frugal Brain" },
        to: "sam@example.com",
        subject: "Hi",
        text: "Lunch?",
      },
    ]);
  });

  it("lets a send that never finished be retried, but not one in flight", async () => {
    const env = makeEnv({ EMAIL_FROM: "brain@example.com" });
    const send = vi.fn(async () => ({ messageId: "m" }));
    env.EMAIL = { send } as unknown as SendEmail;
    await env.DB.prepare(
      `INSERT INTO actions (kind, payload, status, decided_at) VALUES ('email', ?, 'sending', ?)`,
    )
      .bind(
        JSON.stringify({ to: "sam@example.com", subject: "Hi", body: "Lunch?" }),
        new Date().toISOString(),
      )
      .run();
    const d = deps(env, fakeLlm(text("x")));
    expect(await decideAction(d, 1, true)).toBe("No pending draft #1.");
    const later10 = deps(env, fakeLlm(text("x")), new Date(Date.now() + 10 * 60_000));
    expect(await decideAction(later10, 1, true)).toBe("Sent draft #1 to sam@example.com.");
    expect(send).toHaveBeenCalledTimes(1);
  });
});
