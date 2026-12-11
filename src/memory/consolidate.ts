import type { Logger } from "pino";
import type { AgentMessage } from "../agent/types";
import type { Brain } from "../brain/brain";
import { BRAIN_NAME } from "../brain/config";
import { formatBrainInput } from "../brain/input";

/** One channel's chat for the day. */
export interface DayOfChat {
  label: string;
  messages: AgentMessage[];
}

export interface ConsolidationDeps {
  brain: Brain;
  logger: Logger;
  /** Runs one of the brain's tools for the job; only search_memory is allowed. */
  runTool: (name: string, input: Record<string, unknown>) => Promise<string>;
  /** Spending cap in US cents. */
  budgetCents?: string;
}

/** About 60k tokens of chat; past that, the oldest messages are left out. */
const MAX_TRANSCRIPT_CHARS = 240_000;
export const CONSOLIDATION_BUDGET_CENTS = "300";
const MAX_RUN_MS = 30 * 60_000;

/**
 * The nightly memory job: a session of its own that reads the day's chat in
 * every channel and rewrites samebot's people and channel notes, the way
 * sleep turns a day into memories. Nothing it says is posted.
 */
export async function consolidate(deps: ConsolidationDeps, day: string, chats: DayOfChat[]): Promise<string> {
  const active = chats.filter((chat) => chat.messages.length > 0);
  if (active.length === 0) {
    deps.logger.info({ day }, "No chat to consolidate");
    return "";
  }
  const key = `memory:${day.replace(/\s+/g, "_")}`;
  const said: string[] = [];
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const text = kickoff(day, active);
  deps.logger.info({ day, channels: active.length, messages: active.reduce((sum, chat) => sum + chat.messages.length, 0), chars: text.length }, "Starting memory consolidation");
  await deps.brain.send(
    key,
    `memory: ${day}`,
    text,
    {
      say: (line) => {
        said.push(line);
        return Promise.resolve();
      },
      sendFiles: () => Promise.resolve(),
      typing: () => Promise.resolve(),
      runTool: (name, input) =>
        name === "search_memory" ? deps.runTool(name, input) : Promise.resolve("not available in the memory job; only edit notes"),
      turnEnded: () => finish(),
    },
    { budgetCents: deps.budgetCents ?? CONSOLIDATION_BUDGET_CENTS, onBudget: "stop" },
  );
  // A stuck session shouldn't keep the job open forever.
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([finished, new Promise<void>((resolve) => (timer = setTimeout(resolve, MAX_RUN_MS)))]);
  clearTimeout(timer);
  const summary = said.join("\n").trim();
  deps.logger.info({ day, summary: summary.slice(0, 1000) }, "Finished memory consolidation");
  await deps.brain.archive(key).catch((error: unknown) => {
    deps.logger.warn({ err: error, key }, "Failed to archive memory consolidation session");
  });
  return summary;
}

export function kickoff(day: string, chats: DayOfChat[]): string {
  let transcripts = chats.map((chat) => formatBrainInput(chat.label, chat.messages, "", Date.now()).replace(", messages since you last looked:", ":"));
  // Drop the oldest messages of the longest channels until it fits.
  while (transcripts.join("\n\n").length > MAX_TRANSCRIPT_CHARS) {
    const longest = transcripts.reduce((best, text, index) => (text.length > (transcripts[best]?.length ?? 0) ? index : best), 0);
    const lines = (transcripts[longest] ?? "").split("\n");
    transcripts[longest] = [lines[0], "(earlier messages left out)", ...lines.slice(Math.ceil(lines.length / 4) + 1)].join("\n");
  }
  transcripts = transcripts.filter(Boolean);
  return [
    `you're samebot's memory job for ${day}, not in any channel: nothing you write is posted anywhere.`,
    `below is the chat from ${day} in every channel you were in. turn it into memory: update your notes in /mnt/memory/${BRAIN_NAME}/ so that any of your sessions, in any channel, knows what it should tomorrow.`,
    [
      "how:",
      "- read README.md first and keep to its layout; keep README.md accurate if you change the layout.",
      "- people/<name>.md: one card per regular, under ~1500 characters. who they are, what they're into and working on, preferences, how they like to be talked to, running jokes about them. add what's new, fix what's changed, drop what's stale. date anything time-sensitive (\"as of " + day + "\").",
      "- channels/<channel>.md: per channel, under ~2500 characters. what the channel is for, running bits, and anything in progress (plans, bets, projects, open questions) with dates. a thread's notes go in its parent channel's file.",
      "- lessons.md: only if you (samebot) got something wrong today that you shouldn't repeat.",
      "- projects/<name>.md for anything bigger that's ongoing.",
      "- only write what the chat supports; don't invent. use search_memory if you need older context to make sense of something.",
      "- rewrite files rather than append, so they stay short: these are loaded into every conversation.",
      "- if nothing is worth keeping, change nothing.",
    ].join("\n"),
    "when you're done, end with one short line saying what you changed.",
    ...transcripts,
  ].join("\n\n");
}
