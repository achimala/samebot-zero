import { describe, expect, it } from "vitest";
import { DEFAULT_GIF_OPTIONS } from "../image";
import { gifOptionsFromCustomId, parseGifSettings, parsePreviewContent, previewContent } from "./emoji-previews";
import { formatPromptChain } from "./message-image";

describe("preview message state", () => {
  it("round-trips the name and prompt through the message text", () => {
    const content = previewContent("cool_cat", "a cat in\nsunglasses");
    expect(parsePreviewContent(content)).toEqual({ name: "cool_cat", prompt: "a cat in\nsunglasses" });
  });

  it("ignores status lines added while rerolling or saving", () => {
    expect(parsePreviewContent(previewContent("cool_cat", "a cat", "🔄 Rerolling..."))).toEqual({
      name: "cool_cat",
      prompt: "a cat",
    });
    expect(parsePreviewContent("**:cool_cat:** a cat\n✅ Saved! <:cool_cat:1>")?.prompt).toBe("a cat");
  });

  it("returns null for messages that aren't previews", () => {
    expect(parsePreviewContent("Purged old emoji `:x:`")).toBeNull();
  });
});

describe("GIF settings", () => {
  it("reads them from the Reroll button id", () => {
    expect(gifOptionsFromCustomId("gifemoji-reroll-30.8.2")).toEqual({ frames: 30, fps: 8, loopDelay: 2 });
  });

  it("falls back to defaults for older button ids", () => {
    expect(gifOptionsFromCustomId("gifemoji-reroll-1733750000000-abc1234")).toEqual(DEFAULT_GIF_OPTIONS);
  });

  it("keeps in-range modal values and replaces the rest", () => {
    expect(parseGifSettings("40, 15, 3")).toEqual({ frames: 40, fps: 15, loopDelay: 3 });
    expect(parseGifSettings("1,99,-1")).toEqual(DEFAULT_GIF_OPTIONS);
    expect(parseGifSettings("nonsense")).toEqual(DEFAULT_GIF_OPTIONS);
  });
});

describe("formatPromptChain", () => {
  it("joins prompts with arrows", () => {
    expect(formatPromptChain(["a cat", "give it a hat"])).toBe("a cat → give it a hat");
  });

  it("drops the oldest steps to fit Discord's alt text limit", () => {
    const chain = ["x".repeat(600), "y".repeat(600), "latest"];
    const formatted = formatPromptChain(chain);
    expect(formatted.length).toBeLessThanOrEqual(1024);
    expect(formatted.endsWith("latest")).toBe(true);
    expect(formatted.startsWith("y")).toBe(true);
  });
});
