# How the worker runs

The original [design and transport experiments](https://github.com/achimala/samebot-zero/pull/99) compared embedding the Codex client with using the Responses wire types. The worker uses async-openai types and tokio-tungstenite. Optional [personal coding accounts](coding-accounts.md) use Claude Managed Agents for approved coding tasks.

## From Discord to an answer

1. Take the existing database lease. Heartbeat every 15 seconds and exit if the lease is lost. A crashed worker leaves at most 90 seconds of lease time. A new deployment waits for the old lease before connecting.
2. Twilight receives gateway events. Check the guild, discard bot messages, acknowledge interactions and persist work by Discord ID. One event runs per channel, with up to 16 channels active. Postgres provides ordering and uniqueness. A local notification wakes the queue, with a five second polling fallback.
3. Record incoming text before deciding whether to answer. Direct mentions, replies to Samebot and DMs bypass Jev. For other messages, Jev sees up to 15 recent messages in chronological order with speaker and age. A [follow-up score](jev.md) of at least 0.55 can continue the conversation if Samebot spoke less than three minutes ago and only the current speaker has posted since. Replies to other people and quote-only posts are ineligible. Jev can also suggest a reaction or select a quote. Only the main channel contributes to the group scrapbook.
4. Assemble persona, channel notes, summary, recent messages, the new trigger and recalled facts. Send a Responses create with store disabled. A single socket reader routes terminal events by stream ID. Only completed outputs can run tools. Keep the previous response ID for the next call in the turn. On connection loss or an unavailable continuation, retry over HTTP with the full journal, including tool outputs and encrypted reasoning.
5. Reserve a tool call or outgoing post in samebot.actions before sending it. Store the result after success. If the process dies between those writes, report ambiguity or stop the job for inspection. Reissuing a paid job, publication or merge blindly would be unsafe. A network replay can still incur duplicate model charges.
6. On restart, resume queued and interrupted turns from saved items. Delete the turn journal and clear event data on completion or failure. The nightly cleanup prunes expired previews, seven-day event markers and 30-day action records. Permanent chat, summaries, notes, jobs and usage stay in Postgres. Gateway events the process never received cannot be recovered from this journal.

## Context and cost

Channel IDs scope history, summary, notes, scratch files and jobs. A thread can read the core notes and a short conversation seed from its verified parent. A DM stays separate. Recent input is capped at 50 messages and 24,000 characters. Keyword search covers chat. Notes support exact path, text and 512-dimensional vector lookup. The [feature map](parity.md) describes recall order and scope.

The stable prefix requests 12h retention. Recent history requests 30m. No artificial requests keep caches warm. Cache hits depend on the provider and the exact rendered text, including message ages. The Pacific clock schedules note consolidation at 4 am and morning art at 8 am. Consolidation reads outstanding messages in batches of up to 1,500 and commits the cursor with the summary and note updates. Human activity arms a 90-minute scrapbook timer in the home channel. Scheduled event keys prevent repeat posts for a given date or idle period.

`pnpm prod usage` groups returned usage by channel and model for the current database month. Cost is an estimate. Rates in rust/model.rs are per million tokens at $8 ordinary input, $0.40 cached, $10 short writes, $20 long writes and $40 output. Hosted sessions report cents. The threshold checks recorded costs before starting model calls and jobs. Concurrent work can exceed it. Embeddings, hosted search fees, unreported attempts, Gemini and OpenRouter charges are outside the estimate. Use project billing controls for actual spending limits.

## Operational boundaries

The daily jobs, Discord permissions, production database, live media models, token scopes and real GitHub writes need deployment-level verification. Fakecord exercises the gateway, Postgres queries and HTTP contracts locally. It cannot establish account permissions. A self-fix sandbox receives the public source snapshot, filtered logs and task, with network access for dependencies. It gets no production credentials. Inspect generated code and recordings before authorizing a merge.
