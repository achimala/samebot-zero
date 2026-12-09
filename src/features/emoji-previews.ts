import { z } from "zod";
import {
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type APIModalInteractionResponseCallbackComponent,
  type ButtonInteraction,
  type Guild,
  type GuildEmoji,
  type Interaction,
  type Message,
  type ModalSubmitInteraction,
  type TextChannel,
} from "discord.js";
import type { RuntimeContext } from "../core/runtime";
import {
  DEFAULT_GIF_OPTIONS,
  type GifOptions,
  type ImageRequest,
  type InlineImage,
} from "../image";
import { imageAttachment, readAttachedImage } from "../discord/attachments";

const MAX_EMOJI_SLOTS = 50;
const STATUS_LINE = /^(🔄|❌|✅)/u;

export type EmojiKind = "emoji" | "gif-emoji";

export interface GeneratedEmoji {
  emoji: GuildEmoji;
  name: string;
}

export interface EmojiPreview {
  kind: EmojiKind;
  name: string;
  prompt: string;
  buffer: Buffer;
  gifOptions?: GifOptions;
}

export interface EmojiGenerationOptions {
  references?: InlineImage[] | undefined;
  /** The current emoji, when editing rather than starting fresh. */
  editOf?: InlineImage | undefined;
  name?: string | undefined;
}

const PREFIX: Record<EmojiKind, string> = { emoji: "emoji", "gif-emoji": "gifemoji" };

/** "**:cool_cat:** a cool cat" plus any status lines → name and prompt. */
export function parsePreviewContent(content: string): { name: string; prompt: string } | null {
  const body = content
    .split("\n")
    .filter((line) => !STATUS_LINE.test(line))
    .join("\n");
  const match = body.match(/^\*\*:([a-z0-9_]+):\*\* ([\s\S]*)$/);
  return match ? { name: match[1]!, prompt: match[2]!.trim() } : null;
}

export function previewContent(name: string, prompt: string, status?: string): string {
  return `**:${name}:** ${prompt}${status ? `\n${status}` : ""}`;
}

/** GIF settings ride along in the Reroll button's id, e.g. gifemoji-reroll-25.12.0. */
export function gifOptionsFromCustomId(customId: string): GifOptions {
  const match = customId.match(/-(\d+)\.(\d+)\.(\d+)$/);
  if (!match) {
    return DEFAULT_GIF_OPTIONS;
  }
  return parseGifSettings(`${match[1]},${match[2]},${match[3]}`);
}

/** "frames,fps,loop_delay", falling back to the given options for anything out of range. */
export function parseGifSettings(input: string, fallback: GifOptions = DEFAULT_GIF_OPTIONS): GifOptions {
  const [frames, fps, loopDelay] = input.split(",").map((part) => Number.parseInt(part.trim(), 10));
  const within = (value: number | undefined, min: number, max: number) =>
    value !== undefined && Number.isInteger(value) && value >= min && value <= max;
  return {
    frames: within(frames, 2, 60) ? frames! : fallback.frames,
    fps: within(fps, 1, 20) ? fps! : fallback.fps,
    loopDelay: within(loopDelay, 0, 30) ? loopDelay! : fallback.loopDelay,
  };
}

/**
 * Emoji previews posted to the emoji server's #general with Save, Reroll and
 * Cancel. The preview message is the only state: its text holds the name and
 * prompt and its attachment holds the image, so buttons work across deploys.
 */
export class EmojiPreviews {
  constructor(private readonly ctx: RuntimeContext) {}

  generatePreview(prompt: string, options: EmojiGenerationOptions = {}) {
    return this.generate({ kind: "emoji", prompt }, options);
  }

  generateGifPreview(
    prompt: string,
    options: EmojiGenerationOptions = {},
    gifOptions: GifOptions = DEFAULT_GIF_OPTIONS,
  ) {
    return this.generate({ kind: "gif-emoji", prompt, gif: gifOptions }, options);
  }

