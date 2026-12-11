/**
 * Read-only look at prod samebot: what's deployed, its logs, and what its
 * brain sessions are doing. Nothing here changes anything.
 *
 *   pnpm prod                         status: deploy, settings, restarts, recent problems
 *   pnpm prod logs [-m 60] [-w] [-q text] [-n 100] [--start ISO --end ISO]
 *   pnpm prod events [-n 20]          deploys, crashes (oomKilled vs nonZeroExit), restarts
 *   pnpm prod wait [sha]              wait until a commit (default origin/main) is live and connected
 *   pnpm prod sessions [--all]        brain sessions: channel, status, instructions and tools
 *   pnpm prod session <channel|id> [-n 40] [--full]   a session's recent turns
 *   pnpm prod memory [file]           samebot's long-term notes, or one of them
 *
 * Add --test to look at the samebot-brain-test agent's sessions and notes.
 * Needs RENDER_API_KEY (or the Render CLI's key in ~/.render/cli.yaml) and
 * ANTHROPIC_API_KEY.
 */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import pino from "pino";
import { RENDER_SERVICE_ID, type ReadLogsInput, RenderLogs } from "../src/selffix/render-logs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    minutes: { type: "string", short: "m" },
    warn: { type: "boolean", short: "w" },
    errors: { type: "boolean", short: "e" },
    query: { type: "string", short: "q" },
    limit: { type: "string", short: "n" },
    start: { type: "string" },
    end: { type: "string" },
    all: { type: "boolean" },
    full: { type: "boolean" },
    test: { type: "boolean" },
  },
});
if (values.test) {
  process.env.BRAIN_NAME = "samebot-brain-test";
}
const { BRAIN_NAME } = await import("../src/brain/config");
const { INSTRUCTIONS_VERSION, TOOLS_VERSION } = await import("../src/brain/brain");

const RENDER_API = "https://api.render.com/v1";
/** Settings worth knowing about. Only whether they're set is shown, never values. */
const SETTINGS = ["ANTHROPIC_API_KEY", "DISCORD_TOKEN", "GITHUB_TOKEN", "RENDER_API_KEY", "SELF_FIX_BUDGET_CENTS"];

const renderKey = process.env.RENDER_API_KEY ?? renderCliKey();
const logs = new RenderLogs(renderKey, pino({ level: "silent" }));
const limit = values.limit ? Number(values.limit) : undefined;

const [command = "status", arg] = positionals;
switch (command) {
  case "status":
    await status();
    break;
  case "logs":
    console.log(
      await logs.read(
        defined({
          minutes: values.minutes ? Number(values.minutes) : undefined,
          level: values.errors ? "error" : values.warn ? "warn" : undefined,
          query: values.query,
          limit,
          start: values.start,
          end: values.end,
        }),
      ),
    );
    break;
  case "events":
    console.log(await logs.read(defined({ kind: "events", limit })));
    break;
  case "wait":
    await waitForDeploy(arg);
    break;
  case "sessions":
    await sessions();
    break;
  case "session":
    await transcript(arg);
    break;
  case "memory":
    await memory(arg);
    break;
  default:
    console.error(`unknown command ${command}; see the top of scripts/prod.ts`);
    process.exit(1);
}

async function status() {
  const [deploy] = await deploys(1);
  if (deploy) {
    const main = originMain();
    const live = deploy.commit?.id ?? "?";
    console.log(
      `deploy: ${deploy.status} ${live.slice(0, 7)} "${firstLine(deploy.commit?.message)}" (${ago(deploy.finishedAt ?? deploy.createdAt)})`,
    );
    if (main && !live.startsWith(main.slice(0, 7))) {
      console.log(`        origin/main is ${main.slice(0, 7)}, not deployed yet`);
    }
  }
  const settings = new Set(
    ((await render(`/services/${RENDER_SERVICE_ID}/env-vars?limit=100`)) as Array<{ envVar: { key: string } }>).map(
      ({ envVar }) => envVar.key,
    ),
  );
  console.log(`settings: ${SETTINGS.map((key) => `${key} ${settings.has(key) ? "✓" : "✗"}`).join("  ")}`);
  console.log(`\n${await logs.read({ kind: "events", limit: 5 })}`);
  console.log(`\n${await logs.read({ level: "warn", minutes: 24 * 60, limit: 10 })}`);
}

