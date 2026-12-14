# Samebot

## Design

- Preserve behavior unless asked. Delete superseded paths. Justify new dependencies, abstractions and fallbacks with a concrete need.
- Give the agent general tools. Avoid keyword heuristics, hardcoded workflows, arbitrary categories, caps and new owner checks. Preserve existing permissions and budgets.
- Use the [shared scheduler](docs/schedules.md). Idle checks cost no model calls. Proactive turns respect quiet hours and can stay silent.
- Keep replies concise. Keep raw JSON and tool calls out of Discord.
- Decode external data once. Use Rust types, exhaustive matches, checked SQL and generated tool bindings. Reserve raw JSON for dynamic data.
- Give state one owner. Use enums to rule out invalid flag combinations.
- Handle malformed input without panicking. Propagate errors or log actionable, redacted context. Retry only when safe to repeat.

## Verification

- Test observable behavior. Show that a real regression fails. Drop duplicates, incidental wording checks and expectations copied from production constants.
- Before fixing bugs, read production logs. Render is read-only. Never change settings, restart or redeploy. Service `srv-d4gk1v95pdvs738l9160`, owner `tea-d4gjus95pdvs738l6vv0`.
- `pnpm prod` supports `logs -m 30 -w`, `events` and `wait` via `RENDER_API_KEY` or Render CLI credentials. `sessions`, `session CHANNEL_ID`, `memory CHANNEL_ID`, `jobs` and `usage` need `SUPABASE_DB_CONNECTION_URI`.
- Run `cargo build --locked` and reproduce with [Fakecord](docs/fakecord.md). Record identical inputs before and after under ignored `fakecord-out/`. Include playable MP4 or GIF clips in the PR. Keep private messages and credentials out of logs, issues, PRs and recordings.

## Shipping

Work on a branch. Run [all checks and the build](README.md#check-a-change) before opening a PR. Never push directly to main. It auto-deploys.

For [hosted self-fix jobs](docs/self-fix.md), read the filtered log snapshot first. Never request credentials or publish from the sandbox. The worker creates the PR and handles owner-only controls in `rust/github.rs`.
