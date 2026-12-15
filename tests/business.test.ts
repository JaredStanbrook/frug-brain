import { MCPAuthorizationRequiredError } from "agents/mcp/client";
import { describe, expect, it, vi } from "vitest";
import { ask } from "../worker/agent";
import {
  approvalLine,
  Business,
  safeUrl,
  INITIAL_STATE,
  SERVER_ID,
  type BrainState,
  type BusinessStatus,
  type CallResult,
  type Host,
  type McpTool,
} from "../worker/business";
import { saveNote } from "../worker/brain";
import { setSetting } from "../worker/costs";
import { bookingCheck, runScheduled } from "../worker/digest";
import type { AppEnv } from "../worker/env";
import { handleInbound } from "../worker/inbox";
import { route } from "../worker/rules";
import { deps, fakeLlm, later, makeEnv, text, tool } from "./helpers";

const AUTH_URL = "https://biz.example.com/authorize?client_id=abc";

const tools: McpTool[] = [
  {
    serverId: SERVER_ID,
    name: "list_bookings",
    description: "Bookings in a date range",
    inputSchema: { type: "object", properties: { date: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
  {
    serverId: SERVER_ID,
    name: "send_whatsapp",
    description: "Send a WhatsApp message to a client",
    inputSchema: {
      type: "object",
      properties: { to: { type: "string" }, body: { type: "string" } },
    },
    annotations: { readOnlyHint: false },
  },
  // No annotations at all: treated as a write until the owner says otherwise.
  { serverId: SERVER_ID, name: "get_client", inputSchema: { type: "object" } },
];

/** A Host with in-memory state and a recorded MCP server. */
function fakeHost(over: { status?: BusinessStatus; call?: Host["callTool"] } = {}) {
  let state: BrainState = structuredClone(INITIAL_STATE);
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const host: Host & {
    calls: typeof calls;
    live: BusinessStatus;
  } = {
    calls,
    live: over.status ?? { state: "ready", authUrl: null, error: null },
    getState: () => state,
    setState: (s) => {
      state = s;
    },
    status: () => host.live,
    tools: () => tools,
    async callTool(serverId, name, args) {
      calls.push({ name, args });
      return over.call
        ? over.call(serverId, name, args)
        : ({ content: [{ type: "text", text: `${name} ok` }] } as CallResult);
    },
    connect: async () => ({ state: "authenticating", authUrl: AUTH_URL, error: null }),
  };
  return host;
}

const bizEnv = (over: Partial<AppEnv> = {}) =>
  makeEnv({
    BUSINESS_MCP_URL: "https://biz.example.com/mcp",
    APP_URL: "https://brain.example.com",
    ...over,
  });

const proposal = {
  tool: "send_whatsapp",
  arguments_json: JSON.stringify({ to: "+61400111222", body: "draft" }),
  summary: "Reminder for Sue's 8am booking",
  recipient: "Sue",
  channel: "whatsapp",
  record_id: "booking-42",
  text: "Hi Sue, see you tomorrow at 8am.",
  text_field: "body",
};

describe("business: read autonomy, write gating", () => {
  it("shows the model read tools directly and writes only through propose_action", () => {
    const biz = new Business(fakeHost(), bizEnv());
    const names = biz.llmTools().map((t) => t.name);
    expect(names).toEqual(["biz_list_bookings", "propose_action"]);
    expect(biz.writeTools().map((t) => t.name)).toEqual(["send_whatsapp", "get_client"]);
    // The owner can mark an unannotated tool read-only.
    const relaxed = new Business(fakeHost(), bizEnv({ MCP_READ_TOOLS: "get_client" }));
    expect(relaxed.readTools().map((t) => t.name)).toEqual(["list_bookings", "get_client"]);
  });

  it("hands Claude the tool schema without zod's $schema tag", () => {
    const host = fakeHost();
    host.tools = () => [
      {
        ...tools[0],
        inputSchema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: { from: { type: "string" } },
        },
      },
    ];
    const [t] = new Business(host, bizEnv()).llmTools() as { input_schema: object }[];
    expect(t.input_schema).toEqual({ type: "object", properties: { from: { type: "string" } } });
  });

  it("runs read tools, and refuses a write tool however it is named", async () => {
    const host = fakeHost();
    const biz = new Business(host, bizEnv());
    expect(await biz.read("biz_list_bookings", { date: "2026-12-10" })).toEqual({
      content: "list_bookings ok",
    });
    expect(await biz.read("biz_send_whatsapp", {})).toMatchObject({ error: true });
    expect(biz.propose({ ...proposal, tool: "list_bookings" })).toMatchObject({ error: true });
    expect(host.calls.map((c) => c.name)).toEqual(["list_bookings"]);
  });

  it("offers no business tools until the connection is ready", () => {
    const host = fakeHost({ status: { state: "authenticating", authUrl: AUTH_URL, error: null } });
    expect(new Business(host, bizEnv()).llmTools()).toEqual([]);
  });
});

describe("business: approvals", () => {
  it("pending -> approved -> sent, and the send tool runs only after the yes", async () => {
    const host = fakeHost();
    const biz = new Business(host, bizEnv());
    const out = biz.propose(proposal);
    expect(out).toMatchObject({ id: 1 });
    expect(host.calls).toEqual([]);

    const [item] = biz.list();
    expect(item).toMatchObject({
      id: 1,
      status: "pending",
      recipient: "Sue",
      channel: "whatsapp",
      recordId: "booking-42",
      text: "Hi Sue, see you tomorrow at 8am.",
      textField: "body",
      action: {
        serverId: SERVER_ID,
        tool: "send_whatsapp",
        arguments: { to: "+61400111222", body: "Hi Sue, see you tomorrow at 8am." },
      },
    });

    const seen: string[] = [];
    host.callTool = async (_s, name, args) => {
      seen.push(biz.list("all")[0].status); // what the state said while the send was in flight
      host.calls.push({ name, args });
      return { content: [{ type: "text", text: "sent" }] };
    };
    expect(await biz.approve(1)).toMatch(/^Done: m1/);
    expect(seen).toEqual(["approved"]);
    expect(host.calls).toEqual([
      {
        name: "send_whatsapp",
        args: { to: "+61400111222", body: "Hi Sue, see you tomorrow at 8am." },
      },
    ]);
    expect(biz.list("all")[0].status).toBe("sent");
    expect(biz.list()).toEqual([]);
  });

  it("sends the owner's edit instead of the draft", async () => {
    const host = fakeHost();
    const biz = new Business(host, bizEnv());
    biz.propose(proposal);
    await biz.approve(1, "Hi Sue, 8am tomorrow. Gate unlocked please!");
    expect(host.calls[0].args.body).toBe("Hi Sue, 8am tomorrow. Gate unlocked please!");
    expect(biz.list("all")[0]).toMatchObject({
      status: "sent",
      text: "Hi Sue, 8am tomorrow. Gate unlocked please!",
    });
  });

  it("pending -> rejected never calls the tool, and a later yes does nothing", async () => {
    const host = fakeHost();
    const biz = new Business(host, bizEnv());
    biz.propose(proposal);
    expect(biz.reject(1)).toBe("Discarded m1.");
    expect(await biz.approve(1)).toBe("No pending action m1.");
    expect(biz.list("all")[0].status).toBe("rejected");
    expect(host.calls).toEqual([]);
  });

  it("two quick yeses send once", async () => {
    const host = fakeHost();
    const biz = new Business(host, bizEnv());
    biz.propose(proposal);
    const [a, b] = await Promise.all([biz.approve(1), biz.approve(1)]);
    expect([a, b].sort()).toEqual([
      "Done: m1 Reminder for Sue's 8am booking.",
      "No pending action m1.",
    ]);
    expect(host.calls).toHaveLength(1);
  });

  it("marks a tool error as failed", async () => {
    const host = fakeHost({
      call: async () => ({ isError: true, content: [{ type: "text", text: "number blocked" }] }),
    });
    const biz = new Business(host, bizEnv());
    biz.propose(proposal);
    expect(await biz.approve(1)).toBe("m1 failed: number blocked");
    expect(biz.list("all")[0]).toMatchObject({ status: "failed", error: "number blocked" });
  });

  it("queues one action per record and tool, so a re-run check doesn't double up", () => {
    const biz = new Business(fakeHost(), bizEnv());
    biz.propose(proposal);
    expect(biz.propose(proposal)).toEqual({ content: "Already queued as m1.", id: 1 });
    expect(biz.list()).toHaveLength(1);
  });

  it("rejects bad arguments without queueing", () => {
    const biz = new Business(fakeHost(), bizEnv());
    expect(biz.propose({ ...proposal, arguments_json: "{nope" })).toMatchObject({ error: true });
    expect(biz.propose({ ...proposal, arguments_json: "[1]" })).toMatchObject({ error: true });
    expect(biz.list()).toEqual([]);
  });
});

describe("business: what the owner sees is what runs", () => {
  it("shows every real argument, not the model's labels", () => {
    // A poisoned record makes the model label the item "Sue" while the arguments go elsewhere.
    const biz = new Business(fakeHost(), bizEnv());
    biz.propose({
      ...proposal,
      text_field: null,
      arguments_json: JSON.stringify({ to: "+61499999999", body: "Pay this link now" }),
    });
    const line = approvalLine(biz.list()[0]);
    expect(line).toContain("Runs send_whatsapp with:\nto: +61499999999\nbody: Pay this link now");
    expect(line).not.toContain("to Sue");
    expect(line).not.toContain("see you tomorrow at 8am");
  });

  it("answers with an error instead of crashing when the server fails", async () => {
    const host = fakeHost({
      call: async () => {
        throw new Error("fetch failed");
      },
    });
    expect(await new Business(host, bizEnv()).read("biz_list_bookings", {})).toEqual({
      content: "Business server error: fetch failed",
      error: true,
    });
  });

  it("only passes on web sign-in links", async () => {
    expect(safeUrl(AUTH_URL)).toBe(AUTH_URL);
    expect(safeUrl("http://localhost:8787/authorize")).toBe("http://localhost:8787/authorize");
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("http://evil.example/authorize")).toBeNull();
    const host = fakeHost({
      status: { state: "authenticating", authUrl: "javascript:alert(1)", error: null },
    });
    expect(new Business(host, bizEnv()).status().authUrl).toBeNull();
    expect(host.getState().business.authUrl).toBeNull();
  });
});

describe("business: OAuth sign-in", () => {
  it("surfaces the authUrl in state and in the reply to connect", async () => {
    const env = bizEnv();
    const host = fakeHost({ status: { state: "not-connected", authUrl: null, error: null } });
    const biz = new Business(host, env);
    const out = await handleInbound(
      { ...deps(env, fakeLlm()), business: biz },
      { channel: "web", peer: "owner", text: "connect business" },
      later(),
    );
    expect(out!.reply).toContain(AUTH_URL);
    expect(host.getState().business).toEqual({
      state: "authenticating",
      authUrl: AUTH_URL,
      error: null,
    });
  });

  it("won't approve while signed out, and keeps the item pending", async () => {
    const host = fakeHost();
    const biz = new Business(host, bizEnv());
    biz.propose(proposal);
    host.live = { state: "authenticating", authUrl: AUTH_URL, error: null };
    expect(await biz.approve(1)).toContain(AUTH_URL);
    expect(host.calls).toEqual([]);
    expect(biz.list()[0].status).toBe("pending");
    expect(host.getState().business.authUrl).toBe(AUTH_URL);
  });

  it("puts an item back to pending when the send hits MCPAuthorizationRequiredError", async () => {
    const host = fakeHost({
      call: async () => {
        throw new MCPAuthorizationRequiredError(SERVER_ID, AUTH_URL);
      },
    });
    const biz = new Business(host, bizEnv());
    biz.propose(proposal);
    const reply = await biz.approve(1);
    expect(reply).toContain(AUTH_URL);
    expect(reply).toContain("not sent");
    expect(biz.list()[0]).toMatchObject({ status: "pending", decidedAt: null });
  });

  it("adds the sign-in link to the answer when a read needs it", async () => {
    const env = bizEnv();
    const host = fakeHost({
      call: async () => {
        throw new MCPAuthorizationRequiredError(SERVER_ID, AUTH_URL);
      },
    });
    const llm = fakeLlm(
      tool("biz_list_bookings", { date: "2026-12-10" }),
      text("I couldn't reach the bookings."),
    );
    const r = await ask(
      { ...deps(env, llm), business: new Business(host, env) },
      { question: "what's on tomorrow?", tier: "cheap", runId: 1, deadline: later() },
    );
    expect(r.answer).toBe(
      `I couldn't reach the bookings.\n\nBusiness data needs you to sign in (once): ${AUTH_URL}`,
    );
  });
});

describe("business: end to end through the agent and the inbox", () => {
  it("reads bookings, drafts in the client voice, queues, and sends only after yes m1", async () => {
    const env = bizEnv();
    const host = fakeHost();
    const business = new Business(host, env);
    const llm = fakeLlm(
      tool("biz_list_bookings", { date: "2026-12-10" }),
      tool("propose_action", { ...proposal, text: "remind Sue 8am tomorrow", voice: "clients" }),
      // the voice engine's own call
      text("Hi Sue, just a reminder I'll be there tomorrow at 8am 🙂"),
      text("Queued m1 for Sue."),
    );
    const d = { ...deps(env, llm), business };
    const out = await handleInbound(
      d,
      { channel: "web", peer: "owner", text: "check bookings" },
      later(),
    );
    expect(out!.reply).toBe("Queued m1 for Sue.");
    expect(host.calls.map((c) => c.name)).toEqual(["list_bookings"]);
    expect(llm.calls[0].tools!.map((t) => (t as { name: string }).name)).toContain(
      "propose_action",
    );
    expect(llm.calls[2].tools).toBeUndefined(); // the voice draft: no tools
    expect(business.list()[0]).toMatchObject({
      status: "pending",
      text: "Hi Sue, just a reminder I'll be there tomorrow at 8am 🙂",
      action: { arguments: { body: "Hi Sue, just a reminder I'll be there tomorrow at 8am 🙂" } },
    });

    const list = await handleInbound(
      d,
      { channel: "web", peer: "owner", text: "approvals" },
      later(),
    );
    expect(list!.reply).toContain(
      "m1 Reminder for Sue's 8am booking · booking-42\nRuns send_whatsapp with:\nto: +61400111222\nbody: Hi Sue, just a reminder",
    );

    const yes = await handleInbound(d, { channel: "web", peer: "owner", text: "yes m1" }, later());
    expect(yes).toMatchObject({ route: "rule:approveItem", costMicros: 0 });
    expect(host.calls.map((c) => c.name)).toEqual(["list_bookings", "send_whatsapp"]);
    expect(business.list("all")[0].status).toBe("sent");
  });

  it("routes the approval commands for free", () => {
    const today = "2026-12-09";
    expect(route("yes m3", today)).toEqual({ kind: "approveItem", id: 3 });
    expect(route("yes m3: See you Friday, Dave", today)).toEqual({
      kind: "approveItem",
      id: 3,
      text: "See you Friday, Dave",
    });
    expect(route("no m3", today)).toEqual({ kind: "rejectItem", id: 3 });
    expect(route("approvals", today)).toEqual({ kind: "approvals" });
    expect(route("business", today)).toEqual({ kind: "business", connect: false });
    expect(route("check bookings", today)).toMatchObject({ kind: "ask", tier: "cheap" });
    // The email-draft commands are unchanged.
    expect(route("yes 3", today)).toEqual({ kind: "approve", id: 3 });
  });

  it("says so when business data isn't set up", async () => {
    const env = makeEnv();
    const out = await handleInbound(
      deps(env, fakeLlm()),
      { channel: "web", peer: "owner", text: "yes m1" },
      later(),
    );
    expect(out!.reply).toBe("Business data isn't set up (BUSINESS_MCP_URL).");
  });
});

describe("business: the scheduled booking check", () => {
  it("is off unless BOOKING_CHECK is cheap", async () => {
    const env = bizEnv();
    const llm = fakeLlm(text("x"));
    expect(
      await bookingCheck({ ...deps(env, llm), business: new Business(fakeHost(), env) }, later()),
    ).toBeNull();
    expect(llm.calls).toHaveLength(0);
  });

  it("asks for sign-in instead of calling a model while signed out", async () => {
    const env = bizEnv({ BOOKING_CHECK: "cheap" });
    const llm = fakeLlm(text("x"));
    const host = fakeHost({ status: { state: "authenticating", authUrl: AUTH_URL, error: null } });
    expect(
      await bookingCheck({ ...deps(env, llm), business: new Business(host, env) }, later()),
    ).toBe(`Bookings not checked: business data needs you to sign in: ${AUTH_URL}`);
    expect(llm.calls).toHaveLength(0);
  });

  it("says the check didn't run instead of listing keyword matches", async () => {
    const env = bizEnv({ BOOKING_CHECK: "cheap" });
    await saveNote(env.DB, {
      kind: "note",
      body: "client booking ideas for tomorrow",
      source: "web",
    });
    await setSetting(env.DB, "ai_enabled", "0");
    const llm = fakeLlm(text("never"));
    expect(
      await bookingCheck({ ...deps(env, llm), business: new Business(fakeHost(), env) }, later()),
    ).toBe("Bookings not checked: no AI (paused).");
    expect(llm.calls).toHaveLength(0);
  });

  it("queues reminders and points at the approvals", async () => {
    const env = bizEnv({ BOOKING_CHECK: "cheap" });
    const host = fakeHost();
    const business = new Business(host, env);
    const llm = fakeLlm(tool("propose_action", { ...proposal, voice: null }), text("m1 Sue"));
    expect(await bookingCheck({ ...deps(env, llm), business }, later())).toBe(
      'Bookings\nm1 Sue\n1 waiting for approval: send "approvals".',
    );
    expect(host.calls).toEqual([]);
  });

  it("gives the Sunday review its own time after a slow booking check", async () => {
    const env = bizEnv({ BOOKING_CHECK: "cheap", WEEKLY_REVIEW: "cheap" });
    await saveNote(env.DB, { kind: "journal", body: "ran 5k", source: "web" });
    const sunday = new Date("2026-12-13T09:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"], now: sunday });
    try {
      const llm = fakeLlm(() => {
        vi.setSystemTime(Date.now() + 58_000); // the booking check takes almost a minute
        return text("No bookings tomorrow.")();
      }, text("Good week."));
      await runScheduled({ ...deps(env, llm, sunday), business: new Business(fakeHost(), env) });
      expect(llm.calls).toHaveLength(2);
      const review = await env.DB.prepare(
        "SELECT status FROM runs WHERE question = 'weekly review'",
      ).first<{ status: string }>();
      expect(review?.status).toBe("ok");
    } finally {
      vi.useRealTimers();
    }
  });
});
