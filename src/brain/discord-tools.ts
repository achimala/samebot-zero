import type { Logger } from "pino";
import type { DiscordAdapter } from "../adapters/discord";
import type { AgentContext } from "../agent/types";
import type { ClaudeClient } from "../llm/claude";
import type { HonchoMemoryService } from "../memory/service";
import type { ScrapbookService } from "../scrapbook/service";
import type { ScrapbookMemory } from "../scrapbook/store";
import { ASPECT_RATIOS, fetchImageAsBase64, type AspectRatio, type ImageService } from "../image";
import { writeScrapbookImagePrompt } from "../scrapbook/image-prompt";
import type { SelfFixJobs } from "../selffix/jobs";
import type { FixShipping } from "../selffix/ship";
import type { ReadLogsInput, RenderLogs } from "../selffix/render-logs";

const MAX_REFERENCE_IMAGE_MESSAGES = 4;

export interface DiscordToolDeps {
  adapter: DiscordAdapter;
  image: ImageService;
  llm: ClaudeClient;
  memory: HonchoMemoryService;
  scrapbook: ScrapbookService;
  logger: Logger;
  logs?: RenderLogs;
  selfFix?: SelfFixJobs;
  ship?: FixShipping;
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
        return this.generateImage(context, text("prompt"), ratio, input.gif === true, text("edit_message_id"));
      }
      case "search_memory":
        return this.searchMemory(text("query"), context);
      case "scrapbook":
        return this.scrapbook(context.channelId, text("action"), text("query"));
      case "read_logs":
        return this.deps.logs?.read(input as ReadLogsInput) ?? Promise.resolve("reading logs isn't set up here");
      case "start_self_fix":
        return this.startSelfFix(context, text("request"), text("message_id"));
      case "post_fix":
        return this.deps.ship?.postFix(context.channelId, input) ?? Promise.resolve("posting fixes isn't set up here");
      default:
        return Promise.resolve(`unknown tool: ${name}`);
    }
  }

  private async startSelfFix(context: AgentContext, request: string, messageId: string) {
    if (!this.deps.selfFix) {
      return "self-fix jobs aren't set up here";
    }
    if (!request) {
      return "say what to fix in request";
    }
    const asked = context.history.find((message) => message.id === messageId);
    return this.deps.selfFix.start({
      channelId: context.channelId,
      messageId,
      request,
      requester: asked?.author ?? "someone",
      history: context.history,
    });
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
    editMessageId: string,
  ): Promise<string> {
    const { adapter, image, logger } = this.deps;
    const channelId = context.channelId;

    // Editing reads the image straight from the Discord message, so it works
    // on anything in the channel, including images posted before a deploy.
    const editOf = editMessageId ? await adapter.getMessageImage(channelId, editMessageId) : null;
    if (editMessageId && !editOf) {
      return `couldn't find an image on message ${editMessageId}`;
    }
    const references = editOf ? [] : await this.recentChatImages(context);

    const placeholder = await adapter.sendPlaceholderMessage(channelId, prompt);
    const fail = async (message: string) => {
      if (placeholder) {
        await adapter.editMessage(channelId, placeholder.messageId, message);
      }
      return message;
    };

    const generated = await image.create({
      kind: isGif ? "gif" : "image",
      prompt,
      ...(references.length > 0 && { references }),
      ...(editOf && { editOf }),
      ...(aspectRatio && { aspectRatio }),
    });
    if (generated.isErr()) {
      logger.error({ err: generated.error }, "generate_image failed");
      return fail(`failed to generate ${isGif ? "GIF" : "image"}: ${generated.error.message}`);
    }
    const { buffer, fileName } = generated.value;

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
        await this.deps.adapter.sendMessageWithImage(channelId, quote, image.buffer, image.fileName, image.prompt);
      } else {
        await this.deps.adapter.sendMessage(channelId, quote);
      }
    }
  }

  private async scrapbookImage(memory: ScrapbookMemory) {
    const prompt = await writeScrapbookImagePrompt(this.deps.llm, memory, this.deps.logger);
    if (!prompt) {
      return null;
    }
    const image = await this.deps.image.create({ kind: "image", prompt, aspectRatio: "16:9" });
    if (image.isErr()) {
      this.deps.logger.warn({ err: image.error, memoryId: memory.id }, "Failed to generate scrapbook image");
      return null;
    }
    return { buffer: image.value.buffer, fileName: image.value.fileName, prompt };
  }
}
