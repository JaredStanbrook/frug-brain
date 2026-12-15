import { describe, expect, it, vi } from "vitest";
import { dmarcPassed, freshText, messageText, sendEmail } from "../worker/channels/email";
import { chunks, parseWebhook, validSignature, verifyChallenge } from "../worker/channels/whatsapp";
import { hmacHex } from "../worker/crypto";
import { makeEnv } from "./helpers";

describe("whatsapp", () => {
  it("accepts only bodies signed with the app secret", async () => {
    const body = '{"entry":[]}';
    const good = `sha256=${await hmacHex("app-secret", body)}`;
    expect(await validSignature("app-secret", body, good)).toBe(true);
    expect(await validSignature("app-secret", body + " ", good)).toBe(false);
    expect(await validSignature("other", body, good)).toBe(false);
    expect(await validSignature(undefined, body, good)).toBe(false);
    expect(await validSignature("app-secret", body, null)).toBe(false);
  });

  it("answers Meta's verification only with the right token", () => {
    const env = makeEnv({ WHATSAPP_VERIFY_TOKEN: "tok" });
    const url = (t: string) =>
      new URL(`https://x/whatsapp?hub.mode=subscribe&hub.verify_token=${t}&hub.challenge=123`);
    expect(verifyChallenge(env, url("tok"))).toBe("123");
    expect(verifyChallenge(env, url("nope"))).toBeNull();
    expect(verifyChallenge(makeEnv(), url(""))).toBeNull();
  });

  it("reads text and non-text messages, skips receipts", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  { id: "a", from: "614", type: "text", text: { body: "hi" } },
                  { id: "b", from: "614", type: "audio", audio: {} },
                ],
                statuses: [{ id: "c" }],
              },
            },
          ],
        },
      ],
    };
    expect(parseWebhook(payload)).toEqual([
      { id: "a", from: "614", text: "hi" },
      { id: "b", from: "614", text: null },
    ]);
    expect(parseWebhook({})).toEqual([]);
  });

  it("splits long replies under the 4096 limit", () => {
    const parts = chunks(`${"a".repeat(3000)}\n${"b".repeat(3000)}`);
    expect(parts.map((p) => p.length)).toEqual([3000, 3000]);
    expect(chunks("x".repeat(9000)).every((p) => p.length <= 4000)).toBe(true);
  });
});

describe("email", () => {
  it("never logs a subject", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await sendEmail(makeEnv(), { to: "a@b.co", subject: "private matter", text: "x" });
      const env = makeEnv({ EMAIL_FROM: "brain@example.com" });
      env.EMAIL = { send: () => Promise.reject(new Error("no")) } as unknown as SendEmail;
      await sendEmail(env, { to: "a@b.co", subject: "private matter", text: "x" });
      expect(JSON.stringify([...warn.mock.calls, ...error.mock.calls])).not.toContain("private");
      expect(warn).toHaveBeenCalled();
      expect(error).toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  const header = (key: string, value: string) => ({ key, originalKey: key, value });

  it("trusts only Cloudflare's own topmost DMARC result", () => {
    const ok = header(
      "arc-authentication-results",
      "i=1; mx.cloudflare.net; dkim=pass; dmarc=pass; spf=pass",
    );
    const forged = header("authentication-results", "mx.cloudflare.net; dmarc=pass");
    const fail = header("arc-authentication-results", "i=1; mx.cloudflare.net; dmarc=fail");
    expect(dmarcPassed({ headers: [ok] })).toBe(true);
    expect(dmarcPassed({ headers: [fail, forged] })).toBe(false);
    expect(
      dmarcPassed({ headers: [header("authentication-results", "evil.example; dmarc=pass")] }),
    ).toBe(false);
    expect(dmarcPassed({ headers: [] })).toBe(false);
  });

  it("reads the new text of a reply, or a command in the subject", () => {
    expect(freshText("Yes 3\n\nOn Fri, Sam wrote:\n> old")).toBe("Yes 3");
    expect(freshText("thanks\n-- \nSam")).toBe("thanks");
    expect(messageText({ subject: "todo: pay rent fri", text: "" })).toBe("todo: pay rent fri");
    expect(messageText({ subject: "Re: Frugal Brain", text: "done 4\n> quoted" })).toBe("done 4");
    expect(messageText({ subject: "note: book list", text: "Dune\nPiranesi" })).toBe(
      "note: book list\n\nDune\nPiranesi",
    );
    // Every prefix the router knows, not a copy of some of them.
    expect(messageText({ subject: "remind me to renew rego fri", text: "form is online" })).toBe(
      "remind me to renew rego fri\n\nform is online",
    );
    expect(messageText({ subject: "draft clients: rain delay", text: "Sam, Tue" })).toBe(
      "draft clients: rain delay\n\nSam, Tue",
    );
    expect(messageText({ subject: "Weekend", text: "ideas for the garden" })).toBe(
      "ideas for the garden",
    );
  });
});
