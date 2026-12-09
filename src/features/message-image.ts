import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type Interaction,
  type Message,
  type ModalSubmitInteraction,
} from "discord.js";
import type { RuntimeContext } from "../core/runtime";
import { imageAttachment, readAttachedImage } from "../discord/attachments";
import type { AspectRatio } from "../image";

/** Discord caps attachment alt text at 1024 characters. */
const MAX_ALT_TEXT = 1024;
const MAX_MODAL_VALUE = 1000;
const CHAIN_SEPARATOR = " → ";

/** "samebot-image" + image/jpeg → "samebot-image.jpg". */
export function fileNameFor(base: string, mimeType: string): string {
  const extension = { "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[mimeType] ?? "png";
  return `${base}.${extension}`;
}

/** The prompts that made an image, kept in its alt text: "a cat → give it a hat". */
export function readPromptChain(message: Message): string[] {
  const description = imageAttachment(message)?.description ?? "";
  return description.split(CHAIN_SEPARATOR).map((part) => part.trim()).filter(Boolean);
}

/** Joins a prompt chain for alt text, dropping the oldest steps if it's too long. */
export function formatPromptChain(chain: string[]): string {
  let parts = [...chain];
  while (parts.length > 1 && parts.join(CHAIN_SEPARATOR).length > MAX_ALT_TEXT) {
    parts = parts.slice(1);
  }
  return parts.join(CHAIN_SEPARATOR).slice(0, MAX_ALT_TEXT);
}

/**
 * An Edit button on a posted image. Everything it needs (the image and the
 * prompts that made it) is read back from the message, so it keeps working
 * across deploys.
 */
export class EditableImage {
  constructor(
    private readonly ctx: RuntimeContext,
    private readonly options: {
      /** Custom id prefix, e.g. "img" gives "img-edit-<messageId>". */
      prefix: string;
      title: string;
      /** File name without extension, e.g. "samebot-image". */
      fileBase: string;
      aspectRatio?: AspectRatio;
    },
  ) {}

  private get buttonPrefix() {
    return `${this.options.prefix}-edit-`;
  }

  private get modalPrefix() {
    return `${this.options.prefix}-edit-modal-`;
  }

  buttonRow(messageId: string): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`${this.buttonPrefix}${messageId}`)
        .setLabel("Edit")
        .setStyle(ButtonStyle.Primary),
    );
  }

  /** Adds the Edit button to an image message that's already posted. */
  async attachButton(message: Message) {
    await message.edit({ components: [this.buttonRow(message.id)] });
  }

  /** Routes this image's buttons and modals; returns whether it handled the interaction. */
  handle(interaction: Interaction): boolean {
    if (interaction.isModalSubmit() && interaction.customId.startsWith(this.modalPrefix)) {
      void this.onModal(interaction).catch((error) => {
        this.ctx.logger.error({ err: error }, "Image edit failed");
      });
      return true;
    }
    if (interaction.isButton() && interaction.customId.startsWith(this.buttonPrefix)) {
      void this.onButton(interaction).catch((error) => {
        this.ctx.logger.error({ err: error }, "Image edit button failed");
      });
      return true;
    }
    return false;
  }

  private async onButton(interaction: ButtonInteraction) {
    const messageId = interaction.customId.slice(this.buttonPrefix.length);
    if (!imageAttachment(interaction.message)) {
      await interaction.reply({ content: "This message has no image to edit.", ephemeral: true });
      return;
    }
    const lastPrompt = readPromptChain(interaction.message).at(-1) ?? "";
    const input = new TextInputBuilder()
      .setCustomId("edit-prompt")
      .setLabel("Edit Prompt")
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder("Describe how to modify the image...")
      .setRequired(true)
      .setMaxLength(MAX_MODAL_VALUE);
    if (lastPrompt) {
      input.setValue(lastPrompt.slice(0, MAX_MODAL_VALUE));
    }
    const modal = new ModalBuilder()
      .setCustomId(`${this.modalPrefix}${messageId}`)
      .setTitle(this.options.title)
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
    await interaction.showModal(modal);
  }

  private async onModal(interaction: ModalSubmitInteraction) {
    const messageId = interaction.customId.slice(this.modalPrefix.length);
    if (!interaction.channel) {
      await interaction.reply({ content: "Unable to access the channel.", ephemeral: true });
      return;
    }
    await interaction.deferReply({ ephemeral: true });

    const message = await interaction.channel.messages.fetch(messageId).catch(() => null);
    const source = message ? await readAttachedImage(message, this.ctx.logger) : null;
    if (!message || !source) {
      await interaction.editReply({ content: "Couldn't find the original image to edit." });
      return;
    }

    const newPrompt = interaction.fields.getTextInputValue("edit-prompt");
    const chain = [...readPromptChain(message), newPrompt];
    const previousContent = message.content;
    await message.edit({ content: "Editing...", components: [] });

    const result = await this.ctx.image.create({
      kind: "image",
      prompt: newPrompt,
      editOf: source,
      ...(this.options.aspectRatio && { aspectRatio: this.options.aspectRatio }),
    });

    if (result.isErr()) {
      await message.edit({ content: previousContent, components: [this.buttonRow(messageId)] });
      await interaction.editReply({ content: "Failed to edit image. Please try again." });
      return;
    }

    await message.edit({
      content: previousContent,
      files: [
        {
          attachment: result.value.buffer,
          name: fileNameFor(this.options.fileBase, result.value.mimeType),
          description: formatPromptChain(chain),
        },
      ],
      attachments: [],
      components: [this.buttonRow(messageId)],
    });
    await interaction.deleteReply();
  }
}
