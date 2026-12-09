/** What a caller wants made. Each kind picks a model, a prompt recipe and a finish. */
export type ImageKind = "image" | "emoji" | "gif" | "gif-emoji" | "video";

export type AspectRatio =
  | "1:1"
  | "2:3"
  | "3:2"
  | "3:4"
  | "4:3"
  | "9:16"
  | "16:9"
  | "21:9";

export const ASPECT_RATIOS: readonly AspectRatio[] = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "9:16",
  "16:9",
  "21:9",
];

/** An image sent to the model inline, as base64. */
export interface InlineImage {
  data: string;
  mimeType: string;
}

export interface GifOptions {
  /** Most frames in the GIF. */
  frames: number;
  /** Playback speed; frames are sampled from the clip at this rate too. */
  fps: number;
  /** Extra frames' worth of pause on the last frame before looping. */
  loopDelay: number;
}

export const DEFAULT_GIF_OPTIONS: GifOptions = {
  frames: 25,
  fps: 12,
  loopDelay: 0,
};

/**
 * "interactive": someone is waiting on it, so think less.
 * "quality": a scheduled post, so think more and render bigger.
 */
export type ImagePriority = "interactive" | "quality";

export interface ImageRequest {
  kind: ImageKind;
  prompt: string;
  /**
   * People or things with reference photos to draw. Leave out to find them
   * by name in the prompt; pass [] for none.
   */
  subjects?: string[];
  /** Extra images to use as likeness or style references (uploads, chat images). */
  references?: InlineImage[];
  /** The image to edit: it goes first and the prompt says how to change it. */
  editOf?: InlineImage;
  aspectRatio?: AspectRatio;
  /** Defaults to on for emoji and gif-emoji, off otherwise. */
  transparent?: boolean;
  priority?: ImagePriority;
  /** For gif and gif-emoji. */
  gif?: GifOptions;
}

export interface ImageResult {
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  /** Subjects whose reference photos were used. */
  subjects: string[];
}

export interface RememberedSubject {
  /** The folder the photo went into. */
  name: string;
  isNew: boolean;
  imageCount: number;
}