async function waitForDeploy(sha = originMain()) {
  if (!sha) {
    throw new Error("give a commit sha, or run from a checkout with an origin remote");
  }
  console.log(`waiting for ${sha.slice(0, 7)} to go live…`);
  const deadline = Date.now() + 20 * 60_000;
  let last = "";
  let deploy: Deploy | undefined;
  while (Date.now() < deadline) {
    deploy = (await deploys(10)).find((candidate) => candidate.commit?.id?.startsWith(sha));
    const state = deploy?.status ?? "not started";
    if (state !== last) {
      console.log(`  ${new Date().toISOString().slice(11, 19)} ${state}`);
      last = state;
    }
    if (deploy && ["build_failed", "update_failed", "canceled", "deactivated"].includes(deploy.status)) {
      process.exit(1);
    }
    if (deploy?.status === "live") {
      break;
    }
    await sleep(10_000);
  }
  if (deploy?.status !== "live") {
    console.log("timed out");
    process.exit(1);
  }
  // Live means started, not connected: the new instance waits for the old one's lock.
  const since = deploy.finishedAt ?? new Date().toISOString();
  while (Date.now() < deadline) {
    const connected = await logs.read({ start: since, end: new Date().toISOString(), query: "Discord connected" });
    if (connected.includes("Discord connected")) {
      console.log("  connected to Discord");
      console.log(`\n${await logs.read({ start: since, end: new Date().toISOString(), level: "warn" })}`);
      return;
    }
    await sleep(10_000);
  }
  console.log("live, but hasn't connected to Discord yet");
  process.exit(1);
}

async function sessions() {
  const client = new Anthropic();
  const prefix = `${BRAIN_NAME}: `;
  const rows: string[] = [];
  for await (const session of client.beta.sessions.list({ limit: 100 })) {
    if (!session.title?.startsWith(prefix) || (session.archived_at && !values.all)) {
      continue;
    }
    const metadata = session.metadata ?? {};
    const instructions = metadata.samebot_instructions;
    const tools = metadata.samebot_tools;
    rows.push(
      [
        session.title.slice(prefix.length).padEnd(28),
        session.id,
        (session.archived_at ? "archived" : session.status).padEnd(10),
        ago(session.updated_at).padEnd(9),
        `agent v${session.agent.version}`,
        `instructions ${instructions === INSTRUCTIONS_VERSION ? "current" : (instructions ?? "never sent")}`,
        `(${metadata.samebot_updates ?? 0} updates)`,
        `tools ${tools === TOOLS_VERSION ? "current" : (tools ?? "original")}`,
      ].join("  "),
    );
    if (rows.length >= 40) {
      break;
    }
  }
  console.log(rows.length > 0 ? rows.join("\n") : "no sessions");
  console.log(`\n"current" means the same as this checkout. A stale session is upgraded on its channel's next message.`);
}

