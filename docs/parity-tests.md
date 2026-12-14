# Tests carried over from the TypeScript runtime

The last TypeScript tree at `7fc73f5` contains **140 cases in 15 files** under `src/`, counting the six typo rows separately. Of these, 130 ran offline with ffmpeg and ten were conditional on a Jev key. The counts below refer to those original cases. Rust groups related inputs into table tests. Fakecord drives the built Rust binary over Discord's gateway and HTTP protocols using a temporary Postgres database.

| Original file under `src/` | Cases | Behavior checked | Current tests |
|---|---:|---|---|
| `scrapbook/service.test.ts` | 1 | Selecting the same quote after process restart leaves one saved row | [scrapbook.test.ts](../src/fakecord/scrapbook.test.ts), [scrapbook.rs](../rust/scrapbook.rs) |
| `features/emoji-previews.test.ts` | 8 | Preview parsing and status lines, legacy GIF button defaults, modal ranges and prompt chain truncation | [media.rs](../rust/media.rs), [controls.rs](../rust/media/controls.rs), [controls.test.ts](../src/fakecord/controls.test.ts) |
| `image/finish.test.ts` | 17 | Frame sampling, clip bounds, speed, loop delay, alpha, trimming, multi-frame crops, GIF input and ffmpeg output | [finish.rs](../rust/media/finish.rs) |
| `image/prompt.test.ts` | 9 | Edit image order, subject numbering, video sound and cuts, GIF loops and transparency | [prompt.rs](../rust/media/prompt.rs), [media.test.ts](../src/fakecord/media.test.ts), [controls.test.ts](../src/fakecord/controls.test.ts) |
| `image/references.test.ts` | 31 | Tokenization, exact and compound names, aliases, typo rejection, folder names, three-photo cap and cache invalidation | [references.rs](../rust/media/references.rs), [media.test.ts](../src/fakecord/media.test.ts) |
| `image/service.test.ts` | 15 | Still and video routing, quality, transparency, format, GIF settings, explicit and inferred subjects, edit order, image budget and errors | [media.rs](../rust/media.rs), [prompt.rs](../rust/media/prompt.rs), [references.rs](../rust/media/references.rs), [media.test.ts](../src/fakecord/media.test.ts), [controls.test.ts](../src/fakecord/controls.test.ts) |
| `brain/input.test.ts` | 3 | Labels, ages, trigger markers, image links, reply excerpts and note/chat/recall order | [input.rs](../rust/input.rs), [parity.test.ts](../src/fakecord/parity.test.ts) |
| `memory/notes.test.ts` | 5 | Channel names, core ordering, deterministic content, trimming, omissions and empty notes | [memory.rs](../rust/memory.rs) |
| `memory/service.test.ts` | 3 | Each speaker's query, round-robin selection capped at five, two-second timeout and bot-only silence | [memory.rs](../rust/memory.rs) |
| `utils/response-decision.test.ts` | 18 | Direct triggers, stale conversations, ordered history, silent turns and follow-up eligibility | [chat.rs](../rust/chat.rs), [decisions.rs](../rust/decisions.rs), [benchmark.rs](../rust/decisions/benchmark.rs), [follow-up.test.ts](../src/fakecord/follow-up.test.ts) |
| `utils/ascii-art.test.ts` | 4 | First-line spacing, outer blank lines and fenced art with and without language tags | [chat.rs](../rust/chat.rs) |
| `selffix/github.test.ts` | 7 | Check states and newest statuses, PR identity, pinned merge, ancestry, revert, stored jobs across restarts and branch restrictions | [github.rs](../rust/github.rs), [shipping.test.ts](../src/fakecord/shipping.test.ts) |
| `selffix/render-logs.test.ts` | 4 | Structured logs, build lines, missing key, time order, severity, text and deploy events | [logs.rs](../rust/logs.rs), [logs.test.ts](../src/fakecord/logs.test.ts) |
| `fakecord/fakecord.test.ts` | 12 | Typing, mentions, snowflakes, triggers, emoji, PNG sizes, latency, unknown routes and multipart uploads | [Fakecord tests](../src/fakecord/fakecord.test.ts) |
| `fakecord/summary.test.ts` | 3 | Lingering typing measurements and replay collection | [Fakecord tests](../src/fakecord/summary.test.ts) |

## What the tests measure

The Postgres tests cover the behavior that depended on Honcho and the old local fix store. They use the new storage and cache keys. Log tests expect redacted output without raw stacks or arbitrary fields. Merge tests distinguish a completed check report from authorization to ship a reviewed commit.

Fakecord checks that the morning image and caption go to the configured channel using its recent history. It also checks the full scrapbook path, including the six-message interval, confidence cutoff, saved context, image request, quote and attachment order, alt text, Edit button, search, lookup and deletion. [Startup](../src/fakecord/startup.test.ts) covers clean handoffs, recovery and quiet channels. [Runtime](../src/fakecord/runtime.test.ts) exercises replay and repeated edits.

## Running the checks

Install the project dependencies and have ffmpeg on PATH for the video tests. Rebuild before running Fakecord so it exercises the current source.

```sh
cargo test --locked
cargo build --locked
pnpm test --run
```

The offline suite checks whether Samebot should join a conversation and replays three recorded scores for each of the [86 synthetic benchmark cases](jev.md). To check live responses for the four original requests, supply `OPENROUTER_API_KEY` and run `cargo test --locked original_live_follow_ups -- --ignored`. This incurs API charges. Three examples require a reply and the weather example only requires a valid score.
