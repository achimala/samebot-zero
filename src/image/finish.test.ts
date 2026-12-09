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
  planGifFrames,
  squareAround,
  subjectBounds,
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

  it("still trims an emoji that comes back without transparency", async () => {
    const out = await finishEmoji(await dotOnBackground({ r: 250, g: 250, b: 250, alpha: 1 }), logger);
    expect((await sharp(out).metadata()).width).toBe(16);
    expect(await hasTransparency(out)).toBe(false);
  });
});

describe("subject cropping", () => {
  const frame = (width: number, height: number, opaque: Array<[number, number]>) => {
    const pixels = new Uint8Array(width * height * 4);
    for (const [x, y] of opaque) pixels[(y * width + x) * 4 + 3] = 255;
    return { pixels, width, height };
  };

  it("finds one box covering the subject in every frame", () => {
    const bounds = subjectBounds([frame(20, 10, [[5, 2]]), frame(20, 10, [[12, 7]])]);
    expect(bounds).toEqual({ left: 5, top: 2, width: 8, height: 6 });
  });

  it("returns null when every frame is empty", () => {
    expect(subjectBounds([frame(4, 4, [])])).toBeNull();
  });

  it("makes a centred square, flush by default, with an optional margin", () => {
    expect(squareAround({ left: 100, top: 50, width: 50, height: 25 }, 0)).toEqual({
      left: 100,
      top: 38,
      width: 50,
      height: 50,
    });
    expect(squareAround({ left: 0, top: 0, width: 100, height: 100 })).toEqual({ left: 0, top: 0, width: 100, height: 100 });
    expect(squareAround({ left: 0, top: 0, width: 100, height: 100 }, 0.04).width).toBe(108);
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
  async function testClip(seconds: number, color: string, filter?: string) {
    const directory = await mkdtemp(join(tmpdir(), "samebot-test-"));
    const path = join(directory, "clip.mp4");
    spawnSync("ffmpeg", [
      "-y", "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=24:d=${seconds}`,
      ...(filter ? ["-vf", filter] : []), "-pix_fmt", "yuv420p", path,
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

  it("keys out magenta and crops a GIF emoji to fill the square", async () => {
    // A 32 px blue box in the middle of a 320x180 magenta clip.
    const gif = await videoToGif(
      await testClip(3, "magenta", "drawbox=x=144:y=74:w=32:h=32:color=blue:t=fill"),
      { frames: 4, fps: 4, loopDelay: 2 },
      { size: 64, transparent: true },
    );
    const meta = await sharp(gif, { animated: true }).metadata();
    expect(meta.width).toBe(64);
    expect(meta.pageHeight).toBe(64);
    expect(meta.delay).toEqual([250, 250, 250, 750]);

    const { data, info } = await sharp(gif).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const visible = Array.from({ length: info.width * info.height }, (_, n) => data[n * 4 + 3]! >= 128);
    const share = visible.filter(Boolean).length / visible.length;
    // The box fills the frame (less its compression-blurred edges), not 1/30 of it as when padded.
    expect(share).toBeGreaterThan(0.9);
  });

  it("crops a subject that runs off the frame's edge without failing", async () => {
    // A tall box touching the top and bottom: its square crop overhangs the frame.
    const gif = await videoToGif(
      await testClip(3, "magenta", "drawbox=x=150:y=0:w=20:h=180:color=blue:t=fill"),
      { frames: 2, fps: 2, loopDelay: 0 },
      { size: 64, transparent: true },
    );
    const meta = await sharp(gif, { animated: true }).metadata();
    expect(meta.width).toBe(64);
    expect(meta.pageHeight).toBe(64);
  });

  it("doesn't key out magenta in a plain GIF", async () => {
    const gif = await videoToGif(await testClip(3, "magenta"), { frames: 2, fps: 2, loopDelay: 0 }, {
      size: 64,
      transparent: false,
    });
    expect(await hasTransparency(await sharp(gif).png().toBuffer())).toBe(false);
  });
});
