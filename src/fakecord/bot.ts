import ffmpeg from "@ffmpeg-installer/ffmpeg";
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, delimiter, join, resolve } from "node:path";
import { parse as parseDotenv } from "dotenv";
import type { Fakecord } from "./server";
import { DEFAULT_IDS } from "./server";

export type BrainMode = "scripted" | "real";

export const DEFAULT_TEST_MODEL = "terra";

export interface BotOptions {
  /** The samebot checkout to run (default: this one). Needs node_modules. */
  botDir?: string;
  /** Use the built package, or run its Rust worker directly for crash tests. */
  entry?: "package" | "worker";
  brain: BrainMode;
  logPath?: string;
  logLevel?: string;
  /** Extra environment, e.g. RENDER_GIT_COMMIT. */
  env?: Record<string, string>;
}

/** Keys from the environment or the checkout's .env, without loading the rest of it. */
export function realKeys(botDir: string) {
  const fromFile = existsSync(join(botDir, ".env")) ? parseDotenv(readFileSync(join(botDir, ".env"))) : {};
  const pick = (name: string) => process.env[name] || fromFile[name] || undefined;
  return {
    openai: pick("OPENAI_API_KEY"),
  };
}

/** Explicit allowlist. Never inherit a production database URL or service token. */
export function botEnv(fakecord: Fakecord, options: BotOptions): NodeJS.ProcessEnv {
  const keys = realKeys(resolve(options.botDir ?? "."));
  if (!fakecord.db) throw new Error("Missing temporary database");
  if (options.brain === "real" && !keys.openai) throw new Error("Missing OPENAI_API_KEY");
  return {
    PATH: dirname(ffmpeg.path) + delimiter + process.env.PATH,
    SAMEBOT_TEST: "1",
    FAKECORD_POSTGRES: process.env.FAKECORD_POSTGRES,
    FAKECORD_URL: fakecord.url,
    DISCORD_TOKEN: "fakecord-token",
    DISCORD_APP_ID: fakecord.discord.bot.id,
    MAIN_GUILD_ID: fakecord.discord.guildId,
    MAIN_CHANNEL_ID: DEFAULT_IDS.mainChannelId,
    SAMEBOT_OWNER_ID: fakecord.discord.user("anshu").id,
    SUPABASE_DB_CONNECTION_URI: fakecord.db.url,
    SUPABASE_URL: fakecord.url + "/supabase",
    SUPABASE_SERVICE_ROLE_KEY: "fakecord",
    GITHUB_TOKEN: "fakecord",
    RENDER_API_KEY: "fakecord",
    OPENAI_API_KEY: options.brain === "real" ? keys.openai : "fakecord",
    // Paid local chat opts into the smaller model. Scripted scenarios still
    // exercise worker defaults. Explicit trial settings below take priority.
    ...(options.brain === "real" && { CHAT_MODEL: process.env.CHAT_MODEL ?? DEFAULT_TEST_MODEL }),
    OPENROUTER_API_KEY: "fakecord",
    ...options.env,
  };
}

export function startBot(fakecord: Fakecord, options: BotOptions): ChildProcess {
  if (fakecord.privateTrial && options.logPath) throw new Error("Private trials cannot record logs");
  const botDir = resolve(options.botDir ?? ".");
  const binary = options.entry
    ? join(botDir, "dist", "samebot")
    : join(process.env.CARGO_TARGET_DIR ?? join(botDir, "target"), "debug", "samebot");
  if (!existsSync(binary)) throw new Error(options.entry ? "Run pnpm build first" : "Run cargo build first");
  mkdirSync(join(botDir, ".fakecord"), { recursive: true });
  const launcher = options.entry === "package";
  const child = spawn(launcher ? process.execPath : binary, launcher ? ["dist/index.js"] : [], {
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
  if (child.exitCode !== null || child.signalCode !== null) {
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
    const record = JSON.parse(line) as { level?: number; msg?: string; err?: { message?: string } } & Record<
      string,
      unknown
    >;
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