  private async generate(
    request: ImageRequest & { kind: EmojiKind },
    options: EmojiGenerationOptions,
  ): Promise<EmojiPreview | null> {
    const namePromise: Promise<string | null> = options.name
      ? Promise.resolve(this.sanitizeEmojiName(options.name))
      : this.generateEmojiName(request.prompt).match(
          (name) => name,
          (error) => {
            this.ctx.logger.error({ err: error }, "Failed to generate emoji name");
            return null;
          },
        );

    const [name, image] = await Promise.all([
      namePromise,
      this.ctx.image.create({
        ...request,
        ...(options.references && options.references.length > 0 && { references: options.references }),
        ...(options.editOf && { editOf: options.editOf }),
      }),
    ]);

    if (!name || image.isErr()) {
      return null;
    }

    return {
      kind: request.kind,
      name,
      prompt: request.prompt,
      buffer: image.value.buffer,
      ...(request.gif && { gifOptions: request.gif }),
    };
  }

  /** Posts a preview to the emoji server; returns whether it went out. */
  async postPreview(preview: EmojiPreview): Promise<boolean> {
    const emojiGuild = this.emojiGuild();
    const generalChannel = emojiGuild ? this.getGeneralChannel(emojiGuild) : undefined;
    if (!generalChannel) {
      this.ctx.logger.warn({ emojiGuildId: this.ctx.config.emojiGuildId }, "No #general channel for emoji preview");
      return false;
    }
    try {
      await (generalChannel as TextChannel).send(this.previewMessage(preview));
      return true;
    } catch (error) {
      this.ctx.logger.error({ err: error }, "Failed to post emoji preview");
      return false;
    }
  }

