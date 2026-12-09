import { describe, expect, it } from "vitest";
import { createLogger } from "../core/logger";
import type { ImageProvider, StillRequest, VideoRequest } from "./providers/gemini";
import type { SubjectPhotos } from "./references";
import { ImageService, MAX_INPUT_IMAGES, fitImageBudget, type Finisher } from "./service";
import type { GifOptions, ImageRequest, InlineImage } from "./types";

const logger = createLogger("silent");
const image = (tag: string): InlineImage => ({ data: tag, mimeType: "image/png" });

function setup(library: Record<string, number> = {}) {
  const stills: StillRequest[] = [];
  const videos: VideoRequest[] = [];
  const gifs: Array<{ options: GifOptions; size: number; transparent: boolean }> = [];
  const emojis: Buffer[] = [];

  const provider: ImageProvider = {
    still: async (request) => {
      stills.push(request);
      return { buffer: Buffer.from("still"), mimeType: "image/png" };
    },
    video: async (request) => {
      videos.push(request);
      return Buffer.from("video");
    },
  };
  const finisher: Finisher = {
    modelImage: async (input) => input,
    emoji: async (buffer) => {
      emojis.push(buffer);
      return Buffer.from("emoji");
    },
    gif: async (_video, options, output) => {
      gifs.push({ options, ...output });
      return Buffer.from("gif");
    },
  };
  const names = Object.keys(library);
  const service = new ImageService({
    provider,
    finisher,
    logger,
    library: {
      list: async () => names,
      resolve: async (prompt) => names.filter((name) => prompt.includes(name)),
      photos: async (subjects): Promise<SubjectPhotos[]> =>
        subjects
          .filter((subject) => (library[subject] ?? 0) > 0)
          .map((subject) => ({
            subject,
            images: Array.from({ length: library[subject]! }, (_, n) => image(`${subject}${n}`)),
          })),
      remember: async () => null,
    },
  });
  const create = async (request: ImageRequest) => (await service.create(request))._unsafeUnwrap();
  return { service, create, stills, videos, gifs, emojis };
}

const textOf = (request: StillRequest | VideoRequest) =>
  request.parts.find((part) => part.type === "text")?.text ?? "";
const imagesOf = (request: StillRequest | VideoRequest) =>
  request.parts.flatMap((part) => (part.type === "image" ? [part.image.data] : []));

