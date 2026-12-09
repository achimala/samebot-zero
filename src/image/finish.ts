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

/**
 * Trims and shrinks an emoji. Nano Banana 3 draws on a transparent background;
 * if one comes back opaque anyway, the flat background colour is keyed out.
 */
export async function finishEmoji(buffer: Buffer, logger: Logger): Promise<Buffer> {
  let source = buffer;
  if (!(await hasTransparency(buffer))) {
    logger.warn("Emoji came back without alpha; keying out the background");
    source = await keyOutBackground(buffer);
  }
  return sharp(source)
    .trim()
    .resize(EMOJI_MAX_SIZE, EMOJI_MAX_SIZE, { fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer();
}

/**
 * Fallback transparency: if the four corners share a colour, that colour is
 * the background, so fade out pixels close to it. Leaves the image alone when
 * the corners disagree.
 */
export async function keyOutBackground(buffer: Buffer): Promise<Buffer> {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const pixel = (x: number, y: number) => {
    const offset = (y * width + x) * channels;
    return [data[offset]!, data[offset + 1]!, data[offset + 2]!] as const;
  };
  const corners = [pixel(0, 0), pixel(width - 1, 0), pixel(0, height - 1), pixel(width - 1, height - 1)];
  const key = corners[0]!;
  const distance = (a: readonly number[], b: readonly number[]) =>
    Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
  if (corners.some((corner) => distance(corner, key) > 30)) {
    return buffer;
  }

  const inner = 40;
  const outer = 90;
  const pixels = new Uint8Array(data);
  for (let offset = 0; offset < pixels.length; offset += channels) {
    const d = distance([pixels[offset]!, pixels[offset + 1]!, pixels[offset + 2]!], key);
    if (d < outer) {
      const keep = d <= inner ? 0 : (d - inner) / (outer - inner);
      pixels[offset + 3] = Math.round(pixels[offset + 3]! * keep);
    }
  }
  return sharp(Buffer.from(pixels), { raw: { width, height, channels } }).png().toBuffer();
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
 * Turns a clip into a looping GIF `size` px wide. With `transparent`, it's
 * padded to a square and the magenta background is keyed out; without, the
 * clip keeps its own aspect ratio and colours.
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
    const { size } = output;
    const filters = output.transparent
      ? [
          `fps=${plan.sampleFps}`,
          `scale=${size}:${size}:force_original_aspect_ratio=decrease`,
          `pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0xFF00FF`,
          GIF_COLORKEY_FILTER,
        ]
      : [`fps=${plan.sampleFps}`, `scale=${size}:-2`];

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
    const frames = await Promise.all(
      frameNames.map(async (name) => readGifFrame(await readFile(join(directory, name)), output.transparent)),
    );
    return encodeGif(frames, options, output.transparent);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

interface GifFrame {
  pixels: Uint8Array;
  width: number;
  height: number;
}

async function readGifFrame(png: Buffer, transparent: boolean): Promise<GifFrame> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const pixels = new Uint8Array(data);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (transparent && (pixels[offset + 3] ?? 255) < 128) {
      pixels[offset] = 1;
      pixels[offset + 1] = 1;
      pixels[offset + 2] = 1;
      pixels[offset + 3] = 0;
    } else {
      pixels[offset + 3] = 255;
    }
  }
  return { pixels, width: info.width, height: info.height };
}

/** Each frame shows for 1/fps; the last holds `loopDelay` frames longer. */
export function gifFrameDelaysMs(frameCount: number, options: GifOptions): number[] {
  const delay = Math.round(1000 / options.fps);
  return Array.from({ length: frameCount }, (_, index) =>
    index === frameCount - 1 ? delay * (1 + options.loopDelay) : delay,
  );
}

function encodeGif(frames: GifFrame[], options: GifOptions, transparent: boolean): Buffer {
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
