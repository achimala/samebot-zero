# fakecord: samebot against a fake Discord

fakecord is a local server that pretends to be Discord (REST and gateway), so
samebot's real entrypoint, `src/index.ts`, runs against it unchanged. Use it to
try a change, reproduce a bug, or record what samebot does, without a Discord
server, a bot token or prod.

```bash
pnpm fakecord run fakecord-out/hello/scenario.json --record fakecord-out/hello
```

That starts fakecord, starts samebot against it, plays the scenario, and
writes to `fakecord-out/hello/`:

- `trace.jsonl`: every request and event, timestamped (`t` is ms since start)
- `replay.html`: a self-contained replay that looks like the Discord channel
- `summary.txt`: numbers to check (see below); `result.json` has them as JSON
- `bot.log`: samebot's own log; `files/`: every attachment

It exits non-zero if an expectation fails or samebot crashes. Add
`--gif out.gif` and/or `--mp4 out.mp4` to render a clip that can be posted
inline in Discord or a PR.

## Recordings

`replay.html` shows the channel as it was at each moment: messages, images,
reactions, edits, buttons, threads and the "samebot is typing…" bar (red when
it's still showing more than 1s after samebot's message). Play, change speed,
or drag the scrubber. Underneath, a timeline strip shows the scenario's steps,
messages (white: people, blue: samebot), each typing request from when it was
sent to when it landed, when "typing" was visible (red where it outlasted
samebot's message), and the brain's turns. The summary is under the strip.

```bash
pnpm fakecord replay fakecord-out/hello            # rebuild replay.html from trace.jsonl
pnpm fakecord summary fakecord-out/hello [--json]  # just the numbers
pnpm fakecord render fakecord-out/hello --gif clip.gif --mp4 clip.mp4 [--fps 10] [--speed 2] [--from 2 --to 15]
```

The summary, for agents to check:

```
scenario typing-after-reply: 17.38s, 1 user messages, 1 samebot messages, 1 typing requests (latency typing=400ms)
samebot message 1 at 2.34s "four.": typing visible 10.10s after it ✗ lingering
    a typing request sent 0.30s before it landed 0.10s after it
typing visible 10.10s after last message
max typing after a samebot message: 10.10s; lingering after 1 of 1 messages
```

"Typing visible after a message" counts the time the bot showed as typing
after that message, until someone else spoke or the recording ended.

Rendering drives the replay page in headless Chromium frame by frame (it calls
`setTime(ms)` for each frame rather than playing in real time, so clips are the
same every time) and encodes with ffmpeg, or `gif-encoder-2` if there's no
ffmpeg (GIF only). It needs Playwright with Chromium; the project's, or a
global install (`npm i -g playwright && npx playwright install chromium`).
Long recordings are sped up to fit 30s unless you pass `--speed`.

## Recordings are PR evidence, not tests

Scenarios and recordings aren't checked in and nothing runs them later. For a
change, write a scenario under `fakecord-out/` (gitignored), record it before
and after, and publish both to the PR:

```bash
pnpm fakecord run fakecord-out/my-bug/scenario.json --record fakecord-out/my-bug/before --gif fakecord-out/my-bug/before/replay.gif
# ...make the change...
pnpm fakecord run fakecord-out/my-bug/scenario.json --record fakecord-out/my-bug/after --gif fakecord-out/my-bug/after/replay.gif
pnpm fakecord publish 123 fakecord-out/my-bug/before fakecord-out/my-bug/after
```

`publish` commits the folders (minus `bot.log`) to `pr-123/` on the
`recordings` branch, which is never merged, so main doesn't grow by megabytes
per fix. It prints markdown with the clips side by side, linked at that commit,
to paste into the PR description or a comment. `run --record` keeps a copy of
the scenario in the folder, so reviewers can see what was run.

## Driving it by hand (or from an agent)

```bash
pnpm fakecord up --brain scripted --script my-brain.json --latency typing=400
```

Then, in another terminal:

```bash
pnpm fakecord say general alice "hey @samebot what's 2+2"
pnpm fakecord wait-idle
pnpm fakecord read general
pnpm fakecord slash general alice img prompt="a red cube"
pnpm fakecord click general alice last-bot some-button-id
pnpm fakecord react general alice last 👍
pnpm fakecord state
```

- Channels are referred to by name; a new name creates the channel. `general`
  is samebot's main channel.
- Users are created on first use. `@name` in text becomes a real mention.
- `wait-idle` returns once nothing has happened for 1.5s: no requests in
  flight, no scripted-brain turn running, and samebot not shown as typing.
- `--file path` on `say` attaches a file.
- samebot's log goes to `.fakecord/bot.log`.

## How samebot is pointed at it

The bot needed three small changes, none in its Discord code:

| env | what it does |
| --- | --- |
| `DISCORD_API_URL` | Base of Discord's REST API (`http://127.0.0.1:3999/api`). discord.js gets the gateway URL from `GET /gateway/bot` there. |
| `SAMEBOT_TEST=1` | File brain-session store, no Postgres deployment lock, no Honcho (`OfflineMemoryService`). Refused unless `DISCORD_API_URL` is set, so it can never run against real Discord. |
| `BRAIN_NAME` | Name of the Managed Agents agent, environment and memory store. Test runs use `samebot-brain-test`, so they never push their prompt into prod's `samebot-brain`. |
| `DECISIONS_URL` | Where reply/react decisions go. fakecord answers them from the scenario (default: no), unless a real `OPENROUTER_API_KEY` is present and the scenario sets none. |

The launcher (`src/fakecord/bot.ts`) sets every variable samebot reads, so
nothing from a prod `.env` (token, database, Honcho, `GITHUB_TOKEN`,
`RENDER_API_KEY`) reaches a test run. Supabase points at a stub that returns
empty storage and tables.

## The brain: scripted or real

- `--brain scripted` (the default for scenarios with a `brain` section, and
  whenever there's no `ANTHROPIC_API_KEY`): fakecord also serves a fake Claude
  Managed Agents API (agents, environments, memory stores, sessions, the SSE
  event stream, files) and the Messages API. samebot's real `Brain` class talks
  to it over HTTP, so its streaming, typing refresh, custom tool calls and file
  attachments run exactly as in prod; only the agent's replies are canned.
  Runs behave the same every time.
- `--brain real`: the real Managed Agents API with your `ANTHROPIC_API_KEY`,
  under the `samebot-brain-test` agent. Costs real tokens. `wait-idle` still
  works because samebot keeps "typing" while the brain is busy.

A brain script is a list of replies; the first whose `match` (a
case-insensitive regex) matches the message samebot was called for is played.
`$trigger` is replaced by that message's id.

```json
{
  "replies": [
    {
      "match": "draw|picture",
      "steps": [
        { "delay": 800 },
        { "tool": "react", "input": { "message_id": "$trigger", "emoji": "👀" } },
        { "tool": "generate_image", "input": { "prompt": "a red cube" } },
        { "say": "there." },
        { "file": "cube.png", "name": "also.png" }
      ]
    },
    { "steps": [{ "delay": 1500 }, { "say": "no." }] }
  ],
  "messages": "text for plain Messages API calls (startup announcements, aphorisms)",
  "memory": { "/people/alice.md": "alice: vegetarian" }
}
```

`memory` is what the fake memory store holds, which samebot's code reads for
the core notes it sends with a turn (see `docs/memory.md`). The trace's
`brain.input` events show everything the brain was sent.

Steps: `delay` (ms), `say`, `tool` (one of samebot's custom tools; the turn
waits for the result like the real API), `file` (saved to the session's
outputs, attached when the turn ends), `workflow` (emits a workflow run that
lasts `ms`).

## Scenarios

JSON (or a `.ts` file that default-exports the same shape). Paths are relative
to the scenario file.

```json
{
  "name": "typing-after-reply",
  "description": "what it shows",
  "latency": { "typing": 400 },
  "decisions": { "should_respond": 0.9 },
  "brain": { "replies": [] },
  "renderLogs": [{ "minutesAgo": 5, "level": 50, "msg": "Failed to send message", "err": "Missing Access" }],
  "github": { "pulls": [{ "number": 101, "title": "Fix typing", "branch": "samebot/fix-typing", "checks": "pending" }],
              "recordings": { "pr-101/after/replay.gif": "after/replay.gif" } },
  "channel": "general",
  "as": "alice",
  "steps": [
    { "say": "hey @samebot", "as": "alice", "files": ["pic.png"] },
    { "say": "no it isn't", "as": "bob", "replyTo": "last-bot" },
    { "thread": "dinner plans", "from": "last", "as": "alice" },
    { "waitIdle": true },
    { "wait": 12000 },
    { "slash": "img", "options": { "prompt": "a cat" } },
    { "click": "button-custom-id" },
    { "click": "button-custom-id", "message": "last-bot" },
    { "react": "👍", "message": "last" },
    { "mark": "a label that shows up in the trace" },
    { "checks": "success", "pr": 101 },
    { "restart": "deploy" },
    { "expect": { "message": { "from": "samebot", "contains": "4" } } },
    { "expect": { "noMessage": { "contains": "error" } } },
    { "expect": { "botTyping": false } },
    { "expect": { "typingAfterBotMessages": { "maxMs": 1000 } } }
  ]
}
```

A `click` without `message` clicks the newest message carrying that button.
`replyTo` makes a `say` a Discord reply; `thread` starts a thread (from a
message, or not) that later steps can post in by its name.
`checks` sets a fake PR's CI result. `restart` stops samebot and starts it again
the way a deploy does, with `RENDER_GIT_COMMIT` set to the fake GitHub's `main`.

`recordings` are files the fake GitHub serves from the `recordings` branch,
which is where `post_fix` fetches a PR's clip and diagram.

## What's faked

- **Gateway**: JSON encoding, no compression; hello, identify, ready, guild
  create, heartbeats. Dispatches `MESSAGE_CREATE/UPDATE/DELETE`,
  `MESSAGE_REACTION_ADD/REMOVE`, `TYPING_START`, `CHANNEL_CREATE`,
  `THREAD_CREATE` and `INTERACTION_CREATE` (slash commands, buttons, selects).
  No resume: a resume is told to identify again.
- **REST**: gateway info, users, guild, channels, emoji, messages (list, get,
  send, edit, delete, JSON or multipart uploads), typing, reactions, threads,
  slash-command registration, interaction responses and follow-ups.
- **Typing**, as Discord does it: a typing request shows "typing" for 10s from
  when it arrives, a refresh extends it, and a message from the same user
  clears it.
- **Latency**: `--latency typing=400` (or `"latency"` in a scenario) delays a
  route before it's handled, so the effect lands late, like a slow network.
  Keys are route names (`typing`, `message.create`, `message.edit`,
  `reaction.add`, `messages.list`, ...), a prefix (`message`), or `*`.
- **Render**: `read_logs` reads a fake Render API that serves the scenario's
  `renderLogs`, never prod's.
- **GitHub**, for the Merge and Revert buttons: the scenario's `github.pulls`
  with their checks and files, plus squash merges, compare, and the git data
  calls a revert uses. `main` is a chain of fake commits. samebot gets
  `GITHUB_API_URL` pointing here, so a test never touches the real repo.
- **Vaults**, strictly: vaults and their credentials last for the server's
  life (across a `restart`), and bodies with fields the real API doesn't take
  get its 400 (`unknown field ...`), recorded in the trace as
  `brain.api_error`. Scripted runs give samebot a stand-in `GITHUB_TOKEN` so
  that its vault code runs. The shapes are in `src/fakecord/strict.ts`;
  update them when the SDK's change. Other Managed Agents bodies aren't
  checked.
- **Unknown routes** are answered with a 404, printed in red on stderr, kept in
  `fakecord state` and `result.json`, and recorded in the trace. When samebot
  starts using a new endpoint, that's how you find out.

Not modelled: permissions, rate limits, voice, DMs, more than one guild, and
gateway compression. Images and video use the real Gemini API only when
`GOOGLE_API_KEY` is set; otherwise generation fails the way it would in prod
with a bad key.

## Code

- `src/fakecord/discord.ts`: the fake world (channels, users, messages, typing).
- `src/fakecord/rest.ts`, `gateway.ts`: Discord's REST API and gateway.
- `src/fakecord/brain.ts`: the scripted Managed Agents API.
- `src/fakecord/github.ts`: the fake GitHub API.
- `src/fakecord/server.ts`: ties them together, plus the `/_fakecord` control API.
- `src/fakecord/bot.ts`: starts samebot against it.
- `src/fakecord/scenario.ts`: scenario runner.
- `src/fakecord/summary.ts`, `replay.ts`, `render.ts`: summary, HTML replay, clips.
- `scripts/fakecord.ts`: the CLI.
