# Voices

Handwritten examples of how Jared writes, split by channel so one audience's tone never bleeds
into another's. `draft <channel>: <what to say>` (or `voice <channel>: ...`) picks the 3 closest
examples from that channel and has the cheap model write the message. `voices` lists channels.

```
_identity.md             who is writing (system prompt, same for every channel)
_shared-constraints.md   rules for every channel (system prompt)
<channel>/rules.md       rules for this channel only
<channel>/examples.md    handwritten examples
index.ts                 the registry: one entry per channel
```

## Add an example

Append to the channel's `examples.md`. Each example is a header between `---` lines, then an
`<input>` (what you'd have told the app) and an `<output>` (what you actually sent):

```
---
id: wc-late-payment-01
scenario: payment-reminder
tags: invoice, overdue, polite
---
<input>
Remind Tom invoice 1042 ($380) is 2 weeks overdue.
</input>
<output>
Hi Tom, just a quick one: invoice 1042 for $380 is a couple of weeks overdue now. ...
</output>
```

- `id`: unique within the file. `scenario`: one short slug; the picker avoids sending three
  examples of the same scenario. `tags`: comma-separated words you'd likely use when asking.
- Real messages beat invented ones. Strip anything private you don't want sent to the model.
- Don't use a line of only `---` anywhere else in the file: it starts a new example.
- Add `#tags` to a request to steer the pick, e.g. `draft clients: move Sam to Fri #reschedule`.

## Add a channel

1. Make `worker/voices/<name>/` with a `rules.md` and an `examples.md`.
2. Import both in `index.ts` and add a line to `CHANNELS`.
3. `npm test` checks every channel parses.
