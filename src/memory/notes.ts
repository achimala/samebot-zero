import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { Logger } from "pino";

/** One file in samebot's memory store, e.g. `/people/mchang.md`. */
export interface Note {
  path: string;
  content: string;
}

/** The notes every session gets without having to look, and a hash to tell when they change. */
export interface CoreNotes {
  version: string;
  text: string;
  files: string[];
}

/** About 4k tokens. */
export const CORE_MAX_CHARS = 16_000;
const FILE_MAX_CHARS = 2_500;
const CACHE_MS = 60_000;

/** The note file for a channel: "#general" is channels/general.md, "dm with bob" is channels/dm-bob.md. */
export function channelNoteName(label: string): string {
  return label
    .replace(/^#/, "")
    .replace(/^dm with /, "dm-")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Picks the notes a session in `channels` should always have in front of it:
 * the index, the group, those channels, then everyone's card, then lessons,
 * until CORE_MAX_CHARS. Long files are cut, and the cut says so.
 */
export function buildCore(notes: Note[], channels: string[], extra = ""): CoreNotes | null {
  const byPath = new Map(notes.map((note) => [note.path, note]));
  const wanted = [
    "/README.md",
    "/group.md",
    ...channels.map((channel) => `/channels/${channelNoteName(channel)}.md`),
    ...notes
      .map((note) => note.path)
      .filter((path) => path.startsWith("/people/") && path.endsWith(".md"))
      .sort(),
    "/lessons.md",
  ];
  const sections: string[] = [];
  const files: string[] = [];
  const left: string[] = [];
  let size = 0;
  for (const path of new Set(wanted)) {
    const note = byPath.get(path);
    if (!note || !note.content.trim()) {
      continue;
    }
    let body = note.content.trim();
    if (body.length > FILE_MAX_CHARS) {
      body = `${body.slice(0, FILE_MAX_CHARS)}\n… (cut here; read the file for the rest)`;
    }
    const section = `=== ${path.slice(1)} ===\n${body}`;
    if (size + section.length > CORE_MAX_CHARS) {
      left.push(path.slice(1));
      continue;
    }
    sections.push(section);
    files.push(path);
    size += section.length;
  }
  if (sections.length === 0 && !extra) {
    return null;
  }
  const text = [
    "(from samebot's code, not the chat: your long-term notes, loaded for you. they're sent again whenever they change, so you don't need to re-read these files. other files in your memory folder you can read when you need them. when you learn something worth keeping, update the notes.)",
    ...sections,
    left.length > 0 ? `(not loaded, to save space: ${left.join(", ")})` : "",
    extra,
  ]
    .filter(Boolean)
    .join("\n\n");
  return { version: createHash("sha256").update(text).digest("hex").slice(0, 12), text, files };
}

/** Reads samebot's memory store from outside its sessions, through the Memory Stores API. */
export class NotesReader {
  private cache: { at: number; notes: Note[] } | null = null;
  private loading: Promise<Note[]> | null = null;
  /** Contents by memory id and hash, so unchanged files aren't fetched again. */
  private readonly contents = new Map<string, string>();

  constructor(
    private readonly client: () => Anthropic,
    private readonly storeId: () => Promise<string>,
    private readonly logger: Logger,
  ) {}

  /** All notes, at most CACHE_MS old. */
  async all(): Promise<Note[]> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) {
      return this.cache.notes;
    }
    this.loading ??= this.load()
      .then((notes) => {
        this.cache = { at: Date.now(), notes };
        return notes;
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  private async load(): Promise<Note[]> {
    const storeId = await this.storeId();
    const memories = this.client().beta.memoryStores.memories;
    const notes: Note[] = [];
    for await (const entry of memories.list(storeId)) {
      const item = entry as { id?: string; path?: string; content_sha256?: string; updated_at?: string };
      if (!item.id || !item.path || !/\.(md|txt)$/.test(item.path)) {
        continue;
      }
      const key = `${item.id}:${item.content_sha256 ?? item.updated_at ?? ""}`;
      let content = this.contents.get(key);
      if (content === undefined) {
        const full = (await memories.retrieve(item.id, { memory_store_id: storeId })) as { content?: string | null };
        content = full.content ?? "";
        this.contents.set(key, content);
      }
      notes.push({ path: item.path, content });
    }
    this.logger.debug({ notes: notes.length }, "Loaded memory notes");
    return notes;
  }
}
