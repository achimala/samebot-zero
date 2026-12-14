# Scheduled work and quiet follow-ups

Ask in the channel, thread or DM where the result belongs. For example:

- “Remind me at 3 this afternoon to pick up the cake.”
- “Every Sunday at 10 for the next four weeks, compare this week’s AI releases. Give the biggest breakthrough a gold award poster, name the winner and cite the evidence.”
- “Watch for a stable release every Friday this month. Only post if one ships.”
- “What’s scheduled here?” “Move the awards to noon.” “Cancel the watch.” “How much have automations spent this month?”

The bot confirms the first date, timezone and repeat count. Pacific is the default. Say once, daily, weekdays, weekly or monthly and give a count or leave it ongoing. The clock preserves local time across daylight saving changes. A nonexistent first time needs correction. Later nonexistent times are skipped. An ambiguous hour runs once. Monthly dates clamp to the end of short months and return to the original day afterward.

Schedules belong to the original conversation. The requester or bot owner can replace or cancel one. Anyone there can dismiss a speculative idea. Cancellation stops future work and unsent results. An in-flight provider request or Discord send can still finish.

## When Samebot speaks up

During chat or nightly memory review Samebot can save a possible future follow-up. At most once per channel per rolling day, a tool-free check reads the idea and up to 12 recent messages in that conversation. The default is silence. Stale, sensitive or resolved topics can be dropped. Ideas never start research or coding jobs.

From 10 p.m. to 8 a.m. Pacific, ideas and change watches wait. Idle scrapbook posts and restart greetings stay quiet too. Replies and explicitly timed reminders and reports can still arrive at the requested hour.

## Cost and delivery

The minute tick uses Postgres. Idle ticks and reminder delivery require no inference. A speculative check reserves $0.15 and uses a bounded prompt and up to 300 output tokens. A report, artifact or web watch requests a $2 hosted research limit per run. Even a silent web check can cost money. The default $15 monthly automation allowance is part of the existing $180 estimated OpenAI budget. These are admission checks based on recorded usage and reservations, not a provider billing guarantee. Missing spend data leaves the reservation in place.

Each occurrence is recorded together with the next due date. After downtime, only the latest missed slot runs and earlier ones count toward the repeat count. A skipped or over-budget slot is not automatically recharged. A report can deliver a caption and one file up to 8 MB. An artifact request requires the file. The worker stages the output before sending it. It retries connection failures and rate limits using the staged result. After an uncertain send, it looks for the bot's matching nonce in recent history and marks unresolved cases delivery_unknown instead of posting a duplicate. Check the channel before manually asking for another run.
