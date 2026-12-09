import { describe, expect, it } from "vitest";
import { LIKENESS_INSTRUCTION, buildParts, buildPromptText, imageRangeLabel } from "./prompt";
import type { InlineImage } from "./types";

const image = (tag: string): InlineImage => ({ data: tag, mimeType: "image/png" });
const base = { kind: "image" as const, prompt: "draw a cat", references: [], subjects: [], transparent: false };

describe("buildPromptText", () => {
  it("returns a plain image prompt unchanged", () => {
    expect(buildPromptText(base)).toBe("draw a cat");
  });

  it("labels references and adds the likeness instruction", () => {
    const text = buildPromptText({ ...base, references: [image("a"), image("b")] });
    expect(text).toContain("Images 1-2: reference images");
    expect(text).toContain(LIKENESS_INSTRUCTION);
    expect(text.endsWith("draw a cat")).toBe(true);
  });

  it("says how to edit when only a base image is attached", () => {
    const text = buildPromptText({ ...base, prompt: "make it sunset", editOf: image("base") });
    expect(text).toContain("Image 1 is the image to edit");
    expect(text).not.toContain(LIKENESS_INSTRUCTION);
  });

  it("numbers subject photos after the edit base", () => {
    const text = buildPromptText({
      ...base,
      editOf: image("base"),
      subjects: [
        { subject: "tyrus", images: [image("t1"), image("t2")] },
        { subject: "anshu", images: [image("a1")] },
      ],
    });
    expect(text).toContain("Images 2-3: likeness reference for tyrus");
    expect(text).toContain("Image 4: likeness reference for anshu");
    expect(text).toContain(LIKENESS_INSTRUCTION);
  });

  it("asks for a transparent still without a chroma-key colour", () => {
    const text = buildPromptText({ ...base, kind: "emoji", transparent: true });
    expect(text).toContain("Discord emoji");
    expect(text).toContain("Transparent background");
    expect(text).not.toContain("magenta");
  });

  it("asks for a magenta background only on transparent animations", () => {
    expect(buildPromptText({ ...base, kind: "gif-emoji", transparent: true })).toContain("magenta");
    const plainGif = buildPromptText({ ...base, kind: "gif", transparent: false });
    expect(plainGif).not.toContain("magenta");
    expect(plainGif).toContain("loops cleanly");
  });
});

describe("buildParts", () => {
  it("sends text first for stills and last for video", () => {
    const inputs = { ...base, references: [image("a")] };
    expect(buildParts(inputs).map((part) => part.type)).toEqual(["text", "image"]);
    expect(buildParts({ ...inputs, kind: "video" }).map((part) => part.type)).toEqual(["image", "text"]);
  });
});

describe("imageRangeLabel", () => {
  it("labels one image or a range", () => {
    expect(imageRangeLabel(2, 1)).toBe("Image 2");
    expect(imageRangeLabel(2, 3)).toBe("Images 2-4");
  });
});

describe("edit base wording", () => {
  it("says to animate the starting image for GIFs and video", () => {
    const text = buildPromptText({ ...base, kind: "gif", editOf: image("base") });
    expect(text).toContain("Image 1 is the starting image");
    expect(text).not.toContain("is the image to edit");
  });
});
