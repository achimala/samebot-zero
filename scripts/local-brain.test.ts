import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = (script: string, ...args: string[]) =>
  promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/" + script + ".ts", "--offline", ...args]);

it("adds silent context, finishes each turn and starts fresh on /new", async () => {
  const { stdout } = await run("brain-chat", "--as", "alice", "/ctx background", "one", "two", "/new", "three", "/quit", "ignored");
  expect(stdout.match(/input blocks: \d+/g)).toEqual(["input blocks: 2", "input blocks: 2", "input blocks: 1"]);
  expect(stdout.match(/scripted reply/g)).toHaveLength(3);
  expect(stdout).not.toContain("background");
}, 45000);

it("isolates answers and checks supplied memory without leaking inputs or inventing a score", async () => {
  const dir = await mkdtemp(join(tmpdir(), "samebot-test-"));
  try {
    const questions = join(dir, "questions.json");
    const notes = join(dir, "notes.json");
    await writeFile(questions, JSON.stringify([
      { asker: "alice", q: "drink?", answer: "oolong", recall: ["likes oolong"] },
      { asker: "bob", q: "fruit?", answer: "pears" },
    ]));
    await writeFile(notes, JSON.stringify([{ path: "/channels/lunch.md", content: "bob likes pears" }]));
    const { stdout, stderr } = await run("memory-eval", questions, "--channel", "lunch", "--notes", notes);
    expect(stdout.match(/without\/with 1 2/g)).toHaveLength(2);
    expect(stdout + stderr).not.toMatch(/oolong|pears|Correct without/);
  } finally {
    await rm(dir, { recursive: true });
  }
}, 45000);
