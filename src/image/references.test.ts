import { describe, expect, it } from "vitest";
import { createLogger } from "../core/logger";
import {
  SubjectLibrary,
  buildSubjectIndex,
  matchSubjects,
  tokenize,
  toFolderName,
  type SubjectStore,
} from "./references";

const logger = createLogger("silent");

function match(prompt: string, subjects: string[], aliases: Record<string, string[]> = {}) {
  return matchSubjects(prompt, buildSubjectIndex(subjects, aliases));
}

function fakeStore(
  folders: string[],
  files: Record<string, string[]> = {},
  aliases: Record<string, string[]> = {},
) {
  const calls = { listEntityFolders: 0, getEntityAliases: 0, uploads: [] as string[] };
  const store: SubjectStore = {
    listEntityFolders: async () => {
      calls.listEntityFolders++;
      return [...folders];
    },
    getEntityAliases: async (folder: string) => {
      calls.getEntityAliases++;
      return aliases[folder] ?? [];
    },
    listFilesInFolder: async (folder: string) =>
      (files[folder] ?? []).map((name, id) => ({ name, id: String(id) })),
    downloadImage: async (folder: string, name: string) => ({
      data: `${folder}/${name}`,
      mimeType: "image/jpeg",
    }),
    uploadEntityImage: async (folder: string) => {
      calls.uploads.push(folder);
      if (!folders.includes(folder)) {
        folders.push(folder);
      }
      files[folder] = [...(files[folder] ?? []), `new-${calls.uploads.length}.jpg`];
      return { path: `${folder}/x.jpg` };
    },
  };
  return { store, calls };
}

describe("tokenize", () => {
  it("lowercases, splits on punctuation and drops possessives", () => {
    expect(tokenize("Tyrus's face, office-cat!")).toEqual(["tyrus", "face", "office", "cat"]);
    expect(tokenize("tyrus’s")).toEqual(["tyrus"]);
  });
});

describe("matchSubjects", () => {
  describe("does not match false positives", () => {
    it("doesn't match 'an' to 'anshu'", () => {
      expect(
        match('tyrus with his skin peeling off, saying "in not an llm 😡". Puffed cheeks', ["anshu"]),
      ).toEqual([]);
    });

    it("doesn't match 'in' to any subject", () => {
      expect(match("in the middle of nowhere", ["anshu", "tyrus"])).toEqual([]);
    });

    it("doesn't match short common words", () => {
      expect(match("an apple a day keeps the doctor away", ["anshu", "tyrus", "office-cat"])).toEqual([]);
    });

    it("doesn't match 'at' to 'cat'", () => {
      expect(match("look at that", ["cat"])).toEqual([]);
    });
  });

  describe("exact names", () => {
    it("matches an exact name", () => {
      expect(match("generate an image of tyrus", ["tyrus", "anshu"])).toEqual(["tyrus"]);
    });

    it("is case-insensitive", () => {
      expect(match("generate an image of TYRUS", ["tyrus"])).toEqual(["tyrus"]);
    });

    it("ignores punctuation and hyphens", () => {
      expect(match("generate an image of office-cat!", ["office-cat"])).toEqual(["office-cat"]);
      expect(match("the office cat sleeps", ["office-cat"])).toEqual(["office-cat"]);
      expect(match("the officecat sleeps", ["office-cat"])).toEqual(["office-cat"]);
    });

    it("matches possessives", () => {
      expect(match("cool sunglasses but with tyrus's face", ["tyrus"])).toEqual(["tyrus"]);
    });

    it("matches several subjects in the order they appear", () => {
      expect(match("anshu and tyrus together", ["tyrus", "anshu"])).toEqual(["anshu", "tyrus"]);
    });
  });

  describe("aliases", () => {
    it("matches an alias to its subject", () => {
      expect(match("an image of tyrus-bot", ["tyrus"], { tyrus: ["tyrus-bot", "tyrus-robot"] })).toEqual([
        "tyrus",
      ]);
    });

    it("matches a single-word alias", () => {
      expect(match("draw the big guy", ["mchang"], { mchang: ["guy"] })).toEqual(["mchang"]);
    });
  });

  describe("no fuzzy matching", () => {
    it.each([
      ["ansh", "anshu"],
      ["tyruss", "tyrus"],
      ["tyrusss", "tyrus"],
      ["tyru", "tyrus"],
      ["ans", "anshu"],
      ["ty", "tyrus"],
    ])("doesn't match the typo %s to %s", (typo, subject) => {
      expect(match(`generate an image of ${typo}`, [subject])).toEqual([]);
    });
  });

  // The cases PR #62 fixed: a name inside a compound word used to fall
  // through to Fuse, which picked an unrelated person.
  describe("compound words", () => {
    const people = ["darien", "cody"];

    it("matches Darien alongside a superdarien, and not cody", () => {
      expect(
        match(
          "samebot draw Darien standing next to a superdarien which is 2x wider in each dimension, standing next to a long Darien who is 2x taller but same width and depth",
          people,
        ),
      ).toEqual(["darien"]);
    });

    it("doesn't match cody when the prompt says darien", () => {
      expect(match("draw Darien standing next to a superdarien", people)).toEqual(["darien"]);
    });

    it("matches darien inside superdarien on its own", () => {
      expect(match("draw a superdarien", people)).toEqual(["darien"]);
    });

    it("matches darien once when both forms appear", () => {
      expect(match("draw Darien and a superdarien", people)).toEqual(["darien"]);
    });

    it("doesn't match a name at the start of a longer word (likely a typo)", () => {
      expect(match("draw a tyrusss", ["tyrus"])).toEqual([]);
      expect(match("draw a darienbot", people)).toEqual([]);
    });

    it("doesn't match names shorter than three letters inside words", () => {
      expect(match("draw a cool boat", ["oa"])).toEqual([]);
    });
  });

  describe("edge cases", () => {
    it("handles no subjects", () => {
      expect(match("an image of tyrus", [])).toEqual([]);
    });

    it("handles an empty prompt", () => {
      expect(match("", ["tyrus"])).toEqual([]);
    });

    it("handles single-character words", () => {
      expect(match("a b c d", ["tyrus"])).toEqual([]);
    });
  });
});

