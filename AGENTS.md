# Frugal Brain: working notes

Read `README.md` first: the cost ladder and the guardrails are the point of this app.

## Rules

- **Cheapest rung first.** Anything a pattern can answer goes in `rules.ts`, not to a model.
  A new model feature needs a reason a rule can't do it.
- **Every model call goes through `runRung` in `agent.ts`**, so it is budget-checked first,
  priced into `llm_calls` after, and bounded by steps and the deadline. Don't call the SDK
  anywhere else.
- **Outside actions wait for the owner.** A tool that sends, posts, pays or deletes outside the
  app creates an `actions` row; `decideAction` runs it after a yes. Business (MCP) tools that
  aren't read-only only ever reach `Business.propose`, which queues an item in the Agent's
  state; `Business.approve` runs it. Never call a write tool anywhere else.
- **BrainAgent stays thin.** Logic goes in plain modules behind the `Host` interface
  (`business.ts`), so tests drive it without a Durable Object.
- **The system prompt and the tool list stay static** (no dates, ids or per-request text), so
  the prompt cache keeps working. Per-request context goes in the user message. Business tools
  come from the server's catalog in its order, so they change only when the server does.
- **Never log message bodies.** They are the owner's private notes.
- **Never cut a message silently.** Store it and say why.
- Money is integer micro-dollars (`cost_micros`). Dates are `YYYY-MM-DD` in `TIMEZONE`;
  timestamps are ISO UTC.
- Soft-delete notes with `deleted_at`.
- Schema changes are new files in `migrations/`, applied in order. Never edit an applied one.

## Commands

- `npm run dev`: local Worker on :8787 (copy `.dev.vars.example` to `.dev.vars` first)
- `npm test`: Vitest on a real SQLite database built from `migrations/`
- `npm run typecheck`, `npm run format`
- `npm run deploy`: migrations, then deploy

## Tests

`tests/helpers.ts` has `createD1()` (node:sqlite behind the D1 API, FTS5 included) and
`fakeLlm()` (scripted model replies that records every request). Add a test for every new rule,
tool and guardrail.
