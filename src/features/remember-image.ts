import type { ChatInputCommandInteraction } from "discord.js";
import { type Feature, type RuntimeContext } from "../core/runtime";
import { fetchImageAsBase64 } from "../image";

export class RememberImageFeature implements Feature {
  private ctx!: RuntimeContext;

  register(context: RuntimeContext): void {
    this.ctx = context;
    context.discord.on("interactionCreate", (interaction) => {
      if (interaction.isChatInputCommand() && interaction.commandName === "rememberimage") {
        void this.handleRememberImage(interaction);
      }
    });
  }

  private async handleRememberImage(interaction: ChatInputCommandInteraction) {
    const name = interaction.options.getString("name", true);
    const attachment = interaction.options.getAttachment("image", true);

    if (!attachment.contentType?.startsWith("image/")) {
      await interaction.reply({ content: "Please provide a valid image file", ephemeral: true });
      return;
    }

    await interaction.deferReply({ ephemeral: true });

    const image = await fetchImageAsBase64(attachment.url, this.ctx.logger);
    if (!image) {
      await interaction.editReply({ content: "Failed to download the image" });
      return;
    }

    const saved = await this.ctx.image.rememberSubject(
      name,
      Buffer.from(image.data, "base64"),
      attachment.contentType,
    );
    if (!saved) {
      await interaction.editReply({
        content: "Couldn't save that. Names need at least 2 letters or digits.",
      });
      return;
    }

    const photos = `${saved.imageCount} reference image${saved.imageCount === 1 ? "" : "s"}`;
    const content = saved.isNew
      ? `Created new entity **${saved.name}** with 1 reference image. Use this name in image/emoji prompts to include their likeness!`
      : saved.name !== name.trim().toLowerCase()
        ? `Added reference image to existing entity **${saved.name}** (matched from "${name}"). Now has ${photos}.`
        : `Added reference image to **${saved.name}**. Now has ${photos}.`;
    await interaction.editReply({ content });

    this.ctx.logger.info(
      { entityName: saved.name, inputName: name, isNewEntity: saved.isNew, imageCount: saved.imageCount, userId: interaction.user.id },
      "Added entity reference image",
    );
  }
}
