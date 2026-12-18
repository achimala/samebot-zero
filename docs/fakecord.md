# Fakecord

The local Discord server speaks gateway WebSocket and REST to the same Rust binary that runs on Render. It starts a disposable PGlite database with pgvector over the Postgres protocol. A restart preserves this database until the scenario ends. Scripted Responses, Gemini, GitHub, Agents, Jev and Render endpoints use synthetic data. The bot child gets an explicit environment allowlist. No production database, guild or token is required.

Run `pnpm install --frozen-lockfile` and `cargo build --locked`. Rebuild after every Rust change. Store local inputs and recordings under fakecord-out/. They are evidence for review. Keep them out of application commits.

## A recording

Save this as fakecord-out/example/run.json.

```json
{
  "name": "Recover after a tool",
  "brain": {"replies":[
    {"match":"remember","steps":[
      {"tool":"remember","input":{"name":"tea","text":"jasmine"}},
      {"disconnect":true},
      {"say":"saved"}
    ]},
    {"match":"recall","steps":[
      {"tool":"search_memory","input":{"query":"jasmine"}},
      {"say":"found $result"}
    ]}
  ]},
  "steps":[
    {"say":"@samebot remember"},
    {"waitIdle":true},
    {"restart":true},
    {"say":"recall","replyTo":"last-bot"},
    {"waitIdle":true},
    {"expect":{"message":{"from":"samebot","contains":"jasmine"}}}
  ]
}
```

```sh
pnpm fakecord run fakecord-out/example/run.json --record fakecord-out/example/before
# Change the bot and rebuild it.
cargo build --locked
pnpm fakecord run fakecord-out/example/run.json --record fakecord-out/example/after
```

Open replay.html in each directory. Inspect trace.jsonl for model requests, actions or unknown routes. The CLI fails on unmet expectations, early exit, unknown routes or bot errors. Optional GIF and MP4 rendering also needs Playwright with Chromium. After reviewing all files for sensitive data, use `pnpm fakecord publish PR_NUMBER fakecord-out/example/before fakecord-out/example/after` to publish the evidence on the recordings branch.

## Other inputs

- Scripts can delay in milliseconds, invoke a tool, disconnect the socket or answer. Use `$result` to echo the previous tool output. Set decisions by name and probability. Default probabilities are zero.
- Use `as` and `channel` to vary the sender and destination. Fakecord's owner is anshu. Simulated PRs start at 101. Set checks to success, failure, pending or none with `{"checks":"success","pr":101}`.
- Use `slash` and `options` for commands, `click` with a custom ID for buttons, and `editImage` for an edit modal. See ScenarioStep in src/fakecord/scenario.ts.
- `pnpm fakecord up` starts an interactive instance. See scripts/fakecord.ts for the control commands. `--brain real` sends chat to the real Responses API with OPENAI_API_KEY and can incur charges. Use synthetic data. Coding sessions, GitHub, storage, decisions and media stay local.

## Terminal chat and memory evaluation

Both commands run the Rust worker against a new local Fakecord server and temporary database. They never read production notes or write recordings. **By default, these commands use the real OpenAI API and incur charges.** Set `OPENAI_API_KEY` in the environment or `.env`. Only use synthetic messages, notes, questions and answers. The grading model also receives the expected answers. Add `--offline` to exercise the worker with scripted replies and no model calls or grades.

Paid local chat here and in `pnpm fakecord --brain real` defaults to Terra. Use `CHAT_MODEL=astra pnpm brain` for the worker's production chat setting. Memory evaluation has a separate grader, which still defaults to Astra. Choose `--judge gpt-6.1-terra` for a lower-cost check. These commands are separate from the history trial's spending record. The history runner sets its models explicitly from its own flags.

```sh
pnpm brain --channel lunch --as alice
pnpm brain --offline "hello" "what did I just say?"
```

Interactive chat takes one message per line. Use `/ctx <text>` to add background without requesting a reply, `/new` to open an empty conversation, and `/quit` to exit. Positional messages run in order. Sessions last until the command exits.

For a memory check, save an array like this in `fakecord-out/questions.json`.

```json
[{"asker":"alice","q":"What do I drink?","answer":"tea","recall":["likes tea"]}]
```

Optional `fakecord-out/notes.json` uses the original note shape.

```json
[{"path":"/channels/lunch.md","content":"Alice orders tea."}]
```

```sh
pnpm memory:eval fakecord-out/questions.json --channel lunch --notes fakecord-out/notes.json --offline
```

Each question runs twice in isolated channels. The second receives the supplied notes and any per-question `recall` through the worker's usual speaker lookup. Offline mode verifies that supplied recall reaches the request and reports the input block counts. Remove `--offline` for per-case verdicts and totals. Use `--judge MODEL` to choose the OpenAI grader.

## Guild search demo

After building the worker, run these commands to replay a scripted search.

```sh
pnpm exec tsx scripts/history-demo.ts fakecord-out/history
pnpm fakecord replay fakecord-out/history
```

