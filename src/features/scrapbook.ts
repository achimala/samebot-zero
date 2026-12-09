import type { Message } from "discord.js";
import { type Feature, type RuntimeContext } from "../core/runtime";
import type { ScrapbookMemory } from "../scrapbook/store";
import { writeScrapbookImagePrompt } from "../scrapbook/image-prompt";
import { EditableImage, fileNameFor, formatPromptChain } from "./message-image";

const INACTIVITY_TIMEOUT_MS = 90 * 60 * 1000;
const SCRAPBOOK_EXTRACTION_INTERVAL = 6;

interface ChannelState {
  lastActivityAt: number;
  messagesSinceLastExtraction: number;
  hasSentConversationStarter: boolean;
}

export class ScrapbookFeature implements Feature {
  private ctx!: RuntimeContext;
  private channelStates = new Map<string, ChannelState>();
  private inactivityTimer: NodeJS.Timeout | null = null;
  private editable!: EditableImage;

  register(context: RuntimeContext): void {
    this.ctx = context;

    context.discord.on("messageCreate", (message) => {
      void this.handleMessage(message);
    });

    this.editable = new EditableImage(context, {
      prefix: "scrapbook",
      title: "Edit Scrapbook Image",
      fileBase: "scrapbook-memory",
      aspectRatio: "16:9",
    });
    context.discord.on("interactionCreate", (interaction) => {
      this.editable.handle(interaction);
    });

    context.discord.once("clientReady", () => {
      this.startInactivityTimer();
    });
  }

  private async handleMessage(message: Message) {
    if (message.author.bot || message.system) {
      return;
    }

    const channelId = message.channelId;
    const isMainChannel = channelId === this.ctx.config.mainChannelId;

    if (!isMainChannel) {
      return;
    }

    let state = this.channelStates.get(channelId);
    if (!state) {
      state = {
        lastActivityAt: Date.now(),
        messagesSinceLastExtraction: 0,
        hasSentConversationStarter: false,
      };
      this.channelStates.set(channelId, state);
    }

    state.lastActivityAt = Date.now();
    state.hasSentConversationStarter = false;
    state.messagesSinceLastExtraction++;

    if (state.messagesSinceLastExtraction >= SCRAPBOOK_EXTRACTION_INTERVAL) {
      // Reset before awaiting so messages arriving mid-detection don't start
      // overlapping detections that save the same quote.
      state.messagesSinceLastExtraction = 0;
      await this.runScrapbookDetection(channelId);
    }
  }

  private async runScrapbookDetection(channelId: string): Promise<void> {
    const conversationContext = this.ctx.conversation?.getContext(channelId);
    if (!conversationContext || conversationContext.history.length < 3) {
      return;
    }

    const messages: Array<{
      id: string;
      author: string;
      content: string;
      timestamp: number;
    }> = [];

    for (const m of conversationContext.history) {
      if (m.role !== "user") {
        continue;
      }
      const author = m.author ?? "unknown";
      messages.push({
        id: m.id,
        author,
        content: m.content,
        timestamp: m.timestamp,
      });
    }

    const keyMessageId = await this.ctx.scrapbook.detectKeyMessage(messages);
    if (!keyMessageId) {
      return;
    }

    const keyMessage = messages.find((m) => m.id === keyMessageId);
    if (!keyMessage) {
      this.ctx.logger.warn(
        { keyMessageId },
        "Key message ID not found in messages",
      );
      return;
    }

    await this.ctx.scrapbook.saveMemory(keyMessage, messages);
  }

  private startInactivityTimer(): void {
    this.inactivityTimer = setInterval(() => {
      void this.checkInactivity();
    }, 60000);
  }

  private async checkInactivity(): Promise<void> {
    const mainChannelId = this.ctx.config.mainChannelId;
    const state = this.channelStates.get(mainChannelId);

    if (!state) {
      return;
    }

    if (state.hasSentConversationStarter) {
      return;
    }

    const timeSinceActivity = Date.now() - state.lastActivityAt;
    if (timeSinceActivity < INACTIVITY_TIMEOUT_MS) {
      return;
    }

    await this.sendConversationStarter(mainChannelId, state);
  }

  private async sendConversationStarter(
    channelId: string,
    state: ChannelState,
  ): Promise<void> {
    const memory = await this.ctx.scrapbook.getRandomMemory();
    if (!memory) {
      return;
    }

    state.hasSentConversationStarter = true;

    const formattedMemory = this.formatScrapbookMemory(memory);

    // Make the picture first, so the quote and its image land together.
    const imagePrompt = await writeScrapbookImagePrompt(this.ctx.llm, memory, this.ctx.logger);
    const image = imagePrompt
      ? await this.ctx.image.create({
          kind: "image",
          prompt: imagePrompt,
          aspectRatio: "16:9",
          priority: "quality",
        })
      : null;

    await this.ctx.messenger.sendToChannel(channelId, formattedMemory);
    if (!imagePrompt || !image || image.isErr()) {
      return;
    }

    const sent = await this.ctx.messenger.sendBuffer(
      channelId,
      image.value.buffer,
      fileNameFor("scrapbook-memory", image.value.mimeType),
      formatPromptChain([imagePrompt]),
    );
    if (sent.isErr()) {
      return;
    }
    try {
      const channel = await this.ctx.discord.channels.fetch(channelId);
      if (channel?.isTextBased()) {
        await this.editable.attachButton(await channel.messages.fetch(sent.value.messageId));
      }
    } catch (error) {
      this.ctx.logger.warn({ err: error }, "Failed to add edit button to scrapbook image");
    }
  }

  private formatScrapbookMemory(memory: ScrapbookMemory): string {
    return `> ${memory.keyMessage}\n— ${memory.author}`;
  }
}
