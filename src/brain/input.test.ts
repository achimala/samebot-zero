import { describe, expect, it } from "vitest";
import { composeTurn, formatBrainInput } from "./input";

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

describe("formatBrainInput replies", () => {
  it("says what a message replies to", () => {
    const text = formatBrainInput(
      "#general",
      [
        {
          id: "5",
          role: "user",
          author: "bob",
          content: "no it isn't",
          timestamp: 0,
          replyTo: { id: "4", author: "samebot (you)", content: "the moon is   made of\ncheese ".repeat(10) },
        },
        { id: "6", role: "user", author: "bob", content: "ok", timestamp: 0, replyTo: { id: "3" } },
      ],
      "5",
      0,
    );
    expect(text).toContain('[msg 5] [just now] bob: no it isn\'t\n  (replying to [msg 4] samebot (you): "the moon is made of cheese the moon is made of cheese the moon is made of cheese…")\n→ reply to this');
    expect(text).toContain("[msg 6] [just now] bob: ok\n  (replying to [msg 3] by someone)");
  });
});

describe("composeTurn", () => {
  it("puts core notes first and recall last", () => {
    expect(composeTurn({ core: "NOTES", chat: "CHAT", recall: [{ id: "a", text: "alice is vegetarian" }] })).toBe(
      "NOTES\n\nCHAT\n\n(from samebot's code: memories that may be relevant to these messages, looked up automatically. they can be old or wrong, so use them only if they help.)\n- alice is vegetarian",
    );
    expect(composeTurn({ chat: "CHAT", recall: [] })).toBe("CHAT");
  });
});
