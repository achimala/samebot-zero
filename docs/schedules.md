# Scheduled work and quiet follow-ups

Ask in the channel, thread or DM where the result belongs. For example:

- “Remind me at 3 this afternoon to pick up the cake.”
- “Every Sunday at 10 for the next four weeks, compare this week’s AI releases. Give the biggest breakthrough a gold award poster, name the winner and cite the evidence.”
- “Watch for a stable release every Friday this month. Only post if one ships.”
- “What’s scheduled here?” “Move the awards to noon.” “Cancel the watch.” “How much have automations spent this month?”

The bot confirms the first date, timezone and repeat count. Pacific is the default. Say once, daily, weekdays, weekly or monthly and give a count or leave it ongoing. The clock preserves local time across daylight saving changes. A nonexistent first time needs correction. Later nonexistent times are skipped. An ambiguous hour runs once. Monthly dates clamp to the end of short months and return to the original day afterward.

Each schedule saves a task, its timing, the conversation and who initiated it. The requester or bot owner can replace or cancel it. Anyone there can dismiss a bot-initiated follow-up. Cancellation stops pending wakes. Work already started can finish.

## When Samebot wakes

The minute tick queues a turn in the original conversation. Samebot gets its normal history, notes, computer and tools. It can search, generate media, deliver files, set another schedule or call `stay_silent` to finish without a reply. A reminder uses this same turn. After downtime, only the latest missed occurrence runs. Earlier slots still count toward the repeat count.

Samebot can leave itself a task during chat or nightly memory review. Its own wakes wait from 10 pm to 8 am Pacific. User requests keep their scheduled times. A turn or background job already underway can finish after quiet hours start.

## Cost

Idle ticks make no model calls. Scheduled turns and their OpenAI background jobs count toward both AUTOMATION_MONTHLY_USD (default $15) and MONTHLY_USD (default $180). The worker checks recorded spend before each request. When exhausted, a due occurrence fails without retrying. The estimate excludes separately billed media and can lag in-flight requests. Concurrent calls can exceed the threshold.
