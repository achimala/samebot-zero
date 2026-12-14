import { Client } from "pg";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { DEFAULT_IDS, Fakecord } from "./server";

it("runs normal tools on a wake, can reschedule silently, and keeps the original channel and clock", async () => {
  const server = new Fakecord();
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const launch = (time: string, limit = "15") =>
    startBot(server, { brain: "scripted", env: { FAKECORD_NOW: time, AUTOMATION_MONTHLY_USD: limit } });
  let child = launch("2030-01-06T06:30:00Z");
  const posts = (channel = "general") => server.read(channel, Infinity).filter((m) => m.author.bot);
  const wait = (f: () => boolean | Promise<boolean>) => expect.poll(f, { interval: 80, timeout: 10000 }).toBe(true);
  const ask = async (input: Record<string, unknown>, user = "alice", channel = "general") => {
    server.brain.setScript({ replies: [{ steps: [{ tool: "schedule", input }, { say: "$result" }] }] });
    const n = posts(channel).length;
    server.say(channel, user, "@samebot schedule this");
    await wait(() => posts(channel).length > n);
    return posts(channel).at(-1)!.content;
  };
  const wakes = async (state = "done") =>
    (await db.query("select id from samebot.events where kind='WAKE' and state=$1", [state])).rowCount;
  const idea = { action: "create", proactive: true, task: "check on the demo", at: "2030-01-05T23:00" };
  try {
    await server.gateway.ready;
    const weekly = {
      action: "create",
      proactive: false,
      task: "make the weekly award",
      at: "2030-01-06T10:00",
      repeat: "weekly",
      count: 4,
    };
    expect(await ask(weekly)).toContain('"saved":1');
    expect(await ask({ action: "list" })).toContain("weekly award");
    expect(await ask({ action: "cancel", id: 1 }, "bob")).toContain("No matching");
    expect(await ask({ action: "list" }, "alice", "other")).not.toContain("weekly award");
    expect(await ask({ ...weekly, action: "replace", id: 1, at: "2000-01-01T10:00" })).toContain("future");
    expect(await ask(idea)).toContain('"saved":2');
    expect(await ask({ ...idea, proactive: false, task: "take out the cake" })).toContain('"saved":3');
    expect(await ask(idea)).toContain('"saved":4');
    expect(await ask({ action: "cancel", id: 4 }, "bob")).toContain("Cancelled");
    await stopBot(child);
    const n = posts().length;
    server.brain.setScript({
      replies: [
        { match: "Task: take out the cake", steps: [{ say: "cake time" }] },
        {
          match: "Task: check on the demo",
          steps: [
            { tool: "remember", input: { name: "demo.md", text: "the demo moved" } },
            { tool: "schedule", input: { ...idea, at: "2030-01-06T11:00", task: "follow up later" } },
            { tool: "stay_silent" },
          ],
        },
        { match: "Task: make the weekly award", steps: [{ file: "award.txt" }] },
        { match: "Task: follow up later", steps: [{ say: "how was the demo?" }] },
      ],
    });
    child = launch("2030-01-06T07:01:00Z");
    await wait(async () => (await wakes()) === 1);
    expect(
      posts()
        .slice(n)
        .map((m) => m.content),
    ).toEqual(["cake time"]);
    await stopBot(child);
    child = launch("2030-01-06T18:01:00Z");
    await wait(async () => (await wakes()) === 3);
    expect(
      posts()
        .slice(n + 1)
        .flatMap((m) => m.attachments.map((a) => a.filename)),
    ).toEqual(["award.txt"]);
    expect(
      posts()
        .slice(n + 1)
        .filter((m) => m.content && !m.content.includes("award.txt")),
    ).toHaveLength(0);
    expect(
      (
        await db.query("select body from samebot.notes where channel=$1 and name='demo.md'", [
          DEFAULT_IDS.mainChannelId,
        ])
      ).rows[0]?.body,
    ).toBe("the demo moved");
    const row = (await db.query("select remaining,due from samebot.schedules where id=1")).rows[0];
    expect(row.remaining).toBe(3);
    expect(Number(row.due)).toBe(Date.parse("2030-01-13T18:00Z") / 1000);
    await stopBot(child);
    child = launch("2030-01-06T19:01:00Z");
    await wait(async () => (await wakes()) === 4);
    expect(posts().at(-1)?.content).toBe("how was the demo?");
    await stopBot(child);
    child = launch("2030-01-27T18:01:00Z");
    await wait(async () => (await wakes()) === 5);
    expect((await db.query("select due from samebot.schedules where id=1")).rows[0].due).toBeNull();
    expect(posts().flatMap((m) => m.attachments)).toHaveLength(2);
    expect(JSON.parse(await ask({ action: "usage" })).automation_month_usd).toBeCloseTo(7 * 0.00028, 6);
    expect(await ask({ ...weekly, at: "2030-01-28T09:00" })).toContain('"saved":6');
    await stopBot(child);
    const calls = () => server.trace.events.filter((e) => e.kind === "brain.request").length;
    const before = calls();
    child = launch("2030-01-28T18:00:00Z", "0");
    await wait(async () => (await wakes("failed")) === 1);
    expect(calls()).toBe(before);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 45000);
