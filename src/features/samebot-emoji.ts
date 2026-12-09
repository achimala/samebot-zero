import type { ChatInputCommandInteraction } from "discord.js";
import { type Feature, type RuntimeContext } from "../core/runtime";
import { fetchImageAsBase64 } from "../image";
import { EmojiPreviews } from "./emoji-previews";

export class SamebotEmojiFeature implements Feature {
  private ctx!: RuntimeContext;
  private previews!: EmojiPreviews;

  register(context: RuntimeContext): void {
    this.ctx = context;
    this.previews = new EmojiPreviews(context);
    context.discord.on("interactionCreate", (interaction) => {
      if (interaction.isChatInputCommand() && interaction.commandName === "emoji") {
        void this.handleSamebotEmoji(interaction).catch((error) => {
          this.ctx.logger.error({ err: error }, "Emoji command failed");
        });
        return;
      }
      this.previews.handle(interaction, "emoji");
    });
  }

  private async handleSamebotEmoji(interaction: ChatInputCommandInteraction) {
    if (!interaction.guild) {
      await interaction.reply({ content: "This command can only be used in a server", ephemeral: true });
      return;
    }
    await interaction.deferReply({ ephemeral: true });

    const prompt = interaction.options.getString("prompt", true);
    const attachment = interaction.options.getAttachment("reference");
    const reference = attachment?.contentType?.startsWith("image/")
      ? await fetchImageAsBase64(attachment.url, this.ctx.logger)
      : null;

    const preview = await this.previews.generatePreview(prompt, {
      ...(reference && { references: [reference] }),
    });
    if (!preview) {
      await interaction.editReply({ content: "Failed to generate emoji preview" });
      return;
    }
    if (!(await this.previews.postPreview(preview))) {
      await interaction.editReply({ content: "Failed to post emoji preview" });
      return;
    }
    await interaction.editReply({
      content: "Emoji preview posted! Check #general in the emoji server to save or reroll.",
    });
  }
}
