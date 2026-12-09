import type { ChatInputCommandInteraction } from "discord.js";
import { type Feature, type RuntimeContext } from "../core/runtime";
import { EditableImage, formatPromptChain } from "./message-image";

export class ImageCommandFeature implements Feature {
  private ctx!: RuntimeContext;
  private editable!: EditableImage;

  register(context: RuntimeContext): void {
    this.ctx = context;
    this.editable = new EditableImage(context, {
      prefix: "img",
      title: "Edit Image",
      fileName: "samebot-image.png",
    });
    context.discord.on("interactionCreate", (interaction) => {
      if (interaction.isChatInputCommand() && interaction.commandName === "img") {
        void this.handleImage(interaction).catch((error) => {
          this.ctx.logger.error({ err: error }, "Image command failed");
        });
        return;
      }
      this.editable.handle(interaction);
    });
  }

  private async handleImage(interaction: ChatInputCommandInteraction) {
    const prompt = interaction.options.getString("prompt", true);
    await interaction.deferReply();

    const result = await this.ctx.image.create({ kind: "image", prompt });
    if (result.isErr()) {
      await interaction.editReply("couldn't draw that, sorry");
      return;
    }

    const message = await interaction.editReply({
      files: [
        {
          attachment: result.value.buffer,
          name: result.value.fileName,
          description: formatPromptChain([prompt]),
        },
      ],
    });
    await this.editable.attachButton(message);
  }
}
