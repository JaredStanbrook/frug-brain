# Frugal Brain

A personal second brain you talk to over WhatsApp, email or a small web page. You send it
thoughts, tasks, links and questions. It keeps everything in one searchable database, answers
questions about what you've stored, sends you a morning digest, and writes a weekly review.

It runs on one Cloudflare Worker and one D1 database. It is built to cost almost nothing: most
messages never reach a model, and the ones that do start on the cheapest model that can handle
them.

Same stack and habits as [frug-template](https://github.com/JaredStanbrook/frug-template):
Hono, server-rendered JSX, htmx, D1, no client framework.

## The cost ladder

Every message climbs only as far as it needs to.

| Rung     | Handles                                                                                                       | Cost per message |
| -------- | ------------------------------------------------------------------------------------------------------------- | ---------------- |
| 0. Rules | Captures (`todo:`, `note:`, links, plain thoughts), `tasks`, `done 4`, `find …`, `budget`, `pause`, approvals | $0               |
| 1. Cheap | Questions (`?` at the end, or starting with what/how/plan/summarise…). `claude-haiku-5-5`, effort low         | about $0.0005    |
| 2. Smart | `think: …`, or when the cheap model calls `escalate`. `claude-sonnet-5-5`, effort medium                      | about $0.02      |
| 3. Heavy | `opus: …` only, unless `ESCALATE_TO_HEAVY` is `"true"`. `claude-opus-5-5`, effort high                        | about $0.05–0.20 |
| Fallback | No key, AI paused, or the budget is spent: answers with a keyword search                                      | $0               |

Before any model runs, a free full-text search (SQLite FTS5) pulls the notes that match the
question and the open task list into the prompt. Most questions are answered in one call, with
no tool use.

Models and effort levels are vars in `wrangler.jsonc` and `worker/llm.ts`. Worth testing on
your own traffic: one strong model at low effort is sometimes as good as a cascade, and simpler.

## Guardrails

- **Budget caps.** Daily and monthly caps in US cents (`DAILY_BUDGET_CENTS`,
  `MONTHLY_BUDGET_CENTS`, changeable on the Settings page). Each model call is checked against
  what's left _before_ it is made, using its worst case: the prompt counted generously plus
  every token `max_tokens` allows. A request the budget can't cover drops to a cheaper rung, then
  to the free keyword fallback.
- **A ledger.** Every call is priced from its real usage (cache reads and writes included) and
  stored in `llm_calls`. The Usage page shows spend by rung and the share of messages handled for
  free.
- **Bounded loops.** At most 4 steps on the cheap rung and 6 above it, one escalation per rung,
  and a 25-second deadline so webhook replies finish inside Cloudflare's `waitUntil` window.
- **Hourly cap.** `MAX_RUNS_PER_HOUR` model-backed answers (default 20).
- **Kill switch.** Text `pause` (or untick "AI answers on"). Rules keep working.
- **Long messages are stored, never cut.** Anything over `MAX_INPUT_CHARS` is saved as a note
  and the reply says why no model saw it.
- **Webhook retries are free.** Each WhatsApp and email message id is processed once.
- **Strangers cost nothing.** Only numbers in `OWNER_WHATSAPP` and addresses in `OWNER_EMAILS`
  are processed; everything else is dropped before any work.
- **Nothing leaves without a yes.** The agent can only _draft_ an email. It waits until you reply
  `yes 3` (or press Send on the web page). Two quick "yes" replies still send it once.
- **Prompt injection gets nowhere.** Notes and emails are treated as data. Because outside
  actions need your approval, a malicious note can't make it send anything.
- **Business actions wait for a yes.** Read-only business tools (bookings, clients, quote
  requests) run freely. Anything else on the business server only queues an approval item
  (`m1`, `m2`…) in the Agent's state; it runs after `yes m1` (or `yes m1: <your edit>`), and
  `no m1` drops it. A tool counts as read-only only if the server marks it `readOnlyHint` or you
  list it in `MCP_READ_TOOLS`.
- **Refusal fallback.** On Sonnet and Opus, a policy refusal is retried server-side on
  Anthropic's default fallback model. Haiku has no fallback; a refusal there is reported as one.

## Layout

```
worker/
  index.tsx          routes: web pages, WhatsApp webhook; plus the email and cron handlers
  brain-agent.ts     BrainAgent (Cloudflare Agents SDK): MCP client, approvals, runs every message
  business.ts        business data over MCP: read tools, the approval queue, the booking check
  rules.ts           rung 0: pattern matching, no model
  brain.ts           the knowledge layer: notes, tasks, FTS search
  agent.ts           the bounded tool loop, tools, escalation
  llm.ts             the rungs (model, effort, limits) and the Anthropic client
  costs.ts           prices, worst-case checks, budget, ledger
  inbox.ts           one entry point for every channel; approvals
  digest.ts          morning digest (free) and Sunday weekly review
  voice.ts           drafts in your own voice: parses examples, picks the closest 3, builds the prompt
  voices/            handwritten examples and rules per channel (see voices/README.md)
  channels/
    whatsapp.ts      signature check, parsing, sending
    email.ts         inbound parsing, DMARC check, sending
  auth.ts            one owner, signed session cookie, lockout
  views/             JSX pages
migrations/          D1 schema, FTS5 index and triggers
public/              app.css, htmx (copied from node_modules at build)
tests/               Vitest on a real SQLite database built from the migrations
```

## Set up

1. `npm install`
2. Create the database and paste its id into `wrangler.jsonc`:
   `npx wrangler d1 create frugal-brain-db`
3. Set the vars in `wrangler.jsonc`: `TIMEZONE`, `OWNER_EMAILS`, `OWNER_WHATSAPP`, `EMAIL_FROM`,
   `WHATSAPP_PHONE_NUMBER_ID`.
4. Set the secrets (each with `npx wrangler secret put NAME`):
   `ANTHROPIC_API_KEY`, `OWNER_PASSWORD`, `SESSION_SECRET`, `WHATSAPP_TOKEN`,
   `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`. Secrets only; never put them in `vars`.
5. `npm run deploy` (applies migrations, then deploys).
6. **Email in:** in the Cloudflare dashboard, Email → Email Routing → add a custom address
   (say `brain@yourdomain`) with the action "Send to a Worker" → `frugal-brain`.
   **Email out:** onboard the domain in Email Service and set `EMAIL_FROM` to an address on it.
   Your own address needs a DMARC record (Gmail and Outlook have one). Mail without a
   Cloudflare `dmarc=pass` result is dropped, so nobody can pose as you by forging From.
7. **WhatsApp:** in Meta for Developers, create an app with the WhatsApp product. Set the
   webhook URL to `https://<your worker>/whatsapp` (Settings shows it), the verify token to
   `WHATSAPP_VERIFY_TOKEN`, and subscribe to `messages`.
8. **Optional, AI Gateway:** create a gateway and set `AI_GATEWAY_URL` to
   `https://gateway.ai.cloudflare.com/v1/<account id>/<gateway>/anthropic` for request logs,
   caching and rate limits on Cloudflare's side.
9. Open the Worker URL and log in with `OWNER_PASSWORD`.

The cron runs at 21:00 UTC (`triggers` in `wrangler.jsonc`); change it to your morning.

## Run it locally

```sh
cp .dev.vars.example .dev.vars   # fill in at least OWNER_PASSWORD and SESSION_SECRET
npm run migrate:local
npm run dev                      # http://localhost:8787
npm test
```

Without `ANTHROPIC_API_KEY`, everything except model answers works, and questions get the
keyword fallback.

Test the email handler and the cron against the local Worker (`npx wrangler dev --test-scheduled`):

```sh
curl -X POST "localhost:8787/cdn-cgi/handler/email?from=you@example.com&to=brain@example.com" \
  --data-binary @mail.eml -H "content-type: message/rfc822"
curl "localhost:8787/__scheduled?cron=0+21+*+*+*"
```

`mail.eml` needs a top header like
`ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=pass` and a `From:` matching `from=`.

## What it costs

Cloudflare: a personal brain fits in the Workers and D1 free tiers, and Email Routing is free.
Check current pricing for Email Service sending. WhatsApp: replies inside the 24-hour window
after your message are free under Meta's pricing. The morning digest goes to WhatsApp only while
that window is open, and always by email.

Claude, using the prices in `worker/costs.ts`: 30 messages a day, 25 handled by rules and 5 cheap
questions at about 3,000 tokens in and 300 out, comes to about $0.002 a day, under $0.10 a
month. A weekly review on the cheap rung adds about $0.001. Each `think:` question is about $0.02.

## Your voice

`draft clients: tell Dave rain, move to Monday` writes a ready-to-send message the way you
would, from handwritten examples in `worker/voices/` (`quotes-formal`, `whatsapp-clients`,
`whatsapp-friends` to start; `voices` lists them). Each channel keeps its own examples and
rules, so a quote never picks up the tone of a text to a mate. The three closest examples are
picked by word overlap with the task (no embeddings, no model), and the draft is one cheap call
with a fixed system prompt and no tools. Nothing is sent: you copy the draft and send it
yourself. Add examples and channels as `worker/voices/README.md` describes.

## Business data (MCP)

`BrainAgent` connects to frug-template's Streamable HTTP `/mcp` endpoint (`BUSINESS_MCP_URL`)
with the Agents SDK's `addMcpServer`. The connection and its OAuth tokens live in the Agent's
own SQLite and come back after it sleeps. Notes, tasks and the cost ledger stay in D1.

1. Set `BUSINESS_MCP_URL` (and `APP_URL`, so sign-in can start from chat), then deploy.
2. Settings → Business data → Connect, or send `connect business`. You get a sign-in link;
   finish the passkey or TOTP sign-in on frug-template once and you land back on Settings. If
   the token later expires or needs more scope, the next reply carries a fresh link.
3. Ask anything about bookings, clients or quotes. Replies that need to message a client or
   change a record come back as `m<id>` items: `approvals` lists them, `yes m1`, `yes m1: <edit>`
   and `no m1` decide. The Today page has the same queue with an edit box.
4. Optional: `BOOKING_CHECK: "cheap"` makes the morning cron queue tomorrow's client reminders,
   drafted in the `whatsapp-clients` voice. `check bookings` does the same on demand.

What frug-template's `/mcp` has to provide: Streamable HTTP, OAuth 2.1 with dynamic client
registration (the SDK's default), and `readOnlyHint: true` on every tool that only reads. Tool
names are the server's choice; nothing here hard-codes them. A write tool that carries a
message should take its text in one string argument, so an edit before approval reaches it.

The Agent's `@callable()` methods (`connectBusiness`, `businessStatus`, `listApprovals`,
`approve`, `reject`) are open to a websocket client on `/agents/brain-agent/owner`, behind the
owner login. The OAuth callback alone skips the login, so sign-in can finish on
a phone that isn't logged in here; the SDK rejects any callback it didn't start.

## Extending it

- **A new command:** add a pattern to `rules.ts`, a case to `runRule` in `inbox.ts`, and a test
  in `tests/rules.test.ts`. Free forever.
- **A new tool for the agent:** add its schema to `TOOLS` and a case to `runTool` in `agent.ts`.
  Anything that reaches outside the app should create an `actions` row and wait for a yes, like
  `draft_email`. Business tools need no code: they come from the MCP server.
- **A new channel** (Telegram, SMS): parse the message, check the sender against an allowlist,
  call `handleInbound`, send back `reply`.
- **Semantic search:** add Vectorize and Workers AI embeddings next to FTS5 when keyword search
  stops being enough.
- **Voice notes:** transcribe WhatsApp audio with Workers AI before `handleInbound`.
- **Longer runs:** move model work onto Cloudflare Queues if 25 seconds gets tight.

## Known limits

- The Claude calls are tested against a scripted fake and a local stub of the API, not the live
  API. Send one real question after deploying and check the Usage page.
- Two runs that start at the same moment can each pass the budget check, so a cap can be
  overshot by at most one run's worst case.
- One owner per deployment. For a family or a team, deploy one each.
