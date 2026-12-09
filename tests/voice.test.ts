import { describe, expect, it } from "vitest";
import { ask } from "../worker/agent";
import { saveNote } from "../worker/brain";
import { handleInbound } from "../worker/inbox";
import { route } from "../worker/rules";
import {
  examplesFor,
  parseExamples,
  pickExamples,
  resolveVoice,
  VOICE_NAMES,
  VOICE_SYSTEM,
  voicePrompt,
} from "../worker/voice";
import { deps, fakeLlm, later, makeEnv, text } from "./helpers";

const today = "2026-12-04";

const sample = `<!-- a comment -->
---
id: a
scenario: reschedule
tags: rain, move
---
<input>
Move Bob, rain.
</input>
<output>
Hi Bob, rain again.
</output>
---
id: b
scenario: booking-reminder
tags: reminder, tomorrow
---
<input>Remind Sue.</input>
<output>Hi Sue.</output>
`;

describe("voice: parsing", () => {
  it("reads headers, tags and input/output pairs", () => {
    const [a, b] = parseExamples(sample);
    expect(a).toMatchObject({
      id: "a",
      scenario: "reschedule",
      tags: ["rain", "move"],
      input: "Move Bob, rain.",
      output: "Hi Bob, rain again.",
    });
    expect(b).toMatchObject({ id: "b", input: "Remind Sue.", output: "Hi Sue." });
  });

  it("fails loudly on a broken example instead of dropping it", () => {
    expect(() =>
      parseExamples("---\nscenario: x\n---\n<input>a</input><output>b</output>"),
    ).toThrow(/missing id/);
    expect(() => parseExamples("---\nid: x\n---\n<input>a</input>")).toThrow(/<output>/);
    expect(() => parseExamples(sample + sample.split("\n").slice(1).join("\n"))).toThrow(
      /duplicate id a/,
    );
  });

  it.each(VOICE_NAMES)("every shipped channel parses with 3-5 examples: %s", (name) => {
    const list = examplesFor(name);
    expect(list.length).toBeGreaterThanOrEqual(3);
    expect(list.length).toBeLessThanOrEqual(5);
  });

  it("resolves short channel names", () => {
    expect(VOICE_NAMES).toEqual(["quotes-formal", "whatsapp-clients", "whatsapp-friends"]);
    expect(resolveVoice("quotes")).toBe("quotes-formal");
    expect(resolveVoice("clients")).toBe("whatsapp-clients");
    expect(resolveVoice("Friends")).toBe("whatsapp-friends");
    expect(resolveVoice("whatsapp")).toBeNull(); // ambiguous
    expect(resolveVoice("email")).toBeNull();
  });
});

describe("voice: picking examples", () => {
  const ids = (channel: string, task: string) =>
    pickExamples(examplesFor(channel), task).map((e) => e.id);

  it("puts the matching scenario first, per channel", () => {
    expect(ids("whatsapp-clients", "Reschedule Amy, rain on Wednesday")[0]).toBe(
      "wc-reschedule-01",
    );
    expect(ids("whatsapp-clients", "running late to Bec's, 20 min")[0]).toBe("wc-running-late-01");
    expect(ids("quotes-formal", "Revised quote for Joe, drop the lighting")[0]).toBe(
      "qf-revised-01",
    );
    expect(ids("quotes-formal", "urgent storm call-out quote for 3 Kent Rd")[0]).toBe(
      "qf-urgent-01",
    );
    expect(ids("whatsapp-friends", "cancel squash tonight, sick")[0]).toBe("wf-cancel-01");
  });

  it("lets a #tag steer the pick", () => {
    expect(ids("whatsapp-clients", "Sam, Friday instead #reschedule")[0]).toBe("wc-reschedule-01");
    expect(ids("whatsapp-friends", "message for Jen #family")[0]).toBe("wf-family-01");
  });

  it("returns 3 distinct scenarios when it can", () => {
    for (const name of VOICE_NAMES) {
      const picked = pickExamples(examplesFor(name), "anything at all");
      expect(picked).toHaveLength(3);
      expect(new Set(picked.map((e) => e.scenario)).size).toBe(3);
    }
  });

  it("never sends three copies of one scenario", () => {
    const many = Array.from(
      { length: 4 },
      (_, i) =>
        `---\nid: r${i}\nscenario: reschedule\ntags: rain\n---\n<input>rain move ${i}</input><output>o</output>`,
    ).join("\n");
    const other = `---\nid: x\nscenario: reminder\ntags: tomorrow\n---\n<input>remind</input><output>o</output>`;
    const picked = pickExamples(parseExamples(many + "\n" + other), "rain move");
    expect(picked.map((e) => e.id)).toEqual(["r0", "x", "r1"]);
  });

  it("is well under a millisecond per pick", () => {
    const list = examplesFor("whatsapp-clients");
    const start = performance.now();
    for (let i = 0; i < 1000; i++) pickExamples(list, `move Dave to Monday, rain ${i}`);
    expect((performance.now() - start) / 1000).toBeLessThan(0.5);
  });
});

