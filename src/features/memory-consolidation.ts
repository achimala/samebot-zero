import { DateTime } from "luxon";
import { type Feature, type RuntimeContext } from "../core/runtime";
import { consolidate } from "../memory/consolidate";

const ZONE = "America/Los_Angeles";
/** After the day's chat has died down. */
const HOUR = 4;
/** On the first start with this feature, the past this-many days are consolidated a week at a time. */
const BACKFILL_DAYS = Number(process.env.MEMORY_BACKFILL_DAYS ?? 28);
const BACKFILL_MARKER = "/.samebot/backfilled.md";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Runs the nightly memory job (src/memory/consolidate.ts) at 4am Pacific. */
export class MemoryConsolidationFeature implements Feature {
  private ctx!: RuntimeContext;
  private timer: NodeJS.Timeout | null = null;

  register(context: RuntimeContext): void {
    this.ctx = context;
    if (context.config.testMode) {
      return;
    }
    context.discord.once("clientReady", () => {
      this.scheduleNext();
      void this.backfill();
    });
  }

  private scheduleNext() {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    const now = DateTime.now().setZone(ZONE);
    let target = now.set({ hour: HOUR, minute: 0, second: 0, millisecond: 0 });
    if (target <= now) {
      target = target.plus({ days: 1 });
    }
    this.timer = setTimeout(() => {
      void this.run().finally(() => this.scheduleNext());
    }, target.toMillis() - now.toMillis());
  }

  /**
   * Once: turns the weeks before samebot had notes into notes, oldest week
   * first, then leaves a marker in the memory store so it never runs again.
   */
  private async backfill() {
    const conversation = this.ctx.conversation;
    if (!conversation || BACKFILL_DAYS <= 0) {
      return;
    }
    try {
      const storeId = await this.ctx.brain.memoryStoreId();
      const memories = this.ctx.brain.client.beta.memoryStores.memories;
      for await (const item of memories.list(storeId)) {
        if ((item as { path?: string }).path === BACKFILL_MARKER) {
          return;
        }
      }
      this.ctx.logger.info({ days: BACKFILL_DAYS }, "Backfilling memory notes from chat history");
      const weeks = Math.ceil(BACKFILL_DAYS / 7);
      for (let week = weeks; week >= 1; week--) {
        const since = Date.now() - week * 7 * DAY_MS;
        const until = since + 7 * DAY_MS;
        const label = `${DateTime.fromMillis(since).setZone(ZONE).toISODate() ?? "?"} to ${DateTime.fromMillis(until).setZone(ZONE).toISODate() ?? "?"}`;
        await consolidate(
          { brain: this.ctx.brain, logger: this.ctx.logger, runTool: (name, input) => conversation.runTool(name, input) },
          label,
          await conversation.chatSince(since, until, 1500),
        );
      }
      await memories.create(storeId, {
        path: BACKFILL_MARKER,
        content: `samebot's code backfilled these notes from ${BACKFILL_DAYS} days of chat on ${DateTime.now().toISODate() ?? "?"}. don't delete this file, or it runs again.`,
      });
      this.ctx.logger.info("Finished backfilling memory notes");
    } catch (error) {
      this.ctx.logger.error({ err: error }, "Memory backfill failed");
    }
  }

  async run() {
    const conversation = this.ctx.conversation;
    if (!conversation) {
      return;
    }
    const day = DateTime.now().setZone(ZONE).minus({ days: 1 }).toISODate() ?? "yesterday";
    try {
      const chats = await conversation.chatSince(Date.now() - 24 * 60 * 60 * 1000);
      await consolidate(
        {
          brain: this.ctx.brain,
          logger: this.ctx.logger,
          runTool: (name, input) => conversation.runTool(name, input),
        },
        day,
        chats,
      );
    } catch (error) {
      this.ctx.logger.error({ err: error, day }, "Memory consolidation failed");
    }
  }
}
