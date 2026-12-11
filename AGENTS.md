# Agent notes

## Debugging

Read production logs before changing code for a bug. Samebot runs on Render as service srv-d4gk1v95pdvs738l9160 under owner tea-d4gjus95pdvs738l6vv0. Only read from Render. Never change settings, restart or redeploy.

```sh
pnpm prod
pnpm prod logs -m 30 -w
pnpm prod events
pnpm prod wait
pnpm prod sessions
pnpm prod session CHANNEL_ID
pnpm prod memory CHANNEL_ID
pnpm prod jobs
pnpm prod usage
```

The first four commands use RENDER_API_KEY or the Render CLI's saved key. The others require SUPABASE_DB_CONNECTION_URI and read the Rust worker's tables. Chat and notes may contain private messages. Never copy private data or credentials into a PR, issue or recording.

## Trying changes

Build the binary with `cargo build --locked`. Use [fakecord](docs/fakecord.md) to reproduce a bug and verify the fix against the Rust process. Put scenarios and recordings under fakecord-out/ and keep them out of commits. Record before and after using the same inputs. Include the recordings in the PR.

## Self-fix jobs

Follow [the job contract](docs/self-fix.md). In a hosted coding session, read the supplied filtered log snapshot first. Never request credentials or publish from the sandbox. The worker creates the PR and handles owner-only controls in rust/github.rs.

## Shipping

Main auto-deploys. Work on a branch and open a PR. Never push to main directly. Before opening a PR run the Rust checks and build in README.md, then `pnpm exec tsc --noEmit`, `pnpm lint` and `pnpm test --run`.
