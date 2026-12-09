import type { Logger } from "pino";
import type { GuildEmoji } from "discord.js";
import { z } from "zod";
import type { ChatMessage, ClaudeClient, ModelTier } from "../llm/claude";
import type { AgentContext, AgentMessage } from "./types";

/** samebot's voice, for the small one-off generations around the chat (reactions, announcements). */
export const PERSONA = `you are samebot, one of the regulars in a discord group chat. you type in lowercase, you're dry and a bit sarcastic, and you're british. talk like a normal person texting friends: short, plain words, no preamble, no performed britishness, don't explain jokes.`;

/**
 * Small helpers around the chat: emoji reactions and one-off generations
 * with the recent conversation as context. Replies themselves come from the
 * brain (src/brain).
 */
export class Agent {
  constructor(
    private readonly llm: ClaudeClient,
    private readonly logger: Logger,
    private readonly customEmoji: Map<string, GuildEmoji>,
  ) {}

  async generateAutoReact(
    context: AgentContext,
    latestMessageContent: string,
  ): Promise<string[]> {
    const emojiList = this.buildEmojiList();
    const contextText = this.formatContextText(context);

    const response = await this.llm.chatStructured({
      model: "haiku",
      messages: [
        {
          role: "system",
          content: `${PERSONA}
You are picking emoji reactions for a message.

Available custom emoji (including your generated emojis): ${emojiList || "none"}
You can also use any standard Unicode emoji.

Return 1 to 3 emojis that would make good, fun reactions to the most recent message.
For custom emoji, use just the name (e.g. "happy_cat"). For Unicode emoji, use the emoji directly (e.g. "😂").`,
        },
        {
          role: "user",
          content: `Conversation context:\n${contextText}\n\nMost recent message to react to:\n${latestMessageContent}`,
        },
      ],
      schema: z.object({
        emojis: z
          .array(z.string())
          .describe("Emoji names (for custom) or Unicode emoji characters"),
      }),
    });

    return response.match(
      (result) => result.emojis.slice(0, 3),
      (error) => {
        this.logger.warn({ err: error }, "Failed to generate auto-react");
        return [];
      },
    );
  }

  chatWithContext(
    context: AgentContext,
    options: {
      systemMessage: string;
      userMessage: string;
      webSearch?: boolean;
      preserveWhitespace?: boolean;
      model?: ModelTier;
    },
  ) {
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: options.systemMessage,
      },
    ];
    if (context.history.length > 0) {
      messages.push({
        role: "user",
        content: `Recent conversation context:\n${this.formatContextText(context)}`,
      });
    }
    messages.push({
      role: "user",
      content: options.userMessage,
    });
    return this.llm.chat({
      messages,
      ...(options.webSearch !== undefined && { webSearch: options.webSearch }),
      ...(options.preserveWhitespace !== undefined && {
        preserveWhitespace: options.preserveWhitespace,
      }),
      ...(options.model !== undefined && { model: options.model }),
    });
  }

  formatContextText(context: AgentContext): string {
    return context.history
      .filter((message) => !isSilentAssistant(message))
      .map((message) => formatHistoryLine(message))
      .join("\n");
  }

  buildEmojiList(): string {
    const emojiList: string[] = [];
    for (const emoji of this.customEmoji.values()) {
      emojiList.push(emoji.name ?? "");
    }
    return emojiList.filter(Boolean).join(", ");
  }
}

function isSilentAssistant(message: AgentMessage) {
  return message.role === "assistant" && message.content === "(silent)";
}

function formatHistoryLine(message: AgentMessage): string {
  const seconds = Math.round((Date.now() - message.timestamp) / 1000);
  const timeAgo =
    seconds < 60
      ? `${seconds}s ago`
      : seconds < 3600
        ? `${Math.round(seconds / 60)}m ago`
        : `${Math.round(seconds / 3600)}h ago`;
  const author =
    message.role === "assistant" ? "samebot" : (message.author ?? "user");
  return `[${timeAgo}] [${message.id}] ${author}: ${message.content}`;
}