async function transcript(target?: string) {
  if (!target) {
    throw new Error("which session? a channel name like general, a thread title like fix:, or a sesn_ id");
  }
  const client = new Anthropic();
  let sessionId = target.startsWith("sesn_") ? target : undefined;
  if (!sessionId) {
    const wanted = target.replace(/^#/, "").toLowerCase();
    for await (const session of client.beta.sessions.list({ limit: 100 })) {
      if (!session.archived_at && session.title?.startsWith(`${BRAIN_NAME}: `) && session.title.toLowerCase().includes(wanted)) {
        sessionId = session.id;
        console.log(`${session.title} (${session.id})\n`);
        break;
      }
    }
  }
  if (!sessionId) {
    throw new Error(`no live session with "${target}" in its title; try pnpm prod sessions`);
  }
  const width = values.full ? Infinity : 400;
  const lines: string[] = [];
  for await (const event of client.beta.sessions.events.list(sessionId, { order: "desc", limit: 100 })) {
    const line = describe(event as unknown as Record<string, unknown>, width);
    if (line) {
      lines.push(`${String(event.processed_at ?? "").slice(11, 19)} ${line}`);
    }
    if (lines.length >= (limit ?? 40)) {
      break;
    }
  }
  console.log(lines.reverse().join("\n"));
}

function describe(event: Record<string, unknown>, width: number): string | null {
  const raw = (content: unknown) =>
    ((Array.isArray(content) ? content : []) as Array<{ text?: string }>)
      .map((block) => block.text ?? "")
      .join("")
      .trim();
  const text = (content: unknown) => clip(raw(content), width);
  switch (event.type) {
    case "user.message":
      return `→ ${text(event.content)}`;
    case "system.message":
      return `→ [instructions sent, ${raw(event.content).length} chars]`;
    case "agent.message":
      return `← ${text(event.content)}`;
    case "agent.tool_use":
    case "agent.custom_tool_use":
    case "agent.mcp_tool_use":
      return `  ${String(event.name)} ${clip(JSON.stringify(event.input), Math.min(width, 200))}`;
    case "user.custom_tool_result":
      return `  = ${text(event.content)}`;
    case "workflow_run.created":
      return `  workflow run started: ${String(event.name ?? event.workflow_run_id)}`;
    case "workflow_run.status_ended":
      return `  workflow run ended: ${JSON.stringify((event.result as { type?: string } | undefined)?.type)}`;
    case "session.error":
      return `  ERROR ${clip(JSON.stringify(event.error), 300)}`;
    case "session.status_idle": {
      const reason = (event.stop_reason as { type?: string } | undefined)?.type;
      return reason === "end_turn" || reason === "requires_action" ? null : `  (stopped: ${reason})`;
    }
    case "session.status_terminated":
      return "  (session terminated)";
    default:
      return null;
  }
}

async function memory(path?: string) {
  const client = new Anthropic();
  let store;
  for await (const candidate of client.beta.memoryStores.list()) {
    if (candidate.name === BRAIN_NAME) {
      store = candidate;
      break;
    }
  }
  if (!store) {
    throw new Error(`no memory store named ${BRAIN_NAME}`);
  }
  const memories = client.beta.memoryStores.memories;
  const wanted = path?.replace(/^\/?/, "/");
  for await (const entry of memories.list(store.id)) {
    const item = entry as unknown as { id: string; path?: string; updated_at?: string; size_bytes?: number };
    if (!wanted) {
      console.log(`${(item.path ?? item.id).padEnd(40)} ${ago(item.updated_at)}`);
    } else if (item.path === wanted) {
      const full = (await memories.retrieve(item.id, { memory_store_id: store.id })) as unknown as { content?: string };
      console.log(full.content ?? "");
      return;
    }
  }
  if (wanted) {
    throw new Error(`no note at ${wanted}; run pnpm prod memory to list them`);
  }
}

interface Deploy {
  status: string;
  createdAt?: string;
  finishedAt?: string;
  commit?: { id?: string; message?: string };
}

async function deploys(count: number): Promise<Deploy[]> {
  const body = (await render(`/services/${RENDER_SERVICE_ID}/deploys?limit=${count}`)) as Array<{ deploy: Deploy }>;
  return body.map(({ deploy }) => deploy);
}

async function render(path: string): Promise<unknown> {
  if (!renderKey) {
    throw new Error("no Render key: set RENDER_API_KEY or log in with the Render CLI");
  }
  const response = await fetch(`${RENDER_API}${path}`, {
    headers: { authorization: `Bearer ${renderKey}`, accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Render API ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  return response.json();
}

/** The key the Render CLI saved, if you've logged in with it. */
function renderCliKey(): string | undefined {
  try {
    return /^\s+key:\s*(\S+)/m.exec(readFileSync(join(homedir(), ".render", "cli.yaml"), "utf8"))?.[1];
  } catch {
    return undefined;
  }
}

function originMain(): string | undefined {
  try {
    return execFileSync("git", ["ls-remote", "origin", "refs/heads/main"], { encoding: "utf8" }).split(/\s/)[0] || undefined;
  } catch {
    return undefined;
  }
}

function ago(iso?: string | null): string {
  if (!iso) {
    return "?";
  }
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  return minutes < 48 * 60 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
}

function firstLine(text?: string) {
  return clip((text ?? "").split("\n")[0] ?? "", 70);
}

function clip(text: string, width: number) {
  const flat = text.replace(/\s+/g, " ");
  return flat.length > width ? `${flat.slice(0, width)}…` : flat;
}

/** Drops unset options, since ReadLogsInput's fields are optional, not undefined. */
function defined(input: Record<string, string | number | undefined>): ReadLogsInput {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as ReadLogsInput;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
