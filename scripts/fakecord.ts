/**
 * fakecord: run samebot against a fake Discord and drive it from the terminal.
 *
 *   pnpm fakecord up [--brain scripted|real] [--script brain.json] [--latency typing=400] [--port 3999]
 *       start fakecord and samebot (the Rust binary) against it; Ctrl-C stops both
 *   pnpm fakecord serve [--port 3999]           fakecord only, for a bot you start yourself
 *   pnpm fakecord say <channel> <user> <text> [--file path]
 *   pnpm fakecord react <channel> <user> <message-id|last> <emoji>
 *   pnpm fakecord click <channel> <user> <message-id|last-bot> <custom-id>
 *   pnpm fakecord slash <channel> <user> <command> [name=value ...]
 *   pnpm fakecord wait-idle [--quiet 1500] [--timeout 120000] [--ignore-typing]
 *   pnpm fakecord read <channel> [--limit 20] [--json]
 *   pnpm fakecord state
 *   pnpm fakecord run <scenario.json|.ts> [--record out/] [--brain scripted|real] [--bot-dir path] [--gif out.gif] [--mp4 out.mp4]
 *       --record writes trace.jsonl, replay.html, summary.txt, result.json and bot.log
 *
 *   pnpm fakecord replay <out-dir|trace.jsonl> [--out replay.html]   self-contained HTML replay
 *   pnpm fakecord summary <out-dir|trace.jsonl> [--json]             typing/message numbers to check
 *   pnpm fakecord render <out-dir|replay.html> [--gif out.gif] [--mp4 out.mp4] [--fps 10] [--speed 1]
 *   pnpm fakecord snapshot <diagram.svg|page.html> <out.png>          screenshot a file (diagrams for PRs)
 *   pnpm fakecord publish <pr-number> <out-dir> [<out-dir> ...]
 *       push recordings to the never-merged `recordings` branch and print markdown for the PR
 *
 * The talking commands reach a running `up` at --url (default
 * http://127.0.0.1:3999, or FAKECORD_URL).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { BrainScript } from "../src/fakecord/brain";
import { botEnv, startBot, stopBot, type BrainMode } from "../src/fakecord/bot";
import { publishRecordings } from "../src/fakecord/publish";
import { renderReplay, snapshot } from "../src/fakecord/render";
import { buildReplayHtml } from "../src/fakecord/replay";
import { loadScenario, runScenario } from "../src/fakecord/scenario";
import { formatSummary, readTrace, summarize } from "../src/fakecord/summary";
import { Fakecord } from "../src/fakecord/server";

const { values, positionals } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  allowPositionals: true,
  options: {
    port: { type: "string", default: "3999" },
    url: { type: "string" },
    brain: { type: "string" },
    script: { type: "string" },
    latency: { type: "string", multiple: true },
    decisions: { type: "string", multiple: true },
    trace: { type: "string" },
    record: { type: "string" },
    "bot-dir": { type: "string" },
    file: { type: "string", multiple: true },
    quiet: { type: "string" },
    timeout: { type: "string" },
    "ignore-typing": { type: "boolean" },
    limit: { type: "string" },
    json: { type: "boolean" },
    "log-level": { type: "string" },
    out: { type: "string" },
    gif: { type: "string" },
    mp4: { type: "string" },
    fps: { type: "string" },
    speed: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
  },
});

const [command, ...args] = positionals;
const controlUrl = values.url ?? process.env.FAKECORD_URL ?? `http://127.0.0.1:${values.port}`;

/** "typing=400,message=50" (or repeated flags) → { typing: 400, message: 50 } */
function pairs(list: string[] | undefined): Record<string, number> {
  const result: Record<string, number> = {};
  for (const item of (list ?? []).flatMap((entry) => entry.split(","))) {
    const [key, value] = item.split("=");
    if (key && value !== undefined) {
      result[key.trim()] = Number(value);
    }
  }
  return result;
}

/** A recording directory or a trace file → the trace file. */
function tracePathOf(path: string): string {
  return statSync(path).isDirectory() ? join(path, "trace.jsonl") : path;
}

/** Renders the clip formats asked for with --gif and --mp4. */
async function renderIfAsked(htmlPath: string) {
  const { gif, mp4 } = values;
  if (!gif && !mp4) {
    return;
  }
  const { frames, speed } = await renderReplay(htmlPath, {
    ...(gif && { gif }),
    ...(mp4 && { mp4 }),
    ...(values.fps && { fps: Number(values.fps) }),
    ...(values.speed && { speed: Number(values.speed) }),
    ...(values.from && { from: Number(values.from) * 1000 }),
    ...(values.to && { to: Number(values.to) * 1000 }),
  });
  console.error(`rendered ${frames} frames at ${speed.toFixed(1)}× → ${[gif, mp4].filter(Boolean).join(", ")}`);
}

