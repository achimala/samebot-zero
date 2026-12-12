# Jev follow-up benchmark

The follow-up gate decides whether to start a full conversation turn in a Discord group. DMs, direct calls, and replies to the bot have their own path. This benchmark excludes those paths, emoji reactions and occasional aphorisms.

## Finding possible misses

In the retained channel history, order messages by creation time and sequence within each channel. For each human message containing the bot name or app mention, look for the same speaker's last message within five minutes. Exclude previous calls and occasions where Samebot answered in between. Review bare pings separately from new tasks and reformulations. A bare ping leaves no letters or numbers after removing the name and mention markup. Check the bot's age at the original message, who spoke between turns and whether the ping arrived too quickly to infer a failure.

Those are weak labels. A ping can be part of a split message, the bot may still be working, and stored history lacks historical scores and complete reply metadata. Never export private messages into fixtures. Use fictional situations with the same timing, turn structure and type of request.

## Running the benchmark

Each JSON line in `rust/decisions/cases.jsonl` contains the split, case name, expected reply, age of the bot message in seconds, original speaker, bot answer, latest speaker, intervening messages, latest text and three frozen baseline scores. An intervening message defaults to the latest speaker. A prefix such as `bob:` changes the speaker. A blocked case gets a zero sentinel. Labels and scores never enter the request.

`cargo test --locked replay_frozen_scores` checks the current eligibility and cutoff against recorded scores offline. The live test uses the Rust request builder and costs money. With OPENROUTER_API_KEY set, run the tuning split first. Choose the prompt and cutoff before evaluating on unseen examples.

```sh
JEV_SPLIT=train cargo test --locked live_jev -- --ignored --nocapture
JEV_SPLIT=test cargo test --locked live_jev -- --ignored --nocapture
```

## December 2026 evaluation

We compared the initial PR prompt (404ea95) with five alternatives and swept 0.30 through 0.90 in increments of 0.05. More detailed prompts sometimes misread corrections or declines. We kept the original prompt. At 0.55 all 60 intended replies on the tuning split passed across three runs. Lowering it to 0.50 added an interruption without recovering a reply on the same scores. Quote-only messages could score 0.81 even when the question belonged to someone else, so the gate excludes them. A question below a quote can still qualify.

| Split and policy | Answered when wanted | Interrupted | Correctly quiet |
| --- | ---: | ---: | ---: |
| 49 tuning cases, initial PR at 0.60 | 57/60 | 3/87 | 84/87 |
| 49 tuning cases, 0.55 and quote guard | 60/60 | 1/87 | 86/87 |
| 37 held-out cases, initial PR at 0.60 | 39/42 | 6/69 | 63/69 |
| 37 held-out cases, 0.55 and quote guard | 41/42 | 6/69 | 63/69 |

Each row combines three live runs of the same scenarios. The held-out miss was a terse creative revision. A mathematical aside and a third-person joke caused the six interruptions. Replaying the exact frozen baseline scores at the new settings yields 40/42 held-out replies and the same six interruptions. Jev scores vary between calls. These are small, curated sets with shortened context, so the rates do not measure production accuracy. Add fresh examples for future holdouts.
