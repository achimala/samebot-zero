import type { Attachment, Message } from "discord.js";
import type { Logger } from "pino";
import { fetchImageAsBase64, type InlineImage } from "../image";

/** The first image attached to a message. */
export function imageAttachment(message: Message): Attachment | undefined {
  return message.attachments.find(
    (attachment) =>
      attachment.contentType?.startsWith("image/") === true ||
      /\.(png|jpe?g|gif|webp)$/i.test(attachment.name),
  );
}

/** Downloads the image attached to a message, so edits work from Discord alone. */
export async function readAttachedImage(message: Message, logger: Logger): Promise<InlineImage | null> {
  const attachment = imageAttachment(message);
  if (!attachment) {
    return null;
  }
  const image = await fetchImageAsBase64(attachment.url, logger);
  if (!image) {
    return null;
  }
  // Discord's CDN sometimes answers with a generic type; trust the attachment's.
  return attachment.contentType?.startsWith("image/") ? { ...image, mimeType: attachment.contentType } : image;
}
