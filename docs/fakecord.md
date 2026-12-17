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
