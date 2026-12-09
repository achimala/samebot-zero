import type { Logger } from "pino";
import type { DiscordAdapter } from "../adapters/discord";
import type { AgentContext } from "../agent/types";
import type { GeminiClient } from "../gemini/client";
import type { ClaudeClient } from "../llm/claude";
import type { HonchoMemoryService } from "../memory/service";
import type { ScrapbookService } from "../scrapbook/service";
import type { ScrapbookMemory } from "../scrapbook/store";
import { DEFAULT_GIF_OPTIONS } from "../utils/emoji-generator";
import type { EntityResolver } from "../utils/entity-resolver";
import { fetchImageAsBase64 } from "../utils/fetch-image";
import { buildGifPrompt, processVideoToGif } from "../utils/image-processing";
import { generateScrapbookImagePrompt } from "../utils/scrapbook-image-prompt";

const MAX_REFERENCE_IMAGE_MESSAGES = 4;
const ASPECT_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"] as const;
type AspectRatio = (typeof ASPECT_RATIOS)[number];

export interface DiscordToolDeps {
  adapter: DiscordAdapter;
  gemini: GeminiClient;
  llm: ClaudeClient;
  memory: HonchoMemoryService;
  scrapbook: ScrapbookService;
  entityResolver: EntityResolver;
  logger: Logger;
}

/** The brain's custom tools, carried out against the Discord channel it's talking in. */
export class DiscordTools {
  constructor(private readonly deps: DiscordToolDeps) {}

  run(name: string, input: Record<string, unknown>, context: AgentContext): Promise<string> {
    const text = (key: string) => (typeof input[key] === "string" ? input[key] : "");
    switch (name) {
      case "react":
        return this.react(context.channelId, text("message_id"), text("emoji"));
      case "generate_image": {
        const ratio = ASPECT_RATIOS.find((value) => value === input.aspect_ratio);
        return this.generateImage(context, text("prompt"), ratio, input.gif === true);
      }
      case "search_memory":
        return this.searchMemory(text("query"), context);
      case "scrapbook":
        return this.scrapbook(context.channelId, text("action"), text("query"));
      default:
        return Promise.resolve(`unknown tool: ${name}`);
    }
  }

  private async react(channelId: string, messageId: string, emojiInput: string) {
    const emoji = this.deps.adapter.resolveEmoji(emojiInput);
    if (!emoji) {
      return `couldn't find an emoji called ${emojiInput}`;
    }
    const result = await this.deps.adapter.react(channelId, messageId, emoji);
    return result.success ? "reacted" : "failed to react (check the message id)";
  }

  private async searchMemory(query: string, context: AgentContext) {
    const results = await this.deps.memory.searchMemories(query, 10, context);
    if (results.length === 0) {
      return "nothing found";
    }
    return results.map((result) => `- ${result.content}`).join("\n");
  }

  private async generateImage(
    context: AgentContext,
    prompt: string,
    aspectRatio: AspectRatio | undefined,
    isGif: boolean,
  ): Promise<string> {
    const { adapter, gemini, entityResolver, logger } = this.deps;
    const channelId = context.channelId;

    let effectivePrompt = prompt;
    const referenceImages = await this.recentChatImages(context);
    const resolution = await entityResolver.resolve(prompt);
    if (resolution) {
      const built = entityResolver.buildPromptWithReferences(resolution);
      effectivePrompt = built.textPrompt;
      if (built.referenceImages) {
        referenceImages.push(...built.referenceImages);
      }
    }

    const placeholder = await adapter.sendPlaceholderMessage(channelId, prompt);
    const fail = async (message: string) => {
      if (placeholder) {
        await adapter.editMessage(channelId, placeholder.messageId, message);
      }
      return message;
    };

    let buffer: Buffer;
    let fileName: string;
    if (isGif) {
      const video = await gemini.generateVideo({
        prompt: buildGifPrompt(effectivePrompt, false),
        ...(referenceImages.length > 0 && { referenceImages }),
      });
      if (video.isErr()) {
        logger.error({ err: video.error }, "GIF video generation failed");
        return fail(`failed to generate GIF: ${video.error.message}`);
      }
      try {
        buffer = await processVideoToGif(video.value.buffer, DEFAULT_GIF_OPTIONS, 512);
      } catch (error) {
        logger.error({ err: error }, "Failed to process GIF");
        return fail("failed to turn the video into a GIF");
      }
      fileName = "samebot-image.gif";
    } else {
      const image = await gemini.generateImage({
        prompt: effectivePrompt,
        ...(referenceImages.length > 0 && { referenceImages }),
        ...(aspectRatio && { aspectRatio }),
      });
      if (image.isErr()) {
        logger.error({ err: image.error }, "Image generation failed");
        return fail(`failed to generate image: ${image.error.message}`);
      }
      buffer = image.value.buffer;
      fileName = "samebot-image.png";
    }

    const result = placeholder
      ? await adapter.editMessageWithImage(channelId, placeholder.messageId, buffer, fileName, prompt)
      : await adapter.sendImage(channelId, buffer, fileName, prompt);
    return result.success ? "posted the image" : `generated it but failed to post: ${result.error}`;
  }

