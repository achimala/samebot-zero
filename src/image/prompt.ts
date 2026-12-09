import type { ModelPart } from "./providers/gemini";
import type { SubjectPhotos } from "./references";
import type { ImageKind, InlineImage } from "./types";
import { GIF_KEY_COLOR } from "./finish";

export const EDIT_INSTRUCTION =
  "is the image to edit. Change it as the prompt below says and keep everything else the same.";

export const ANIMATE_INSTRUCTION = "is the starting image. Animate it as the prompt below says.";

export const LIKENESS_INSTRUCTION =
  "Use reference images only to guide subject likeness, facial features and appearance. Generate a completely new original image. Never paste, composite, collage, overlay or include the reference photos themselves in the output. Do not copy their exact pose, expression, framing, background or composition.";

const EMOJI_INSTRUCTION =
  "This is a Discord emoji: it will be shown very small, so keep it bold and clear, with no fine detail or small text.";

const ANIMATION_INSTRUCTION =
  "In a single unbroken scene with no scene cuts. Smooth continuous animation that loops cleanly as a GIF. No dialogue. No sound effects.";

const VIDEO_INSTRUCTION =
  "In a single unbroken scene with no scene cuts. Smooth continuous animation. No dialogue. No sound effects.";

const TRANSPARENT_STILL_INSTRUCTION =
  "Transparent background: just the subject, with no backdrop, frame or ground shadow.";

const TRANSPARENT_ANIMATION_INSTRUCTION = `Solid bright magenta (${GIF_KEY_COLOR}) background wherever it should be transparent, and no magenta anywhere in the subject.`;

export interface PromptInputs {
  kind: ImageKind;
  prompt: string;
  editOf?: InlineImage | undefined;
  /** Images the caller supplied: uploads, recent chat images. */
  references: InlineImage[];
  /** Reference photos of the subjects named in the prompt. */
  subjects: SubjectPhotos[];
  transparent: boolean;
}

/** "Image 3" or "Images 3-5". */
export function imageRangeLabel(first: number, count: number): string {
  return count === 1 ? `Image ${first}` : `Images ${first}-${first + count - 1}`;
}

/** Every image in the order it's sent: the edit base, then references, then subject photos. */
export function orderedImages(inputs: PromptInputs): InlineImage[] {
  return [
    ...(inputs.editOf ? [inputs.editOf] : []),
    ...inputs.references,
    ...inputs.subjects.flatMap((subject) => subject.images),
  ];
}

/** The text sent with the images: what each image is, how to treat them, and the prompt. */
export function buildPromptText(inputs: PromptInputs): string {
  const lines: string[] = [];
  let next = 1;

  if (inputs.editOf) {
    const isStill = inputs.kind === "image" || inputs.kind === "emoji";
    lines.push(`Image 1 ${isStill ? EDIT_INSTRUCTION : ANIMATE_INSTRUCTION}`);
    next = 2;
  }
  if (inputs.references.length > 0) {
    lines.push(`${imageRangeLabel(next, inputs.references.length)}: reference images`);
    next += inputs.references.length;
  }
  for (const subject of inputs.subjects) {
    lines.push(`${imageRangeLabel(next, subject.images.length)}: likeness reference for ${subject.subject}`);
    next += subject.images.length;
  }
  if (inputs.references.length > 0 || inputs.subjects.length > 0) {
    lines.push(LIKENESS_INSTRUCTION);
  }

  lines.push(...kindInstructions(inputs.kind, inputs.transparent));

  return lines.length > 0 ? `${lines.join("\n")}\n\n${inputs.prompt}` : inputs.prompt;
}

function kindInstructions(kind: ImageKind, transparent: boolean): string[] {
  const isAnimation = kind === "gif" || kind === "gif-emoji";
  const lines: string[] = [];
  if (kind === "emoji" || kind === "gif-emoji") {
    lines.push(EMOJI_INSTRUCTION);
  }
  if (isAnimation) {
    lines.push(ANIMATION_INSTRUCTION);
  }
  if (kind === "video") {
    lines.push(VIDEO_INSTRUCTION);
  }
  if (transparent) {
    lines.push(isAnimation ? TRANSPARENT_ANIMATION_INSTRUCTION : TRANSPARENT_STILL_INSTRUCTION);
  }
  return lines;
}

/** Text then images for stills; images then text for video, which reads the frames first. */
export function buildParts(inputs: PromptInputs): ModelPart[] {
  const text: ModelPart = { type: "text", text: buildPromptText(inputs) };
  const images: ModelPart[] = orderedImages(inputs).map((image) => ({ type: "image", image }));
  const isVideo = inputs.kind === "video" || inputs.kind === "gif" || inputs.kind === "gif-emoji";
  return isVideo ? [...images, text] : [text, ...images];
}
