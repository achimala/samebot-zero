import { describe, expect, it } from "vitest";
import { buildCore, channelNoteName, CORE_MAX_CHARS } from "./notes";

describe("channelNoteName", () => {
  it("maps channel labels to note names", () => {
    expect(channelNoteName("#general")).toBe("general");
    expect(channelNoteName("#Underclass Daycare Games")).toBe("underclass-daycare-games");
    expect(channelNoteName("dm with bob")).toBe("dm-bob");
  });
});

describe("buildCore", () => {
  const notes = [
    { path: "/README.md", content: "how the notes are laid out" },
    { path: "/people/bob.md", content: "bob: nyc" },
    { path: "/people/alice.md", content: "alice: oakland" },
    { path: "/channels/general.md", content: "general: running jokes" },
    { path: "/channels/other.md", content: "not this one" },
    { path: "/lessons.md", content: "don't ping everyone" },
    { path: "/projects/plinko.md", content: "only on demand" },
  ];

  it("loads the index, this channel, everyone, then lessons", () => {
    const core = buildCore(notes, ["#general"]);
    expect(core?.files).toEqual(["/README.md", "/channels/general.md", "/people/alice.md", "/people/bob.md", "/lessons.md"]);
    expect(core?.text).toContain("=== people/alice.md ===\nalice: oakland");
    expect(core?.text).not.toContain("not this one");
  });

  it("changes version only when the text changes", () => {
    expect(buildCore(notes, ["#general"])?.version).toBe(buildCore([...notes].reverse(), ["#general"])?.version);
    expect(buildCore(notes, ["#general"])?.version).not.toBe(buildCore(notes, ["#other"])?.version);
  });

  it("stays under the cap and says what it left out", () => {
    const people = Array.from({ length: 20 }, (_, index) => ({ path: `/people/p${index}.md`, content: "x".repeat(3000) }));
    const core = buildCore(people, ["#general"]);
    expect(core?.text.length).toBeLessThan(CORE_MAX_CHARS + 1000);
    expect(core?.text).toContain("(cut here; read the file for the rest)");
    expect(core?.text).toMatch(/not loaded, to save space: .*people\/p19\.md/);
  });

  it("is null with no notes", () => {
    expect(buildCore([], ["#general"])).toBeNull();
  });
});
