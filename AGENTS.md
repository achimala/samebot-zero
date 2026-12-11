# Agent notes

## Debugging: check prod first

Samebot runs on Render, and most bug reports come from something that just happened in Discord. Before changing code for a bug, read the prod logs and find the actual error or behaviour.

`pnpm prod` is a read-only look at prod samebot (see the top of `scripts/prod.ts`):

```sh
pnpm prod                          # what's deployed, which settings are set, restarts, recent warnings
pnpm prod logs -m 30 -w            # last 30 minutes, warnings and errors only (-q text, -n count, --start/--end ISO)
pnpm prod events                   # deploys, crashes (oomKilled vs nonZeroExit) and restarts
pnpm prod wait                     # wait until origin/main is live and connected to Discord
pnpm prod sessions                 # brain sessions per channel, and whether they have the current instructions and tools
pnpm prod session general          # a channel's (or "fix:" job's) recent turns: messages, tool calls, replies
pnpm prod memory [lessons.md]      # samebot's long-term notes
```

It needs `RENDER_API_KEY` (or the Render CLI's saved key) and `ANTHROPIC_API_KEY`. Logs are pino JSON underneath; `logs` shows level, `msg`, fields and the error. They include tool calls and image prompts, not the full text of chat messages; `session` has those.

The service is `srv-d4gk1v95pdvs738l9160` (owner `tea-d4gjus95pdvs738l6vv0`) if you need the Render API directly.

Only read from the Render API. Don't change env vars, restart or redeploy the service.

## Trying changes: fakecord

`pnpm fakecord` runs the real bot (`src/index.ts`) against a local fake Discord, with a scripted brain by default. Use it to reproduce a bug and to check a fix before opening a PR. See `docs/fakecord.md`.

Scenarios and recordings are evidence for review, not tests. Write them under `fakecord-out/` (gitignored), record before and after the change, and put the recordings in the PR. Don't commit them.

```sh
pnpm fakecord run fakecord-out/my-bug/scenario.json --record fakecord-out/my-bug/before
```

## Self-fix jobs

When samebot is asked in Discord to fix itself, it runs a self-fix job that follows `docs/self-fix.md`: read prod logs, reproduce in fakecord and record it, fix on a branch, record the after, open a PR, then `post_fix` it in the job's thread. Merge, Request changes and Revert buttons are handled by plain code in `src/selffix/ship.ts`: Merge needs a `samebot/` branch and passing CI (`.github/workflows/ci.yml`).

## Shipping

`main` auto-deploys to prod. Work on a branch and open a PR; never push to `main` directly.

Before opening the PR, run `pnpm exec tsc --noEmit`, `pnpm lint` and `pnpm test --run`.