async function control(name: string, body?: unknown, query = ""): Promise<unknown> {
  const response = await fetch(`${controlUrl}/_fakecord/${name}${query}`, {
    method: body === undefined ? "GET" : "POST",
    ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  }).catch((error: unknown) => {
    throw new Error(`can't reach fakecord at ${controlUrl} (is \`pnpm fakecord up\` running?): ${String(error)}`);
  });
  const result = (await response.json()) as unknown;
  if (!response.ok && response.status !== 408) {
    throw new Error(JSON.stringify(result));
  }
  return result;
}

interface TraceMessage {
  id: string;
  author: { name: string; bot: boolean };
  content: string;
  display: string;
  attachments: Array<{ filename: string; url: string }>;
  reactions?: Array<{ emoji: string; count: number }>;
  components: unknown[];
  ephemeralTo?: string;
  threadId?: string;
}

function printMessages(messages: TraceMessage[]) {
  for (const message of messages) {
    const time = new Date(Number((BigInt(message.id) >> 22n) + 1420070400000n)).toISOString().slice(11, 19);
    let line = `[${message.id}] [${time}] ${message.author.name}${message.author.bot ? " (bot)" : ""}: ${message.display}`;
    for (const attachment of message.attachments) {
      line += `\n    📎 ${attachment.filename} ${attachment.url}`;
    }
    if (message.reactions?.length) {
      line += `\n    ${message.reactions.map((reaction) => `${reaction.emoji}×${reaction.count}`).join(" ")}`;
    }
    const buttons = (
      message.components as Array<{ components?: Array<{ label?: string; custom_id?: string; url?: string }> }>
    )
      .flatMap((row) => row.components ?? [])
      .map(
        (button) =>
          `[${button.label ?? "?"}${button.custom_id ? ` → ${button.custom_id}` : button.url ? ` → ${button.url}` : ""}]`,
      );
    if (buttons.length > 0) {
      line += `\n    ${buttons.join(" ")}`;
    }
    if (message.threadId) {
      line += `\n    🧵 thread ${message.threadId}`;
    }
    if (message.ephemeralTo) {
      line += "\n    (only visible to the user who clicked)";
    }
    console.log(line);
  }
}

