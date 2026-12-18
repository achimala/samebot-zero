# Rolling out historical research

Operator plan for a separately authorized release. No production change is part of the local verification. See the [design](history-research.md), [evidence and open gates](history-verification.md) and [runtime](rust-runtime.md).

**Local validation passed** for the [paired real questions](history-verification.md#paired-questions-on-the-full-main-channel) and [seeded activation](history-verification.md#restoring-the-main-channel). Review the qualitative claims and production readiness before enabling history. Trial runs [share a local allowance](fakecord.md#history-trials). Check its remaining balance and project headroom before any rerun. Stop if the project rejects a call.

## Release shape

Use the current Render worker, its Discord lease, its [scheduler](schedules.md) and the existing Supabase Postgres database. Docker is for local verification. Start with the [verified main-channel export](#3-backfill-the-main-channel) and let the worker catch up from its newest raw message. Other channels can start directly from Discord. The export is an input to the existing import command. The worker needs no new service, disk, token or runtime dependency. Never restore the trial database into Supabase.

`HISTORY_CHANNELS` is an explicit list of numeric guild channel or thread IDs separated by commas. Empty disables the long walks, `history` and bulk attachments. It does **not** disable the new edit/delete handlers, the native Discord tools, existing recent history, the transport fix or the separation between private and networked jobs. A listed conversation starts both reading and serving the partial archive. There is no hidden indexing-only mode. Get approval for private model processing and data retention before enabling even one channel.

## Capacity estimate

The existing service reported one worker, 0.5 CPU and 512 MiB. In the 24 hours ending at 18:45 UTC on 17 December, Render's ten-minute memory samples across revisions had a median of about 32 MiB, a 95th percentile of 43 MiB and a maximum of 58 MiB. Sampling can miss short peaks. Verify the current allocation again at release.

At 20:13 UTC on 17 December 2026 a read-only preflight found `4e804c4` deployed, Postgres 17.6 with pgvector 0.8.0 and no archive schema. The database reported 12 sessions and a 60-connection server setting. The pooler's limits and available connections must be checked separately. The database occupied 1.16 GiB. The chat table and indexes were 8.77 MiB with about 12,060 rows across conversations. The main channel held 8,771 rows spanning 197 days, including 28 previews. No active jobs, turn journals, queued or running events or invalid chat indexes were observed. This was a point-in-time aggregate check. It did not read message bodies or exercise production DDL. Recheck before deployment.

At 20:25 UTC the main channel had 8,773 rows, 37 notes and 187 messages past its existing summary cursor. There were 233 IDs outside the Discord numeric format. Preserve those legacy rows. A synchronized snapshot requires a verified author ID. Do not guess identities or equate raw table size with Discord coverage.

The saved walk covered **220,860 raw messages**, with 206,229 retained. The encrypted file is 8.1 MiB. Its [local import](history-verification.md#restoring-the-main-channel) took 2.2 seconds with a fresh 76 MiB chat table and indexes. Include network latency, lock contention, existing indexes and WAL in the real import estimate. Allow around one hour for each full sweep, including one second per 100 raw messages plus requests, retries and any missing-ID checks. The worker does one pass. The second independent walk is for testing. Leave database headroom for live rows and indexes, WAL, backups, rebuilds and growth. The local table size cannot establish free space in Supabase.

Linux worker peaks across the [handoff rehearsals](history-verification.md#worker-replacement) reached 56.7 MiB. A separate run at the same allocation peaked at 55.2 MiB in a 225,001-post synthetic run with live models, a three-part upload, overlapping reader calls and concurrent chat. Database and Discord simulator memory are separate. Verify real deployment peaks, especially during concurrent work and media processing.

Check Supabase write-ahead log (WAL) volume, replica lag and backup quotas as well as table size. In a [synthetic overnight rehearsal](history-verification.md#daily-synchronization-on-a-continuous-worker), local PostgreSQL produced about 217 MiB of WAL through the initial load and another 14 MiB during the second sweep. The table and indexes stayed at 94 MiB between those samples. Allow space for transient writes and confirm actual usage before adding another conversation.

A job requesting `archive` receives the entire eligible transcript for its conversation. Ordinary `private` jobs have individual lookups without the attachment. Snapshot transfers run one at a time, holding one read transaction while uploading. Check connection capacity, long transactions and idle-in-transaction timeouts as well as CPU and memory. Jobs can execute concurrently after transfer. Job spending reservations cover hosted execution and model judgments. Chat and final composition count separately. [Hosted spend control](https://developers.openai.com/api/docs/guides/agents-api/sessions/manage) is best effort, so leave room for in-flight work.

## 1. Verify the candidate without production writes

1. Pin the candidate commit and record the current Render deployment commit, worker configuration names, running instance count and rollback build. Avoid copying values or message bodies to tickets. `main` deploys automatically. Keep the candidate on a branch until release approval.
2. Run the [repository checks](../README.md#check-a-change), `pnpm build` and [history trials](fakecord.md#history-trials) on the exact candidate. Use a disposable pgvector database and the old binary to populate messages, replies, a note and job state. Start the candidate with sync off, then on, then off again. Verify the old rows and ordering, reply invalidation, a restart mid-walk and zero model work from the import. Rehearse the disable path before rollout.
3. Use trusted aggregate database inspection to verify free space, connections, pgvector, backups, restore procedure, lock duration and the slowest queries on representative data. Confirm the worker role can run [the idempotent schema](../rust/schema.sql). Review access to the private schema, replicas and backups. Neither the production database nor its quotas are validated by a local container.
4. Confirm the bot's Message Content intent, View Channel and Read Message History in the selected guild channel. A thread needs its own ID, readable parent and, for private threads, membership. Check access to Responses, input token counting, hosted Agents, file transfer and all [three models](rust-runtime.md#context-and-cost) in the actual project. Unset `CHAT_MODEL`, `BACKGROUND_MODEL` and `READER_MODEL` select Astra, Sol and Terra respectively. Confirm any explicit settings match the intended release. Set project billing safeguards. Keep the bot's current monthly budget.
5. Check for outstanding queued, starting, running or publishing jobs, running messages and turn journals. Drain delegated work before the change. Queued legacy jobs with a verified caller migrate to private. An already-running networked session cannot safely acquire private access. Expect the worker to stop it. Treat any incomplete publication or unknown charge as requiring inspection.

**Stop here** if access, storage headroom, restore readiness, live citations or privacy review are unresolved. A technical result on a local sample does not authorize a production import.

For the final local check, use an unrecorded terminal with the [scoped trial configuration](fakecord.md#optional-live-discord-reads) and a funded test project. First verify the copy and catch-up with no model calls. Set `SEED` to the verified local file. The paid check uses two fresh Discord walks, about two hours total, plus model and review time. To repeat the questions quickly with a previously verified copy, add `--from-seed "$SEED"` to the paid command. This only compares new pages, samples and cited sources with Discord. For a new complete export instead, add `--save-seed` to a fresh walk.

```sh
pnpm build
pnpm history:trial --packaged --discord --rows all --from-seed "$SEED"
pnpm history:trial --packaged --discord --models --case combined --rows all --repeat --review \
  --chat-model astra --background-model sol --reader-model terra --budget-usd 3 --run-usd 1.90
```

The first question requests independent judgments. Its paraphrase leaves the approach to the agent. Inspect each major claim against the cited messages, neighboring posts and the independent sample. If either run fails, preserve redacted counts and the failed stage. Diagnose the failure and check the shared budget before another paid run.

To replay the upgrade locally, build the baseline from this repository and preserve its executable separately. The [upgrade rehearsal](../scripts/history-upgrade.ts) creates its own loopback PostgreSQL database and supplies synthetic events to both real binaries. It also exercises the read-only operator commands against that database. Use a fresh local scratch directory.

```sh
base=$(mktemp -d)
git archive 4e804c4 | tar -x -C "$base"
cargo build --locked --manifest-path "$base/Cargo.toml" --target-dir "$base/target"
cargo build --locked
pnpm exec tsx scripts/history-upgrade.ts "$base/target"
```

## 2. Install the compatible reader first

Both the worker and optional accounts web process run the schema at startup, before the Discord lease. Sequence the upgrades. At the observed size, prefer running the approved schema once in a quiet window before replacing either process. Review the exact candidate SQL, rehearse DDL lock timeouts on a copy and use a recoverable backup. The migration restores old reply IDs from the previous preview format, changes event and job checks, adds message identity and origin, creates a checkpoint table and adds reservation and replay fields. It does not synthesize missing author IDs.

For the operator running the reviewed schema directly, `psql` can run it in one transaction using the approved production connection profile. The following command is for a future authorized release only. Use a session or direct connection. A busy lock should abort the transaction, as in the [local rehearsal](history-verification.md#applying-the-schema-under-load). Check blocking work and retry in a quiet window. Avoid terminating other clients to force it through.

```sh
psql -X --set=ON_ERROR_STOP=1 --single-transaction \
  --command="SET LOCAL lock_timeout = '2s'" --file=rust/schema.sql
```

For a large table, the operator can first apply the matching column additions for `chat.origin` (including its default and check), `chat.reply_id`, `usage.research_job` and `usage.replay`. Then build the following indexes **concurrently** outside a transaction. Check for invalid indexes after interruption. Finish with the repository schema, which recognizes the matching names. Do not let several old and new processes compete for DDL locks.

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS chat_snowflake
  ON samebot.chat (channel, lpad(id,20,'0'));
CREATE INDEX CONCURRENTLY IF NOT EXISTS live_seq
  ON samebot.chat (channel,seq DESC) WHERE origin='live';
CREATE INDEX CONCURRENTLY IF NOT EXISTS live_time
  ON samebot.chat (channel,created DESC,seq DESC) WHERE origin='live';
CREATE INDEX CONCURRENTLY IF NOT EXISTS chat_reply
  ON samebot.chat (channel,reply_id) WHERE reply_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS pending_answers
  ON samebot.usage (research_job) WHERE replay IS NOT NULL;
```

Release with `HISTORY_CHANNELS` empty. The existing build is `pnpm install --frozen-lockfile && pnpm build`, with `node dist/index.js` as the entry point. Keep one worker. Wait for `Connected to Discord` on the candidate after lease handoff. A Render build becoming live is insufficient. A crashed process may retain the lease for 90 seconds. Do not delete the lock to speed up the handoff.

**Proceed when** the schema and indexes are valid, normal chat and native history work, the queue drains, permissions still apply, there are no unexpected model calls and no scan started. Retain this archive-aware binary with an empty configuration as the fallback.

Before enabling the main channel, record the live backlog. The old production build failed its nightly updates on a nullable object in the model schema. The candidate fixes this. The next 04:00 Pacific run may process outstanding live messages and write notes even when sync is off. Check `memory consolidation failed`, usage and the cursor afterward. Avoid a manual reset. Preserve message order and existing summaries. Substitute the numeric channel ID through the operator's normal parameter binding in this read-only query.

```sql
SELECT count(*) AS outstanding_live_rows, max(c.seq) AS newest_live_seq
FROM samebot.chat c LEFT JOIN samebot.summaries s USING (channel)
WHERE c.channel = $1 AND c.origin = 'live' AND c.seq > coalesce(s.through, 0);
```

The new partial indexes replace the old full-table `samebot.history` and `samebot.chat_time` indexes for live readers. The startup migration leaves existing indexes intact. After every process uses the new schema, verify query plans and any external consumers before retiring those two old indexes concurrently in an approved maintenance step. Keep `words` for full-text lookup.

## 3. Backfill the main channel

### Install the verified copy with sync off

Keep the approved file under `fakecord-out/rollout/` and its matching key under `.fakecord/<file-name>.key` in the operator checkout. Both are ignored. The file contains one channel's message IDs, authors, text, timestamps, reply IDs and scan metadata. It excludes test events, replies to trial questions, jobs, notes, credentials, attachment URLs and images. The key stays on the operator machine. Use the numeric main channel ID. The first command authenticates and validates the file offline.

```sh
pnpm run import "$MAIN_CHANNEL_ID" "$SEED"
```

Check the date and retained count against the verified walk. Confirm the compatible release is active, the channel has **no** `history_sync` row and the approved backup is restorable. Only at the separately authorized release, set the operator's normal `SUPABASE_DB_CONNECTION_URI` for the intended database and run the following once.

```sh
pnpm run import "$MAIN_CHANNEL_ID" "$SEED" --apply
pnpm prod history "$MAIN_CHANNEL_ID"
```

The [import](../scripts/history-seed.ts) writes in batches of 2,000 in one transaction with a two-second lock timeout. It initializes the checkpoint and inserts missing history in `samebot.chat`. For legacy live rows with neither an author ID nor an edit version, it restores Discord's creation time, display name, author ID and reply target. It preserves enriched mentions and incorporates verified edits. It leaves known live observations, insertion order and tombstones intact. A duplicate checkpoint aborts the import. On an ambiguous connection failure inspect the database first. A rollback can leave sequence gaps. Never reset a sequence or remove a checkpoint to force a retry.

Before activation expect the saved raw and excluded counts, a newest ID, no older cursor and no completion time. Check a sample of imported rows, conflicts, tombstones and the outstanding live backlog. Check for normal traffic but no new jobs or notes attributable to the import. Treat a discrepancy as a stop condition.

### Enable one channel

Set `HISTORY_CHANNELS` on the worker to the single numeric value currently in `MAIN_CHANNEL_ID`. Never use a guild ID, wildcard or literal environment variable name. With a seed the first walk stops at the saved upper bound. Only the last page can overlap older history. An interruption during this catch-up restarts from the top with the same saved boundary. Existing edits and deletions that happened after capture and escaped live processing can remain stale until the first full reconciliation. Check these before broader enablement.

For a channel with no verified copy or checkpoint, skip the import and use this same setting. The worker walks raw [Discord message pages](https://docs.discord.com/developers/resources/message#get-channel-messages) newest first, 100 at a time, with a one-second pause per page in production. It rotates between configured conversations, honors [retry delays](https://docs.discord.com/developers/topics/rate-limits) and retries a failed page on a scheduler tick. A failure does not advance the boundary. A completely filtered page does.

- `scanned` counts raw messages in this walk. `excluded` counts skipped records, including nonconversation events, other bots, temporary previews and messages matching the existing credential filter. That filter only detects a specific key prefix. Treat all remaining content as sensitive. Retained rows may include empty text or Samebot. Counts can differ from the number of stored rows because of newer live traffic, tombstones and prior observations.
- `newest_id` is the committed upper bound. `before_id` is the next exclusive cursor. Messages and progress commit together. After an interruption the worker alternates older pages with a fresh pass from the top through the saved boundary to catch missed edits and deletions. The upper bound and revised counts publish when the ranges meet. During that pass, `last_page` can advance while counts stay flat. Further interruptions may reread newer pages.
- A null `completed` means incomplete coverage. A fresh walk needs an empty page with permissions rechecked. A restored walk already has a verified end and completes when its new pages meet the saved range. The date range includes the original start. A successful walk establishes visible coverage subject to Discord visibility, filtering and concurrent changes. An archive is a text source. It cannot recover deleted history or the contents of every attachment.

**Proceed when** progress advances without sustained rate limits, memory or connection pressure, missed reminders, unexpected consolidation, failed renewals or chat latency regression. At completion compare counts, dates and a set of source links with independent authorized Discord reads. Verify a quick lookup and a complex question with the operator in the same conversation. Review the citations, surrounding context, gaps and the final files. No automatic production test posts.

## 4. Keep it current and observe

Gateway creates use the normal live writer. Partial edits trigger a verified message fetch. Single and bulk deletions erase bodies, image references, author IDs and cached reply text, leaving a tombstone to prevent stale pages from restoring the message. A missing ID in a page needs individual confirmation of Discord's unknown-message response before erasure. Permission errors do not prove a deletion. A full reconciliation starts at startup, on a fresh gateway READY after session loss and on the next Pacific day once the previous walk finishes. A partial checkpoint first resumes with catch-up. A daily restart of the counters is expected.

Use the existing read-only commands in an operator terminal. On deployment set `RELEASE_SHA` to the approved commit and check that the new instance logged its own connection. Database commands require the usual database environment. Results contain internal IDs, so share only aggregates.

```sh
pnpm prod status
pnpm prod wait "$RELEASE_SHA"
pnpm prod logs -m 30 -w
pnpm prod history
pnpm prod jobs
pnpm prod usage
```

Useful read-only queries include the following. Run them after migration, outside the generated agent.

```sql
BEGIN READ ONLY;
SELECT origin, count(*) AS rows, count(author_id) AS attributed,
       min(created), max(created)
FROM samebot.chat WHERE channel IN (SELECT channel FROM samebot.history_sync)
GROUP BY origin;
SELECT pg_size_pretty(pg_total_relation_size('samebot.chat')) AS chat_and_indexes;
SELECT status, count(*) FROM samebot.jobs WHERE environment IN ('private','archive') GROUP BY status;
SELECT model, count(*) AS entries, sum(usd) AS reserved_or_pending,
       count(replay) AS awaiting_acknowledgement
FROM samebot.usage
WHERE model='hosted reservation' OR replay IS NOT NULL
   OR (research_job IS NOT NULL AND tokens='{}'::jsonb)
GROUP BY model;
ROLLBACK;
```

| Signal | Operator response |
| --- | --- |
| `quick history allowance used` | The turn reached four quick reads. Check for a private job, its completion and the final answer. This event alone says nothing about Discord responsiveness. |
| `Discord search retry`, `history page read`, `history coverage limited` | Distinguish a recovered retry from an exhausted 202 or 429. Check page size and indexing state. The archive emits coverage and continuation flags. No query text or source excerpts are needed. |
| `history scan failed`, stalled `last_page`, repeated 403, 429 or empty text | Check permissions, intent, Discord rate limits and checkpoint age. Account for a long catch-up interval. Pause expansion. Never set completion manually. |
| `history read failed`, a partial answer presented as exhaustive or a stale citation | Compare a fresh read and current access. Keep the question and source contents private. Disable that channel if the defect persists. |
| `private session cleanup failed`, `unconfirmed research inference` or a hold on a terminal job | Reconcile provider activity privately against the job and usage entries. A missing receipt is ambiguous. Do not clear holds, resubmit or delete evidence blindly. Confirm cleanup in the provider project. |
| `model request rejected` or `credit_balance_exhausted` | Check the provider code on the corresponding request. Pause paid trials and check project billing. A socket reset alone cannot identify the cause. Keep test and production credit separate where possible. |
| Lease warnings, gateway gaps, slow chat, DB queueing or memory pressure | Return to the compatible sync-off build. Inspect locks, query plans, active snapshot transactions, CPU and memory before resuming. |

Observe at least one subsequent reconciliation through normal traffic, a deploy or reconnect, and the next daily consolidation. Compare the next checkpoint with new events and check that historical imports did not generate notes, replies, scrapbook entries or a surprise cost spike. Add one approved channel or thread at a time, only if a round-robin sweep fits the operational window.

## 5. Pause or roll back

1. For a routine pause, drain private work first. For an access incident, revoke the affected access promptly. Stop new retrieval through the approved release process. Removing an ID stops future walks and bulk reads after restart. At the next poll the replacement worker stops unfinished `archive` jobs for that ID and attempts to reconcile and delete their sessions. Already-sent provider requests and Discord replies cannot be recalled by that setting.
2. Keep the compatible reader and schema. Clear `HISTORY_CHANNELS` or remove the affected ID. Wait for the lease and connection, then verify checkpoints stop advancing, native tools still work and protected jobs finish or stop safely. Old checkpoints may still appear in `pnpm prod history`.
3. **Never run the pre-archive worker against a backfilled database.** It cannot distinguish old imports from recent activity and cannot process the new event kinds. Roll forward with the compatible reader if possible. For a database incident, stop writers, restore to a separate database and reconcile events, usage, jobs, live rows and tombstones since the backup before switching. A blind restore would lose new messages and could reissue work.
4. Disabling synchronization is separate from deletion. Retain checkpoints for a safe resume. Any purge must have its own scope and approval. Review derived notes, summaries, prior replies, artifacts, provider retention and backups separately. Erasing source rows does not rewrite previously published or synthesized material.
