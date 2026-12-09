import type { ChatInputCommandInteraction } from "discord.js";
import { type Feature, type RuntimeContext } from "../core/runtime";
import { fetchImageAsBase64 } from "../image";

export class VideoCommandFeature implements Feature {
  private ctx!: RuntimeContext;

  register(context: RuntimeContext): void {
    this.ctx = context;
    context.discord.on("interactionCreate", (interaction) => {
      if (interaction.isChatInputCommand() && interaction.commandName === "video") {
        void this.handleVideo(interaction).catch((error) => {
          this.ctx.logger.error({ err: error }, "Video command failed");
        });
      }
    });
  }

  private async handleVideo(interaction: ChatInputCommandInteraction) {
    const prompt = interaction.options.getString("prompt", true);
    const referenceAttachment = interaction.options.getAttachment("reference");
    const aspectRatio = interaction.options.getString("aspect_ratio") === "9:16" ? "9:16" : "16:9";

    await interaction.deferReply();

    const reference = referenceAttachment?.contentType?.startsWith("image/")
      ? await fetchImageAsBase64(referenceAttachment.url, this.ctx.logger)
      : null;

    const result = await this.ctx.image.create({
      kind: "video",
      prompt,
      aspectRatio,
      ...(reference && { references: [reference] }),
    });

    if (result.isErr()) {
      await interaction.editReply({ content: "Failed to generate video" });
      return;
    }

    await interaction.editReply({
      files: [{ attachment: result.value.buffer, name: result.value.fileName, description: prompt }],
    });
  }
}
