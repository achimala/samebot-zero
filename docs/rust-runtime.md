# Samebot runtime proposal

Status is experimental. Keep the existing service live while evaluating the replacement.

## What should survive a restart?

When someone asks about a running fix, samebot should know who asked, which issue it addresses, the last step completed, and where to post the result. Changing a model, deploying a prompt or losing a socket must preserve all four.

Run one Rust process on the existing Render service. Start behind the existing Discord adapter and keep fakecord. Move Discord to Twilight only after feature parity. No extra VM or personal login in production. Keep Gemini for media and Jev for participation until measured alternatives improve on them.

## Ownership

- Postgres stores messages keyed by Discord ID, per-channel turn order, scoped summaries, versioned notes with source IDs, tool results, jobs, delivery status and usage. Store large artifacts separately. Import existing notes and history, checking counts and access scopes before switching. Quarantine notes with unclear DM provenance.
- One writer per conversation. Claim work with expiring leases. Commit incoming messages before advancing the cursor. Persist outgoing actions with stable IDs before execution. On uncertain completion, reconcile with Discord or GitHub before retrying. Never blindly replay a merge, post or paid job.
- A provider adapter streams text, tool requests, usage and terminal events. Keep provider IDs and opaque reasoning state separate from portable history. A missing continuation rebuilds from saved items. A timeout is not evidence that the request failed.
- Start with Astra 6.3 via Responses. Stable persona, tool definitions and authorized notes first, then compact channel history, then volatile recall and current messages. Try 12h for frequently reused stable prefixes and 30m for recent turns. No keepalive inference. Start near 20k tokens. Persist full history for search. Move large research results to separate jobs. Measure cache writes, hits, reasoning and tool costs per channel before forecasting.
- Anyone can report a problem. Use API credits for triage and issue creation. Only Anshu can start coding or authorize shipping, enforced by Discord ID outside the model. Use the Agents API in an isolated sandbox with scoped tools. Preserve the production log check, fakecord recordings, PR, CI and explicit merge. Persist job progress for both the original channel and job thread. Keep GitHub and Render credentials outside the sandbox.

## First release gate

Replay representative conversations offline, then compare a small read-only sample with the current bot. Exercise concurrent channels, declined responses, tool timeouts, disconnects, restarts after external writes, duplicate events, unauthorized commands and DM isolation. Measure first-token latency and cost per completed turn. Switch one channel at a time with one active sender and a rollback switch. Do not remove the old path until the imports and recovery checks pass.

## Decision after live prototypes, December 11, 2026

Use async-openai 0.43.0 for Responses wire types and tokio-tungstenite for WebSocket I/O. Use HTTP streaming as a fallback for a failed connection, with the same turn journal. The [two runnable probes](../experiments/responses/README.md) send synthetic inputs only. Neither changes the bot.

| Question | Result |
|---|---|
| Can we embed the Codex client? | Yes. The external Rust binary authenticated by API key, streamed PLUM and correctly repeated it via previous_response_id. |
| What did that cost in dependencies? | The ordinary Tokio WebSocket crate lacked the proxy feature required by Codex. Both upstream WebSocket forks had to be patched in the consuming manifest. The standalone build succeeded without building the whole Codex workspace. |
| Can the lighter client separate channel traffic? | Yes. Two creates went out before reading. The beta lane returned BETA while alpha required a lookup. Only alpha received PLUM and continued from its response ID. |
| Can we resume without provider state? | The probe closed the socket, serialized and restored the original messages, tool call and result, then opened a new socket with no previous ID. It reproduced PLUM without running lookup twice. This models a lost answer. It does not test process death or Discord delivery. |
| Do the cache fields survive typed serialization? | Yes. On a warm prefix the API reported 1,398 cached tokens and 605 new 30-minute writes. Both incremental continuation and fresh-socket replay reported 2,131 cached tokens. A prior cold request reported 1,398 12-hour writes. These are short live samples, not an expiry or monthly spend test. |

The [Codex request types](https://github.com/openai/codex/blob/24f95b8ce11b58453b2fc93c0c27e16b8a881034/codex-rs/codex-api/src/common.rs) at this revision expose a request TTL but no stream_id field on the create request. A client per conversation could work. The lighter client already covers multiplexing and explicit breakpoints without maintaining a fork. Embedding the full Codex harness would couple memory and tool execution to an agent built for coding.

### Transport contract

Use a single reader to route events to bounded per-turn queues. Assign an opaque stream_id per active conversation and serialize its turns. Keep previous_response_id only as a short-lived optimization. On reconnect invalidate all connection-local IDs. Rebuild from a bounded checkpoint and subsequent items, including completed tool outputs. Preserve the same tool definitions for continuation. Use store=false and keep a provider-specific journal for exact replay alongside portable history. Unknown optional events should be logged by type, never treated as success. Require a terminal success before marking a turn done.

Next, add a fakecord-backed adapter and inject disconnects before and after tool delivery. Compare WebSocket and HTTP costs and latency on the same workload. Validate the deployment's API project and Agents sandbox access separately. These probes used the local API key and did not exercise coding, GitHub or Render.

References: [WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode), [prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching), [async-openai](https://github.com/64bit/async-openai).
