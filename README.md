# Samebot

Samebot is a Discord bot for one server and its members' DMs. A Rust worker owns the Discord connection, chat history, model calls, tools and job queue. Postgres with pgvector holds its state. The simulator and operations scripts use TypeScript.

- Mention samebot, reply to it or DM it. Ask it to remember a preference, search earlier messages, react, create media or research a question.
- Ask Samebot to [schedule a future turn](docs/schedules.md). Ask “what’s scheduled here?” or “how much have automations spent this month?” to check on them.
- Ask Samebot to file a GitHub issue. The issue will be public. Keep private details out of the request.
- The owner and members with [linked Claude coding accounts](docs/coding-accounts.md) can start a fix. Ask “Samebot, can you fix #42?” or reply “Can you implement this?” to a filed issue. Samebot posts recordings and a PR in a thread. The owner can request changes, merge after CI or open a revert PR.
- Run `/img`, `/video`, `/gif`, `/emoji`, `/gifemoji`, `/rememberimage` or `/debug`. Generated attachments carry the prompt in alt text. Edit makes a new version and appends the edit instructions to that history. React with 🤖 to make an emoji preview.

See the [feature comparison](docs/parity.md) and [test inventory](docs/parity-tests.md) for the behavior carried across the Rust rewrite.

## Searching older Discord conversations

