import { GoogleGenAI, type Interactions } from "@google/genai";
import type { Logger } from "pino";
import type { AspectRatio, InlineImage } from "../types";

/** Text and images in the order the model should read them. */
export type ModelPart =
  | { type: "text"; text: string }
  | { type: "image"; image: InlineImage };

/** Nano Banana 3 takes minimal, medium (its default) or high; there is no "low". */
export type ThinkingLevel = "minimal" | "medium" | "high";

export interface StillRequest {
  parts: ModelPart[];
  aspectRatio: AspectRatio;
  imageSize: "1K" | "2K";
  transparent: boolean;
  thinkingLevel: ThinkingLevel;
}

export type VideoTask = "text_to_video" | "image_to_video" | "reference_to_video";

export interface VideoRequest {
  parts: ModelPart[];
  aspectRatio: "16:9" | "9:16";
  /** Whole seconds; Omni takes 3 to 15. */
  durationSeconds?: number;
  task?: VideoTask;
  /** Omni renders 720p by default; 360p costs about a third. */
  resolution?: "360p" | "720p";
}

export interface StillOutput {
  buffer: Buffer;
  mimeType: string;
}

/** What the image service needs from a model provider. */
export interface ImageProvider {
  still(request: StillRequest): Promise<StillOutput>;
  video(request: VideoRequest): Promise<Buffer>;
}

export const MIN_VIDEO_SECONDS = 3;
export const MAX_VIDEO_SECONDS = 15;

const VIDEO_POLL_INTERVAL_MS = 5000;
const VIDEO_POLL_MAX_ATTEMPTS = 120;

type InteractionInput = Array<Interactions.TextContent | Interactions.ImageContent>;

type VideoInteraction = {
  id: string;
  status: string;
  output_video?: { data?: string | undefined; uri?: string | undefined } | undefined;
};

/** Nano Banana 3 for stills and Gemini Omni for video, over the Interactions API. */
export class GeminiProvider implements ImageProvider {
  private readonly client: GoogleGenAI;

  constructor(
    private readonly options: {
      apiKey: string;
      imageModel: string;
      videoModel: string;
    },
    private readonly logger: Logger,
  ) {
    // response_format.background and PNG output exist only on v1beta; v1 returns 400.
    this.client = new GoogleGenAI({ apiKey: options.apiKey, apiVersion: "v1beta" });
  }

  async still(request: StillRequest): Promise<StillOutput> {
    const interaction = await this.client.interactions.create({
      model: this.options.imageModel,
      input: toInteractionInput(request.parts),
      response_format: {
        type: "image",
        aspect_ratio: request.aspectRatio,
        image_size: request.imageSize,
        // Transparent output must be PNG (JPEG is rejected with INVALID_ARGUMENT).
        // Opaque images are JPEG to stay well under Discord's upload limit at 2K.
        mime_type: request.transparent ? "image/png" : "image/jpeg",
        background: request.transparent ? "transparent" : "opaque",
      },
      generation_config: { thinking_level: request.thinkingLevel },
    });

    const data = interaction.output_image?.data;
    if (!data) {
      throw new Error("Image generation returned no data");
    }
    return {
      buffer: Buffer.from(data, "base64"),
      mimeType: interaction.output_image?.mime_type ?? (request.transparent ? "image/png" : "image/jpeg"),
    };
  }

  async video(request: VideoRequest): Promise<Buffer> {
    const interaction = await this.client.interactions.create({
      model: this.options.videoModel,
      input: toInteractionInput(request.parts),
      response_format: {
        type: "video",
        aspect_ratio: request.aspectRatio,
        ...(request.resolution && { resolution: request.resolution }),
        ...(request.durationSeconds !== undefined && {
          duration: `${clampVideoSeconds(request.durationSeconds)}s`,
        }),
      },
      ...(request.task && {
        generation_config: { video_config: { task: request.task } },
      }),
    });

    const completed = await this.waitForCompletion(interaction as VideoInteraction);
    return this.downloadVideo(completed);
  }

  private async waitForCompletion(interaction: VideoInteraction) {
    let current = interaction;
    for (
      let attempt = 0;
      attempt < VIDEO_POLL_MAX_ATTEMPTS && current.status === "in_progress";
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, VIDEO_POLL_INTERVAL_MS));
      current = (await this.client.interactions.get(current.id)) as VideoInteraction;
    }
    if (current.status !== "completed") {
      this.logger.warn({ id: current.id, status: current.status }, "Video interaction did not complete");
      throw new Error(`Video generation ended with status: ${current.status}`);
    }
    return current;
  }

  private async downloadVideo(interaction: VideoInteraction): Promise<Buffer> {
    const output = interaction.output_video;
    if (output?.data) {
      return Buffer.from(output.data, "base64");
    }
    if (output?.uri) {
      const response = await fetch(output.uri, {
        headers: { "x-goog-api-key": this.options.apiKey },
      });
      if (!response.ok) {
        throw new Error(`Failed to download generated video: ${response.status} ${response.statusText}`);
      }
      return Buffer.from(await response.arrayBuffer());
    }
    throw new Error("Video generation returned no data");
  }
}

export function clampVideoSeconds(seconds: number): number {
  return Math.min(MAX_VIDEO_SECONDS, Math.max(MIN_VIDEO_SECONDS, Math.ceil(seconds)));
}

function toInteractionInput(parts: ModelPart[]): InteractionInput {
  return parts.map((part) =>
    part.type === "text"
      ? { type: "text", text: part.text }
      : {
          type: "image",
          data: part.image.data,
          mime_type: part.image.mimeType as Interactions.ImageContent["mime_type"],
        },
  );
}
