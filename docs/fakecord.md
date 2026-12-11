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
