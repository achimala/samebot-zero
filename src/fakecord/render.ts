import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface RenderOptions {
  gif?: string;
  mp4?: string;
  fps?: number;
  /** Playback speed; default fits the recording into maxSeconds. */
  speed?: number;
  maxSeconds?: number;
  width?: number;
  height?: number;
  /** Start and end of the clip, in ms of the recording. */
  from?: number;
  to?: number;
  /** Seconds to hold the last frame. */
  hold?: number;
}

interface Playwright {
  chromium: {
    launch(options?: Record<string, unknown>): Promise<{
      newPage(options?: Record<string, unknown>): Promise<{
        goto(url: string): Promise<unknown>;
        setContent(html: string): Promise<unknown>;
        evaluate<T>(fn: (arg: number) => T, arg: number): Promise<T>;
        evaluate<T>(fn: () => T): Promise<T>;
        screenshot(options?: Record<string, unknown>): Promise<Buffer>;
      }>;
      close(): Promise<void>;
    }>;
  };
}

/**
 * Playwright isn't a dependency (it brings a browser); use the project's if
 * installed, else a global one, else say how to get it.
 */
async function loadPlaywright(): Promise<Playwright> {
  const roots = [process.cwd(), "/opt/node-tools"];
  try {
    roots.push(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim());
  } catch {
    // no npm on PATH
  }
  for (const root of roots) {
    try {
      const path = createRequire(join(root, "noop.js")).resolve("playwright");
      const module = (await import(pathToFileURL(path).href)) as Playwright & { default?: Playwright };
      return module.default ?? module;
    } catch {
      // try the next place
    }
  }
  throw new Error("rendering needs Playwright and Chromium: npm i -g playwright && npx playwright install chromium");
}

function hasFfmpeg() {
  return spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
}

/** Plays a replay page frame by frame and encodes the frames to MP4 and/or GIF. */
export async function renderReplay(htmlPath: string, options: RenderOptions) {
  if (!options.gif && !options.mp4) {
    throw new Error("say where to write the clip: --gif out.gif and/or --mp4 out.mp4");
  }
  const fps = options.fps ?? 10;
  const playwright = await loadPlaywright();
  const browser = await playwright.chromium.launch();
  const frames = mkdtempSync(join(tmpdir(), "fakecord-frames-"));
  try {
    const page = await browser.newPage({
      viewport: { width: options.width ?? 960, height: options.height ?? 640 },
      deviceScaleFactor: 1,
    });
    await page.goto(`${pathToFileURL(resolve(htmlPath)).href}?render=1`);
    const info = await page.evaluate(() => {
      const data = (window as unknown as { REPLAY: { durationMs: number; readyAt: number } }).REPLAY;
      return { duration: data.durationMs, readyAt: data.readyAt };
    });
    const from = options.from ?? Math.max(0, info.readyAt - 300);
    const to = Math.min(options.to ?? info.duration, info.duration);
    const speed = options.speed ?? Math.max(1, (to - from) / 1000 / (options.maxSeconds ?? 30));
    const step = (1000 / fps) * speed;
    let index = 0;
    for (let t = from; t <= to + step; t += step) {
      await page.evaluate(async (time) => {
        (window as unknown as { setTime: (ms: number) => void }).setTime(time);
        await Promise.all([...document.images].map((img) => img.decode().catch(() => undefined)));
        const box = document.getElementById("messages");
        if (box) box.scrollTop = box.scrollHeight;
      }, Math.min(t, to));
      writeFileSync(join(frames, `${String(index++).padStart(5, "0")}.png`), await page.screenshot({ type: "png" }));
    }
    const last = readFileSync(join(frames, `${String(index - 1).padStart(5, "0")}.png`));
    for (let hold = 0; hold < (options.hold ?? 2) * fps; hold++) {
      writeFileSync(join(frames, `${String(index++).padStart(5, "0")}.png`), last);
    }
    if (!hasFfmpeg()) {
      if (options.mp4) {
        throw new Error("MP4 needs ffmpeg on PATH");
      }
      await gifWithoutFfmpeg(frames, options.gif ?? "", fps);
      return { frames: index, speed };
    }
    const input = ["-y", "-loglevel", "error", "-framerate", String(fps), "-i", join(frames, "%05d.png")];
    if (options.mp4) {
      execFileSync("ffmpeg", [...input, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "23", "-movflags", "+faststart", resolve(options.mp4)]);
    }
    if (options.gif) {
      execFileSync("ffmpeg", [
        ...input,
        "-vf",
        "split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle",
        resolve(options.gif),
      ]);
    }
    return { frames: index, speed };
  } finally {
    await browser.close();
    rmSync(frames, { recursive: true, force: true });
  }
}

async function gifWithoutFfmpeg(framesDir: string, out: string, fps: number) {
  const { default: sharp } = await import("sharp");
  const { default: GIFEncoder } = (await import("gif-encoder-2")) as {
    default: new (width: number, height: number, algorithm: string, optimizer: boolean) => {
      setDelay(ms: number): void;
      start(): void;
      addFrame(data: Buffer): void;
      finish(): void;
      out: { getData(): Buffer };
    };
  };
  const files = readdirSync(framesDir).sort();
  const first = await sharp(join(framesDir, files[0] ?? "")).metadata();
  const encoder = new GIFEncoder(first.width ?? 960, first.height ?? 640, "neuquant", true);
  encoder.setDelay(Math.round(1000 / fps));
  encoder.start();
  for (const file of files) {
    const { data } = await sharp(join(framesDir, file)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    encoder.addFrame(data);
  }
  encoder.finish();
  writeFileSync(resolve(out), encoder.out.getData());
}

/** Screenshots an HTML or SVG file to a PNG (e.g. a diagram for a PR), sized to its content. */
export async function snapshot(inputPath: string, outPath: string, width = 1200) {
  const playwright = await loadPlaywright();
  const browser = await playwright.chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2 });
    if (inputPath.toLowerCase().endsWith(".svg")) {
      // A bare SVG document never finishes a full-page screenshot; wrap it.
      const svg = readFileSync(resolve(inputPath), "utf8");
      await page.setContent(`<!DOCTYPE html><html><body style="margin:0;background:#fff;display:inline-block">${svg}</body></html>`);
    } else {
      await page.goto(pathToFileURL(resolve(inputPath)).href);
    }
    const size = await page.evaluate(() => {
      const box = (document.body.firstElementChild ?? document.body).getBoundingClientRect();
      return { width: Math.ceil(box.right), height: Math.ceil(Math.max(box.bottom, document.body.scrollHeight)) };
    });
    const clip = { x: 0, y: 0, width: Math.min(size.width, width), height: size.height };
    writeFileSync(resolve(outPath), await page.screenshot({ type: "png", fullPage: true, clip }));
  } finally {
    await browser.close();
  }
}
