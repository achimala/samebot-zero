import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import GIFEncoder from "gif-encoder-2";
import type { Logger } from "pino";
import { clampVideoSeconds } from "./providers/gemini";
import type { GifOptions, InlineImage } from "./types";

const FETCH_TIMEOUT_MS = 15_000;
/** Discord shows emoji at 128px or less and caps uploads at 256 KB. */
const EMOJI_MAX_SIZE = 256;
/** A pixel this transparent or more counts as see-through. */
const TRANSPARENT_ALPHA = 16;
const GIF_TRANSPARENT_COLOR = 0x010101;
/** Omni has no alpha, so transparent GIFs are drawn on magenta and keyed out. */
export const GIF_KEY_COLOR = "#FF00FF";
const GIF_COLORKEY_FILTER = "colorkey=0xFF00FF:0.35:0.08";

/** Downloads an image URL (a Discord attachment, say) as base64 for the model. */
export async function fetchImageAsBase64(url: string, logger: Logger): Promise<InlineImage | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      logger.warn({ url, status: response.status }, "Failed to fetch image");
      return null;
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const mimeType = response.headers.get("content-type")?.split(";")[0] ?? "image/png";
    return { data: buffer.toString("base64"), mimeType };
  } catch (error) {
    logger.warn({ err: error, url }, "Failed to fetch image");
    return null;
  }
}

/**
 * The models take PNG, JPEG and WebP stills. Anything else (a GIF emoji being
 * edited, say) becomes a PNG of its first frame.
 */
export async function toModelImage(image: InlineImage): Promise<InlineImage> {
  if (["image/png", "image/jpeg", "image/webp"].includes(image.mimeType)) {
    return image;
  }
  const png = await sharp(Buffer.from(image.data, "base64"), { pages: 1 }).png().toBuffer();
  return { data: png.toString("base64"), mimeType: "image/png" };
}

/** Whether any pixel is see-through. */
export async function hasTransparency(buffer: Buffer): Promise<boolean> {
  const image = sharp(buffer);
  const { hasAlpha } = await image.metadata();
  if (!hasAlpha) {
    return false;
  }
  const { channels } = await image.stats();
  const alpha = channels[3];
  return alpha !== undefined && alpha.min < TRANSPARENT_ALPHA;
}

/** Trims an emoji to its subject and shrinks it. Nano Banana 3 draws it on a transparent background. */
export async function finishEmoji(buffer: Buffer, logger: Logger): Promise<Buffer> {
  if (!(await hasTransparency(buffer))) {
    logger.warn("Emoji came back without transparency");
  }
  return sharp(buffer)
    .trim()
    .resize(EMOJI_MAX_SIZE, EMOJI_MAX_SIZE, { fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer();
}

export interface GifFramePlan {
  /** Where sampling starts in the clip. */
  startSeconds: number;
  /** How much of the clip the frames cover: frameCount / fps. */
  spanSeconds: number;
  frameCount: number;
  /** Frames are sampled at the playback rate, so the GIF plays at real speed. */
  sampleFps: number;
}

/**
 * Samples at the requested fps over just the span the frame count needs.
 * (Spreading the frames over the whole clip played an 8 s clip at about 4×.)
 */
export function planGifFrames(durationSeconds: number, options: GifOptions): GifFramePlan {
  const available = Math.max(1, Math.floor(durationSeconds * options.fps));
  const frameCount = Math.max(1, Math.min(options.frames, available));
  return {
    startSeconds: 0,
    spanSeconds: frameCount / options.fps,
    frameCount,
    sampleFps: options.fps,
  };
}

/** How long a clip to ask Omni for: enough for every frame, within its 3–15 s range. */
export function gifClipSeconds(options: GifOptions): number {
  return clampVideoSeconds(options.frames / options.fps);
}

/**
 * Turns a clip into a looping GIF. A plain GIF is `size` px wide and keeps the
 * clip's aspect ratio and background. A transparent one keys out the magenta
 * background, then crops every frame to one square around wherever the
 * subject goes, so it fills the `size` px emoji instead of floating in it.
 */
export async function videoToGif(
  video: Buffer,
  options: GifOptions,
  output: { size: number; transparent: boolean },
): Promise<Buffer> {
  const directory = await mkdtemp(join(tmpdir(), "samebot-gif-"));
  const videoPath = join(directory, "input.mp4");
  try {
    await writeFile(videoPath, video);
    const plan = planGifFrames(await videoDurationSeconds(videoPath), options);
    const filters = output.transparent
      ? [`fps=${plan.sampleFps}`, GIF_COLORKEY_FILTER, "format=rgba"]
      : [`fps=${plan.sampleFps}`, `scale=${output.size}:-2`];

    await runCommand("ffmpeg", [
      "-y",
      "-ss",
      String(plan.startSeconds),
      "-i",
      videoPath,
      "-t",
      plan.spanSeconds.toFixed(3),
      "-vf",
      filters.join(","),
      "-frames:v",
      String(plan.frameCount),
      join(directory, "frame_%03d.png"),
    ]);

    const frameNames = (await readdir(directory)).filter((name) => name.startsWith("frame_")).sort();
    if (frameNames.length === 0) {
      throw new Error("Video frame extraction produced no frames");
    }
    const pngs = await Promise.all(frameNames.map((name) => readFile(join(directory, name))));
    const frames = output.transparent
      ? await cropToSubject(await Promise.all(pngs.map(readRgba)), output.size)
      : await Promise.all(pngs.map(readRgba));
    return encodeGif(frames.map((frame) => toGifPixels(frame, output.transparent)), options, output.transparent);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export interface RgbaFrame {
  pixels: Uint8Array;
  width: number;
  height: number;
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

async function readRgba(png: Buffer): Promise<RgbaFrame> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { pixels: new Uint8Array(data), width: info.width, height: info.height };
}

/** The smallest box holding every visible pixel of every frame, or null if all are empty. */
export function subjectBounds(frames: RgbaFrame[]): Box | null {
  let left = Infinity;
  let top = Infinity;
  let right = -1;
  let bottom = -1;
  for (const { pixels, width, height } of frames) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (pixels[(y * width + x) * 4 + 3]! >= 128) {
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x);
          bottom = Math.max(bottom, y);
        }
      }
    }
  }
  return right < 0 ? null : { left, top, width: right - left + 1, height: bottom - top + 1 };
}

