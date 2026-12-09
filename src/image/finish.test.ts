import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { createLogger } from "../core/logger";
import {
  finishEmoji,
  gifClipSeconds,
  gifFrameDelaysMs,
  hasTransparency,
  keyOutBackground,
  planGifFrames,
  toModelImage,
  videoToGif,
} from "./finish";

const logger = createLogger("silent");
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

describe("planGifFrames", () => {
  it("samples at the requested fps over just the span the frames need", () => {
    // The old code spread 25 frames over all 8 s (3.1 fps sampled, 12 fps
    // played): about 4× too fast. Now 25 frames at 12 fps cover 25/12 s.
    const plan = planGifFrames(8, { frames: 25, fps: 12, loopDelay: 0 });
    expect(plan.frameCount).toBe(25);
    expect(plan.sampleFps).toBe(12);
    expect(plan.spanSeconds).toBeCloseTo(25 / 12);
    expect(plan.startSeconds).toBe(0);
  });

  it("plays at real speed: span divided by frames equals the frame delay", () => {
    for (const [frames, fps] of [[9, 5], [16, 8], [25, 12], [40, 20]] as const) {
      const plan = planGifFrames(10, { frames, fps, loopDelay: 0 });
      expect(plan.spanSeconds / plan.frameCount).toBeCloseTo(1 / fps);
    }
  });

  it("uses fewer frames when the clip is too short for all of them", () => {
    const plan = planGifFrames(2, { frames: 25, fps: 20, loopDelay: 0 });
    expect(plan.frameCount).toBe(25);
    const short = planGifFrames(1, { frames: 25, fps: 12, loopDelay: 0 });
    expect(short.frameCount).toBe(12);
    expect(short.spanSeconds).toBeCloseTo(1);
  });

  it("always takes at least one frame", () => {
    expect(planGifFrames(0.01, { frames: 25, fps: 1, loopDelay: 0 }).frameCount).toBe(1);
  });
});

describe("gifClipSeconds", () => {
  it("asks for a clip just long enough, within Omni's 3-15 s", () => {
    expect(gifClipSeconds({ frames: 25, fps: 12, loopDelay: 0 })).toBe(3);
    expect(gifClipSeconds({ frames: 25, fps: 5, loopDelay: 0 })).toBe(5);
    expect(gifClipSeconds({ frames: 48, fps: 1, loopDelay: 0 })).toBe(15);
  });
});

describe("gifFrameDelaysMs", () => {
  it("shows each frame for 1/fps and holds the last for loop_delay more", () => {
    expect(gifFrameDelaysMs(3, { frames: 3, fps: 10, loopDelay: 0 })).toEqual([100, 100, 100]);
    expect(gifFrameDelaysMs(3, { frames: 3, fps: 10, loopDelay: 4 })).toEqual([100, 100, 500]);
  });
});

async function solidSquare(color: { r: number; g: number; b: number; alpha?: number }, size = 64) {
  return sharp({ create: { width: size, height: size, channels: 4, background: { alpha: 1, ...color } } })
    .png()
    .toBuffer();
}

async function dotOnBackground(background: { r: number; g: number; b: number; alpha: number }) {
  const dot = await solidSquare({ r: 0, g: 0, b: 255 }, 16);
  return sharp({ create: { width: 64, height: 64, channels: 4, background } })
    .composite([{ input: dot, left: 24, top: 24 }])
    .png()
    .toBuffer();
}

describe("emoji transparency", () => {
  it("detects real alpha", async () => {
    expect(await hasTransparency(await dotOnBackground({ r: 0, g: 0, b: 0, alpha: 0 }))).toBe(true);
    expect(await hasTransparency(await dotOnBackground({ r: 255, g: 255, b: 255, alpha: 1 }))).toBe(false);
  });

  it("keeps native transparency and trims to the subject", async () => {
    const out = await finishEmoji(await dotOnBackground({ r: 0, g: 0, b: 0, alpha: 0 }), logger);
    const meta = await sharp(out).metadata();
    expect(meta.width).toBe(16);
    expect(meta.height).toBe(16);
  });

  it("keys out a flat background when the model returns no alpha", async () => {
    const opaque = await dotOnBackground({ r: 250, g: 250, b: 250, alpha: 1 });
    const keyed = await keyOutBackground(opaque);
    expect(await hasTransparency(keyed)).toBe(true);
    const finished = await finishEmoji(opaque, logger);
    expect((await sharp(finished).metadata()).width).toBe(16);
  });

  it("leaves the image alone when the corners disagree", async () => {
    const left = await solidSquare({ r: 255, g: 0, b: 0 }, 32);
    const mixed = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 1 } } })
      .composite([{ input: left, left: 0, top: 0 }])
      .png()
      .toBuffer();
    expect(await keyOutBackground(mixed)).toBe(mixed);
  });
});

describe("toModelImage", () => {
  it("passes stills through and turns a GIF into a PNG", async () => {
    const png = { data: (await solidSquare({ r: 1, g: 2, b: 3 })).toString("base64"), mimeType: "image/png" };
    expect(await toModelImage(png)).toBe(png);
    const gif = await sharp(await solidSquare({ r: 1, g: 2, b: 3 })).gif().toBuffer();
    const converted = await toModelImage({ data: gif.toString("base64"), mimeType: "image/gif" });
    expect(converted.mimeType).toBe("image/png");
    expect((await sharp(Buffer.from(converted.data, "base64")).metadata()).format).toBe("png");
  });
});

describe.skipIf(!hasFfmpeg)("videoToGif", () => {
  async function testClip(seconds: number, color: string) {
    const directory = await mkdtemp(join(tmpdir(), "samebot-test-"));
    const path = join(directory, "clip.mp4");
    spawnSync("ffmpeg", [
      "-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=24:d=${seconds}`,
      "-pix_fmt", "yuv420p", path,
    ]);
    const buffer = await readFile(path);
    await rm(directory, { recursive: true, force: true });
    return buffer;
  }

  it("makes a GIF with the requested frame count and speed from a long clip", async () => {
    const gif = await videoToGif(await testClip(8, "blue"), { frames: 10, fps: 5, loopDelay: 0 }, {
      size: 128,
      transparent: false,
    });
    const meta = await sharp(gif, { animated: true }).metadata();
    expect(meta.pages).toBe(10);
    expect(meta.delay?.every((delay) => delay === 200)).toBe(true);
    // A plain GIF keeps the clip's 16:9 shape instead of being padded and keyed.
    expect(meta.width).toBe(128);
    expect(meta.pageHeight).toBe(72);
  });

  it("pads and keys out magenta for a transparent GIF emoji", async () => {
    const gif = await videoToGif(await testClip(3, "magenta"), { frames: 4, fps: 4, loopDelay: 2 }, {
      size: 64,
      transparent: true,
    });
    const meta = await sharp(gif, { animated: true }).metadata();
    expect(meta.width).toBe(64);
    expect(meta.pageHeight).toBe(64);
    expect(meta.delay).toEqual([250, 250, 250, 750]);
    expect(await hasTransparency(await sharp(gif).png().toBuffer())).toBe(true);
  });

  it("doesn't key out magenta in a plain GIF", async () => {
    const gif = await videoToGif(await testClip(3, "magenta"), { frames: 2, fps: 2, loopDelay: 0 }, {
      size: 64,
      transparent: false,
    });
    expect(await hasTransparency(await sharp(gif).png().toBuffer())).toBe(false);
  });
});