  private async recentChatImages(context: AgentContext) {
    const urls = context.history
      .filter((message) => message.images && message.images.length > 0)
      .slice(-MAX_REFERENCE_IMAGE_MESSAGES)
      .flatMap((message) => message.images ?? []);
    const images = await Promise.all(urls.map((url) => fetchImageAsBase64(url, this.deps.logger)));
    return images.filter((image) => image !== null);
  }

  private async scrapbook(channelId: string, action: string, query: string): Promise<string> {
    const { scrapbook, adapter } = this.deps;
    switch (action) {
      case "random": {
        const memory = await scrapbook.getRandomMemory();
        if (!memory) {
          return "the scrapbook is empty";
        }
        await this.postMemories(channelId, [memory]);
        return `posted: "${memory.keyMessage}" by ${memory.author}`;
      }
      case "search": {
        const results = await scrapbook.searchMemories(query, 5);
        if (results.length === 0) {
          return "no matching quotes";
        }
        await this.postMemories(channelId, results);
        return `posted ${results.length}: ${results.map((m) => `"${m.keyMessage}" by ${m.author}`).join("; ")}`;
      }
      case "context": {
        const memory = await scrapbook.getMemoryByQuote(query);
        if (!memory) {
          return "couldn't find that quote";
        }
        const lines = memory.context.map((m) => `<${m.author}> ${m.content}`).join("\n");
        await adapter.sendMessage(channelId, `**context for "${memory.keyMessage}":**\n\`\`\`\n${lines}\n\`\`\``);
        return "posted the context";
      }
      case "delete": {
        const memory = await scrapbook.getMemoryByQuote(query);
        if (!memory) {
          return "couldn't find that quote";
        }
        return (await scrapbook.deleteMemory(memory.id)) ? "deleted it" : "found it but couldn't delete it";
      }
      default:
        return `unknown scrapbook action: ${action}`;
    }
  }

  /** Posts each memory as one message with its quote and a generated picture. */
  private async postMemories(channelId: string, memories: ScrapbookMemory[]) {
    const withImages = await Promise.all(
      memories.map(async (memory) => ({ memory, image: await this.scrapbookImage(memory) })),
    );
    for (const { memory, image } of withImages) {
      const quote = `> ${memory.keyMessage}\n— ${memory.author}`;
      if (image) {
        await this.deps.adapter.sendMessageWithImage(channelId, quote, image.buffer, "scrapbook-memory.png", image.prompt);
      } else {
        await this.deps.adapter.sendMessage(channelId, quote);
      }
    }
  }

  private async scrapbookImage(memory: ScrapbookMemory) {
    const prompt = await generateScrapbookImagePrompt(
      this.deps.llm,
      this.deps.entityResolver,
      memory,
      this.deps.logger,
    );
    if (!prompt) {
      return null;
    }
    const image = await this.deps.gemini.generateImage({
      prompt: prompt.textPrompt,
      aspectRatio: "16:9",
      ...(prompt.referenceImages && { referenceImages: prompt.referenceImages }),
    });
    if (image.isErr()) {
      this.deps.logger.warn({ err: image.error, memoryId: memory.id }, "Failed to generate scrapbook image");
      return null;
    }
    return { buffer: image.value.buffer, prompt: prompt.textPrompt };
  }
}
