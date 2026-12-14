import type { Logs } from "./tools.generated";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";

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
