import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { realKeys } from "../src/fakecord/bot";
import { withBrain } from "./local-brain";

const { values, positionals } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  allowPositionals: true,
  options: {
    channel: { type: "string", default: "general" },
    notes: { type: "string" },
    judge: { type: "string", default: "gpt-6.3-astra" },
    offline: { type: "boolean", default: false },
  },
});
const [file] = positionals;
if (!file || positionals.length !== 1) throw new Error("Usage: pnpm memory:eval questions.json [--notes notes.json] [--offline]");

type Question = { asker: string; q: string; answer: string; recall?: string[] };
type Note = { path: string; content: string };
const text = (s: unknown) => typeof s === "string" && !!s.trim();
function read<T>(path: string, valid: (row: T) => boolean): T[] {
  try {
    const rows = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(rows) && rows.every(valid)) return rows;
  } catch {
    // Do not print a snippet of a potentially sensitive input file.
  }
  throw new Error("Invalid fixture. See docs/fakecord.md for the questions and notes formats.");
}
const questions = read<Question>(file, (r) =>
  text(r.asker) && text(r.q) && text(r.answer) &&
  (r.recall === undefined || (Array.isArray(r.recall) && r.recall.every(text))),
);
if (!questions.length) throw new Error("Provide at least one question.");
const notes = values.notes ? read<Note>(values.notes, (r) => text(r.path) && text(r.content)) : [];

async function judge(question: Question, reply: string) {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer " + realKeys(".").openai, "content-type": "application/json" },
    signal: AbortSignal.timeout(90000),
    body: JSON.stringify({
      model: values.judge,
      store: false,
      instructions: "You grade whether a chatbot's reply gets a question right. Answer only yes or no.",
      input: "question: " + question.q + "\nexpected answer: " + question.answer + "\nreply: " + reply +
        "\n\ndoes the reply give the expected answer (the gist, not the exact words)? a reply that says it doesn't know, or offers to check, is no. end with a line that is just yes or no.",
    }),
  });
  if (!response.ok) throw new Error("Grade request failed with HTTP " + response.status);
  const data = (await response.json()) as { output: { type: string; content?: { text?: string }[] }[] };
  const result = data.output.find((item) => item.type === "message")?.content?.[0]?.text?.trim().toLowerCase();
  if (result !== "yes" && result !== "no") throw new Error("Judge did not return yes or no.");
  return result === "yes";
}

await withBrain(values.channel, values.offline, async ({ fresh, db, ask }) => {
  let before = 0, after = 0;
  for (const [index, question] of questions.entries()) {
    const without = await ask(fresh(), question.asker, question.q);
    const channel = fresh();
    const seed = (name: string, body: string, source: string) =>
      db.query("insert into samebot.notes(channel,name,body,source) values($1,$2,$3,$4)", [channel, name, body, source]);
    for (const note of notes) await seed(note.path, note.content, "fixture");
    if (question.recall?.length) {
      const body = question.recall.join("\n- ");
      if (Array.from(question.asker + ": " + body).length > 1600) throw new Error("Recall exceeds the worker's 1600 character budget.");
      await seed("recall/fixture", body, question.asker);
    }
    const withMemory = await ask(channel, question.asker, question.q);
    if (values.offline) {
      const prompt = withMemory.context.join("\n");
      if (!without.context.length || !prompt || question.recall?.some((fact) => !prompt.includes(fact))) {
        throw new Error("Missing scripted request or supplied recall in case " + (index + 1));
      }
      console.log("Case", index + 1, "scripted input blocks without/with", without.context.length, withMemory.context.length);
      continue;
    }
    const a = await judge(question, without.reply);
    const b = await judge(question, withMemory.reply);
    before += Number(a);
    after += Number(b);
    console.log("Case", index + 1, "correct without/with", a, b);
  }
  if (!values.offline) console.log("Correct without memory", before, "with memory", after, "out of", questions.length);
});
