/** Read-only access to the Render worker and Postgres. See AGENTS.md. */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { databaseClient, usageQuery } from "./database";
import pino from "pino";
import { RENDER_SERVICE_ID, type ReadLogsInput, RenderLogs } from "./render-logs";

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
  },
});
const RENDER_API = "https://api.render.com/v1";
/** Settings worth knowing about. Only whether they're set is shown, never values. */
const SETTINGS = [
  "OPENAI_API_KEY",
  "CHAT_MODEL",
  "BACKGROUND_MODEL",
  "READER_MODEL",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "SUPABASE_DB_CONNECTION_URI",
  "DISCORD_TOKEN",
  "HISTORY_CHANNELS",
  "GITHUB_TOKEN",
  "RENDER_API_KEY",
  "SELF_FIX_BUDGET_CENTS",
];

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
  case "history":
  case "session":
  case "memory":
  case "usage":
  case "jobs":
    await inspect(command, arg);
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
    const connected = await logs.read({ start: since, end: new Date().toISOString(), query: "Connected to Discord" });
    if (connected.includes("Connected to Discord")) {
      console.log("  connected to Discord");
      console.log(`\n${await logs.read({ start: since, end: new Date().toISOString(), level: "warn" })}`);
      return;
    }
    await sleep(10_000);
  }
  console.log("live, but hasn't connected to Discord yet");
  process.exit(1);
}

async function inspect(kind: string, channel?: string) {
  if (kind === "session" && !channel) throw new Error("Pass a channel ID");
  const queries: Record<string, string> = {
    sessions: "select channel,count(*),max(created) as last from samebot.chat group by channel order by last desc",
    session: "select created,author,body from samebot.chat where channel=$1 order by seq desc",
    history: `select channel,started,last_page,completed,scanned,excluded,newest_id,before_id
      from samebot.history_sync where $1::text is null or channel=$1 order by last_page desc`,
    memory:
      "select channel,name,body,source from samebot.notes where $1::text is null or channel=$1 order by updated desc",
    usage:
      "select channel,model,count(*),sum(usd) as estimated_usd, sum((tokens->>'input_tokens')::bigint) as input,sum((tokens->'input_tokens_details'->>'cached_tokens')::bigint) as cached from samebot.usage where created>=date_trunc('month',now()) group by channel,model order by estimated_usd desc",
    jobs: "select channel,thread,status,pr,to_jsonb(j)->>'background_model' as background_model,updated from samebot.jobs j order by updated desc",
  };
  const client = databaseClient();
  await client.connect();
  try {
    await client.query("begin read only");
    const { rows } = await client.query("select to_regclass('samebot.chat') as chat, to_regclass('samebot.history_sync') as archive");
    if (!rows[0].chat) {
      console.log("The Rust worker has not initialized its tables yet.");
      return;
    }
    if (rows[0].archive) {
      queries.usage = usageQuery("month");
      queries.sessions = "select channel,count(*),max(created) as last from samebot.chat where origin='live' group by channel order by last desc";
      queries.session = "select created,author,body from samebot.chat where channel=$1 and origin='live' order by seq desc";
    } else if (kind === "history") {
      console.log("The worker has not installed history synchronization yet.");
      return;
    }
    const sql = queries[kind]!;
    const args: (string | number | null)[] = sql.includes("$1") ? [channel ?? null] : [];
    args.push(limit ?? 40);
    const result = await client.query(sql + " limit $" + args.length, args);
    console.table(result.rows);
  } finally {
    await client.end();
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
    return (
      execFileSync("git", ["ls-remote", "origin", "refs/heads/main"], { encoding: "utf8" }).split(/\s/)[0] || undefined
    );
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