describe("voice: the prompt", () => {
  it("keeps the system prompt identical for every channel and task", () => {
    expect(VOICE_SYSTEM).toContain("<identity>");
    expect(VOICE_SYSTEM).toContain("<shared_constraints>");
    expect(VOICE_SYSTEM).toContain("Australian spelling");
    expect(VOICE_SYSTEM).toContain("Output only the ready-to-send message");
    expect(VOICE_SYSTEM).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it.each(VOICE_NAMES)("builds the XML user turn for %s, with only its own rules", (name) => {
    const p = voicePrompt(name, "move Dave to Monday", "Today is 2026-12-04.\n#7 Dave: 12 Rose St");
    const order = ["<channel_rules", "<voice_examples>", "<business_context>", "<task>"].map((t) =>
      p.indexOf(t),
    );
    expect(order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1]))).toBe(true);
    expect(p).toContain(`<channel_rules channel="${name}">`);
    expect(p.match(/<example id=/g)).toHaveLength(3);
    expect(p).toContain("#7 Dave: 12 Rose St");
    expect(p).toMatch(/<task>\nmove Dave to Monday\n<\/task>$/);
    // No tone bleed: other channels' examples and rules stay out.
    for (const other of VOICE_NAMES.filter((n) => n !== name)) {
      expect(p).not.toContain(other);
      for (const ex of examplesFor(other)) expect(p).not.toContain(ex.id);
    }
  });
});

describe("voice: end to end", () => {
  it("routes draft/voice prefixes, and leaves ordinary drafts to the agent", () => {
    expect(route("draft clients: move Sam to Fri", today)).toEqual({
      kind: "ask",
      tier: "cheap",
      question: "move Sam to Fri",
      voice: "whatsapp-clients",
    });
    expect(route("voice quotes-formal: deck quote", today)).toMatchObject({
      voice: "quotes-formal",
    });
    expect(route("voices", today)).toEqual({ kind: "voices" });
    expect(route("voice nope: hi", today)).toEqual({ kind: "voices" });
    expect(route("draft email: to bob about rent", today)).toEqual({
      kind: "ask",
      tier: "cheap",
      question: "draft email: to bob about rent",
    });
  });

  it("drafts in one call: voice system prompt, no tools, matching notes as context", async () => {
    const env = makeEnv();
    await saveNote(env.DB, { kind: "note", body: "Dave lives at 12 Rose St", source: "web" });
    const llm = fakeLlm(text("Hi Dave, sorry mate, Monday instead?"));
    const r = await ask(deps(env, llm), {
      question: "tell Dave rain, move to Monday",
      tier: "cheap",
      voice: "whatsapp-clients",
      runId: 1,
      deadline: later(),
    });
    expect(r).toMatchObject({
      answer: "Hi Dave, sorry mate, Monday instead?",
      status: "ok",
      steps: 1,
    });
    const [call] = llm.calls;
    expect(call.system).toBe(VOICE_SYSTEM);
    expect(call.tools).toBeUndefined();
    const user = JSON.stringify(call.messages);
    expect(user).toContain("wc-reschedule-01");
    expect(user).toContain("Dave lives at 12 Rose St");
  });

  it("lists voices for free over the inbox", async () => {
    const env = makeEnv();
    const llm = fakeLlm();
    const out = await handleInbound(
      deps(env, llm),
      { channel: "web", peer: "owner", text: "voices" },
      later(),
    );
    expect(out).toMatchObject({ route: "rule:voices", costMicros: 0 });
    expect(out!.reply).toContain("whatsapp-friends");
    expect(llm.calls).toHaveLength(0);
  });
});
