import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * One line of a fakecord trace. `t` is ms since the trace started, `at` the
 * wall clock. Everything else depends on `kind`:
 *
 * - rest: a request from the bot (method, path, route, status, latencyMs, ms)
 * - unknown-route: a request fakecord doesn't implement
 * - gateway: a frame (dir "in" from the bot / "out" to it; op, event)
 * - message.create / message.update / message.delete: message is the full message
 * - typing.start / typing.refresh / typing.stop: channelId, userId, reason (stop: "expired" | "message")
 * - typing.request: a typing call from the bot, when it arrived (after any injected latency)
 * - reaction.add / reaction.remove: channelId, messageId, userId, emoji
 * - thread.create, interaction, user.say, scenario.step, brain.*: see the server
 * - bot.log: a log line from the bot process (level, msg)
 */
export interface TraceEvent {
  t: number;
  at: number;
  kind: string;
  [key: string]: unknown;
}

export class Trace {
  readonly startedAt = Date.now();
  readonly events: TraceEvent[] = [];

  constructor(private readonly path?: string, private readonly disabled = false) {
    if (path) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
    }
  }

  /** Saves a file next to the trace (for replays); returns its path relative to the trace. */
  saveFile(name: string, data: Buffer): string | undefined {
    if (!this.path) {
      return undefined;
    }
    const relative = join("files", name);
    mkdirSync(join(dirname(this.path), "files"), { recursive: true });
    writeFileSync(join(dirname(this.path), relative), data);
    return relative;
  }

  record(kind: string, data: Record<string, unknown> = {}): TraceEvent {
    const at = Date.now();
    const event: TraceEvent = { t: at - this.startedAt, at, kind, ...data };
    if (this.disabled) return {t: event.t, at, kind};
    this.events.push(event);
    if (this.path) {
      appendFileSync(this.path, `${JSON.stringify(event)}\n`);
    }
    return event;
  }
}