  private previewMessage(preview: EmojiPreview) {
    const prefix = PREFIX[preview.kind];
    const gif = preview.gifOptions ?? DEFAULT_GIF_OPTIONS;
    const rerollId =
      preview.kind === "gif-emoji"
        ? `${prefix}-reroll-${gif.frames}.${gif.fps}.${gif.loopDelay}`
        : `${prefix}-reroll`;
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${prefix}-save`).setLabel("Save").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(rerollId).setLabel("Reroll").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`${prefix}-cancel`).setLabel("Cancel").setStyle(ButtonStyle.Danger),
    );
    return {
      content: previewContent(preview.name, preview.prompt),
      files: [
        {
          attachment: preview.buffer,
          name: `${preview.name}.${preview.kind === "gif-emoji" ? "gif" : "png"}`,
        },
      ],
      components: [row],
    };
  }

  /** Routes Save, Reroll, Cancel and the reroll modal for one kind; returns whether it handled it. */
  handle(interaction: Interaction, kind: EmojiKind): boolean {
    const prefix = PREFIX[kind];
    const run = (task: Promise<void>) => {
      void task.catch((error) => this.ctx.logger.error({ err: error, kind }, "Emoji preview action failed"));
      return true;
    };
    if (interaction.isModalSubmit() && interaction.customId.startsWith(`${prefix}-reroll-modal-`)) {
      return run(this.onRerollModal(interaction, kind));
    }
    if (!interaction.isButton()) {
      return false;
    }
    const id = interaction.customId;
    if (id.startsWith(`${prefix}-save`)) {
      return run(this.onSave(interaction, kind));
    }
    if (id.startsWith(`${prefix}-reroll`)) {
      return run(this.onReroll(interaction, kind));
    }
    if (id.startsWith(`${prefix}-cancel`)) {
      return run(this.onCancel(interaction));
    }
    return false;
  }

  private async onSave(interaction: ButtonInteraction, kind: EmojiKind) {
    const parsed = parsePreviewContent(interaction.message.content);
    const image = await readAttachedImage(interaction.message, this.ctx.logger);
    if (!parsed || !image) {
      await interaction.reply({ content: "This preview can't be saved (no emoji found on it).", ephemeral: true });
      return;
    }
    await interaction.deferUpdate();

    const saved = await this.saveEmoji(parsed.name, Buffer.from(image.data, "base64"), kind === "gif-emoji");
    await interaction.message.edit({
      content: saved
        ? previewContent(saved.name, parsed.prompt, `✅ Saved${kind === "gif-emoji" ? " animated emoji" : ""}! ${saved.emoji}`)
        : previewContent(parsed.name, parsed.prompt, `❌ Failed to save ${kind === "gif-emoji" ? "GIF emoji" : "emoji"}`),
      components: [],
    });
  }

  private async onReroll(interaction: ButtonInteraction, kind: EmojiKind) {
    const parsed = parsePreviewContent(interaction.message.content);
    if (!parsed) {
      await interaction.reply({ content: "This preview can't be rerolled.", ephemeral: true });
      return;
    }
    const gifOptions = kind === "gif-emoji" ? gifOptionsFromCustomId(interaction.customId) : undefined;
    await interaction.showModal(
      this.createRerollModal(kind, interaction.message.id, parsed.name, parsed.prompt, gifOptions),
    );
  }

  private async onCancel(interaction: ButtonInteraction) {
    await interaction.deferUpdate();
    try {
      await interaction.message.delete();
    } catch (error) {
      this.ctx.logger.warn({ err: error }, "Failed to delete message on cancel");
    }
  }

  private async onRerollModal(interaction: ModalSubmitInteraction, kind: EmojiKind) {
    // Older previews put a preview id before the message id; the message id is always last.
    const messageId = interaction.customId.slice(interaction.customId.lastIndexOf("-") + 1);
    if (!interaction.channel) {
      await interaction.reply({ content: "Unable to access the channel.", ephemeral: true });
      return;
    }
    await interaction.deferReply({ ephemeral: true });

    const message: Message | null = await interaction.channel.messages.fetch(messageId).catch(() => null);
    const previous = message ? parsePreviewContent(message.content) : null;
    if (!message || !previous) {
      await interaction.editReply({ content: "Unable to find the original preview." });
      return;
    }

    const isEdit = (interaction.fields.getStringSelectValues("emoji-mode")[0] ?? "fresh") === "edit";
    const name = interaction.fields.getTextInputValue("emoji-name");
    const prompt = interaction.fields.getTextInputValue("emoji-prompt");
    const editOf = isEdit && imageAttachment(message) ? await readAttachedImage(message, this.ctx.logger) : null;
    if (isEdit && !editOf) {
      await interaction.editReply({ content: "Couldn't read the current emoji to edit it." });
      return;
    }

    await message.edit({
      content: previewContent(previous.name, previous.prompt, `🔄 ${isEdit ? "Editing..." : "Rerolling..."}`),
      components: [],
    });

    const options = { name, ...(editOf && { editOf }) };
    const preview =
      kind === "gif-emoji"
        ? await this.generateGifPreview(
            prompt,
            options,
            parseGifSettings(interaction.fields.getTextInputValue("gif-settings")),
          )
        : await this.generatePreview(prompt, options);

    if (!preview) {
      await message.edit({
        content: previewContent(previous.name, previous.prompt, "❌ Failed to generate a new preview"),
        components: [],
      });
      await interaction.editReply({ content: "Failed to generate a new preview." });
      return;
    }

    await message.edit({ ...this.previewMessage(preview), attachments: [] });
    await interaction.deleteReply();
  }

  createRerollModal(
    kind: EmojiKind,
    messageId: string,
    currentName: string,
    currentPrompt: string,
    gifOptions?: GifOptions,
  ) {
    const components: APIModalInteractionResponseCallbackComponent[] = [
      {
        type: 18,
        label: "Generation Mode",
        component: {
          type: 3,
          custom_id: "emoji-mode",
          placeholder: "Choose how to generate...",
          options: [
            { label: "Start Fresh", value: "fresh", description: "Generate a completely new image", default: true },
            { label: "Edit Previous", value: "edit", description: "Modify the current image" },
          ],
        },
      },
      {
        type: 18,
        label: "Emoji Name",
        component: {
          type: 4,
          custom_id: "emoji-name",
          style: 1,
          placeholder: "Enter emoji name (2-32 chars, lowercase alphanumeric and underscores)",
          required: true,
          max_length: 32,
          value: currentName,
        },
      },
      {
        type: 18,
        label: "Prompt",
        description: "Enter image generation prompt (or edit instructions if editing)",
        component: {
          type: 4,
          custom_id: "emoji-prompt",
          style: 2,
          placeholder: "Describe the emoji you want to create...",
          required: true,
          max_length: 500,
          value: currentPrompt.slice(0, 500),
        },
      },
    ];

    if (kind === "gif-emoji") {
      const gif = gifOptions ?? DEFAULT_GIF_OPTIONS;
      components.push({
        type: 18,
        label: "GIF Settings (frames,fps,loop_delay)",
        component: {
          type: 4,
          custom_id: "gif-settings",
          style: 1,
          placeholder: "e.g. 25,12,0 (frames, fps, loop_delay)",
          required: true,
          max_length: 20,
          value: `${gif.frames},${gif.fps},${gif.loopDelay}`,
        },
      });
    }

    return {
      custom_id: `${PREFIX[kind]}-reroll-modal-${messageId}`,
      title: kind === "gif-emoji" ? "Reroll GIF Emoji" : "Reroll Emoji",
      components,
    };
  }

  async saveEmoji(name: string, buffer: Buffer, isGif: boolean): Promise<GeneratedEmoji | null> {
    const emojiGuild = this.emojiGuild();
    if (!emojiGuild) {
      return null;
    }
    try {
      await this.ensureCapacity(emojiGuild, isGif);
      const createdEmoji = await emojiGuild.emojis.create({ attachment: buffer, name });
      this.ctx.logger.info({ emojiId: createdEmoji.id, emojiName: createdEmoji.name }, "Created new emoji");
      return { emoji: createdEmoji, name };
    } catch (error) {
      this.ctx.logger.error({ err: error }, "Failed to create emoji");
      return null;
    }
  }

  private emojiGuild(): Guild | undefined {
    const guild = this.ctx.discord.guilds.cache.get(this.ctx.config.emojiGuildId);
    if (!guild) {
      this.ctx.logger.error({ emojiGuildId: this.ctx.config.emojiGuildId }, "Emoji guild not found");
    }
    return guild;
  }

  async ensureCapacity(emojiGuild: Guild, isGif: boolean) {
    const emojis = await emojiGuild.emojis.fetch();
    const emojisOfType = emojis.filter((emoji) => emoji.animated === isGif);
    
    if (emojisOfType.size >= MAX_EMOJI_SLOTS) {
      const oldestEmoji = emojisOfType.reduce((oldest, current) =>
        oldest.id < current.id ? oldest : current,
      );
      const deletedName = oldestEmoji.name;
      await oldestEmoji.delete();
      this.ctx.logger.info(
        { emojiId: oldestEmoji.id, emojiName: deletedName, isGif },
        "Deleted oldest emoji to make room",
      );
      await this.announcePurgedEmoji(emojiGuild, deletedName);
    }
  }

  private getGeneralChannel(emojiGuild: Guild) {
    return emojiGuild.channels.cache.find(
      (channel) =>
        channel.type === ChannelType.GuildText && channel.name === "general",
    );
  }

  private async announcePurgedEmoji(
    emojiGuild: Guild,
    emojiName: string | null,
  ) {
    const generalChannel = this.getGeneralChannel(emojiGuild);

    if (!generalChannel) {
      return;
    }

    const result = await this.ctx.messenger.sendToChannel(
      generalChannel.id,
      `Purged old emoji \`:${emojiName ?? "unknown"}:\` to make room for a new one`,
    );

