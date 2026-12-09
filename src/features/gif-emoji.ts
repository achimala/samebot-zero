import type { ChatInputCommandInteraction } from "discord.js";
import { type Feature, type RuntimeContext } from "../core/runtime";
import { DEFAULT_GIF_OPTIONS, fetchImageAsBase64, type GifOptions } from "../image";
import { EmojiPreviews } from "./emoji-previews";

export class GifEmojiFeature implements Feature {
  private ctx!: RuntimeContext;
  private previews!: EmojiPreviews;

  register(context: RuntimeContext): void {
    this.ctx = context;
    this.previews = new EmojiPreviews(context);
    context.discord.on("interactionCreate", (interaction) => {
      if (interaction.isChatInputCommand() && interaction.commandName === "gifemoji") {
        void this.handleGifEmoji(interaction).catch((error) => {
          this.ctx.logger.error({ err: error }, "GIF emoji command failed");
        });
        return;
      }
      this.previews.handle(interaction, "gif-emoji");
    });
  }

  private async handleGifEmoji(interaction: ChatInputCommandInteraction) {
    if (!interaction.guild) {
      await interaction.reply({ content: "This command can only be used in a server", ephemeral: true });
      return;
    }
    await interaction.deferReply({ ephemeral: true });

    const prompt = interaction.options.getString("prompt", true);
    const attachment = interaction.options.getAttachment("reference");
    const gif: GifOptions = {
      frames: interaction.options.getInteger("frames") ?? DEFAULT_GIF_OPTIONS.frames,
      fps: interaction.options.getInteger("fps") ?? DEFAULT_GIF_OPTIONS.fps,
      loopDelay: interaction.options.getInteger("loop_delay") ?? DEFAULT_GIF_OPTIONS.loopDelay,
    };
    const reference = attachment?.contentType?.startsWith("image/")
      ? await fetchImageAsBase64(attachment.url, this.ctx.logger)
      : null;

    const preview = await this.previews.generateGifPreview(
      prompt,
      { ...(reference && { references: [reference] }) },
      gif,
    );
    if (!preview) {
      await interaction.editReply({ content: "Failed to generate GIF emoji preview" });
      return;
    }
    if (!(await this.previews.postPreview(preview))) {
      await interaction.editReply({ content: "Failed to post GIF emoji preview" });
      return;
    }
    await interaction.editReply({
      content: "GIF emoji preview posted! Check #general in the emoji server to save or reroll.",
    });
  }
}
