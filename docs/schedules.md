# Scheduled work and quiet follow-ups

Ask in the channel, thread or DM where the result belongs. For example:

- “Remind me at 3 this afternoon to pick up the cake.”
- “Every Sunday at 10 for the next four weeks, compare this week’s AI releases. Give the biggest breakthrough a gold award poster, name the winner and cite the evidence.”
- “Watch for a stable release every Friday this month. Only post if one ships.”
- “What’s scheduled here?” “Move the awards to noon.” “Cancel the watch.” “How much have automations spent this month?”

The bot confirms the first date, timezone and repeat count. Pacific is the default. Say once, daily, weekdays, weekly or monthly and give a count or leave it ongoing. The clock preserves local time across daylight saving changes. A nonexistent first time needs correction. Later nonexistent times are skipped. An ambiguous hour runs once. Monthly dates clamp to the end of short months and return to the original day afterward.

Each schedule saves a task, its timing, the conversation and who initiated it. The requester or bot owner can replace or cancel it. Anyone there can dismiss a bot-initiated follow-up. Cancellation stops pending wakes. Work already started can finish.

## When Samebot wakes

The minute tick queues a turn in the original conversation. Samebot gets recent context, notes, its computer and public search. It can generate media, deliver files, set another schedule or call `stay_silent` to finish without a reply. A wake cannot delegate a private job or invoke Discord history tools. A reminder uses this same turn. After downtime, only the latest missed occurrence runs. Earlier slots still count toward the repeat count.

The same scheduler runs [history synchronization](history-rollout.md) for explicitly configured conversations. One Discord page at a time runs alongside the timers. A slow read or rate-limit wait leaves reminders free to run. The worker starts or resumes a walk at startup, after an unresumable connection and on the next Pacific day. It does no model work for a page or an idle check.

Samebot can leave itself a task during chat or nightly memory review. Its own wakes wait from 10 pm to 8 am Pacific. User requests keep their scheduled times. A turn or background job already underway can finish after quiet hours start.

## Built-in timers

The same scheduler runs private memory review and cleanup at 4 am Pacific and the morning image at 8 am. Each runs once in its hour. A late restart skips a missed window. A human message in the main channel sets a single scrapbook timer for 90 minutes later. New activity resets it, quiet hours defer it, and a restart preserves it.

These timers run their existing handlers directly. Checking the clock costs no model calls. The schedule tool lists and changes conversation tasks. Reactions, quote detection and crash recovery still respond to events.

## Cost

Idle ticks make no model calls. Scheduled turns and their OpenAI background jobs count toward both AUTOMATION_MONTHLY_USD (default $15) and MONTHLY_USD (default $180). The worker checks recorded spend before each request. When exhausted, a due occurrence fails without retrying. The estimate excludes separately billed media and can lag in-flight requests. Concurrent calls can exceed the threshold.
