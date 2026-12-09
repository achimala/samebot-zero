import type { ChatInputCommandInteraction } from "discord.js";
import { type Feature, type RuntimeContext } from "../core/runtime";
import { DEFAULT_GIF_OPTIONS, fetchImageAsBase64, type GifOptions } from "../image";

export class GifCommandFeature implements Feature {
  private ctx!: RuntimeContext;

  register(context: RuntimeContext): void {
    this.ctx = context;
    context.discord.on("interactionCreate", (interaction) => {
      if (interaction.isChatInputCommand() && interaction.commandName === "gif") {
        void this.handleGif(interaction).catch((error) => {
          this.ctx.logger.error({ err: error }, "GIF command failed");
        });
      }
    });
  }

  private async handleGif(interaction: ChatInputCommandInteraction) {
    const prompt = interaction.options.getString("prompt", true);
    const referenceAttachment = interaction.options.getAttachment("reference");
    const gif: GifOptions = {
      frames: interaction.options.getInteger("frames") ?? DEFAULT_GIF_OPTIONS.frames,
      fps: interaction.options.getInteger("fps") ?? DEFAULT_GIF_OPTIONS.fps,
      loopDelay: interaction.options.getInteger("loop_delay") ?? DEFAULT_GIF_OPTIONS.loopDelay,
    };

    await interaction.deferReply();

    const reference = referenceAttachment?.contentType?.startsWith("image/")
      ? await fetchImageAsBase64(referenceAttachment.url, this.ctx.logger)
      : null;

    const result = await this.ctx.image.create({
      kind: "gif",
      prompt,
      gif,
      ...(reference && { references: [reference] }),
    });

    if (result.isErr()) {
      await interaction.editReply({ content: "Failed to generate GIF" });
      return;
    }

    await interaction.editReply({
      files: [{ attachment: result.value.buffer, name: result.value.fileName, description: prompt }],
    });
  }
}
