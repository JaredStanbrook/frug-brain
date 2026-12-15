# Changelog

## [Unreleased]

- Fixes from an audit: impossible due dates ("2026-02-30") are refused instead of stored;
  the budget's worst case now counts the tool list, so many business tools can't overshoot
  a cap; a message that fails mid-way still gets a reply and doesn't stop the rest of a
  WhatsApp batch; email subjects accept every command prefix the router knows.
- Login lockout is per client address (migration `0002`), so a stranger's wrong guesses no
  longer lock the owner out; old failures are pruned. Use a strong `OWNER_PASSWORD`.
- The morning cron gives the booking check and the Sunday review a minute each, so a slow
  booking check can't silently drop the review.
- Second audit: the weekly review reads up to 250 notes (was the week's first 80); search keeps
  two-letter words and short numbers (`find tv`, `find 42`); email logs no longer carry the
  subject; one `recordedAsk` writes every model run, so a review no model wrote counts as free;
  the booking check says it didn't run instead of listing keyword matches; a draft email whose
  send never finished shows on Today with "Send again"; `budget` counts free messages over the
  last 30 days, like the Usage page.

- BrainAgent (Cloudflare Agents SDK): every message and the cron now run in one Durable Object,
  which holds an MCP connection to frug-template's `/mcp` (OAuth tokens in its SQLite).
  Read-only business tools run freely; every other tool queues an approval item (`yes m1`,
  `yes m1: <edit>`, `no m1`, or the Today page). Sign-in links appear in replies and Settings.
  Optional morning booking check queues client reminders in the `whatsapp-clients` voice.

- Voice engine: `draft <voice>: ...` drafts a message in the owner's style from handwritten,
  per-channel examples in `worker/voices/` (quotes-formal, whatsapp-clients, whatsapp-friends).
  Top 3 examples by scenario, tag and word overlap; one cheap call with a static system prompt.

## [0.1.0] - 2026-12-04

First release.

- Capture over WhatsApp, email and the web: tasks with due dates, notes, journal entries,
  ideas and links, with hashtags as tags. Full-text search over everything.
- Model ladder: rules, then Claude Haiku 5.5, Sonnet 5.5 and Opus 5.5, with escalation by
  the model or by prefix (`think:`, `opus:`).
- Guardrails: daily and monthly caps checked before every call, a priced ledger, step limits,
  a deadline, an hourly cap, a pause switch, sender allowlists, webhook dedupe, and owner
  approval for outgoing email.
- Morning digest (no model) and a Sunday weekly review (cheap rung by default).
- Owner web pages: Today, Notes, Usage, Settings.
