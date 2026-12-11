import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { BrainScript } from "./brain";
import { botEnv, startBot, stopBot, type BrainMode } from "./bot";
import type { FakeChecks, FakeGitHubOptions } from "./github";
import { buildReplayHtml } from "./replay";
import { formatSummary, summarize, type TraceSummary } from "./summary";
import { Fakecord, type FakeRenderLog } from "./server";

/** Who says what, where. channel and as default to the scenario's. */
export type ScenarioStep =
  /** replyTo ("last", "last-bot" or a message id) sends it as a Discord reply with ping off. */
  | { say: string; as?: string; channel?: string; files?: string[]; replyTo?: string }
  /** A user starts a thread named `thread` in `channel`, from a message ("last", "last-bot" or an id) or not. */
  | { thread: string; from?: string; as?: string; channel?: string }
  | { wait: number }
  | { waitIdle: true | { quiet?: number; timeout?: number; ignoreTyping?: boolean } }
  | { click: string; message?: string; as?: string; channel?: string; values?: string[] }
  | { slash: string; options?: Record<string, string>; as?: string; channel?: string }
  | { react: string; message?: string; as?: string; channel?: string }
  | { mark: string }
  /** Sets a fake PR's checks, e.g. once CI finishes. */
  | { checks: FakeChecks; pr: number }
  /** Restarts samebot as a deploy would, running the fake GitHub's main. */
  | { restart: "deploy" | true }
  | { expect: Expectation };

export interface Expectation {
  /** A message exists (in the channel) from this author whose text contains this. */
  message?: { from?: string; contains?: string; channel?: string };
  /** No message contains this text. */
  noMessage?: { contains: string; channel?: string };
  /** Whether the bot is shown as typing right now. */
  botTyping?: boolean;
  /** "samebot is typing" showed for at most this long after each of samebot's messages so far. */
  typingAfterBotMessages?: { maxMs: number };
}

export interface Scenario {
  name: string;
  description?: string;
  /** Extra ms per route before it's handled, e.g. { "typing": 400 }. */
  latency?: Record<string, number>;
  /** Canned brain replies; using one makes the run scripted unless --brain real. */
  brain?: BrainScript;
  /** Decision probabilities by question name (should_respond, should_react, ...). */
  decisions?: Record<string, number>;
  /** What samebot's read_logs sees as its prod logs. */
  renderLogs?: FakeRenderLog[];
  /** The fake GitHub's PRs, for the Merge / Revert buttons. */
  github?: FakeGitHubOptions;
  channel?: string;
  as?: string;
  steps: ScenarioStep[];
}

export interface RunOptions {
  /** Directory for trace.jsonl, bot.log and result.json. */
  record?: string;
  botDir?: string;
  brain?: BrainMode;
  logLevel?: string;
  /** Called with each step as it starts. */
  onStep?: (label: string) => void;
}

export interface RunResult {
  scenario: string;
  passed: boolean;
  expectations: Array<{ step: number; expect: Expectation; passed: boolean; detail: string }>;
  unknownRoutes: string[];
  botExitedEarly: boolean;
  tracePath?: string;
  replayPath?: string;
  summary: TraceSummary;
  summaryText: string;
}

/** Loads a scenario; file paths in it are relative to the scenario file. */
export async function loadScenario(path: string): Promise<Scenario> {
  const full = resolve(path);
  const scenario = [".ts", ".js", ".mjs"].includes(extname(full))
    ? ((await import(pathToFileURL(full).href)) as { default: Scenario }).default
    : (JSON.parse(readFileSync(full, "utf8")) as Scenario);
  scenario.name ||= basename(full, extname(full));
  const near = (file: string) => (isAbsolute(file) ? file : resolve(dirname(full), file));
  for (const step of scenario.steps) {
    if ("say" in step && step.files) {
      step.files = step.files.map(near);
    }
  }
  for (const pull of scenario.github?.pulls ?? []) {
    for (const [path, file] of Object.entries(pull.files ?? {})) {
      (pull.files ?? {})[path] = near(file);
    }
  }
  const recordings = scenario.github?.recordings ?? {};
  for (const [path, file] of Object.entries(recordings)) {
    recordings[path] = near(file);
  }
  for (const reply of scenario.brain?.replies ?? []) {
    for (const step of reply.steps) {
      if ("file" in step) {
        step.file = near(step.file);
      }
    }
  }
  return scenario;
}

