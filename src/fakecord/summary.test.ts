import { describe, expect, it } from "vitest";
import { buildReplayData } from "./replay";
import { formatSummary, summarize } from "./summary";
import type { TraceEvent } from "./trace";

const BOT = "1";
let at = 0;
const event = (t: number, kind: string, data: Record<string, unknown> = {}): TraceEvent => ({ t, at: ++at, kind, ...data });
const message = (t: number, id: string, author: { id: string; name: string; bot: boolean }, content: string) =>
  event(t, "message.create", { message: { id, channelId: "c", author, content, display: content, attachments: [], components: [], embeds: [] } });
const alice = { id: "2", name: "alice", bot: false };
const samebot = { id: BOT, name: "samebot", bot: true };

/** A typing request sent at 1700 with 400ms latency, landing after the reply at 2000. */
function lingeringTrace(): TraceEvent[] {
  return [
    event(0, "fakecord.start", { botId: BOT, latency: { typing: 400 } }),
    event(1, "scenario.start", { name: "late-typing" }),
    message(1000, "10", alice, "samebot what's 2+2"),
    event(2001, "message.create", { message: { id: "11", channelId: "c", author: samebot, content: "four.", display: "four.", attachments: [], components: [], embeds: [] } }),
    event(2100, "typing.start", { channelId: "c", userId: BOT }),
    event(2100, "rest", { route: "typing", path: "/channels/c/typing", sentAt: 1700, latencyMs: 400, ms: 400 }),
    event(12100, "typing.stop", { channelId: "c", userId: BOT, reason: "expired" }),
    event(14000, "scenario.end"),
  ];
}

describe("summarize", () => {
  it("measures typing shown after samebot's message and the request that caused it", () => {
    const summary = summarize(lingeringTrace());
    expect(summary.botMessages).toHaveLength(1);
    expect(summary.typingAfterLastMessageMs).toBe(10_000);
    expect(summary.lingeringMessages).toBe(1);
    expect(summary.botMessages[0]?.lateTypingRequests).toEqual([{ channelId: "c", sent: 1700, landed: 2100 }]);
    const text = formatSummary(summary);
    expect(text).toContain("typing visible 10.00s after last message");
    expect(text).toContain("a typing request sent 0.30s before it landed 0.10s after it");
  });

  it("counts typing a message cleared as not lingering", () => {
    const summary = summarize([
      event(0, "fakecord.start", { botId: BOT }),
      message(1000, "10", alice, "hi samebot"),
      event(1100, "typing.start", { channelId: "c", userId: BOT }),
      event(3000, "typing.stop", { channelId: "c", userId: BOT, reason: "message" }),
      message(3000, "11", samebot, "hello"),
      event(9000, "scenario.end"),
    ]);
    expect(summary.typingAfterLastMessageMs).toBe(0);
    expect(summary.lingeringMessages).toBe(0);
  });
});

describe("replay data", () => {
  it("collects messages, typing and requests for the page", () => {
    const data = buildReplayData(lingeringTrace(), "/nonexistent");
    expect(data.messages.map((m) => m.states[0]?.display)).toEqual(["samebot what's 2+2", "four."]);
    expect(data.typing).toEqual([{ channelId: "c", user: "samebot", start: 2100, end: 12100, reason: "expired" }]);
    expect(data.summary.lingeringMessages).toBe(1);
  });
});