async function up(serveOnly: boolean) {
  const fakecord = new Fakecord({
    port: Number(values.port),
    ...(values.trace && { tracePath: values.trace }),
    latency: pairs(values.latency),
    decisions: pairs(values.decisions),
    ...(values.script && { brainScript: JSON.parse(readFileSync(values.script, "utf8")) as BrainScript }),
  });
  const url = await fakecord.start();
  await fakecord.startDb();
  console.error(`fakecord listening on ${url} (REST ${url}/api, gateway ${url.replace("http", "ws")}/gateway)`);
  if (serveOnly) {
    const { PATH: _path, ...env } = botEnv(fakecord, { brain: "scripted" });
    console.error(
      Object.entries(env)
        .map(([key, value]) => key + "='" + value + "'")
        .join(" ") + " cargo run",
    );
  }
  let bot: ReturnType<typeof startBot> | undefined;
  if (!serveOnly) {
    const brain = (values.brain as BrainMode | undefined) ?? "scripted";
    bot = startBot(fakecord, {
      brain,
      ...(values["bot-dir"] && { botDir: values["bot-dir"] }),
      ...(values["log-level"] && { logLevel: values["log-level"] }),
      logPath: resolve(".fakecord", "bot.log"),
    });
    bot.on("exit", (code) => {
      console.error(`samebot exited (${String(code)}); see .fakecord/bot.log`);
    });
    console.error(`samebot starting with the ${brain} brain; log in .fakecord/bot.log`);
    await fakecord.gateway.ready;
    await fakecord.waitIdle({ quietMs: 1000, timeoutMs: 30_000 });
    console.error("samebot is connected. try: pnpm fakecord say general alice 'hey samebot'");
  }
  const shutdown = async () => {
    if (bot) {
      await stopBot(bot);
    }
    await fakecord.stop();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

async function main() {
  switch (command) {
    case "up":
      await up(false);
      return;
    case "serve":
      await up(true);
      return;
    case "say": {
      const [channel, user, ...words] = args;
      if (!channel || !user || words.length === 0) {
        throw new Error("usage: fakecord say <channel> <user> <text>");
      }
      const files = (values.file ?? []).map((path) => ({
        name: basename(path),
        base64: readFileSync(path).toString("base64"),
        contentType: path.endsWith(".png")
          ? "image/png"
          : path.match(/\.jpe?g$/)
            ? "image/jpeg"
            : "application/octet-stream",
      }));
      printMessages([(await control("say", { channel, user, content: words.join(" "), files })) as TraceMessage]);
      return;
    }
    case "react": {
      const [channel, user, message, emoji] = args;
      console.log(JSON.stringify(await control("react", { channel, user, message, emoji })));
      return;
    }
    case "click": {
      const [channel, user, message, customId] = args;
      console.log(JSON.stringify(await control("click", { channel, user, message, customId })));
      return;
    }
    case "slash": {
      const [channel, user, name, ...rest] = args;
      const options = Object.fromEntries(rest.map((pair) => [pair.split("=")[0], pair.split("=").slice(1).join("=")]));
      console.log(JSON.stringify(await control("slash", { channel, user, command: name, options })));
      return;
    }
    case "wait-idle": {
      const result = (await control("wait-idle", {
        quiet: Number(values.quiet ?? 1500),
        timeout: Number(values.timeout ?? 120_000),
        ignoreTyping: values["ignore-typing"] ?? false,
      })) as { idle: boolean };
      console.log(result.idle ? "idle" : "timed out waiting for idle");
      process.exitCode = result.idle ? 0 : 1;
      return;
    }
    case "read": {
      const [channel] = args;
      const messages = (await control("read", { channel, limit: Number(values.limit ?? 20) })) as TraceMessage[];
      if (values.json) {
        console.log(JSON.stringify(messages, null, 2));
      } else {
        printMessages(messages);
      }
      return;
    }
    case "state":
      console.log(JSON.stringify(await control("state"), null, 2));
      return;
    case "run": {
      const [path] = args;
      if (!path) {
        throw new Error("usage: fakecord run <scenario> [--record out/]");
      }
      const scenario = await loadScenario(path);
      console.error(`running ${scenario.name}${values.record ? ` → ${values.record}` : ""}`);
      const result = await runScenario(scenario, {
        ...(values.record && { record: values.record }),
        ...(values["bot-dir"] && { botDir: values["bot-dir"] }),
        ...(values.brain && { brain: values.brain as BrainMode }),
        ...(values["log-level"] && { logLevel: values["log-level"] }),
        onStep: (label) => console.error(`  · ${label}`),
      });
      for (const expectation of result.expectations) {
        console.log(`${expectation.passed ? "✓" : "✗"} ${JSON.stringify(expectation.expect)} (${expectation.detail})`);
      }
      if (result.unknownRoutes.length > 0) {
        console.log(`unknown routes hit: ${result.unknownRoutes.join(", ")}`);
      }
      if (result.botExitedEarly) {
        console.log("samebot exited before the scenario finished");
      }
      console.log(result.summaryText);
      if (values.record && path.endsWith(".json")) {
        // Kept with the recording, so the PR shows what was run.
        mkdirSync(values.record, { recursive: true });
        copyFileSync(path, join(values.record, "scenario.json"));
      }
      if (result.replayPath && values.record) {
        console.log(`replay: ${result.replayPath}`);
        await renderIfAsked(result.replayPath);
      }
      console.log(result.passed ? "PASS" : "FAIL");
      process.exit(result.passed ? 0 : 1);
    }
    case "replay": {
      const [path] = args;
      if (!path) {
        throw new Error("usage: fakecord replay <out-dir|trace.jsonl> [--out replay.html]");
      }
      const tracePath = tracePathOf(path);
      const out = values.out ?? join(resolve(tracePath, ".."), "replay.html");
      writeFileSync(out, buildReplayHtml(readTrace(tracePath), tracePath));
      console.log(formatSummary(summarize(readTrace(tracePath))));
      console.log(`replay: ${out}`);
      await renderIfAsked(out);
      return;
    }
    case "snapshot": {
      const [input, output] = args;
      if (!input || !output) {
        throw new Error("usage: fakecord snapshot <diagram.svg|page.html> <out.png>");
      }
      await snapshot(input, output);
      console.log(output);
      return;
    }
    case "summary": {
      const [path] = args;
      if (!path) {
        throw new Error("usage: fakecord summary <out-dir|trace.jsonl> [--json]");
      }
      const summary = summarize(readTrace(tracePathOf(path)));
      console.log(values.json ? JSON.stringify(summary, null, 2) : formatSummary(summary));
      return;
    }
    case "render": {
      const [path] = args;
      if (!path) {
        throw new Error("usage: fakecord render <out-dir|replay.html> [--gif out.gif] [--mp4 out.mp4]");
      }
      const isDir = statSync(path).isDirectory();
      const html = isDir ? join(path, "replay.html") : path;
      if (!existsSync(html)) {
        throw new Error(`no replay at ${html}; run \`pnpm fakecord replay\` first`);
      }
      if (values.gif === undefined && values.mp4 === undefined) {
        values.gif = join(isDir ? path : resolve(path, ".."), "replay.gif");
      }
      await renderIfAsked(html);
      return;
    }
    case "publish": {
      const [pr, ...dirs] = args;
      if (!pr || !/^\d+$/.test(pr) || dirs.length === 0) {
        throw new Error("usage: fakecord publish <pr-number> <out-dir> [<out-dir> ...]");
      }
      const { markdown } = publishRecordings(Number(pr), dirs);
      console.log(markdown);
      return;
    }
    default:
      console.error(
        readFileSync(new URL(import.meta.url), "utf8")
          .split("*/")[0]
          ?.replace(/^\/\*\*\n/, "")
          .replace(/^ \* ?/gm, ""),
      );
      process.exitCode = command ? 1 : 0;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