/** A square centred on the box, a little bigger so the subject isn't touching the edges. */
export function squareAround(box: Box, margin = 0.04): Box {
  const side = Math.ceil(Math.max(box.width, box.height) * (1 + 2 * margin));
  return {
    left: Math.round(box.left + box.width / 2 - side / 2),
    top: Math.round(box.top + box.height / 2 - side / 2),
    width: side,
    height: side,
  };
}

/** Crops every frame to the same square around the subject and scales it to `size`. */
async function cropToSubject(frames: RgbaFrame[], size: number): Promise<RgbaFrame[]> {
  const first = frames[0]!;
  const bounds = subjectBounds(frames) ?? { left: 0, top: 0, width: first.width, height: first.height };
  const square = squareAround(bounds);
  return Promise.all(
    frames.map(async (frame) => {
      // The square can run past the frame's edges; pad with transparency first.
      const pad = {
        top: Math.max(0, -square.top),
        left: Math.max(0, -square.left),
        bottom: Math.max(0, square.top + square.height - frame.height),
        right: Math.max(0, square.left + square.width - frame.width),
      };
      // Two passes: within one pipeline sharp extracts before it extends.
      const padded = await sharp(Buffer.from(frame.pixels), {
        raw: { width: frame.width, height: frame.height, channels: 4 },
      })
        .extend({ ...pad, background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .raw()
        .toBuffer({ resolveWithObject: true });
      const { data } = await sharp(padded.data, {
        raw: { width: padded.info.width, height: padded.info.height, channels: 4 },
      })
        .extract({
          left: square.left + pad.left,
          top: square.top + pad.top,
          width: square.width,
          height: square.height,
        })
        .resize(size, size)
        .raw()
        .toBuffer({ resolveWithObject: true });
      return { pixels: new Uint8Array(data), width: size, height: size };
    }),
  );
}

/** GIF has one-bit transparency: see-through pixels become the reserved colour, the rest opaque. */
function toGifPixels(frame: RgbaFrame, transparent: boolean): RgbaFrame {
  const pixels = new Uint8Array(frame.pixels);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (transparent && pixels[offset + 3]! < 128) {
      pixels[offset] = 1;
      pixels[offset + 1] = 1;
      pixels[offset + 2] = 1;
      pixels[offset + 3] = 0;
    } else {
      pixels[offset + 3] = 255;
    }
  }
  return { ...frame, pixels };
}

/** Each frame shows for 1/fps; the last holds `loopDelay` frames longer. */
export function gifFrameDelaysMs(frameCount: number, options: GifOptions): number[] {
  const delay = Math.round(1000 / options.fps);
  return Array.from({ length: frameCount }, (_, index) =>
    index === frameCount - 1 ? delay * (1 + options.loopDelay) : delay,
  );
}

function encodeGif(frames: RgbaFrame[], options: GifOptions, transparent: boolean): Buffer {
  const { width, height } = frames[0]!;
  const encoder = new GIFEncoder(width, height, "neuquant", true);
  encoder.start();
  encoder.setRepeat(0);
  encoder.setQuality(1);
  if (transparent) {
    encoder.setDispose(2);
    encoder.setTransparent(GIF_TRANSPARENT_COLOR);
  }
  const delays = gifFrameDelaysMs(frames.length, options);
  frames.forEach((frame, index) => {
    encoder.setDelay(delays[index]!);
    encoder.addFrame(frame.pixels);
  });
  encoder.finish();
  return encoder.out.getData();
}

async function videoDurationSeconds(videoPath: string): Promise<number> {
  const output = await runCommand("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    videoPath,
  ]);
  const seconds = Number.parseFloat(output.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error("Could not determine video duration");
  }
  return seconds;
}

function runCommand(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`${command} exited with code ${code}: ${stderr || stdout}`));
      }
    });
  });
}
