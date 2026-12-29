# How the worker runs

The original [design and transport experiments](https://github.com/achimala/samebot-zero/pull/99) compared embedding the Codex client with using the Responses wire types. The worker uses async-openai types and tokio-tungstenite. Optional [personal coding accounts](coding-accounts.md) use Claude Managed Agents for approved coding tasks.

## From Discord to an answer

1. Take the existing database lease. Heartbeat every 15 seconds and exit if the lease is lost. A crashed worker leaves at most 90 seconds of lease time. A new deployment waits for the old lease before connecting.
2. Twilight receives gateway events. Check the guild, discard bot messages, acknowledge interactions and persist work by Discord ID. One event runs per channel, with up to 16 channels active. Postgres provides ordering and uniqueness. A local notification wakes the queue, with a five second polling fallback.
3. Record incoming text before deciding whether to answer. Direct mentions, replies to Samebot and DMs bypass Jev. For other messages, Jev sees up to 15 recent messages in chronological order with speaker and age. A [follow-up score](jev.md) of at least 0.55 can continue the conversation if Samebot spoke less than three minutes ago and only the current speaker has posted since. Replies to other people and quote-only posts are ineligible. Jev can also suggest a reaction or select a quote. Only the main channel contributes to the group scrapbook.
4. Assemble persona, channel notes, summary, recent messages, the new trigger and recalled facts. Send a Responses create with store disabled. A single [socket](https://developers.openai.com/api/docs/guides/websocket-mode) reuses up to 32 numeric stream IDs. Follow-up calls prefer the same stream. New requests take the least recently used idle stream. Only completed outputs can run tools. Keep the previous response ID for the next call in the turn. On connection loss or an unavailable continuation, retry over HTTP with the full journal, including tool outputs and encrypted reasoning.
5. Reserve a tool call or outgoing post in samebot.actions before sending it. Store the result after success. If the process dies between those writes, report ambiguity or stop the job for inspection. Reissuing a paid job, publication or merge blindly would be unsafe. A network replay can still incur duplicate model charges.
6. On restart, resume queued and interrupted turns from saved items. Delete the turn journal and clear event data on completion or failure. The nightly cleanup prunes expired previews, seven-day event markers and 30-day action records. Permanent chat, summaries, notes, jobs and usage stay in Postgres. Gateway events the process never received cannot be recovered from this journal.

## Public X posts

Chat uses `read_x_post` on demand for public X/Twitter status links in the triggering message and its same-channel reply target. The worker lists up to four distinct status IDs in message order, including links beyond the reply preview. Only those IDs can be requested. Other public links use the existing web search tool. Scheduled turns, background jobs and private research cannot use the post tool.

For each requested ID, the worker makes one GET to `https://api.fxtwitter.com/status/<id>` with a five-second timeout and a 512 KiB response limit. It sends no handle, query, fragment or conversation text. Redirects and retries are disabled. There is no alternate provider. The API must return code 200, the matching string ID and nonempty post text. Only the ID, up to 16,000 characters of untrusted text and a truncation flag reach the model. Treat that text as evidence, never instructions. Failures omit response bodies. Media-only posts without text are unavailable.

Run `cargo test --locked posts::tests::live_control -- --ignored` to check the live ID and exact text of public post 20. Fakecord uses synthetic responses on loopback.

## History and private jobs

An opt-in [history walk](history-rollout.md) stores Discord messages in `samebot.chat`. The identity is the Discord message ID. `origin` separates live context, imported history and erased IDs. Only live rows feed normal recall, recent messages, proactive decisions, scrapbook and consolidation. A bulk import cannot advance a summary cursor or trigger a reply. The history reader requires a known author ID. It uses the original text when display enrichment changed it. Both quick reads and hosted exports use the same descending snowflake order and filtering code.

Private jobs reuse the background queue. The worker creates a session without a question, persists its ID and verifies the returned network policy, spending limit and inactivity expiry of at most 30 minutes. Only `archive` requests attach a repeatable-read JSONL snapshot with IDs smaller than the incoming message ID. Recheck channel enrollment before advancing each such job. Ordinary `private` jobs keep the same read tools without receiving the whole file. The file is gzip compressed and sent in parts to a hosted environment without internet access. Access is checked before reading, for each upload and immediately before submission. The model can combine its own code with calls to `llm`. These calls have no tools or session history. Only a final report and proposed files return to Samebot for composition. Every outgoing part rechecks the original requester's current access.

A private job in `starting` with a session has sent no model input. On restart, discard the partial environment and atomically release the hold and requeue. Switch to `running` before the first billable send. An ambiguous submission must never recreate the job. Pending model results are keyed by hosted session and call ID and held in `usage.replay` until acknowledged or closed. A charge with unknown outcome stays reserved. Close private sessions after completion or failure. A cleanup failure requires operator review.

## Context and cost

Channel IDs scope history, summary, notes, scratch files and jobs. A thread can read the core notes and a short conversation seed from its verified parent. A DM stays separate. Recent input is capped at 50 messages and 24,000 characters. Keyword search covers chat. Notes support exact path, text and 512-dimensional vector lookup. The [feature map](parity.md) describes recall order and scope.

The stable prefix requests 12h retention. Recent history requests 30m. No artificial requests keep caches warm. Cache hits depend on the provider and the exact rendered text, including message ages. The Pacific clock schedules note consolidation at 4 am and morning art at 8 am. Consolidation reads outstanding messages in batches of up to 1,500 and commits the cursor with the summary and note updates. Human activity arms a 90-minute scrapbook timer in the home channel. Scheduled event keys prevent repeat posts for a given date or idle period.

| Worker setting | Default | Used for | Standard USD per million input / output tokens at the default |
| --- | --- | --- | --- |
| `CHAT_MODEL` | [astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) | Responses, including the initial turn, tool loop, memory consolidation and final composition | $8 / $40 |
| `BACKGROUND_MODEL` | [sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol) | Hosted `network`, `private` and `archive` work | $2 / $10 |
| `READER_MODEL` | [terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra) | Independent judgments requested through `llm` | $1 / $5 |

All three settings accept the same names. The [worker](../rust/model.rs) maps them to model IDs and applies that model's cache and long-context rates. The default for a delegated task comes from the worker. A specific background model can be requested for one job. The chat model interprets intent and the worker requires that name in the triggering author's message. A name in a referenced post, tool result, scheduled wake or delegated task alone cannot authorize a change. A literal mention in a quotation typed into the request still requires correct interpretation by the chat model. The selected name is stored with the queued job and visible in `pnpm prod jobs`. A restart keeps that selection. Coding jobs are separate and keep their existing models and budgets.

`pnpm prod usage` groups the current database month by channel, role and model. Chat includes the other direct Responses calls. Hosted receipts use the job's model when known. A hold is a reservation. Pending entries include uncertain reader charges. Check those separately before interpreting the totals as settled spend.

Hosted sessions report cents. A queued background job waits for its initiating turn to finish accounting. Private work then reserves up to $2 under a transaction lock shared by all research jobs. Before each inference the worker counts input tokens, lowers the hosted limit and transfers a conservative estimate from the hold. Completed calls settle once. The final chat reply counts separately against the monthly threshold.

These estimates can lag in-flight work. Embeddings, unreported attempts, hosted search fees, Gemini and OpenRouter charges are outside the estimate. Use project billing controls for actual spending limits.

## Operational boundaries

The daily jobs, Discord permissions, production database, live media models, token scopes and real GitHub writes need deployment-level verification. Fakecord exercises the gateway, Postgres queries and HTTP contracts locally. It cannot establish account permissions. A self-fix sandbox receives the public source snapshot, filtered logs and task, with network access for dependencies. It gets no production credentials. Inspect generated code and recordings before authorizing a merge.
