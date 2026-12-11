import type { AgentMessage } from "../agent/types";

/** Something looked up in memory for a turn. `id` is stable, so a session never gets the same item twice. */
export interface RecallItem {
  id: string;
  text: string;
}

const REPLY_SNIPPET_CHARS = 80;

/**
 * Formats the chat messages the brain hasn't seen yet as one user message.
 * `triggerId` marks the message it was called for.
 */
export function formatBrainInput(
  channelLabel: string,
  messages: AgentMessage[],
  triggerId: string,
  now = Date.now(),
): string {
  const lines = messages.map((message) => {
    const author = message.role === "assistant" ? "samebot (you)" : (message.author ?? "someone");
    let line = `[msg ${message.id}] [${timeAgo(now - message.timestamp)}] ${author}: ${message.content}`;
    if (message.replyTo) {
      line += `\n  (replying to ${describeReply(message.replyTo)})`;
    }
    for (const url of message.images ?? []) {
      line += `\n  (image: ${url})`;
    }
    if (message.id === triggerId) {
      line += "\n→ reply to this";
    }
    return line;
  });
  return `${channelLabel}, messages since you last looked:\n${lines.join("\n")}`;
}

function describeReply(target: NonNullable<AgentMessage["replyTo"]>): string {
  const who = target.author ?? "someone";
  if (!target.content) {
    return `[msg ${target.id}] by ${who}`;
  }
  const snippet = target.content.replace(/\s+/g, " ").trim();
  const cut = snippet.length > REPLY_SNIPPET_CHARS ? `${snippet.slice(0, REPLY_SNIPPET_CHARS)}…` : snippet;
  return `[msg ${target.id}] ${who}: "${cut}"`;
}

/**
 * The whole user message for one turn: core notes when they changed, the
 * chat, then anything recalled for it.
 */
export function composeTurn(parts: { core?: string; chat: string; recall?: RecallItem[] }): string {
  const recall =
    parts.recall && parts.recall.length > 0
      ? `(from samebot's code: memories that may be relevant to these messages, looked up automatically. they can be old or wrong, so use them only if they help.)\n${parts.recall.map((item) => `- ${item.text}`).join("\n")}`
      : "";
  return [parts.core, parts.chat, recall].filter(Boolean).join("\n\n");
}

function timeAgo(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 10) {
    return "just now";
  }
  if (seconds < 60) {
    return `${seconds}s ago`;
  }
  if (seconds < 3600) {
    return `${Math.round(seconds / 60)}m ago`;
  }
  if (seconds < 48 * 3600) {
    return `${Math.round(seconds / 3600)}h ago`;
  }
  return `${Math.round(seconds / 86400)}d ago`;
}
