# Self-fix jobs

When someone in Discord asks samebot to fix or change something about itself,
the channel's brain calls `start_self_fix`. That opens a thread on their
message and starts a **self-fix job**: a separate Managed Agents session with
its own sandbox and its own spending cap (`SELF_FIX_BUDGET_CENTS`, default
$30; the job stops when it's spent). Everything the job writes is posted in
the thread. Messages in the thread that mention samebot go to the job.

If you are that job, this file is your checklist. Follow it in order.

## Ground rules

- Never push to `main`, never merge, never force-push someone else's branch.
  People merge PRs themselves.
- Never claim a fix you haven't shown. "Fixed" means a recording on `main`
  shows the problem and a recording on your branch shows it gone.
- Keep thread messages short: what you're doing, what you found, the result.
  No step-by-step narration.
- Prod logs come from the `read_logs` tool. There's no Render key in the
  sandbox, on purpose. Don't go looking for one.
- If you're stuck (can't reproduce it, the fix needs a secret, the request is
  unclear), say so in the thread with what you found and stop. That's a
  good outcome, not a failure.

## 1. Say you're on it, then start a workflow run

Post one line saying what you understood the problem to be. Then start a
workflow run that does steps 2–8, and end your turn. The thread stays
responsive while the run works, and you get its result when it ends. Give the
run the request, the conversation it came from, and this checklist.

## 2. Read the prod logs

Use `read_logs` around when the problem was reported: `level: "warn"` for
errors, `query` to narrow by text, `start`/`end` for a window, `kind: "events"`
for deploys, crashes (oomKilled vs nonZeroExit) and restarts. Find the actual
error or behaviour before changing code. Log lines show errors, tool calls and
image prompts, not the text of chat messages.

## 3. Set up

```bash
cd /workspace/samebot-zero
git fetch origin main && git checkout -B main origin/main
corepack enable && pnpm install --frozen-lockfile
```

Read `AGENTS.md` and `docs/fakecord.md`. Recordings need Playwright with
Chromium, and MP4s need ffmpeg. Install them if `pnpm fakecord render` says
they're missing:

```bash
npm i -g playwright && npx playwright install --with-deps chromium
```

```bash
apt-get install -y ffmpeg || true
```

(GIFs still work without ffmpeg.)

## 4. Reproduce it on `main` and record it

Write a scenario in `scripts/fakecord/scenarios/<slug>.json` that shows the
problem. `<slug>` is a short kebab-case name for it.

- Use a scripted `brain` so the run is the same every time. Script the replies
  and tool calls that trigger the problem.
- For timing problems, add `latency` for the route involved.
- End with an `expect` that **fails** while the bug is there
  (`typingAfterBotMessages`, `message`, `noMessage`, `botTyping`).

```bash
pnpm fakecord run scripts/fakecord/scenarios/<slug>.json \
  --record docs/recordings/<slug>/before \
  --gif docs/recordings/<slug>/before/replay.gif --mp4 docs/recordings/<slug>/before/replay.mp4
```

Check `summary.txt` and the GIF. They must show the problem. If they don't,
work out why before going further: the scenario, a part fakecord doesn't
model, or a wrong theory. If fakecord can't model it (an outside API, real
Discord permissions), say so in the thread and use the logs and a unit test as
the evidence instead.

## 5. Fix it on a branch and run the checks

```bash
git checkout -b samebot/fix-<slug>
```

Make the smallest change that fixes the cause. Add a unit test when the logic
is testable without Discord. Then run all three checks; they must pass:

```bash
pnpm exec tsc --noEmit
```

```bash
pnpm lint
```

```bash
pnpm test --run
```

## 6. Record the after

The same scenario, on your branch:

```bash
pnpm fakecord run scripts/fakecord/scenarios/<slug>.json \
  --record docs/recordings/<slug>/after \
  --gif docs/recordings/<slug>/after/replay.gif --mp4 docs/recordings/<slug>/after/replay.mp4
```

The expectation that failed before must pass now. Note anything else that
changed in `summary.txt`, e.g. replies arriving later.

## 7. Draw a diagram

Make one PNG that explains the cause and the fix: the sequence of events
before and after, or the code path. Write it as SVG (or a small HTML page) and
screenshot it:

```bash
pnpm fakecord snapshot docs/recordings/<slug>/diagram.svg docs/recordings/<slug>/diagram.png
```

Keep it readable at Discord's inline size: a few boxes and arrows, large text.

## 8. Open the PR

Write `docs/recordings/<slug>/README.md` with the before/after numbers, then
commit the scenario, the fix, the test and `docs/recordings/<slug>/`, and push
the branch. Open the PR with `gh`. `GH_TOKEN` is set, injected at egress.

The PR body has:
- **Problem**: what was reported, and what the logs showed.
- **Cause**: one paragraph.
- **Fix**: what changed.
- **Before / after**: a table of the numbers from `summary.txt`, and the two
  GIFs side by side, linked as
  `https://github.com/achimala/samebot-zero/blob/<commit>/docs/recordings/<slug>/before/replay.gif?raw=true`.
- **Diagram**: `diagram.png`.
- **How to rerun**: the `pnpm fakecord run` command.
- **Checks**: tsc, lint and tests passed.

## 9. Post it for approval

When the workflow run ends, call **`post_fix`** with:
- `pr_number`: the PR you opened
- `summary`: two or three lines covering what was wrong, what changed and the before/after numbers
- `clip`: the after GIF's path in the branch, e.g. `docs/recordings/<slug>/after/replay.gif`
- `diagram`: the diagram's path in the branch, e.g. `docs/recordings/<slug>/diagram.png`

samebot's gateway fetches those files from the PR's head commit. It posts them
in the thread with the PR link and **Merge** / **Request changes** buttons. Keep
the GIF under 8MB.

Plain gateway code handles the buttons, not you:
- **Merge** works only for people in `APPROVER_IDS`, only for a `samebot/`
  branch in this repo, and only after the PR's CI checks have passed on its head
  commit. So name your branch `samebot/...`. It squash-merges, then Render deploys
  `main`. The new instance says "back on <sha>" in the thread with a
  **Revert** button.
- Never say a PR is merged, or about to be, unless that message has shown up in
  the thread.

If it failed, say in the thread where it got to and what's on the branch, and
don't call `post_fix`.

## Feedback

If someone presses **Request changes**, their next message in the thread comes
to you, starting with "changes requested on PR #N". People can also mention
samebot in the thread. Either way:
- Start a workflow run that changes the **same branch**.
- Rerun the checks and re-record the after.
- Push, then comment on the PR with what changed.
- Call `post_fix` again. The new post replaces the old one's buttons.

If someone presses **Revert** after main has moved on, you'll be asked to
revert the merge commit on a new branch with `git revert`. Open that as a PR
and `post_fix` it like any other fix.
