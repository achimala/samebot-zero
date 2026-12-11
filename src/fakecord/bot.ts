import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseDotenv } from "dotenv";
import type { Fakecord } from "./server";
import { DEFAULT_IDS } from "./server";

export type BrainMode = "scripted" | "real";

export interface BotOptions {
  /** The samebot checkout to run (default: this one). Needs node_modules. */
  botDir?: string;
  brain: BrainMode;
  /** Answer decisions from fakecord instead of OpenRouter. */
  fakeDecisions: boolean;
  logPath?: string;
  logLevel?: string;
  /** Brain agent name for real-brain runs. Never prod's. */
  brainName?: string;
  /** Extra environment, e.g. RENDER_GIT_COMMIT. */
  env?: Record<string, string>;
}

/** Keys from the environment or the checkout's .env, without loading the rest of it. */
export function realKeys(botDir: string) {
  const fromFile = existsSync(join(botDir, ".env")) ? parseDotenv(readFileSync(join(botDir, ".env"))) : {};
  const pick = (name: string) => process.env[name] || fromFile[name] || undefined;
  return {
    anthropic: pick("ANTHROPIC_API_KEY"),
    openRouter: pick("OPENROUTER_API_KEY"),
    google: pick("GOOGLE_API_KEY"),
  };
}

/**
 * The environment samebot runs with against fakecord. Every setting the bot
 * reads is set here, so nothing from a prod .env (tokens, database, Honcho,
 * GitHub, Render) leaks in: dotenv never overrides a variable that is set.
 */
export function botEnv(fakecord: Fakecord, options: BotOptions): NodeJS.ProcessEnv {
  const botDir = resolve(options.botDir ?? ".");
  const keys = realKeys(botDir);
  const brainName = options.brainName ?? "samebot-brain-test";
  if (brainName === "samebot-brain") {
    throw new Error("refusing to run a test against prod's brain agent (samebot-brain)");
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SAMEBOT_TEST: "1",
    DISCORD_API_URL: `${fakecord.url}/api`,
    DISCORD_TOKEN: "fakecord-token",
    DISCORD_APP_ID: fakecord.discord.bot.id,
    MAIN_GUILD_ID: fakecord.discord.guildId,
    EMOJI_GUILD_ID: fakecord.discord.guildId,
    MAIN_CHANNEL_ID: DEFAULT_IDS.mainChannelId,
    IMAGE_OF_DAY_CHANNEL_ID: DEFAULT_IDS.mainChannelId,
    SUPABASE_URL: `${fakecord.url}/supabase`,
    SUPABASE_SERVICE_ROLE_KEY: "fakecord",
    SUPABASE_DB_CONNECTION_URI: "postgresql://fakecord:fakecord@127.0.0.1:1/fakecord",
    HONCHO_URL: `${fakecord.url}/honcho`,
    HONCHO_API_KEY: "fakecord",
    HONCHO_WORKSPACE_ID: "fakecord",
    HONCHO_ASSISTANT_PEER_ID: "samebot",
    BRAIN_NAME: brainName,
    BRAIN_SESSIONS_FILE: join(botDir, ".fakecord", `brain-sessions-${options.brain}.json`),
    GITHUB_TOKEN: "",
    // The Merge and Revert buttons talk to fakecord's fake GitHub, never the real one.
    GITHUB_API_URL: `${fakecord.url}/github`,
    SELF_FIXES_FILE: join(botDir, ".fakecord", `self-fixes-${new URL(fakecord.url).port}.json`),
    RENDER_GIT_COMMIT: "",
    // read_logs reads fakecord's fake Render API, never prod's.
    RENDER_API_KEY: "fakecord",
    RENDER_API_URL: `${fakecord.url}/render/v1`,
    OPENROUTER_API_KEY: keys.openRouter ?? "fakecord",
    GOOGLE_API_KEY: keys.google ?? "fakecord",
    LOG_LEVEL: options.logLevel ?? "info",
    ...options.env,
  };
  if (options.fakeDecisions || !keys.openRouter) {
    env.DECISIONS_URL = `${fakecord.url}/decisions`;
  }
  if (options.brain === "scripted") {
    env.ANTHROPIC_API_KEY = "fakecord";
    env.ANTHROPIC_BASE_URL = `${fakecord.url}/anthropic`;
    // A stand-in token, so samebot stores it in its (fake) vault as it does in
    // prod and that code runs. Only against the fake API: a real-brain run
    // would put it in a real vault.
    env.GITHUB_TOKEN = "fakecord-github-token";
  } else {
    if (!keys.anthropic) {
      throw new Error("--brain real needs ANTHROPIC_API_KEY (in the environment or .env)");
    }
    env.ANTHROPIC_API_KEY = keys.anthropic;
  }
  return env;
}

/** Starts samebot's real entrypoint (src/index.ts) against fakecord. */
export function startBot(fakecord: Fakecord, options: BotOptions): ChildProcess {
  const botDir = resolve(options.botDir ?? ".");
  const tsx = join(botDir, "node_modules", ".bin", "tsx");
  if (!existsSync(tsx)) {
    throw new Error(`${botDir} has no node_modules; run pnpm install there first`);
  }
  mkdirSync(join(botDir, ".fakecord"), { recursive: true });
  const child = spawn(tsx, ["src/index.ts"], {
    cwd: botDir,
    env: botEnv(fakecord, options),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = options.logPath ? createWriteStream(options.logPath) : null;
  let buffered = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    log?.write(chunk);
    buffered += chunk.toString("utf8");
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      recordLogLine(fakecord, line);
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    log?.write(chunk);
    const text = chunk.toString("utf8").trim();
    if (text) {
      fakecord.trace.record("bot.log", { level: 50, msg: text.slice(0, 2000), stream: "stderr" });
    }
  });
  child.on("exit", (code, signal) => {
    fakecord.trace.record("bot.exit", { code, signal });
    log?.end();
  });
  return child;
}

export async function stopBot(child: ChildProcess) {
  if (child.exitCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  await exited;
  clearTimeout(timer);
}

function recordLogLine(fakecord: Fakecord, line: string) {
  if (!line.trim()) {
    return;
  }
  try {
    const record = JSON.parse(line) as { level?: number; msg?: string; err?: { message?: string } } & Record<string, unknown>;
    const { level, msg, err, time: _time, pid: _pid, hostname: _hostname, ...rest } = record;
    fakecord.trace.record("bot.log", {
      level,
      msg,
      ...(err?.message && { err: err.message }),
      ...(Object.keys(rest).length > 0 && { data: rest }),
    });
  } catch {
    fakecord.trace.record("bot.log", { level: 30, msg: line.slice(0, 2000) });
  }
}