The script seeds Bob’s orchard picnic message and 120 newer updates before recording. It asks for yesterday and today in UTC and quotes the worker’s actual result using `$result`. Look for one linked hit and the `messages.search` route. Normal startup backfill can also read recent messages.

Fakecord models the bot’s single-channel, single-author search subset with exclusive snowflake bounds, nested newest-first hits and a simplified ordered token match allowing two intervening words. Discord controls tokenization and ranking in production. The parity tests inspect the outgoing query, paginate a thread, fetch context, revoke access and inject foreign hits, 202 indexing responses and 429 rate limits.

## History trials

Build with `cargo build --locked`. Start local Docker. [The trial runner](../scripts/history-trial.ts) always creates a temporary pgvector PostgreSQL 17 container on loopback, with a random password, tmpfs data and Docker logging disabled. The worker gets only local Discord and database endpoints. These tests never use the production database. The first run may need to download `pgvector/pgvector:pg17`.

Start with synthetic input. The first two commands use no live models. The second runs the existing binary integration scenarios on PostgreSQL in place of PGlite. The remaining commands are individual paid scenarios. Choose the ones that exercise the change.

```sh
pnpm history:trial --isolated --rows 600
FAKECORD_POSTGRES=docker pnpm exec vitest run src/fakecord/{archive,parity,background}.test.ts
pnpm history:trial --models --case statistics
pnpm history:trial --models --case links
pnpm history:trial --models --case combined
pnpm history:trial --models --case combined --repeat
pnpm history:trial --models --case recall --isolated
pnpm history:trial --models --case semantic
pnpm history:trial --models --case semantic --repeat
pnpm history:trial --models --case study --repeat --interrupt running
pnpm history:trial --models --case race --rows 4500
pnpm history:trial --models --case revoke --rows 4500
pnpm history:trial --models --case revoke --rows 4500 --interrupt dispatch
pnpm history:trial --models --case revoke --rows 4500 --interrupt disable
```

`--models` enables live Responses, note embeddings and private hosted jobs and incurs real charges. Provide `OPENAI_API_KEY` in the environment or the ignored local dotenv file. Use a separate test project with billing controls when available. Different keys can draw on the same project balance. Use only synthetic text in `--question` and local recordings.