Ask in the server channel or thread you want to search, for example “Find Bob’s orchard picnic plans from last April and link the messages around the decision.” Local recall uses `search_memory`. On demand, `search_history` uses Discord’s [Search Guild Messages](https://docs.discord.com/developers/resources/message#search-guild-messages) with bot authentication. Scheduled turns cannot use history tools. Guild search is unavailable in DMs.

For a larger question, try “Who actually changed their mind about overnight travel? Check the jokes and counterexamples, link the original posts and give me the evidence in a CSV.” In a synchronized channel, `history` reads full text by author, date, message ID or full-text query. The agent can delegate longer work through the existing `background_task`. When the agent selects `archive`, its private session gets a point-in-time copy, runs its own code and can ask independent language models about selected excerpts. Ordinary private jobs receive no bulk attachment. Files and conclusions return to this conversation. A partial walk, missing text or a sampled analysis limits what an answer can establish.

By default Astra handles chat and the final answer, Sol runs the background job and Terra reads excerpts. You can ask “Use Astra for this background job” in the message that requests it. This applies to one job. It leaves the chat model and readers alone.

See the [design](docs/history-research.md), [live verification](docs/history-verification.md) and [rollout and rollback steps](docs/history-rollout.md) before enabling synchronization. [Run trials locally](docs/fakecord.md#history-trials) without posting to Discord.

Enable [Message Content Intent](https://docs.discord.com/developers/events/gateway#privileged-intents) in the Developer Portal and obtain approval where required. Both the bot and requester need **View Channel** and **Read Message History**. Threads inherit parent permissions and private threads require verifiable requester membership and bot access. Normal reply permissions still apply. No user token or Administrator grant is needed.

- Discord filters by the current channel or thread ID, optional author ID and UTC dates from 2015 onward. Use YYYY-MM-DD for inclusive `start` and exclusive `end`. Use null for open bounds, any author or the initial `before`. The worker converts dates to exclusive snowflake bounds.
- Up to eight trimmed keywords (128 bytes each, 1024 characters combined including spaces) form **one** space-separated `content` query. Discord uses token proximity with a default slop of two words. Order and spacing can matter. Use fewer terms to broaden the search or [] to omit the content filter.
- One page returns up to eight linked hits, newest first. Repeat the filters with the returned `before` ID to lower `max_id`. Totals can change, cold messages can be omitted, and the default search excludes age-restricted channels. Treat results as best effort. An empty partial page has no safe cursor. Retry later if indexing is incomplete.
- `history_context` uses [Get Channel Messages](https://docs.discord.com/developers/resources/message#get-channel-messages) for 11 nearby messages in the same conversation (including one-to-one bot DMs) and requires the linked anchor. Each tool has a 12-second deadline including permission checks and retries. A search retries indexing (202) and rate limits (429) up to three times combined using `retry_after`. A chat turn permits four quick history calls. The model can continue through a private background job if it needs more evidence.
- Native search and context results go to the chat model and normal turn state. These calls do not populate the archive or write notes. Keep examples and recordings synthetic.

## Run locally without Discord

Install stable Rust with Cargo, Node 22 and pnpm. Use a current Linux or macOS system with a C compiler.

```sh
pnpm install --frozen-lockfile
cargo build --locked
pnpm fakecord up
```

In another terminal, run `pnpm fakecord say general alice '@samebot hello'` and `pnpm fakecord read general`. The default reply is scripted. No account, container, API key or running PostgreSQL service is needed. See [fakecord](docs/fakecord.md) for scripts, failure injection and recordings.

## Check a change

```sh
cargo fmt --check
pnpm exec tsx scripts/check-sql.ts
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked
pnpm exec tsc --noEmit
pnpm lint
pnpm test --run
```

Rust owns the tool arguments in [contract.rs](rust/contract.rs). After changing them, run `UPDATE_TOOLS=1 cargo test fakecord_contract` and commit the generated Fakecord types. Normal tests reject stale bindings.

SQLx checks queries offline using the committed `.sqlx` directory. After changing queries or the schema, run `pnpm exec tsx scripts/check-sql.ts --write` and commit the updated metadata. CI repeats the check against an empty, temporary Fakecord database.

The integration suite launches the actual debug binary. Rebuild it when Rust changes.

## Worker configuration

Render runs `pnpm install --frozen-lockfile && pnpm build`, then `node dist/index.js`. The launcher supplies FFmpeg and forwards shutdown signals to the release binary. To run on a different host with FFmpeg on PATH, launch the binary directly. The Rust process reads its environment. It never parses a local dotenv file.

| Setting | Use |
| --- | --- |
| DISCORD_TOKEN, DISCORD_APP_ID, MAIN_GUILD_ID, MAIN_CHANNEL_ID | Bot, application, allowed guild and home channel. Enable Message Content in Discord. |
| HISTORY_CHANNELS | Optional comma-separated IDs of individual guild channels or threads. Empty by default. No automatic discovery, child threads or DMs. |
| SUPABASE_DB_CONNECTION_URI | Postgres with permission to create the samebot schema and use pgvector. |
| OPENAI_API_KEY | Responses, embeddings and hosted Agents sessions. |
| CHAT_MODEL, BACKGROUND_MODEL, READER_MODEL | Defaults are `astra`, `sol`, `terra` respectively. Each accepts any of these lowercase names. Unknown or empty values stop startup. See [models and cost](docs/rust-runtime.md#context-and-cost). |
| OPENROUTER_API_KEY | Jev follow-up, reaction and scrapbook decisions. Missing key disables uninvited participation through Jev. |
| GOOGLE_API_KEY | Gemini image and video generation. |
| IMAGE_MODEL, VIDEO_MODEL | Optional Gemini overrides for still images and video. |
| SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY | Existing reference-images bucket for the main channel. |
| IMAGE_OF_DAY_CHANNEL_ID, EMOJI_GUILD_ID | Optional destinations, default to the main channel and guild. The emoji server needs a general channel and emoji management permission. |
| GITHUB_TOKEN | Issues, contents and pull requests with write access to this repo, plus read access to checks and commit statuses. |
| RENDER_API_KEY | Read filtered worker diagnostics for anyone in chat and supply owner self-fix snapshots. |
| AUTOMATION_MONTHLY_USD | Shared automation allowance within MONTHLY_USD (default 15 USD). Zero disables scheduled model calls. |
| MONTHLY_USD, SELF_FIX_BUDGET_CENTS | Estimated monthly OpenAI threshold (default 180 USD) and individual coding session limit (default 1500 cents). |

The public source stores a SHA-256 digest of the owner's numeric Discord ID in `rust/owner.sha256`. Local Fakecord normally uses a synthetic owner ID. The live history trial verifies the configured owner against the digest. Review the [runtime](docs/rust-runtime.md) and [self-fix](docs/self-fix.md) notes before deployment.

## Optional one-time import

The worker uses existing scrapbook rows and reference images directly. Start chat history and notes empty or prepare a reviewed JSON array per channel before the first start. Keep these files outside git. Every record must carry the intended Discord channel ID. Do not import mixed or unattributed DM notes.

```json
[
  {"kind":"message","channel":"123","id":"456","author":"alice","body":"tea please","created":"2026-12-01T12:00:00Z"},
  {"kind":"note","channel":"123","name":"tea","source":"456","body":"Alice prefers green tea."}
]
```

Run `pnpm run import 123 /path/to/export.json` for validation. Append `--apply` to insert in a transaction. Existing message IDs and note names are skipped. Imported notes initially have no vector. The import makes no model calls. There is no automatic sync with the previous services.

For a verified Discord walk, the same command accepts a `.history.enc` file. It checks the encrypted file and channel offline. See the [rollout sequence](docs/history-rollout.md#3-backfill-the-main-channel) for schema, checkpoint, activation and rollback requirements.

### Existing Honcho workspace

When both schemas share a database, set `SUPABASE_DB_CONNECTION_URI` and `HONCHO_WORKSPACE_ID`. Run `pnpm exec tsx scripts/honcho.ts` for read-only counts and scope checks. For cutover, stop the old writer, rerun with `--apply` before the Rust worker starts, then start the worker. History order depends on insertion order. Existing message IDs are skipped on retry.

The copy checks each Discord channel ID and DM flag against the Honcho session name. It keeps the last recorded body for repeated IDs, including synthetic assistant IDs. Honcho rows stay intact. Shared notes and inferred conclusions are excluded because they can mix channels. Use the scoped JSON importer above for individually reviewed notes.
