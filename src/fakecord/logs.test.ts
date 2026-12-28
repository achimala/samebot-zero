import { inflateRawSync } from "node:zlib";
import type { Logs } from "./tools.generated";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { DEFAULT_IDS, Fakecord } from "./server";

const defaults: Logs = { kind: "logs", level: "all", minutes: null, start: null, end: null, query: null, limit: null };
it("explains a missing key without contacting Render", async () => {
  const server = new Fakecord({
    brainScript: {
      replies: [{ steps: [{ tool: "read_logs", input: defaults }, { say: "$result" }] }],
    },
  });
  await server.start();
  await server.startDb();
  const child = startBot(server, { brain: "scripted", env: { RENDER_API_KEY: "" } });
  try {
    await server.gateway.ready;
    server.say("general", "anshu", "samebot check the logs");
    await expect
      .poll(() => server.read("general").some((m) => m.author.bot && m.content.includes("RENDER_API_KEY isn't set")))
      .toBe(true);
    expect(server.trace.events.some((event) => event.kind === "render")).toBe(false);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 20000);

it("shares filtered diagnostics with members, filters the worker logs and reads recent deploys", async () => {
  const server = new Fakecord({
    renderLogs: [
      { minutesAgo: 8, level: 30, msg: "account setup failed", reason: "ClaudeDenied" },
      { minutesAgo: 8, level: 30, msg: "account setup failed", reason: "private contents" },
      { minutesAgo: 9, level: 30, msg: "Connected to Discord" },
      { minutesAgo: 5, level: 50, msg: "job failed", err: "Missing Access" },
      { minutesAgo: 2, level: 40, msg: "private contents" },
      { minutesAgo: 1, level: 40, msg: "poll failed", err: "request to https://example.org?token=fixture" },
    ],
  });
  await server.start();
  await server.startDb();
  const child = startBot(server, { brain: "scripted" });
  const calls = () => server.trace.events.filter((e) => e.kind === "render");
  const ask = async (actor: string, input: Partial<Logs>) => {
    server.brain.setScript({
      replies: [{ steps: [{ tool: "read_logs", input: { ...defaults, ...input } }, { say: "$result" }] }],
    });
    const replies = () => server.read("general").filter((m) => m.author.bot && m.content);
    const count = replies().length;
    server.say("general", actor, "samebot check the logs");
    await expect.poll(() => replies().length).toBe(count + 1);
    return replies().at(-1)!.content;
  };
  try {
    await server.gateway.ready;
    expect(await ask("anshu", { start: "last week" })).toContain("start and end must be ISO 8601 times");
    expect(calls()).toHaveLength(0);
    const warnings = await ask("eve", { kind: "logs", level: "warn", minutes: 30, limit: 999 });
    expect(warnings).toMatch(/2 log lines[^\n]*\n[^\n]*ERROR job failed — Missing Access\n[^\n]*WARN poll failed/);
    expect(warnings).not.toMatch(/Connected to Discord|private contents|fixture/);
    expect(calls()[0]?.query).toMatchObject({
      limit: "100",
      direction: "backward",
      resource: "srv-d4gk1v95pdvs738l9160",
    });
    expect(await ask("anshu", { query: "poll" })).toMatch(/1 log lines[^\n]*\n[^\n]*poll failed/);
    expect(calls().at(-1)?.query).not.toHaveProperty("text");
    const account = await ask("eve", { kind: "accounts", query: "account setup" });
    expect(account).toContain("denied access");
    expect(account).not.toContain("private contents");
    expect(calls().at(-1)?.query).toMatchObject({ resource: "srv-dceaht59el5s73a2crb0" });
    expect(await ask("eve", { kind: "events" })).toContain("deploy_ended");
    expect(calls().at(-1)?.path).toBe("/services/srv-d4gk1v95pdvs738l9160/events");
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 25000);

function unzipText(bytes: Buffer): Map<string, string> {
  const files = new Map<string, string>();
  let offset = 0;
  while (offset + 30 <= bytes.length && bytes.readUInt32LE(offset) === 0x04034b50) {
    const compLen = bytes.readUInt32LE(offset + 18);
    const nameLen = bytes.readUInt16LE(offset + 26);
    const extraLen = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    files.set(name, inflateRawSync(bytes.subarray(dataStart, dataStart + compLen)).toString("utf8"));
    offset = dataStart + compLen;
  }
  return files;
}

it("delivers a /debug zip with redacted logs, budget status, and full context even when chat fails", async () => {
  const server = new Fakecord({
    renderLogs: [
      { minutesAgo: 3, level: 50, msg: "event failed", err: "monthly model limit reached" },
      { minutesAgo: 2, level: 40, msg: "private contents" },
      { minutesAgo: 1, level: 40, msg: "poll failed", err: "https://example.org?token=secret" },
    ],
  });
  await server.start();
  await server.startDb();
  // Enough custom emojis (>2000 chars) to overflow the old 1900-char /debug tail slice.
  for (let i = 0; i < 120; i++) {
    server.discord.emojis.push({ id: String(1430000000000000000n + BigInt(i)), name: `long_custom_emoji_${i}`, animated: false });
  }
  const child = startBot(server, { brain: "scripted", env: { MONTHLY_USD: "0" } });
  const channelId = DEFAULT_IDS.mainChannelId;
  try {
    await server.gateway.ready;
    // Chat fails with ⚠️ because MONTHLY_USD=0.
    server.say("general", "alice", "@samebot why are you broken?");
    await expect
      .poll(() => server.trace.events.some((e) => e.kind === "reaction.add" && e.emoji === "⚠️"))
      .toBe(true);

    server.slash("general", "alice", "debug");
    const findDebug = () =>
      server.read("general").find((m) => m.author.bot && m.attachments?.some((a) => a.filename === "samebot-debug.zip"));
    await expect.poll(() => !!findDebug()).toBe(true);

    const msg = findDebug()!;
    expect(msg.content).toContain("samebot-debug.zip");
    expect(msg.content).toContain("$0.00 / $0.00 ($0.00 remaining");
    expect(msg.content).toContain("Failed events (24h): 1");

    const attachment = msg.attachments!.find((a) => a.filename === "samebot-debug.zip")!;
    const bytes = server.discord.files.get(`${channelId}/${attachment.id}/${attachment.filename}`)!.data;
    const files = unzipText(bytes);

    expect([...files.keys()]).toEqual([
      "README.txt",
      "status.json",
      "logs-live.txt",
      "logs-worker.txt",
      "logs-accounts.txt",
      "events-render.txt",
      "context.txt",
      "emojis.txt",
    ]);

    const status = JSON.parse(files.get("status.json")!) as {
      budget: { exhausted: boolean; remaining_usd: number };
      db: { failed_events_24h: number };
    };
    expect(status.budget.exhausted).toBe(true);
    expect(status.budget.remaining_usd).toBe(0);
    expect(status.db.failed_events_24h).toBe(1);

    expect(files.get("logs-live.txt")).toContain("ERROR event failed — monthly model limit reached");
    expect(files.get("logs-worker.txt")).toContain("ERROR event failed — monthly model limit reached");
    expect(files.get("logs-worker.txt")).not.toMatch(/private contents|secret/);
    expect(files.get("events-render.txt")).toContain("deploy_ended");
    expect(files.get("context.txt")).toContain("@samebot why are you broken?");
    expect(files.get("emojis.txt")).toContain("long_custom_emoji_119");
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 25000);