/** Runs a scenario against samebot's real entrypoint, recording everything. */
export async function runScenario(scenario: Scenario, options: RunOptions = {}): Promise<RunResult> {
  const outDir = options.record ? resolve(options.record) : undefined;
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
  }
  const tracePath = outDir ? join(outDir, "trace.jsonl") : undefined;
  const fakecord = new Fakecord({
    ...(tracePath && { tracePath }),
    ...(scenario.latency && { latency: scenario.latency }),
    ...(scenario.brain && { brainScript: scenario.brain }),
    ...(scenario.decisions && { decisions: scenario.decisions }),
    ...(scenario.renderLogs && { renderLogs: scenario.renderLogs }),
    ...(scenario.github && { github: scenario.github }),
  });
  await fakecord.start();
  fakecord.trace.record("scenario.start", { name: scenario.name, description: scenario.description, latency: scenario.latency ?? {} });

  const brain: BrainMode = options.brain ?? (scenario.brain ? "scripted" : "real");
  const botOptions = {
    brain,
    fakeDecisions: scenario.decisions !== undefined,
    ...(options.botDir && { botDir: options.botDir }),
    ...(outDir && { logPath: join(outDir, "bot.log") }),
    ...(options.logLevel && { logLevel: options.logLevel }),
  };
  // Each run starts with no self-fixes on record.
  rmSync(String(botEnv(fakecord, botOptions).SELF_FIXES_FILE), { force: true });
  let bot = startBot(fakecord, botOptions);
  let exited = false;
  let restarting = false;
  const watchExit = () =>
    bot.once("exit", () => {
      exited = !restarting;
    });
  watchExit();

  const result: RunResult = {
    scenario: scenario.name,
    passed: true,
    expectations: [],
    unknownRoutes: [],
    botExitedEarly: false,
    ...(tracePath && { tracePath }),
    summary: summarize([]),
    summaryText: "",
  };
  try {
    await Promise.race([
      fakecord.gateway.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error("samebot never connected to fakecord")), 60_000)),
      new Promise((_, reject) => bot.once("exit", (code) => reject(new Error(`samebot exited (${String(code)}) before connecting`)))),
    ]);
    // Let startup finish: slash commands, emoji, the main channel backfill.
    await fakecord.waitIdle({ quietMs: 1000, timeoutMs: 30_000 });
    fakecord.trace.record("scenario.ready");

    for (const [index, step] of scenario.steps.entries()) {
      if (exited) {
        result.botExitedEarly = true;
        break;
      }
      const label = describeStep(step);
      options.onStep?.(label);
      fakecord.trace.record("scenario.step", { index, label, step });
      const channel = ("channel" in step && step.channel) || scenario.channel || "general";
      const as = ("as" in step && step.as) || scenario.as || "alice";
      if ("say" in step) {
        const files = (step.files ?? []).map((file) => ({
          name: basename(file),
          data: readFileSync(resolve(file)),
          contentType: contentTypeOf(file),
        }));
        fakecord.say(channel, as, step.say, files, step.replyTo);
      } else if ("thread" in step) {
        fakecord.startThread(channel, as, step.thread, step.from);
      } else if ("wait" in step) {
        await new Promise((resolveWait) => setTimeout(resolveWait, step.wait));
      } else if ("waitIdle" in step) {
        const idleOptions = step.waitIdle === true ? {} : step.waitIdle;
        const idle = await fakecord.waitIdle({
          ...(idleOptions.quiet !== undefined && { quietMs: idleOptions.quiet }),
          ...(idleOptions.timeout !== undefined && { timeoutMs: idleOptions.timeout }),
          ...(idleOptions.ignoreTyping !== undefined && { ignoreTyping: idleOptions.ignoreTyping }),
        });
        if (!idle) {
          fakecord.trace.record("scenario.timeout", { index });
        }
      } else if ("click" in step) {
        fakecord.click(channel, as, step.message ?? `button:${step.click}`, step.click, step.values);
      } else if ("slash" in step) {
        fakecord.slash(channel, as, step.slash, step.options ?? {});
      } else if ("react" in step) {
        fakecord.react(channel, as, step.message ?? "last", step.react);
      } else if ("checks" in step) {
        fakecord.github.setChecks(step.pr, step.checks);
      } else if ("restart" in step) {
        restarting = true;
        await stopBot(bot);
        restarting = false;
        const identified = fakecord.gateway.identifiedAt ?? 0;
        fakecord.trace.record("bot.restart", { commit: fakecord.github.main });
        bot = startBot(fakecord, {
          ...botOptions,
          ...(outDir && { logPath: join(outDir, `bot-${index}.log`) }),
          env: { RENDER_GIT_COMMIT: fakecord.github.main },
        });
        watchExit();
        const deadline = Date.now() + 60_000;
        while ((fakecord.gateway.identifiedAt ?? 0) <= identified && Date.now() < deadline && !exited) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
        await fakecord.waitIdle({ quietMs: 1000, timeoutMs: 30_000 });
      } else if ("expect" in step) {
        const outcome = check(fakecord, step.expect, scenario.channel ?? "general");
        result.expectations.push({ step: index, expect: step.expect, ...outcome });
        fakecord.trace.record("scenario.expect", { index, expect: step.expect, ...outcome });
        if (!outcome.passed) {
          result.passed = false;
        }
      }
    }
  } finally {
    fakecord.trace.record("scenario.end");
    await stopBot(bot);
    result.unknownRoutes = [...new Set(fakecord.unknownRoutes)];
    await fakecord.stop();
  }
  if (result.botExitedEarly) {
    result.passed = false;
  }
  result.summary = summarize(fakecord.trace.events);
  result.summaryText = formatSummary(result.summary);
  if (outDir && tracePath) {
    result.replayPath = join(outDir, "replay.html");
    writeFileSync(result.replayPath, buildReplayHtml(fakecord.trace.events, tracePath));
    writeFileSync(join(outDir, "summary.txt"), `${result.summaryText}\n`);
    writeFileSync(join(outDir, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  }
  return result;
}

function check(fakecord: Fakecord, expect: Expectation, defaultChannel: string): { passed: boolean; detail: string } {
  if (expect.message) {
    const { from, contains, channel } = expect.message;
    const found = fakecord
      .read(channel ?? defaultChannel, 1000)
      .find(
        (message) =>
          (!from || message.author.username === from || message.author.global_name === from) &&
          (!contains || message.content.toLowerCase().includes(contains.toLowerCase())),
      );
    return { passed: !!found, detail: found ? `found ${found.id}: ${found.content.slice(0, 80)}` : "no such message" };
  }
  if (expect.noMessage) {
    const found = fakecord
      .read(expect.noMessage.channel ?? defaultChannel, 1000)
      .find((message) => message.content.toLowerCase().includes(expect.noMessage?.contains.toLowerCase() ?? ""));
    return { passed: !found, detail: found ? `found ${found.id}: ${found.content.slice(0, 80)}` : "none" };
  }
  if (expect.botTyping !== undefined) {
    const typing = fakecord.discord.typingNow().some((key) => key.endsWith(`:${fakecord.discord.bot.id}`));
    return { passed: typing === expect.botTyping, detail: `bot typing: ${typing}` };
  }
  if (expect.typingAfterBotMessages) {
    const summary = summarize(fakecord.trace.events);
    const worst = summary.maxTypingAfterMessageMs;
    return {
      passed: worst <= expect.typingAfterBotMessages.maxMs,
      detail: `max typing after a samebot message ${(worst / 1000).toFixed(2)}s, ${summary.lingeringMessages} of ${summary.botMessages.length} lingering`,
    };
  }
  return { passed: true, detail: "nothing to check" };
}

export function describeStep(step: ScenarioStep): string {
  if ("say" in step) return `${step.as ?? "user"}${step.replyTo ? ` (reply to ${step.replyTo})` : ""}: ${step.say}`;
  if ("thread" in step) return `${step.as ?? "user"} starts thread ${step.thread}`;
  if ("wait" in step) return `wait ${step.wait}ms`;
  if ("waitIdle" in step) return "wait until idle";
  if ("click" in step) return `click ${step.click}`;
  if ("slash" in step) return `/${step.slash.replace(/^\//, "")}`;
  if ("react" in step) return `react ${step.react}`;
  if ("mark" in step) return step.mark;
  if ("checks" in step) return `CI on #${step.pr}: ${step.checks}`;
  if ("restart" in step) return "deploy: samebot restarts on main";
  return `expect ${JSON.stringify(step.expect)}`;
}

function contentTypeOf(path: string): string {
  const types: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".mp4": "video/mp4",
    ".txt": "text/plain",
  };
  return types[extname(path).toLowerCase()] ?? "application/octet-stream";
}
