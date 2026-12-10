import { readFileSync } from "node:fs";
import type { TraceEvent } from "./trace";

/** Typing shown for longer than this after a samebot message counts as lingering. */
export const LINGER_THRESHOLD_MS = 1000;

export interface TypingInterval {
  channelId: string;
  userId: string;
  start: number;
  /** When it stopped, or the end of the trace if it never did. */
  end: number;
  reason: "expired" | "message" | "open";
}

export interface TypingRequest {
  channelId: string;
  /** When the bot sent it. */
  sent: number;
  /** When it reached fakecord's Discord, after injected latency. */
  landed: number;
}

export interface BotMessageStats {
  id: string;
  channelId: string;
  t: number;
  text: string;
  /** How long "samebot is typing" showed after this message, until someone else spoke or the trace ended. */
  typingAfterMs: number;
  /** Typing requests sent before this message that only landed after it. */
  lateTypingRequests: TypingRequest[];
}

export interface TraceSummary {
  scenario: string;
  durationMs: number;
  latency: Record<string, number>;
  botMessages: BotMessageStats[];
  userMessages: number;
  typingRequests: TypingRequest[];
  typingIntervals: TypingInterval[];
  /** Typing shown after samebot's last message. */
  typingAfterLastMessageMs: number;
  maxTypingAfterMessageMs: number;
  /** Bot messages followed by more than LINGER_THRESHOLD_MS of typing. */
  lingeringMessages: number;
  unknownRoutes: string[];
  botErrors: string[];
  expectations: Array<{ passed: boolean; detail: string }>;
}

export function readTrace(path: string): TraceEvent[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as TraceEvent);
}

interface TraceMessage {
  id: string;
  channelId: string;
  author: { id: string; name: string; bot: boolean };
  display?: string;
  content: string;
  attachments?: Array<{ filename: string }>;
}

/** Works out from a trace when "samebot is typing" was visible, and around which messages. */
export function summarize(events: TraceEvent[]): TraceSummary {
  const start = events.find((event) => event.kind === "fakecord.start");
  const botId = String(start?.botId ?? "");
  const scenarioStart = events.find((event) => event.kind === "scenario.start");
  const end = events.at(-1)?.t ?? 0;

  const messages = events
    .filter((event) => event.kind === "message.create")
    .map((event) => ({ t: event.t, message: event.message as TraceMessage }));
  const botMessages = messages.filter(({ message }) => message.author.id === botId);
  const userMessages = messages.filter(({ message }) => !message.author.bot);

  const intervals: TypingInterval[] = [];
  const open = new Map<string, TypingInterval>();
  for (const event of events) {
    if (event.userId !== botId) {
      continue;
    }
    const key = `${String(event.channelId)}:${String(event.userId)}`;
    if (event.kind === "typing.start") {
      const interval: TypingInterval = {
        channelId: String(event.channelId),
        userId: botId,
        start: event.t,
        end,
        reason: "open",
      };
      open.set(key, interval);
      intervals.push(interval);
    } else if (event.kind === "typing.stop") {
      const interval = open.get(key);
      if (interval) {
        interval.end = event.t;
        interval.reason = event.reason === "message" ? "message" : "expired";
        open.delete(key);
      }
    }
  }

  const typingRequests: TypingRequest[] = events
    .filter((event) => event.kind === "rest" && event.route === "typing")
    .map((event) => {
      const sent = Number(event.sentAt ?? event.t);
      return {
        channelId: String(event.path).split("/")[2] ?? "",
        sent,
        landed: sent + Number(event.latencyMs ?? 0),
      };
    });

  const stats: BotMessageStats[] = botMessages.map(({ t, message }) => {
    const nextUser = userMessages.find((user) => user.t > t && user.message.channelId === message.channelId);
    const windowEnd = nextUser?.t ?? end;
    const typingAfterMs = intervals
      .filter((interval) => interval.channelId === message.channelId)
      .reduce((total, interval) => total + Math.max(0, Math.min(interval.end, windowEnd) - Math.max(interval.start, t)), 0);
    return {
      id: message.id,
      channelId: message.channelId,
      t,
      text: (message.display ?? message.content) || (message.attachments ?? []).map((file) => `[${file.filename}]`).join(" "),
      typingAfterMs,
      lateTypingRequests: typingRequests.filter(
        (request) => request.channelId === message.channelId && request.sent <= t && request.landed > t,
      ),
    };
  });

  return {
    scenario: String(scenarioStart?.name ?? "(no scenario)"),
    durationMs: end,
    latency: (start?.latency ?? {}) as Record<string, number>,
    botMessages: stats,
    userMessages: userMessages.length,
    typingRequests,
    typingIntervals: intervals,
    typingAfterLastMessageMs: stats.at(-1)?.typingAfterMs ?? 0,
    maxTypingAfterMessageMs: Math.max(0, ...stats.map((stat) => stat.typingAfterMs)),
    lingeringMessages: stats.filter((stat) => stat.typingAfterMs > LINGER_THRESHOLD_MS).length,
    unknownRoutes: [
      ...new Set(events.filter((event) => event.kind === "unknown-route").map((event) => `${String(event.method)} ${String(event.path)}`)),
    ],
    botErrors: events
      .filter((event) => event.kind === "bot.log" && Number(event.level) >= 50)
      .map((event) => `${String(event.msg)}${event.err ? `: ${String(event.err)}` : ""}`),
    expectations: events
      .filter((event) => event.kind === "scenario.expect")
      .map((event) => ({ passed: event.passed === true, detail: `${JSON.stringify(event.expect)} (${String(event.detail)})` })),
  };
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)}s`;

/** The summary as lines a person or agent can read and grep. */
export function formatSummary(summary: TraceSummary): string {
  const latency = Object.entries(summary.latency)
    .map(([route, ms]) => `${route}=${ms}ms`)
    .join(", ");
  const lines = [
    `scenario ${summary.scenario}: ${seconds(summary.durationMs)}, ${summary.userMessages} user messages, ${summary.botMessages.length} samebot messages, ${summary.typingRequests.length} typing requests${latency ? ` (latency ${latency})` : ""}`,
  ];
  for (const [index, message] of summary.botMessages.entries()) {
    const text = message.text.replace(/\s+/g, " ").slice(0, 50);
    let line = `samebot message ${index + 1} at ${seconds(message.t)} "${text}": typing visible ${seconds(message.typingAfterMs)} after it`;
    line += message.typingAfterMs > LINGER_THRESHOLD_MS ? " ✗ lingering" : " ✓";
    for (const request of message.lateTypingRequests) {
      line += `\n    a typing request sent ${seconds(message.t - request.sent)} before it landed ${seconds(request.landed - message.t)} after it`;
    }
    lines.push(line);
  }
  lines.push(`typing visible ${seconds(summary.typingAfterLastMessageMs)} after last message`);
  lines.push(
    `max typing after a samebot message: ${seconds(summary.maxTypingAfterMessageMs)}; lingering after ${summary.lingeringMessages} of ${summary.botMessages.length} messages`,
  );
  for (const expectation of summary.expectations) {
    lines.push(`${expectation.passed ? "✓" : "✗"} expect ${expectation.detail}`);
  }
  if (summary.unknownRoutes.length > 0) {
    lines.push(`unknown routes: ${summary.unknownRoutes.join(", ")}`);
  }
  if (summary.botErrors.length > 0) {
    lines.push(`samebot logged ${summary.botErrors.length} errors, first: ${summary.botErrors[0]?.slice(0, 200)}`);
  }
  return lines.join("\n");
}