    if (result.isErr()) {
      this.ctx.logger.error(
        { err: result.error, emojiName },
        "Failed to announce purged emoji",
      );
    }
  }

  generateEmojiName(prompt: string) {
    return this.ctx.llm
      .chatStructured({
        messages: [
          {
            role: "system",
            content: `Generate a short, descriptive emoji name based on the user's prompt.
The name must:
- Be 2-32 characters long
- Only contain lowercase letters, numbers, and underscores
- Start with a letter
- Be descriptive of the emoji content
- Not include words like "emoji" or "icon"
- Exclude filler words and be as compact as possible, just preserving the most important words, usually only 3 words or less

Examples:
- "a cat on a chair" -> "cat_on_chair"
- "mchang as a pepe" -> "mchang_pepe"
- "cool sunglasses emoji but with tyrus's face" -> "cool_tyrus"

Return only the name, no explanation.`,
          },
          {
            role: "user",
            content: prompt,
          },
        ],
        schema: z.object({
          name: z
            .string()
            .describe(
              "The emoji name (2-32 chars, lowercase alphanumeric and underscores only, must start with a letter)",
            ),
        }),
        model: "haiku",
      })
      .map((response) => this.sanitizeEmojiName(response.name));
  }

  private sanitizeEmojiName(input: string): string {
    let name = input
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "_")
      .replace(/^[^a-z]+/, "")
      .replace(/_+/g, "_")
      .replace(/_$/, "")
      .slice(0, 32);

    if (name.length < 2) {
      name = "emoji_" + name;
    }

    return name;
  }
}