describe("ImageService routing", () => {
  it("sends an image to the still model, opaque, fast, at the asked aspect ratio", async () => {
    const { create, stills, videos } = setup();
    const result = await create({ kind: "image", prompt: "a cat", aspectRatio: "16:9" });

    expect(videos).toHaveLength(0);
    expect(stills[0]).toMatchObject({ aspectRatio: "16:9", imageSize: "1K", transparent: false, thinkingLevel: "minimal" });
    expect(result).toMatchObject({ mimeType: "image/png", fileName: "samebot-image.png", subjects: [] });
  });

  it("names the file after the format the model returned", async () => {
    const { service } = setup();
    const jpegService = new ImageService({
      provider: {
        still: async () => ({ buffer: Buffer.from("x"), mimeType: "image/jpeg" }),
        video: async () => Buffer.alloc(0),
      },
      library: { list: async () => [], resolve: async () => [], photos: async () => [], remember: async () => null },
      logger,
    });
    const result = (await jpegService.create({ kind: "image", prompt: "x" }))._unsafeUnwrap();
    expect(result).toMatchObject({ mimeType: "image/jpeg", fileName: "samebot-image.jpg" });
    expect(await service.listSubjects()).toEqual([]);
  });

  it("thinks harder and renders bigger for quality priority", async () => {
    const { create, stills } = setup();
    await create({ kind: "image", prompt: "a cat", priority: "quality" });
    expect(stills[0]).toMatchObject({ imageSize: "2K", thinkingLevel: "high" });
  });

  it("makes emoji square and transparent, then finishes them", async () => {
    const { create, stills, emojis } = setup();
    const result = await create({ kind: "emoji", prompt: "a cat", aspectRatio: "16:9" });

    expect(stills[0]).toMatchObject({ aspectRatio: "1:1", transparent: true });
    expect(textOf(stills[0]!)).toContain("Transparent background");
    expect(textOf(stills[0]!)).not.toContain("#FF00FF");
    expect(emojis).toHaveLength(1);
    expect(result).toMatchObject({ buffer: Buffer.from("emoji"), fileName: "samebot-emoji.png" });
  });

  it("doesn't key a plain /gif", async () => {
    const { create, videos, gifs } = setup();
    const result = await create({ kind: "gif", prompt: "a dancing cat" });

    expect(gifs[0]).toMatchObject({ size: 512, transparent: false });
    expect(textOf(videos[0]!)).not.toContain("magenta");
    expect(result).toMatchObject({ mimeType: "image/gif", fileName: "samebot-gif.gif" });
  });

  it("keys gif-emoji by default, at emoji size", async () => {
    const { create, videos, gifs } = setup();
    await create({ kind: "gif-emoji", prompt: "a dancing cat" });

    expect(gifs[0]).toMatchObject({ size: 128, transparent: true });
    expect(textOf(videos[0]!)).toContain("magenta");
  });

  it("lets a caller turn transparency on or off explicitly", async () => {
    const { create, gifs, stills } = setup();
    await create({ kind: "gif", prompt: "x", transparent: true });
    await create({ kind: "gif-emoji", prompt: "x", transparent: false });
    await create({ kind: "image", prompt: "x", transparent: true });
    expect(gifs.map((gif) => gif.transparent)).toEqual([true, false]);
    expect(stills[0]?.transparent).toBe(true);
  });

  it("passes GIF options through and asks Omni for a clip that fits them", async () => {
    const { create, videos, gifs } = setup();
    const gif = { frames: 30, fps: 6, loopDelay: 3 };
    await create({ kind: "gif", prompt: "x", gif });

    expect(gifs[0]?.options).toEqual(gif);
    expect(videos[0]?.durationSeconds).toBe(5);
    expect(videos[0]?.resolution).toBe("360p");
  });

  it("returns /video as mp4 without a fixed duration", async () => {
    const { create, videos, gifs } = setup();
    const result = await create({ kind: "video", prompt: "x", aspectRatio: "9:16" });

    expect(gifs).toHaveLength(0);
    expect(videos[0]).toMatchObject({ aspectRatio: "9:16" });
    expect(videos[0]?.durationSeconds).toBeUndefined();
    expect(videos[0]?.resolution).toBeUndefined();
    expect(videos[0]?.task).toBeUndefined();
    expect(result).toMatchObject({ mimeType: "video/mp4", fileName: "samebot-video.mp4" });
  });

  it("finds subjects in the prompt and sends their photos", async () => {
    const { create, stills } = setup({ tyrus: 2, anshu: 1 });
    const result = await create({ kind: "image", prompt: "tyrus as a pirate" });

    expect(result.subjects).toEqual(["tyrus"]);
    expect(imagesOf(stills[0]!)).toEqual(["tyrus0", "tyrus1"]);
    expect(textOf(stills[0]!)).toContain("Images 1-2: likeness reference for tyrus");
  });

  it("uses explicit subjects instead of matching, and [] for none", async () => {
    const { create, stills } = setup({ tyrus: 1, anshu: 1 });
    await create({ kind: "image", prompt: "tyrus", subjects: ["anshu"] });
    await create({ kind: "image", prompt: "tyrus", subjects: [] });
    expect(imagesOf(stills[0]!)).toEqual(["anshu0"]);
    expect(imagesOf(stills[1]!)).toEqual([]);
  });

  it("puts the edit base first, then references, then subject photos", async () => {
    const { create, stills } = setup({ tyrus: 1 });
    await create({ kind: "image", prompt: "give tyrus a hat", editOf: image("base"), references: [image("chat")] });

    expect(imagesOf(stills[0]!)).toEqual(["base", "chat", "tyrus0"]);
    const text = textOf(stills[0]!);
    expect(text).toContain("Image 1 is the image to edit");
    expect(text).toContain("Image 2: reference images");
    expect(text).toContain("Image 3: likeness reference for tyrus");
  });

  it("picks the video task from how many images go in", async () => {
    const { create, videos } = setup({ tyrus: 3 });
    await create({ kind: "gif", prompt: "x", references: [image("ref")] });
    await create({ kind: "gif", prompt: "tyrus" });
    expect(videos.map((video) => video.task)).toEqual(["image_to_video", "reference_to_video"]);
    expect(imagesOf(videos[0]!)).toEqual(["ref"]);
    expect(videos[0]?.parts.at(-1)?.type).toBe("text");
  });

  it("returns an error instead of throwing when the model fails", async () => {
    const { service } = setup();
    const failing = new ImageService({
      provider: {
        still: async () => {
          throw new Error("quota");
        },
        video: async () => Buffer.alloc(0),
      },
      library: { list: async () => [], resolve: async () => [], photos: async () => [], remember: async () => null },
      logger,
    });
    const result = await failing.create({ kind: "image", prompt: "x" });
    expect(result.isErr() && result.error.message).toBe("quota");
    expect(await service.listSubjects()).toEqual([]);
  });
});

describe("fitImageBudget", () => {
  it("keeps the edit base and subject photos ahead of extra references", () => {
    const subjects: SubjectPhotos[] = [
      { subject: "a", images: Array.from({ length: 9 }, (_, n) => image(`a${n}`)) },
      { subject: "b", images: Array.from({ length: 3 }, (_, n) => image(`b${n}`)) },
    ];
    const references = Array.from({ length: 5 }, (_, n) => image(`r${n}`));
    const fitted = fitImageBudget(image("base"), references, subjects);
    const total = 1 + fitted.references.length + fitted.subjects.reduce((n, s) => n + s.images.length, 0);

    expect(total).toBe(MAX_INPUT_IMAGES);
    expect(fitted.subjects.map((s) => s.images.length)).toEqual([9, 3]);
    expect(fitted.references.map((r) => r.data)).toEqual(["r4"]);
  });
});
