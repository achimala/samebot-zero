import type { AgentMessage } from "../agent/types";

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
  return `${Math.round(seconds / 3600)}h ago`;
}
