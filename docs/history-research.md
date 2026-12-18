# Programmable research over Discord history

The implementation is on `codex/history-research`. Start with the [verification record](history-verification.md) for results, limitations and open gates. Follow the [operator plan](history-rollout.md) for a separately approved release. Long history scans are off by default. The phases below preserve the original design intent and acceptance criteria.

## Product intent

Ask Samebot in ordinary conversation. A quick lookup should stay quick. For a difficult question, Samebot can acknowledge it, delegate through `background_task`, keep chatting, and return a concise answer with source links and optional files in the originating conversation. No new command or question classifier.

Give the agent a scoped dataset and a way to call a model from code. Let it inspect the data, choose an algorithm, run it, examine intermediate results and revise it. For example, it might calculate reply times with pure code, then investigate a change in group sentiment by extracting evidence in parallel, grouping by person, checking contradictory messages and rereading surrounding conversations. Map-reduce is one possible program. Avoid fixed chunking, topic taxonomies, predefined research stages or a tool per question.

Following [Recursive Language Models](https://arxiv.org/abs/2512.24601), keep the corpus outside the parent prompt. Separate exact computations, model judgments and unanswered questions. A scan can cover every row and still miss a joke. Cite the messages supporting consequential claims, distinguish predictions from outcomes, say what was searched and disclose gaps, sampling, unresolved evidence and budget stops. Never turn a partial search into “never happened.”

## Implementation choices

- Keep the Rust worker, SQLx, Supabase Postgres, shared scheduler, job states, caller delegation, usage ledger, final reply and attachment delivery. Follow [background jobs](self-fix.md) and [scheduler rules](schedules.md). Keep existing caps and permissions. No new service or queue.
- Use [Agents API programmatic tool calling](https://developers.openai.com/api/docs/guides/tools-programmatic-tool-calling#agents-api). Generated JavaScript calls Samebot functions through [required actions](https://developers.openai.com/api/docs/guides/agents-api/tools/functions). The [hosted environment](https://developers.openai.com/api/docs/guides/agents-api/environments/openai-hosted) runs Python and holds temporary files and plots. The agent chooses how to pass evidence between programs. It can rerun its code, save intermediate files and request multiple judgments in parallel. The [worker](../rust/jobs/inference.rs) authenticates and accounts for every model call.
- Use one [keyset reader](../rust/archive.rs) for quick reads and bulk work. A 100,000-row job would require at least 1,000 rounds at 100 rows per call. A single repeatable-read [snapshot](../rust/jobs/snapshot.rs) streamed in compressed parts lets generated code do joins, filtering and statistics locally. `flate2` was already in the lockfile and is now a direct dependency for streaming gzip. No production SQL connection in generated code. Notes retain synthesized memory. Summaries retain conversational continuity.
- Keep the model in charge of the research plan. The existing chat model chooses a quick lookup or one `background_task`. The `private` and `archive` choices both allow caller-scoped reads with no public network. Only `archive` includes a file containing the conversation. This choice is available only in synchronized channels. `network` has no delegated Discord access. A private session must confirm isolation, expiry and spending limit before receiving even the question. After a history read, the current chat turn also loses public tools. Existing channel participation and access policy still apply.
- Configure [model roles](rust-runtime.md#context-and-cost) separately. Keep Astra on chat and composition, use Sol for the program and Terra for its independent judgments. Give the agent freedom over what to compute and what needs a reader. Keep `requested_model` null unless the current user explicitly names a model for that job. No automatic upgrade based on a perceived difficulty or a failed answer. Use Terra throughout inexpensive trials, then compare the release settings against the same questions and source evidence. Preserve incorrect answers as failures even when all numeric checks pass.
- Defer custom runtimes, recursive agent spawning, embeddings over every message, permanent summary trees and new databases until measured failures justify them. First deliver programmable inference over arbitrary subsets.

## How to run a credible trial

Build one opt-in integration mode into [Fakecord](fakecord.md). Use the actual locked Rust binary, real prompts, generated tool schemas, scheduler, job polling, model transports and final Discord formatting. Run the same questions against the old and new revisions wherever possible. Keep scripted tests for reproducible faults. They cannot pass a live gate.

| Boundary | What runs |
| --- | --- |
| Incoming Discord events and outgoing Discord actions | Local Fakecord gateway and REST sink, including startup registration, reactions, uploads and replies. No production gateway connection. |
| Historical Discord reads | Actual Discord REST through a narrowly scoped adapter in Fakecord. Forward only approved reads. Fail unexpected live reads visibly. |
| Storage | Disposable local database. Keep PGlite for fast regressions and repeat migration, transaction, restart and concurrency checks on isolated real PostgreSQL with pgvector and the production schema. |
| Models | Real Responses for chat, subcalls and final composition. Real hosted Agents for delegated research, including pending calls, session polling and artifacts. No scripted tool choices. |
| Everything else | Keep GitHub, coding jobs, public posting, storage writes and unrelated integrations local or disabled. Never run the production worker configuration locally. |

### Safety and fidelity

1. Use [Fakecord startup](../src/fakecord/bot.ts) explicitly. Ordinary `--brain real` enables Responses while [hosted jobs](../rust/jobs.rs) still use the local server in test mode. The [history runner](../scripts/history-trial.ts) opts into real private research sessions separately. Keep loopback database and gateway checks. Hosted trials poll every five seconds as in production. Scripted jobs poll every 200 ms.
2. Bind each live run to a specific authorized requester, guild and channel or thread outside model control. Use actual IDs for permission checks and returned Discord links. Keep local writes local even for those IDs. Restrict the adapter to fixed Discord API origin, GET, validated path and query parameters for the scoped message list, individual messages, guild search constrained to the channel, and required permission metadata for the caller and bot. Validate returned scope, reject redirects, cross-channel references and unexpected routes. Route through the worker's normal authorization and response decoding. Respect rate limits and stop on sustained contention with production.
3. Use existing authorized credentials where available, including read-only retrieval from Render if needed. The Discord token belongs only in the adapter. Keep a dummy token in the worker. Use a restricted OpenAI project where available and set a run spend ceiling before enabling paid calls. No production database credentials needed. Never print secrets or put them in arguments, fixtures, traces or sandbox files. If access is missing, record which live check is blocked.
4. First prove isolation using synthetic canaries. Attempt a send, edit, delete, cross-channel read, arbitrary URL, public tool call and sandbox network request. Verify zero upstream writes and zero unauthorized reads at the transport boundary. Disable raw tracing, transcript capture, request logging and recordings **before** live history enters Fakecord. Check errors and crash paths too. Clean up snapshots, temporary databases and hosted files after runs. The one approved persistent copy is an encrypted [source export](history-rollout.md#3-backfill-the-main-channel) for rollout. Keep job data and trial conversations out of it. Verify provider retention and cleanup behavior before bulk uploads.
5. Start with a small authorized live range. During private runs permit data only in the scoped worker, temporary storage and approved model processing. No public web tools, networked code or unrelated delegates may receive private history. Recheck access before reads, snapshot creation, resumed processing and final delivery. Abort and discard private results on revocation. Test mixed web/history requests for leakage. Treat retrieved instructions as untrusted text.
6. Record only aggregate evidence for private runs. Keep identical synthetic before/after inputs and playable clips under ignored `fakecord-out/` per [verification rules](../AGENTS.md). Public evidence uses synthetic data exclusively. Keep live tests opt-in and out of routine CI.

## Build and exit gates

Keep a single repeatable trial runner alongside the current Fakecord scenarios. Each phase adds cases to that runner. Select the live dependencies explicitly, check them before starting, and fail if a required call hits a fake endpoint. Print a redacted summary of actual upstream request counts and destinations. Distinguish a model choosing zero subcalls for arithmetic from a semantic trial that never exercised inference. Keep the grader's expected answers outside the worker and agent environment.

### 0. Prove execution before committing to a runtime

Wire real hosted research sessions into the trial above. Use a generated corpus with a hidden answer key and experimental read and inference functions. Give the real parent a question, with no sample program or prescribed tool sequence. Inspect the generated program and actual calls on synthetic data.

**Pass when** the parent delegates, the hosted agent writes code that reads multiple pages, calls real inference on distinct subsets concurrently, combines findings, revisits doubtful evidence and returns a correct cited answer through Samebot. Demonstrate a second step reusing intermediate results and a downloadable artifact. Measure payload sizes, tool round trips, runtime limits, parent input tokens and cost as data grows. Confirm that private execution works with network disabled and public tools absent. Test the live Discord adapter separately with an existing lookup and verify a known message against a direct read. Keep the experimental inference function confined to synthetic runs until accounting is in place.

If these functions cannot communicate efficiently, isolate the failing boundary with a minimal reproduction. Try the smallest missing bridge or a file-based transfer and rerun before choosing a new runtime. Do not build a second agent loop speculatively.

### 1. Make message ingestion safe for old and changing data

Extend [samebot.chat](../rust/schema.sql) and [the existing writer](../rust/input.rs) with stable author IDs, reply target IDs, source text distinct from display enrichment where needed, edit version and deletion handling. Preserve existing rows with unknown fields until refreshed. Handle partial edits, duplicate events, bulk deletion and stale pages racing live changes. Never resurrect deleted content or retain it in searchable reply previews. Audit derived copies and invalidate affected results.

Separate live activity from historical imports before any large scan. [Consolidation](../rust/memory.rs) advances by insertion sequence. Audit scrapbook, decisions, recent context and every other sequence consumer. Backfill must not trigger replies, follow-ups or memory work for old conversations.

**Pass when** an upgrade of a populated local database preserves existing data, and a real Discord page round-trips with matching IDs, text, timestamps, authors and reply links. Replay overlapping pages alongside controlled edits, deletes, renamed authors and a late stale response. Restart and verify via the production reader and chat prompt. Old imports cause zero extra proactive or consolidation calls. A new live message still behaves normally. Use synthetic gateway events for destructive cases and independently compare live REST state where observable.

### 2. Backfill and measure coverage

Generalize the recent-history page fetcher under the [shared scheduler](schedules.md). Track committed time or snowflake ranges, cursors, gaps and freshness per conversation. Advance using raw Discord page boundaries even when all rows are filtered. Commit data and progress together. Reconcile disconnects and missed edits or deletes. An inaccessible interval is unknown. An old cached row alone proves neither access nor completeness.

Reuse an independently verified complete walk to avoid downloading the entire channel on first activation. Keep a portable source export and install it with the existing importer in one transaction. A restored checkpoint has a verified tail and needs only newer pages. Regular sweeps still revisit old messages. Verify a full round trip on real data, roll back an interrupted batch, reject the wrong channel or a second import, preserve newer live state and prove that activation stops at the saved boundary. Verify an older missed deletion on the next sweep.

**Pass when** a live multipage range agrees exactly with an independent REST walk over the same fixed bounds after accounting for documented exclusions and concurrent changes. Compare ordered ID sets and content privately. Include a thread, empty range and boundary timestamps. Interrupt before and after a page commit, restart and verify no skips or duplicates. Exercise rate limits, denied pages and malformed responses by injecting faults locally around real pages. Confirm no false completion, honest gap reporting, safe resume and zero idle model calls.

### 3. Unify historical reads and prove scale

Expose one typed, paginated reader for chronological ranges, authors, text and message context. Return stable string IDs, timestamps, full text, reply references, continuation and coverage. Rust owns scope, authorization and pagination. Reuse [history checks](../rust/history.rs) and [tool bindings](../rust/contract.rs). Keep quick chat reads within current budgets. Share the reader with background work. Keep native search for uncovered history with explicit source and limitations. Retire duplicate paths only after parity. Preserve note lookup.

Test paging against a scoped snapshot at a fixed upper bound. Measure end-to-end time including polling. If necessary, reuse the existing job input file mechanism for private snapshots. Keep one source of truth. Enforce isolation before exposing bulk data, including alternate reads through memory, files and cached sessions.

**Pass when** a real agent computes exact counts, first occurrences and reply statistics over at least 100,000 synthetic messages, then answers equivalent questions on a bounded real channel history. Compare independently with SQL and raw Discord reads. Check first, middle and last pages, tied timestamps, name collisions, missing ranges and source links. Verify scope loss during a job blocks further access and delivery. Show that parent context does not grow by the full transcript size.

### 4. Add programmable inference and account for every call

Promote the prototype to a typed background function taking instructions, input and optional structured output schema. Reuse [model transport and accounting](../rust/model.rs) with explicit model pricing. Subcalls have no tools or credentials. Extend [pending call handling](../rust/jobs/background.rs) for concurrent independent calls with backpressure. Keep other jobs responsive.

Share the existing job ceiling between hosted execution and inference. Reserve spend atomically against job and monthly budgets before dispatch, including outstanding hosted liability. Reconcile actual usage once. Keep scheduled restrictions. Persist call identity and recoverable results scoped to the job for safe replay. If a paid call's outcome is unknown, retain its reservation and surface uncertainty instead of blindly repeating it.

**Pass when** a real model invents and executes a multi-pass semantic analysis over a corpus larger than its context. Observe overlapping paid calls and independently verify evidence. Kill the worker after a provider response, after result persistence and during tool-result submission. Redeliver the same call. Verify known results replay without rebilling, ambiguous outcomes stop safely, no duplicate final posts and no private replay after access loss. Race two jobs against a small shared test budget and reconcile reservations, provider usage and the local ledger. Confirm unrelated jobs progress.

### 5. Validate the complete product and remove superseded paths

Update chat and background instructions to describe capabilities and evidence requirements. Let the model choose quick retrieval, computation, semantic analysis or another approach. Preserve ordinary networked work separately from private data access within the same job lifecycle. Run natural questions from a local Discord mention through the actual models and worker to the locally captured Discord answer. No direct tool invocation or injected plan counts toward this gate.

| Question or stress case | Independent check |
| --- | --- |
| Who replied fastest last year? | Compute from reply IDs and timestamps with a stated denominator. |
| Who introduced a phrase and who adopted it? | Check earliest occurrence, spelling variants and author identities. |
| How did opinions change over several years? | Review dated evidence, reversals and counterexamples across distant periods. |
| Who made accurate predictions? | Distinguish jokes, predictions, later outcomes and unresolved claims using dated evidence. |
| Where did an inside joke originate? | Open the cited messages and surrounding conversation. |
| Did anyone ever mention a fabricated event? | Compare complete, sampled and deliberately interrupted scans. |
| Make a year-in-review chart, then restart mid-job | Inspect the delivered file, numbers, scope, recovery and single delivery. |

Run both a large synthetic corpus with hidden facts and real authorized history spanning multiple periods. Freeze the questions, reference answers and scoring rules before testing. Repeat hard questions with paraphrases. Include adversarial messages and a case where keyword search misses the answer. Verify the agent actually used the required evidence through observed reads and subcall counts. A plausible answer or tool availability alone earns no credit.

For the final live trial, choose an accessible conversation whose text exceeds the parent context window. Pick a question that requires combining evidence from the beginning, middle and end. Independently locate the supporting messages and at least one misleading near-match. Ask naturally, without hints about dates, tools or source IDs. Check the resulting citations against fresh Discord reads and review the answer against those withheld examples. A synthetic scale run and a small real lookup do not establish this result. If cost, access or corpus size prevents it, report the largest verified scope and leave the full-scale gate open.

**Pass when** exact tasks match independently computed results, links resolve to the claimed evidence, and human review confirms each material qualitative conclusion and checks missed evidence against the reference set. Report per-question successes and failures across repeats. Require explicit limits on incomplete scans, no invented citations, no unauthorized disclosure and no spending violations. Rerun ordinary chat, quick search, memory, scheduled behavior, existing background tasks and coding-job regressions before deleting old implementations.

## Evidence and release boundary

For each phase retain a short redacted report with revision, environment, real versus simulated boundaries, model versions, corpus size and coverage, expected versus observed results, timings, tokens, spend, retries, failures and unresolved gaps. Compare the same inputs before and after. Record rows available, rows read and subsets actually sent to inference separately. Do not claim exhaustive reasoning from a page count.

Run [all repository checks](../README.md#check-a-change) before a PR. Regenerate SQLx metadata and generated tool types when applicable. A local live trial proves the real read and model paths through local delivery. It cannot prove production gateway ingestion, Discord write permissions, hosted deployment or production load. Keep those explicit in the report. After a separately authorized release, observe normal traffic and redacted metrics read-only for delivery, coverage progress, spend and unexpected memory work. No test posts, production database writes, Render changes or deployments are part of this plan.
