import { describe, expect, it } from "vitest";
import { app } from "../worker/index";
import { issueSession } from "../worker/auth";
import { hmacHex } from "../worker/crypto";
import { makeEnv } from "./helpers";

const ORIGIN = "http://localhost";
const ctx = () => {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    waitUntil: (p: Promise<unknown>) => pending.push(p),
    passThroughOnException() {},
    props: {},
  };
};

describe("web app", () => {
  it("sends strangers to the login page and lets the owner in", async () => {
    const env = makeEnv({ ANTHROPIC_API_KEY: undefined });
    expect((await app.request("/", {}, env)).headers.get("location")).toBe("/login");
    const bad = await app.request(
      "/login",
      {
        method: "POST",
        headers: { origin: ORIGIN },
        body: new URLSearchParams({ password: "nope" }),
      },
      env,
    );
    expect(await bad.text()).toContain("Wrong password.");
    const good = await app.request(
      "/login",
      {
        method: "POST",
        headers: { origin: ORIGIN },
        body: new URLSearchParams({ password: "correct horse" }),
      },
      env,
    );
    expect(good.status).toBe(302);
    expect(good.headers.get("set-cookie")).toMatch(/^fb_session=.*HttpOnly/);
  });

  it("refuses cross-site form posts", async () => {
    const env = makeEnv();
    const res = await app.request(
      "/login",
      {
        method: "POST",
        headers: { origin: "https://evil.example" },
        body: new URLSearchParams({ password: "x" }),
      },
      env,
    );
    expect(res.status).toBe(403);
  });

  it("renders every page and answers the composer for free", async () => {
    const env = makeEnv({ ANTHROPIC_API_KEY: undefined });
    const cookie = `fb_session=${await issueSession(env)}`;
    for (const path of ["/", "/notes", "/notes?q=milk", "/usage", "/settings"]) {
      const res = await app.request(path, { headers: { cookie } }, env);
      expect(res.status, path).toBe(200);
      expect(await res.text(), path).toContain("<!doctype html>");
    }
    const res = await app.request(
      "/inbox",
      {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "hx-request": "true" },
        body: new URLSearchParams({ text: "todo: buy milk" }),
      },
      env,
    );
    expect(await res.text()).toContain("Saved task #1.");
    expect(res.headers.get("hx-trigger")).toBe("refresh");
    const notes = await (await app.request("/notes?q=milk", { headers: { cookie } }, env)).text();
    expect(notes).toContain("buy milk");
    const home = await (await app.request("/", { headers: { cookie } }, env)).text();
    expect(home).toContain("AI answers are off until ANTHROPIC_API_KEY is set");
  });

  it("takes signed WhatsApp messages from the owner only", async () => {
    const env = makeEnv({ WHATSAPP_APP_SECRET: "s3", OWNER_WHATSAPP: "+61 400 111 222" });
    const body = JSON.stringify({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "w1",
                    from: "61400111222",
                    type: "text",
                    text: { body: "note: from phone" },
                  },
                  { id: "w2", from: "15550001111", type: "text", text: { body: "note: stranger" } },
                ],
              },
            },
          ],
        },
      ],
    });
    const unsigned = await app.request("/whatsapp", { method: "POST", body }, env, ctx() as never);
    expect(unsigned.status).toBe(401);
    const c = ctx();
    const res = await app.request(
      "/whatsapp",
      {
        method: "POST",
        body,
        headers: { "x-hub-signature-256": `sha256=${await hmacHex("s3", body)}` },
      },
      env,
      c as never,
    );
    expect(res.status).toBe(200);
    await Promise.all(c.pending);
    const rows = await env.DB.prepare("SELECT body, source FROM notes").all();
    expect(rows.results).toEqual([{ body: "from phone", source: "whatsapp" }]);
  });

  it("guards the Agent's routes: login, the one instance name, same-origin websockets", async () => {
    const env = makeEnv();
    const cookie = `fb_session=${await issueSession(env)}`;
    const get = (path: string, headers: Record<string, string> = {}) =>
      app.request(path, { headers }, env);
    expect((await get("/agents/brain-agent/owner")).headers.get("location")).toBe("/login");
    // The OAuth callback skips the login (the SDK checks its state); no Agent bound here: 404.
    expect((await get("/agents/brain-agent/owner/callback?code=x&state=y")).status).toBe(404);
    expect((await get("/agents/brain-agent/someone", { cookie })).status).toBe(404);
    const ws = await get("/agents/brain-agent/owner", {
      cookie,
      upgrade: "websocket",
      origin: "https://evil.example",
    });
    expect(ws.status).toBe(403);
  });
});
