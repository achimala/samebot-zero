import type { Logger } from "pino";
import type { SupabaseClient } from "../supabase/client";
import type { InlineImage, RememberedSubject } from "./types";

const PHOTOS_PER_SUBJECT = 3;
const INDEX_TTL_MS = 5 * 60_000;
/** A name hidden inside a longer word ("superdarien") must be at least this long. */
const MIN_COMPOUND_NAME_LENGTH = 3;
/** ...and the word must have at least this many extra letters, so "tyruss" isn't "tyrus". */
const MIN_COMPOUND_EXTRA_LETTERS = 2;

/** The storage calls the subject library needs. */
export type SubjectStore = Pick<
  SupabaseClient,
  | "listEntityFolders"
  | "getEntityAliases"
  | "listFilesInFolder"
  | "downloadImage"
  | "uploadEntityImage"
>;

export interface SubjectTerm {
  subject: string;
  /** The name or alias split into lowercase words. */
  words: string[];
}

export interface SubjectIndex {
  subjects: string[];
  names: SubjectTerm[];
  aliases: SubjectTerm[];
}

export interface SubjectPhotos {
  subject: string;
  images: InlineImage[];
}

/** Lowercase words, with possessives dropped: "Tyrus's face!" → ["tyrus", "face"]. */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/'s\b/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
}

export function buildSubjectIndex(
  subjects: string[],
  aliases: Record<string, string[]>,
): SubjectIndex {
  const term = (subject: string, text: string): SubjectTerm => ({
    subject,
    words: tokenize(text),
  });
  return {
    subjects,
    names: subjects.map((subject) => term(subject, subject)),
    aliases: subjects.flatMap((subject) =>
      (aliases[subject] ?? []).map((alias) => term(subject, alias)),
    ),
  };
}

/**
 * Finds the subjects a prompt names, in the order they first appear. Tries,
 * for each word: an exact name, then an exact alias, then a name hidden inside
 * a compound word ("superdarien"). There's no fuzzy step: a typo is a miss,
 * which beats drawing the wrong person.
 */
export function matchSubjects(prompt: string, index: SubjectIndex): string[] {
  const words = tokenize(prompt);
  const used = new Array<boolean>(words.length).fill(false);
  const found = new Map<string, number>();
  const record = (subject: string, position: number) => {
    const previous = found.get(subject);
    if (previous === undefined || position < previous) {
      found.set(subject, position);
    }
  };

  for (const terms of [index.names, index.aliases]) {
    // Longer terms first, so "office cat" wins over a bare "office".
    const ordered = [...terms].sort((a, b) => b.words.length - a.words.length);
    for (const term of ordered) {
      const joined = term.words.join("");
      if (joined.length < 2) {
        continue;
      }
      for (let start = 0; start < words.length; start++) {
        if (used[start]) {
          continue;
        }
        const span = term.words.length;
        const phraseMatches =
          start + span <= words.length &&
          term.words.every((word, offset) => !used[start + offset] && words[start + offset] === word);
        if (phraseMatches) {
          used.fill(true, start, start + span);
          record(term.subject, start);
        } else if (span > 1 && words[start] === joined) {
          used[start] = true;
          record(term.subject, start);
        }
      }
    }
  }

  for (let position = 0; position < words.length; position++) {
    if (used[position]) {
      continue;
    }
    const word = words[position]!;
    const term = index.names.find((candidate) => isCompoundOf(word, candidate.words.join("")));
    if (term) {
      used[position] = true;
      record(term.subject, position);
    }
  }

  return [...found.entries()].sort((a, b) => a[1] - b[1]).map(([subject]) => subject);
}

/** "superdarien" holds "darien"; "darienbot" and "tyrusss" don't count (likely typos). */
function isCompoundOf(word: string, name: string): boolean {
  if (name.length < MIN_COMPOUND_NAME_LENGTH) {
    return false;
  }
  if (word.length - name.length < MIN_COMPOUND_EXTRA_LETTERS) {
    return false;
  }
  return word.indexOf(name) > 0;
}

/** Turns what someone typed into a folder name: "Office Cat" → "office-cat". */
export function toFolderName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** The library of people and things with reference photos, kept in Supabase storage. */
export class SubjectLibrary {
  private index: { value: SubjectIndex; expiresAt: number } | undefined;
  private loading: Promise<SubjectIndex> | undefined;

  constructor(
    private readonly store: SubjectStore,
    private readonly logger: Logger,
  ) {}

  async list(): Promise<string[]> {
    return (await this.getIndex()).subjects;
  }

  async resolve(prompt: string): Promise<string[]> {
    const index = await this.getIndex();
    if (index.subjects.length === 0) {
      return [];
    }
    const matched = matchSubjects(prompt, index);
    if (matched.length > 0) {
      this.logger.info({ matched }, "Matched subjects in prompt");
    }
    return matched;
  }

  /** Up to three random photos of each subject; subjects with none are left out. */
  async photos(subjects: string[]): Promise<SubjectPhotos[]> {
    const known = new Set(await this.list());
    const results = await Promise.all(
      subjects
        .filter((subject) => known.has(subject))
        .map(async (subject) => {
          const files = await this.store.listFilesInFolder(subject);
          const picked = pickRandom(files, PHOTOS_PER_SUBJECT);
          const images = await Promise.all(
            picked.map((file) => this.store.downloadImage(subject, file.name)),
          );
          return { subject, images: images.filter((image) => image !== null) };
        }),
    );
    for (const result of results) {
      if (result.images.length === 0) {
        this.logger.warn({ subject: result.subject }, "Subject has no usable reference photos");
      }
    }
    return results.filter((result) => result.images.length > 0);
  }

  /**
   * Adds a reference photo. A name or alias that's already known goes into
   * that subject's folder; anything else starts a new subject.
   */
  async remember(name: string, image: Buffer, mimeType: string): Promise<RememberedSubject | null> {
    const folder = toFolderName(name);
    if (folder.length < 2) {
      return null;
    }
    const index = await this.getIndex();
    const typed = tokenize(name).join("");
    const known = [...index.names, ...index.aliases].find(
      (term) => term.words.join("") === typed,
    );
    const target = known?.subject ?? folder;

    const uploaded = await this.store.uploadEntityImage(target, image, mimeType);
    if (!uploaded) {
      return null;
    }
    this.invalidate();
    const files = await this.store.listFilesInFolder(target);
    return {
      name: target,
      isNew: !index.subjects.includes(target),
      imageCount: files.length,
    };
  }

  invalidate() {
    this.index = undefined;
  }

  private async getIndex(): Promise<SubjectIndex> {
    if (this.index && this.index.expiresAt > Date.now()) {
      return this.index.value;
    }
    this.loading ??= this.loadIndex().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async loadIndex(): Promise<SubjectIndex> {
    const subjects = await this.store.listEntityFolders();
    const aliasLists = await Promise.all(
      subjects.map((subject) => this.store.getEntityAliases(subject)),
    );
    const aliases = Object.fromEntries(
      subjects.map((subject, position) => [subject, aliasLists[position] ?? []]),
    );
    const value = buildSubjectIndex(subjects, aliases);
    this.index = { value, expiresAt: Date.now() + INDEX_TTL_MS };
    return value;
  }
}

function pickRandom<T>(items: T[], count: number): T[] {
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  return shuffled.slice(0, count);
}