The trial defaults to Terra for all three roles. To check the [worker defaults](rust-runtime.md#context-and-cost), set all three explicitly. For example, these alternatives ask the same paraphrased question on 100,000 synthetic posts.

```sh
pnpm history:trial --models --case combined --repeat --run-usd 0.35
pnpm history:trial --models --case combined --repeat --run-usd 0.48 \
  --chat-model astra --background-model sol --reader-model terra
```

For a synthetic `--question` that requests a different background model, set `--expect-background-model` to the requested choice. This only checks the queued job and receipt. The model sees just the question and the normal tools. Check the answer yourself for custom questions.

```sh
pnpm history:trial --models --rows 3000 --run-usd 0.18 --background-model sol \
  --question "Use Terra for this background job. Count all the posts in the channel archive and link the first one." \
  --expect-background-model terra
```

[The trial budget](../scripts/history-budget.ts) defaults to **$3 cumulative**. Each invocation reserves the smaller of the unspent balance and `--run-usd` (maximum $3), rounded down to cents, as the disposable worker's monthly threshold. Live paired questions share that threshold. Each private session shares up to $2 with its readers. `--budget-usd` sets the total allowed including prior receipts in this checkout. Raising it deliberately permits additional spend. It does not add that amount on each invocation.

Check the ignored `fakecord-out/history-spend.json` for chat, host, reader and unresolved charges. A concurrent or abruptly killed run leaves a `.pending` file and blocks another paid trial. Confirm no runner is active and reconcile the pending allowance against provider usage and the last complete receipt before clearing the block. Do not discard unconfirmed charges. The local estimate cannot limit a provider invoice. In-flight work, missing receipts, embeddings, separate graders, other checkouts and other tools can add cost.

- Synthetic runs default to 100,000 messages. The script checks the sealed answer key against the actual Discord reply and files. Check the conclusions yourself in addition to the machine checks. The study writes its chart under `fakecord-out/`. A repeat substitutes a paraphrase.
- The links case reproduces a report that history stopped responding. It uses 2,500 synthetic posts with synchronization off and six widely separated one-word replies. Check that private delegation works even without a snapshot and that each previous post is quoted and linked, including any answer split between the initial reply and the follow-up.
- The combined case makes the requester change display names and share a name with another user. It checks the retrospective, reply times, original links and every value of the attached monthly CSV against independent SQL. The default population has a one-message winning margin. Use the default to catch a name collision or an accidentally counted question.
- The synthetic recall case uses 650 posts by default. Restart at the nightly maintenance deadline, check the live cursor and an embedded note, then move the fact out of recent context and ask for it. It also verifies 36 distinct replies across four concurrent conversations on the same worker. This crosses the provider's limit on distinct WebSocket stream IDs.
- Use `--case semantic --interrupt response` to kill the process before the answer transaction commits, `saved` after commit or `submitted` during result acknowledgement. `upload` stops the worker after the first file part and `running` stops it after the initial message is sent. Only synthetic runs can use these faults. The worker has no test crash endpoint. Review dispatches, overlap, recoveries, unsettled calls, citations and final deliveries. An ambiguous billable call must never be blindly retried.
- `--case race` requires more than $2 remaining and holds the real reservation lock while two jobs queue. `--case revoke` removes the original requester's access across a restart after inference. Add `--interrupt dispatch` to remove that access while the worker waits on the first paid reader reservation. The worker stays running and must send zero reader requests. Use `--interrupt disable` to restart without the channel enrolled while the requester retains access. All revocation cases inspect the ledger and check that the hosted sessions return 404 after cleanup.

### Optional live Discord reads

Use only with authorization to read the configured main channel as the configured owner. The adapter needs `DISCORD_TOKEN`, `DISCORD_APP_ID`, `MAIN_GUILD_ID` and `MAIN_CHANNEL_ID` in the launcher's environment. Supply them through a trusted local secret source. Keep them out of arguments, scripts, fixtures and output. `--discord` alone does not enable live models. Running both switches sends private data to OpenAI for processing.

```sh
pnpm history:trial --discord --rows 200
pnpm history:trial --discord --models --case quick --rows 200
pnpm history:trial --discord --models --case native --rows 200
pnpm history:trial --discord --models --case statistics --rows 2000
pnpm history:trial --discord --models --case combined --rows 3000 --repeat
pnpm history:trial --discord --models --case semantic --rows 100000 --repeat
```

After the bounded run, use the [full-channel command with the release models](history-rollout.md#1-verify-the-candidate-without-production-writes) only if both walks can reach the beginning without disrupting the production bot. The first question requests independent readers. The paraphrase asks the same substantive questions without suggesting a method. The paired trial requires an independently verified empty page, at least two settled reader calls per question, fresh citations, the leading human author's count and a link per third, exact reply statistics and a monthly CSV matching SQL. The trial checks the actual delivered posts and attachment in memory, omitting the acknowledgement. Its sample of pending charges gives a lower bound on simultaneous calls when every call settles. A wrong answer fails the trial even if the other wording passes. Inspect qualitative claims separately.

[The adapter](../scripts/history-discord.ts) binds the guild and channel before the worker starts. It resolves the owner digest against the guild owner and recent authors, then uses the normal Discord permission checks. An unresolved identity stops the trial. Only fixed-origin, scoped Discord GETs can reach production. The gateway and all writes stay local. The worker uses a random Fakecord token. Local control routes, traces and recordings are off. The isolated model surface excludes public web and network jobs. Never redirect live inputs to a recording.

Use whole pages of 100. A preflight freezes the upper message ID for both walks. At the requested limit the adapter interrupts the scan so a partial collection stays partial. A second walk compares every retained ID, timestamp, author, text, edit and reference. Changes between reads fail the comparison. Allow about an hour per 100,000 raw messages for both walks together, plus model time. Run one at a time because it shares Discord quotas with the real bot. Stop on sustained contention. For live `--repeat`, both questions use the same database and budget. Local trial messages are removed between them. The log contains only aggregates. Check [the verification record](history-verification.md) for interpretation.

For an approved rollout copy, add `--save-seed` to a fresh `--discord --rows all` run. It writes the source after independent verification, before any test question. Keep the encrypted file and matching key as described in the [operator plan](history-rollout.md#3-backfill-the-main-channel). A subsequent run with `--from-seed "$SEED"` installs that file in fresh PostgreSQL, then runs the actual worker and compares all newer pages to Discord. It still verifies first, middle and last samples and checks every cited source. This is a fast repeat on a known base. It cannot establish that every old post remains current. The options are mutually exclusive.

```sh
pnpm history:trial --packaged --discord --rows all --save-seed
pnpm history:trial --packaged --discord --rows all --from-seed "$SEED"
```

For human review, add `--review` to a combined model trial in a **private, unrecorded terminal**. Try the synthetic case first. The runner checks for a controlling terminal and `/usr/bin/less` before starting. After successful delivery checks and cleanup, a local pager shows a sample drawn independently by time period, each answer and the cited posts with neighbors. Review the sample for recurring views, disagreements and counterexamples before reading the answer. Check account identity, chronology, uncertainty, humor, and whether the evidence warrants the claimed prevalence. Press `q` to leave. Record the verdict separately without quotes or personal details. Exiting the pager conveys no approval. Omit this option in automation, recordings and shared terminals.

Normal exit and a terminal interrupt stop the worker and database container. On interruption or failure the runner attempts to delete the private sessions recorded in its own disposable database, cancelling active work when needed. It checks for a 404. A forced kill, a missing session ID or a provider failure can bypass cleanup. Confirm any unresolved session in the test project before rerunning.

Add `--packaged` to exercise the release build through Render’s `node dist/index.js` entry point. The same Fakecord environment allowlist applies. Crash tests run the packaged `dist/samebot` directly because SIGKILL cannot be forwarded by the Node launcher.

```sh
pnpm build
pnpm history:trial --packaged --models --case statistics
pnpm history:trial --packaged --models --case semantic --interrupt upload
```
