/**
 * Does samebot know what its memory says? Asks questions with known answers,
 * the way they'd reach it in a channel, once as prod sends messages without
 * memory and once with what samebot's code now adds (core notes, and any
 * recall the questions file gives), and has a second model grade the replies.
 *
 *   pnpm memory:eval fakecord-out/memory-eval/questions.json [--store samebot-brain] [--channel #general] [--model claude-opus-5-5]
 *
 * Questions are private facts about the group: keep them under fakecord-out/.
 * Each is { asker, q, answer, recall?: string[] }. Notes come from the memory
 * store named --store in ANTHROPIC_API_KEY's workspace (read only).
 *
 * This uses the Messages API with samebot's instructions and tools, not a
 * Managed Agents session. Reading files in /mnt/memory works (from the
 * store); search_memory finds nothing, since Honcho is a private service.
 */
import "@total-typescript/ts-reset";
import { readFileSync, writeFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { BRAIN_NAME, CUSTOM_TOOLS, INSTRUCTIONS } from "../src/brain/config";
import { composeTurn, formatBrainInput } from "../src/brain/input";
import { buildCore, type Note } from "../src/memory/notes";

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? (args[index + 1] ?? fallback) : fallback;
};
const file = args.find((arg) => !arg.startsWith("--") && !args[args.indexOf(arg) - 1]?.startsWith("--"));
if (!file) {
  console.error("usage: pnpm memory:eval <questions.json> [--store name] [--channel #general] [--model id]");
  process.exit(1);
}
const storeName = flag("store", "samebot-brain");
const channel = flag("channel", "#general");
const model = flag("model", "claude-opus-5-5");
const judgeModel = flag("judge", "claude-sonnet-5-5");

interface Question {
  asker: string;
  q: string;
  answer: string;
  recall?: string[];
  core?: boolean;
}

const client = new Anthropic();

async function readNotes(): Promise<Note[]> {
  let storeId: string | undefined;
  for await (const store of client.beta.memoryStores.list()) {
    if ((store as { name?: string }).name === storeName) {
      storeId = store.id;
    }
  }
  if (!storeId) {
    throw new Error(`no memory store named ${storeName}`);
  }
  const notes: Note[] = [];
  for await (const item of client.beta.memoryStores.memories.list(storeId)) {
    const entry = item as { id?: string; path?: string };
    if (entry.id && entry.path && /\.(md|txt)$/.test(entry.path)) {
      const full = (await client.beta.memoryStores.memories.retrieve(entry.id, { memory_store_id: storeId })) as { content?: string | null };
      notes.push({ path: entry.path, content: full.content ?? "" });
    }
  }
  return notes;
}

const MEMORY_DIR = `/mnt/memory/${BRAIN_NAME}`;
const TOOLS: Anthropic.Tool[] = [
  ...CUSTOM_TOOLS.map((tool) => ({ name: tool.name, description: tool.description ?? "", input_schema: tool.input_schema as Anthropic.Tool.InputSchema })),
  { name: "bash", description: "Run a bash command in your sandbox.", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  { name: "read", description: "Read a file.", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
];

/** Plays samebot's sandbox well enough for reading notes: ls, cat/read and grep on /mnt/memory. */
function runTool(notes: Note[], name: string, input: Record<string, unknown>): string {
  if (name === "search_memory") {
    return JSON.stringify({ messages: [], conclusions: [] });
  }
  if (name !== "bash" && name !== "read") {
    return "not available here";
  }
  const command = String(input.command ?? input.file_path ?? "");
  const out: string[] = [];
  const grep = /grep\s+(?:-\w+\s+)*["']?([^"'|]+(?:\\\|[^"'|]+)*)["']?/.exec(command);
  if (grep?.[1]) {
    const terms = grep[1].split("\\|").map((term) => term.trim().toLowerCase());
    for (const note of notes) {
      for (const line of note.content.split("\n")) {
        if (terms.some((term) => line.toLowerCase().includes(term))) {
          out.push(`${MEMORY_DIR}${note.path}:${line}`);
        }
      }
    }
  }
  if (/\b(ls|find|tree)\b/.test(command)) {
    out.push(...notes.map((note) => `${MEMORY_DIR}${note.path}`));
  }
  for (const note of notes) {
    if ((name === "read" || /\b(cat|head|tail|less|sed)\b/.test(command)) && command.includes(`${MEMORY_DIR}${note.path}`)) {
      out.push(note.content);
    }
  }
  return out.join("\n") || "(no output)";
}

/** samebot's reply to one turn, after up to 6 rounds of tool calls, and which tools it used. */
async function ask(notes: Note[], text: string): Promise<{ reply: string; tools: string[] }> {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: text }];
  const tools: string[] = [];
  for (let round = 0; round < 6; round++) {
    const response = await client.messages.create({ model, max_tokens: 4000, system: INSTRUCTIONS, tools: TOOLS, messages });
    const uses = response.content.filter((block) => block.type === "tool_use");
    if (uses.length === 0) {
      return { reply: response.content.map((block) => (block.type === "text" ? block.text : "")).join("").trim(), tools };
    }
    messages.push({ role: "assistant", content: response.content });
    messages.push({
      role: "user",
      content: uses.map((use) => {
        const input = use.input as Record<string, unknown>;
        tools.push(`${use.name} ${JSON.stringify(input).slice(0, 80)}`);
        return { type: "tool_result" as const, tool_use_id: use.id, content: runTool(notes, use.name, input) };
      }),
    });
  }
  return { reply: "(still calling tools)", tools };
}

