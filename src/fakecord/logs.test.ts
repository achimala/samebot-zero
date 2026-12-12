import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";

it("explains a missing key without contacting Render", async () => {
  const server = new Fakecord({
    brainScript: {
      replies: [{ steps: [{ tool: "read_logs", input: {} }, { say: "$result" }] }],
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

it("restricts diagnostics to the owner, filters the worker logs and reads recent deploys", async () => {
  const server = new Fakecord({
    renderLogs: [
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
  const ask = async (actor: string, input: Record<string, unknown>) => {
    server.brain.setScript({
      replies: [{ steps: [{ tool: "read_logs", input }, { say: "$result" }] }],
    });
    const replies = () => server.read("general").filter((m) => m.author.bot && m.content);
    const count = replies().length;
    server.say("general", actor, "samebot check the logs");
    await expect.poll(() => replies().length).toBe(count + 1);
    return replies().at(-1)!.content;
  };
  try {
    await server.gateway.ready;
    await ask("eve", { kind: "logs", actor: server.discord.user("anshu").id });
    expect(await ask("anshu", { start: "last week" })).toContain("start and end must be ISO 8601 times");
    expect(calls()).toHaveLength(0);
    const warnings = await ask("anshu", { kind: "logs", level: "warn", minutes: 30, limit: 999 });
    expect(warnings).toMatch(/2 log lines.*ERROR job failed — Missing Access.*WARN poll failed/);
    expect(warnings).not.toMatch(/Connected to Discord|private contents|fixture/);
    expect(calls()[0]?.query).toMatchObject({
      limit: "100",
      direction: "backward",
      resource: "srv-d4gk1v95pdvs738l9160",
    });
    expect(await ask("anshu", { query: "poll" })).toMatch(/1 log lines.*poll failed/);
    expect(await ask("anshu", { kind: "events" })).toContain("deploy_ended");
    expect(calls().at(-1)?.path).toBe("/services/srv-d4gk1v95pdvs738l9160/events");
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 25000);
