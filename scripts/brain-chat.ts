/**
 * Talk to samebot's brain from the terminal, without Discord or a deploy.
 *
 *   pnpm brain                # chat in the "local:test" session
 *   pnpm brain --channel foo  # a separate session (its own sandbox)
 *   pnpm brain --as alice     # who you are in the chat
 *
 * Uses the real Managed Agents agent, environment and memory store (they're
 * shared with prod), so it costs real tokens. Discord tools are simulated.
 * Credentials: ANTHROPIC_API_KEY, or an `ant auth login` profile.
 * In the chat: /ctx <text> adds a message without calling samebot, /new
 * starts a fresh session, /quit exits.
 *
 *   pnpm brain "first message" "second message"
 * sends each message in turn, waits for samebot to finish, and exits.
 */
import "dotenv/config";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import pino from "pino";
import type { AgentMessage } from "../src/agent/types";
import { Brain, type ChannelIO } from "../src/brain/brain";
import { formatBrainInput } from "../src/brain/input";
import { FileSessionStore } from "../src/brain/session-store";

const { values, positionals } = parseArgs({
  // `pnpm brain -- …` passes the "--" through.
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  allowPositionals: true,
  options: {
    channel: { type: "string", default: "test" },
    as: { type: "string", default: "anshu" },
  },
});

const logger = pino({ level: process.env.LOG_LEVEL ?? "warn" }, pino.destination(2));
const brain = new Brain(
  process.env.ANTHROPIC_API_KEY,
  new FileSessionStore(".brain-sessions.json"),
  {},
  logger,
);

let channelKey = `local:${values.channel}`;
let pending: AgentMessage[] = [];
let nextId = 1;
let sentAt = 0;
let firstReply = true;
let onTurnEnded: (() => void) | undefined;

const elapsed = () => `${((Date.now() - sentAt) / 1000).toFixed(1)}s`;
const print = (line: string) => process.stdout.write(`\r${line}\n> `);

const io: ChannelIO = {
  say(text) {
    const label = firstReply ? `first reply after ${elapsed()}` : `+${elapsed()}`;
    firstReply = false;
    print(`\x1b[36msamebot\x1b[0m \x1b[2m(${label})\x1b[0m: ${text}`);
    pending.push({ id: String(nextId++), role: "assistant", content: text, timestamp: Date.now() });
    return Promise.resolve();
  },
  async sendFiles(files) {
    await mkdir("brain-outputs", { recursive: true });
    for (const file of files) {
      await writeFile(`brain-outputs/${file.name}`, file.data);
      print(`\x1b[2m[file saved: brain-outputs/${file.name}]\x1b[0m`);
    }
  },
  typing: () => Promise.resolve(),
  runTool(name, input) {
    print(`\x1b[33m[tool ${name}]\x1b[0m ${JSON.stringify(input)}`);
    const results: Record<string, string> = {
      react: "reacted",
      generate_image: "posted the image (simulated locally)",
      search_memory: "nothing found (memory isn't connected in local tests)",
      scrapbook: "the scrapbook isn't connected in local tests",
      read_logs: "prod logs aren't available in local tests",
      start_self_fix: "self-fix jobs don't run in local tests; use pnpm fakecord",
      post_fix: "posting fixes for approval doesn't run in local tests; use pnpm fakecord",
    };
    return Promise.resolve(results[name] ?? `unknown tool: ${name}`);
  },
  turnEnded() {
    print(`\x1b[2m[turn done after ${elapsed()}]\x1b[0m`);
    onTurnEnded?.();
  },
};

async function sendLine(content: string) {
  const message: AgentMessage = {
    id: String(nextId++),
    role: "user",
    author: values.as,
    content,
    timestamp: Date.now(),
  };
  pending.push(message);
  const text = formatBrainInput("#local-test", pending, message.id);
  pending = [];
  sentAt = Date.now();
  firstReply = true;
  await brain.send(channelKey, `local ${values.channel}`, text, io);
}

if (positionals.length > 0) {
  for (const line of positionals) {
    print(`\x1b[32m${values.as}\x1b[0m: ${line}`);
    const ended = new Promise<void>((resolve) => {
      onTurnEnded = resolve;
    });
    await sendLine(line);
    await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 15 * 60_000))]);
  }
  process.exit(0);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
console.log(`talking to samebot in ${channelKey} as ${values.as}. /ctx, /new, /quit`);
for (;;) {
  const line = (await rl.question("> ")).trim();
  if (!line) {
    continue;
  }
  if (line === "/quit") {
    break;
  }
  if (line === "/new") {
    channelKey = `local:${values.channel}-${Date.now()}`;
    pending = [];
    console.log(`new session: ${channelKey}`);
    continue;
  }
  const isContext = line.startsWith("/ctx ");
  const message: AgentMessage = {
    id: String(nextId++),
    role: "user",
    author: values.as,
    content: isContext ? line.slice(5) : line,
    timestamp: Date.now(),
  };
  pending.push(message);
  if (isContext) {
    continue;
  }
  const text = formatBrainInput("#local-test", pending, message.id);
  pending = [];
  sentAt = Date.now();
  firstReply = true;
  try {
    await brain.send(channelKey, `local ${values.channel}`, text, io);
  } catch (error) {
    console.error("send failed:", error);
  }
}
rl.close();
process.exit(0);