describe("toFolderName", () => {
  it("normalizes typed names", () => {
    expect(toFolderName("  Office Cat ")).toBe("office-cat");
  });
});

describe("SubjectLibrary", () => {
  it("fetches the folder and alias list once and caches it", async () => {
    const { store, calls } = fakeStore(["tyrus", "anshu"], {}, { tyrus: ["ty-bot"] });
    const library = new SubjectLibrary(store, logger);

    expect(await library.resolve("tyrus")).toEqual(["tyrus"]);
    expect(await library.resolve("ty-bot and anshu")).toEqual(["tyrus", "anshu"]);
    expect(await library.list()).toEqual(["tyrus", "anshu"]);

    expect(calls.listEntityFolders).toBe(1);
    expect(calls.getEntityAliases).toBe(2);
  });

  it("returns up to three photos per subject and skips subjects with none", async () => {
    const { store } = fakeStore(["tyrus", "anshu"], { tyrus: ["1.jpg", "2.jpg", "3.jpg", "4.jpg"] });
    const library = new SubjectLibrary(store, logger);

    const photos = await library.photos(["tyrus", "anshu", "unknown"]);

    expect(photos).toHaveLength(1);
    expect(photos[0]?.subject).toBe("tyrus");
    expect(photos[0]?.images).toHaveLength(3);
  });

  it("remembers a photo under an existing alias and refreshes the cache", async () => {
    const { store, calls } = fakeStore(["tyrus"], { tyrus: ["1.jpg"] }, { tyrus: ["ty bot"] });
    const library = new SubjectLibrary(store, logger);

    const existing = await library.remember("Ty Bot", Buffer.from("x"), "image/png");
    expect(existing).toEqual({ name: "tyrus", isNew: false, imageCount: 2 });

    const created = await library.remember("Office Cat", Buffer.from("x"), "image/png");
    expect(created).toEqual({ name: "office-cat", isNew: true, imageCount: 1 });
    expect(calls.uploads).toEqual(["tyrus", "office-cat"]);
    expect(await library.resolve("the office cat")).toEqual(["office-cat"]);
  });
});
