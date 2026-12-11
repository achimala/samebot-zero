# Memory

samebot talks in many channels, each with its own long-lived Managed Agents
session, and sessions get replaced (budget, instruction updates, a workspace
move). So what it remembers lives outside the sessions, and samebot's code,
not the model, makes sure it reaches each turn. Models rarely go and look up
what they don't know they've forgotten.

## The parts

| | What | Who reads it | Where |
| --- | --- | --- | --- |
| Core notes | `README.md`, `people/<name>.md`, `channels/<channel>.md`, `lessons.md` in the memory store | Sent with a turn whenever they change (and to every new session), up to ~4k tokens | `src/memory/notes.ts` |
| Recall | Honcho's conclusions about the people who just spoke, searched with what they said | Added to every turn: at most 5 items / ~400 tokens, 2s timeout, never the same item twice per session | `HonchoMemoryService.recall` |
| Search | All chat history and conclusions in Honcho | samebot, with the `search_memory` tool (told to search before saying it doesn't remember) | `src/brain/discord-tools.ts` |
| Other notes | `projects/`, anything else in the store | samebot, by reading `/mnt/memory/<BRAIN_NAME>/` | the sandbox |

Writing: samebot updates notes as it learns things, and a nightly job
(`src/memory/consolidate.ts`, 4am Pacific) reads the last day of chat in every
channel and rewrites the people and channel notes. On its first start it also
backfills the past seven weeks (back to when Honcho stopped deriving), a week at a time (`MEMORY_BACKFILL_DAYS`), and
leaves `/.samebot/backfilled.md` in the store so that runs once. Honcho keeps
every message (`syncMessage`) and derives conclusions on its own.

## What a turn looks like

```
(from samebot's code, not the chat: your long-term notes, loaded for you. ...)

=== README.md ===
...
=== people/alice.md ===
alice: vegetarian, lives in oakland

#general, messages since you last looked:
[msg 123] [just now] bob: that's wrong samebot
  (replying to [msg 122] samebot (you): "pad thai, hold the cilantro.")
→ reply to this

(from samebot's code: memories that may be relevant to these messages, ...)
- bob: bob is in nyc
```

The core block only appears when the notes changed since the session last got
them (`samebot_core` in the session's metadata). A thread's first turn also
gets the messages in its parent channel from just before it. After a restart,
only messages newer than the session's last one are sent.

A chat session that has spent 90% of its budget is handed off (asked to save
what matters to its notes) and replaced after its turn, rather than cut off.

## Checking it

- `pnpm prod logs -q "memory"`: `Sent memory with brain turn` (core and recall
  sizes), `Brain memory tool call` (which notes it reads and writes),
  `Memory recall timed out`, `Finished memory consolidation`.
- `pnpm prod memory [file]`: the notes themselves.
- `pnpm memory:eval questions.json`: asks questions with known answers, with
  and without memory, and grades the replies. Keep the questions (private
  facts about the group) under `fakecord-out/`.
- `pnpm memory:copy`: copies the notes to a new workspace's store when prod's
  `ANTHROPIC_API_KEY` moves workspace.
