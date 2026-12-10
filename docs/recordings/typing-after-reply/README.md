# typing-after-reply: PR #86 before and after

Scenario: `scripts/fakecord/scenarios/typing-after-reply.json`. Typing requests
take 400ms to reach Discord (`"latency": { "typing": 400 }`); everything else
is instant. The scripted brain replies:

1. **in 0.3s** to alice's "what's 2+2", before samebot's first typing
   request has landed, and
2. **8.15s** into bob's "summarise the last hour", just after samebot's 8s
   typing refresh was sent.

| | before (`main`) | after (`main` + #86) |
| --- | --- | --- |
| typing visible after samebot's 1st message | **10.00s** | 0.00s |
| typing visible after samebot's 2nd message | **10.00s** | 0.00s |
| typing request that landed after the message | sent 0.31s before, landed 0.09s after; sent 0.15s before, landed 0.25s after | none |
| scenario result (`typingAfterBotMessages ≤ 1s`) | FAIL | PASS |

Each side was also run three times before these recordings, with the same
result every time (10.00s/10.00s before, 0.00s/0.00s after).

One cost of the fix: samebot now waits for the typing request in flight
before posting, so with 400ms typing latency its replies landed 0.1-0.4s
later than before (2.58s vs 2.32s, and 22.54s vs 22.13s).

| before | after |
| --- | --- |
| ![before](before/replay.gif) | ![after](after/replay.gif) |

Open `before/replay.html` or `after/replay.html` in a browser to scrub
through. `summary.txt` and `result.json` have the numbers; `trace.jsonl` has
every request and event.

## How these were made

"Before" is this branch, which is `main` plus the fakecord harness. "After" is
the same commit with `fix/typing-after-reply` merged in, in a separate
worktree, run by the same harness:

```bash
pnpm fakecord run scripts/fakecord/scenarios/typing-after-reply.json \
  --record docs/recordings/typing-after-reply/before \
  --gif docs/recordings/typing-after-reply/before/replay.gif --mp4 docs/recordings/typing-after-reply/before/replay.mp4 --fps 8

git worktree add ../samebot-fix HEAD
(cd ../samebot-fix && git merge origin/fix/typing-after-reply && pnpm install)
pnpm fakecord run scripts/fakecord/scenarios/typing-after-reply.json --bot-dir ../samebot-fix \
  --record docs/recordings/typing-after-reply/after \
  --gif docs/recordings/typing-after-reply/after/replay.gif --mp4 docs/recordings/typing-after-reply/after/replay.mp4 --fps 8
```

## Why the harness reproduces it

The bug is a race inside samebot's real `ChannelSession` (`src/brain/brain.ts`).
Typing refreshes are fire-and-forget, and typing was stopped only after the
reply was sent, so a typing request could still be in flight when the
message was posted. fakecord runs that code unchanged against a scripted
Managed Agents API, models Discord's rule that a typing request shows
"typing" for 10s from when it *arrives* and a message clears it, and delays
the typing route by 400ms. The request was sent before the message
and arrived after it, which is exactly what the trace shows.