async function judge(question: Question, reply: string): Promise<boolean> {
  const response = await client.messages.create({
    model: judgeModel,
    max_tokens: 2000,
    system: "You grade whether a chatbot's reply gets a question right. Answer only yes or no.",
    messages: [
      {
        role: "user",
        content: `question: ${question.q}\nexpected answer: ${question.answer}\nreply: ${reply}\n\ndoes the reply give the expected answer (the gist, not the exact words)? a reply that says it doesn't know, or offers to check, is no. end with a line that is just yes or no.`,
      },
    ],
  });
  const text = response.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  // It may explain first: the verdict is the last yes or no.
  const verdicts = text.toLowerCase().match(/\b(yes|no)\b/g) ?? [];
  return verdicts.at(-1) === "yes";
}

async function main() {
  const questions = JSON.parse(readFileSync(file as string, "utf8")) as Question[];
  const notes = await readNotes();
  const core = buildCore(notes, [channel]);
  console.log(`${notes.length} notes in ${storeName}; core notes for ${channel}: ${core?.files.length ?? 0} files, ${core?.text.length ?? 0} chars`);
  const rows: Array<Record<string, unknown>> = [];
  const score = { without: 0, with: 0 };
  for (const [index, question] of questions.entries()) {
    const chat = formatBrainInput(channel, [{ id: String(index + 1), role: "user", author: question.asker, content: question.q, timestamp: Date.now() }], String(index + 1));
    const recall = (question.recall ?? []).map((text, n) => ({ id: `${index}-${n}`, text }));
    const [without, withMemory] = await Promise.all([
      ask(notes, chat),
      ask(notes, composeTurn({ ...(core && { core: core.text }), chat, recall })),
    ]);
    const [withoutOk, withOk] = await Promise.all([judge(question, without.reply), judge(question, withMemory.reply)]);
    score.without += withoutOk ? 1 : 0;
    score.with += withOk ? 1 : 0;
    rows.push({ q: question.q, answer: question.answer, core: question.core, without, withoutOk, with: withMemory, withOk });
    const show = (result: { reply: string; tools: string[] }) =>
      `${result.tools.length > 0 ? `[${result.tools.length} tool calls] ` : ""}${result.reply.replace(/\s+/g, " ").slice(0, 130)}`;
    console.log(`${withoutOk ? "✓" : "✗"} ${withOk ? "✓" : "✗"}  ${question.q}\n        without: ${show(without)}\n        with:    ${show(withMemory)}`);
  }
  const toolCalls = (key: "without" | "with") => rows.reduce((sum, row) => sum + (row[key] as { tools: string[] }).tools.length, 0);
  console.log(`\nright without memory: ${score.without}/${questions.length} (${toolCalls("without")} tool calls); with memory: ${score.with}/${questions.length} (${toolCalls("with")} tool calls)`);
  for (const group of [true, false]) {
    const subset = rows.filter((row) => (row.core ?? true) === group);
    if (subset.length > 0) {
      console.log(`  ${group ? "in core notes" : "only in other files"}: ${subset.filter((row) => row.withOk).length}/${subset.length} with memory`);
    }
  }
  const out = (file as string).replace(/\.json$/, ".results.json");
  writeFileSync(out, JSON.stringify({ storeName, channel, model, coreFiles: core?.files, score, rows }, null, 2));
  console.log(`results: ${out}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
