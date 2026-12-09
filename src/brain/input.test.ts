import { describe, expect, it } from "vitest";
import { formatBrainInput } from "./input";

describe("formatBrainInput", () => {
  const now = 1_000_000_000;

  it("labels messages, marks the trigger and lists images", () => {
    const text = formatBrainInput(
      "#general",
      [
        { id: "1", role: "user", author: "alice", content: "look at this", timestamp: now - 120_000, images: ["https://cdn/x.png"] },
        { id: "2", role: "assistant", content: "nice", timestamp: now - 60_000 },
        { id: "3", role: "user", author: "bob", content: "samebot what is it", timestamp: now - 2_000 },
      ],
      "3",
      now,
    );
    expect(text).toBe(
      [
        "#general, messages since you last looked:",
        "[msg 1] [2m ago] alice: look at this",
        "  (image: https://cdn/x.png)",
        "[msg 2] [1m ago] samebot (you): nice",
        "[msg 3] [just now] bob: samebot what is it",
        "→ reply to this",
      ].join("\n"),
    );
  });
});
