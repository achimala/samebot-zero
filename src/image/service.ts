import { ResultAsync } from "neverthrow";
import type { Logger } from "pino";
import { finishEmoji, gifClipSeconds, toModelImage, videoToGif } from "./finish";
import { buildParts } from "./prompt";
import type { ImageProvider, ThinkingLevel, VideoTask } from "./providers/gemini";
import type { SubjectLibrary, SubjectPhotos } from "./references";
import {
  DEFAULT_GIF_OPTIONS,
  type GifOptions,
  type ImageKind,
  type ImageRequest,
  type ImageResult,
  type InlineImage,
  type RememberedSubject,
} from "./types";

/** Nano Banana 3 takes at most 14 input images. */
export const MAX_INPUT_IMAGES = 14;

/** Post-processing steps, swappable in tests so they don't need ffmpeg. */
export interface Finisher {
  modelImage(image: InlineImage): Promise<InlineImage>;
  emoji(buffer: Buffer): Promise<Buffer>;
  gif(video: Buffer, options: GifOptions, output: { size: number; transparent: boolean }): Promise<Buffer>;
}

export interface ImageServiceDeps {
  provider: ImageProvider;
  library: Pick<SubjectLibrary, "list" | "resolve" | "photos" | "remember">;
  logger: Logger;
  finisher?: Finisher;
}

const GIF_SIZE: Record<"gif" | "gif-emoji", number> = { gif: 512, "gif-emoji": 128 };

const FILE_NAMES: Record<ImageKind, string> = {
  image: "samebot-image.png",
  emoji: "samebot-emoji.png",
  gif: "samebot-gif.gif",
  "gif-emoji": "samebot-emoji.gif",
  video: "samebot-video.mp4",
};

/** Transparency is on by default only for emoji; a plain /gif or image keeps its background. */
export function defaultTransparent(kind: ImageKind): boolean {
  return kind === "emoji" || kind === "gif-emoji";
}

/**
 * The one way to make an image, emoji, GIF or video. Callers say what they
 * want; this picks the model, finds reference photos, writes the prompt and
 * post-processes the output.
 */
export class ImageService {
  private readonly finisher: Finisher;

  constructor(private readonly deps: ImageServiceDeps) {
    this.finisher = deps.finisher ?? {
      modelImage: toModelImage,
      emoji: (buffer) => finishEmoji(buffer, deps.logger),
      gif: videoToGif,
    };
  }

  create(request: ImageRequest): ResultAsync<ImageResult, Error> {
    return ResultAsync.fromPromise(this.run(request), (error) => {
      this.deps.logger.error({ err: error, kind: request.kind }, "Image generation failed");
      return error instanceof Error ? error : new Error(String(error));
    });
  }

  listSubjects(): Promise<string[]> {
    return this.deps.library.list();
  }

  rememberSubject(name: string, image: Buffer, mimeType: string): Promise<RememberedSubject | null> {
    return this.deps.library.remember(name, image, mimeType);
  }

  private async run(request: ImageRequest): Promise<ImageResult> {
    const { kind } = request;
    const transparent = request.transparent ?? defaultTransparent(kind);
    const subjectNames = request.subjects ?? (await this.deps.library.resolve(request.prompt));
    const photos = subjectNames.length > 0 ? await this.deps.library.photos(subjectNames) : [];

    const budget = fitImageBudget(request.editOf, request.references ?? [], photos);
    const convert = (images: InlineImage[]) => Promise.all(images.map((image) => this.finisher.modelImage(image)));
    const [editOf] = request.editOf ? await convert([request.editOf]) : [];
    const references = await convert(budget.references);
    const subjects = await Promise.all(
      budget.subjects.map(async (subject) => ({ ...subject, images: await convert(subject.images) })),
    );

    const parts = buildParts({ kind, prompt: request.prompt, editOf, references, subjects, transparent });
    const imageCount = (editOf ? 1 : 0) + references.length + subjects.reduce((n, s) => n + s.images.length, 0);
    const used = subjects.map((subject) => subject.subject);
    this.deps.logger.info(
      { kind, prompt: request.prompt, subjects: used, imageCount, transparent, editing: Boolean(editOf) },
      "Generating image",
    );

    const result = (buffer: Buffer, mimeType: string): ImageResult => ({
      buffer,
      mimeType,
      fileName: mimeType === "image/jpeg" ? FILE_NAMES[kind].replace(/\.png$/, ".jpg") : FILE_NAMES[kind],
      subjects: used,
    });

    if (kind === "image" || kind === "emoji") {
      const quality = request.priority === "quality";
      const thinkingLevel: ThinkingLevel = quality ? "high" : "minimal";
      const still = await this.deps.provider.still({
        parts,
        aspectRatio: kind === "emoji" ? "1:1" : (request.aspectRatio ?? "1:1"),
        imageSize: quality ? "2K" : "1K",
        transparent,
        thinkingLevel,
      });
      if (kind === "emoji") {
        return result(await this.finisher.emoji(still.buffer), "image/png");
      }
      return result(still.buffer, still.mimeType);
    }

    const gifOptions = request.gif ?? DEFAULT_GIF_OPTIONS;
    const isGif = kind === "gif" || kind === "gif-emoji";
    const task = videoTask(imageCount);
    const video = await this.deps.provider.video({
      parts,
      aspectRatio: request.aspectRatio === "9:16" ? "9:16" : "16:9",
      // GIFs end up 512 px wide at most, so 360p (640x360) is plenty at a third of 720p's price.
      ...(isGif && { durationSeconds: gifClipSeconds(gifOptions), resolution: "360p" as const }),
      ...(task && { task }),
    });
    if (!isGif) {
      return result(video, "video/mp4");
    }
    const gif = await this.finisher.gif(video, gifOptions, { size: GIF_SIZE[kind], transparent });
    return result(gif, "image/gif");
  }
}

function videoTask(imageCount: number): VideoTask | undefined {
  if (imageCount === 0) {
    return undefined;
  }
  return imageCount === 1 ? "image_to_video" : "reference_to_video";
}

/**
 * Keeps the input under the model's image limit. The edit base always goes;
 * then subject photos (likeness matters most); then caller references, newest last kept.
 */
export function fitImageBudget(
  editOf: InlineImage | undefined,
  references: InlineImage[],
  subjects: SubjectPhotos[],
): { references: InlineImage[]; subjects: SubjectPhotos[] } {
  let remaining = MAX_INPUT_IMAGES - (editOf ? 1 : 0);
  const keptSubjects: SubjectPhotos[] = [];
  for (const subject of subjects) {
    if (remaining <= 0) {
      break;
    }
    const images = subject.images.slice(0, remaining);
    remaining -= images.length;
    keptSubjects.push({ ...subject, images });
  }
  const keptReferences = remaining > 0 ? references.slice(-remaining) : [];
  return { references: keptReferences, subjects: keptSubjects };
}
