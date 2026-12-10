const DISCORD_EPOCH = 1420070400000n;
let increment = 0n;

/** A Discord snowflake for `at`, so discord.js derives the right createdTimestamp. */
export function snowflake(at = Date.now()): string {
  increment = (increment + 1n) % 4096n;
  return (((BigInt(at) - DISCORD_EPOCH) << 22n) | increment).toString();
}

export function snowflakeTime(id: string): number {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}
