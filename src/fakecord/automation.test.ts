import type { Plan, Schedule } from "./tools.generated";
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
  const ask = async (request: Schedule, user = "alice", channel = "general") => {
    server.brain.setScript({ replies: [{ steps: [{ tool: "schedule", input: { request } }, { say: "checked" }] }] });
    const n = posts(channel).length;
    server.say(channel, user, "@samebot schedule this");
    await wait(() => posts(channel).length > n);
    return server.brain.toolResults.at(-1)!;
  };
  const wakes = async (state = "done") =>
    (await db.query("select id from samebot.events where kind='WAKE' and state=$1", [state])).rowCount;
  const idea: Plan = {
    timezone: null,
    repeat: null,
    count: null,
    proactive: true,
    task: "check on the demo",
    at: "2030-01-05T23:00",
  };
  try {
    await server.gateway.ready;
    const weekly: Plan = {
      timezone: null,
      proactive: false,
      task: "make the weekly award",
      at: "2030-01-06T10:00",
      repeat: "weekly",
      count: 4,
    };
    const create = async (plan: Plan) => {
      const { saved } = JSON.parse(await ask({ action: "create", plan }));
      expect(saved).toBeTypeOf("number");
      return saved as number;
    };
    const award = await create(weekly);
    expect(await ask({ action: "list" })).toContain("weekly award");
    expect(await ask({ action: "cancel", id: award }, "bob")).toContain("No matching");
    expect(await ask({ action: "list" }, "alice", "other")).not.toContain("weekly award");
    expect(await ask({ action: "replace", id: award, plan: { ...weekly, at: "2000-01-01T10:00" } })).toContain("future");
    await create(idea);
    await create({ ...idea, proactive: false, task: "take out the cake" });
    const duplicate = await create(idea);
    expect(await ask({ action: "cancel", id: duplicate }, "bob")).toContain("Cancelled");
    await stopBot(child);
    const n = posts().length;
    server.brain.setScript({
      replies: [
        { match: "Task: take out the cake", steps: [{ say: "cake time" }] },
        {
          match: "Task: check on the demo",
          steps: [
            { tool: "remember", input: { name: "demo.md", text: "the demo moved" } },
            {
              tool: "schedule",
              input: {
                request: { action: "create", plan: { ...idea, at: "2030-01-06T11:00", task: "follow up later" } },
              },
            },
            { tool: "stay_silent", input: {} },
          ],
        },
        { match: "Task: make the weekly award", steps: [{ file: "award.txt" }] },
        { match: "Task: follow up later", steps: [{ say: "how was the demo?" }] },
      ],
    });
    const idle = async () =>
      (await db.query("select due from samebot.schedules where builtin->>'task'='idle'")).rows[0].due;
    child = launch("2030-01-06T08:01:00Z");
    await wait(async () => (await wakes()) === 1);
    // The human reminder fired, but the overdue scrapbook stays armed through the night.
    expect(await idle()).toBe(String(Date.parse("2030-01-06T08:00:00Z") / 1000));
    expect(
      posts()
        .slice(n)
        .map((m) => m.content),
    ).toEqual(["cake time"]);
    await stopBot(child);
    child = launch("2030-01-06T18:01:00Z");
    await wait(async () => (await wakes()) === 3);
    expect(await idle()).toBeNull();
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
    const row = (await db.query("select remaining,due from samebot.schedules where id=$1", [award])).rows[0];
    expect(row.remaining).toBe(3);
    expect(Number(row.due)).toBe(Date.parse("2030-01-13T18:00Z") / 1000);
    await stopBot(child);
    child = launch("2030-01-06T19:01:00Z");
    await wait(async () => (await wakes()) === 4);
    expect(posts().at(-1)?.content).toBe("how was the demo?");
    await stopBot(child);
    child = launch("2030-01-27T18:01:00Z");
    await wait(async () => (await wakes()) === 5);
    expect((await db.query("select due from samebot.schedules where id=$1", [award])).rows[0].due).toBeNull();
    expect(posts().flatMap((m) => m.attachments)).toHaveLength(2);
    expect(JSON.parse(await ask({ action: "usage" })).automation_month_usd).toBeCloseTo(7 * 0.00028, 6);
    await create({ ...weekly, at: "2030-01-28T09:00" });
    await stopBot(child);
    const calls = () => server.trace.events.filter((e) => e.kind === "brain.request").length;
    const before = calls();
    await db.query("insert into samebot.events(id,channel,kind,data) values('daily',$1,'SCHEDULE',$2)", [
      DEFAULT_IDS.mainChannelId, { task: "daily" },
    ]);
    child = launch("2030-01-28T18:00:00Z", "0");
    await wait(async () => (await wakes("failed")) === 1);
    await wait(async () => (await db.query("select state from samebot.events where id='daily'")).rows[0].state === "failed");
    expect(calls()).toBe(before);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 45000);

it("isolates a corrupt schedule and opens a standalone thread on a wake", async () => {
  const server = new Fakecord({ brainScript: { replies: [{ steps: [
    { tool: "start_fix", input: { task: "fix the spinner", issue: null } },
    { tool: "stay_silent", input: {} },
  ] }] } });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const child = startBot(server, { brain: "scripted", env: { FAKECORD_NOW: "2030-01-06T18:00:00Z" } });
  try {
    await server.gateway.ready;
    for (const state of ["queud", "running", "review"]) {
      await expect(db.query("insert into samebot.jobs(id,channel,thread,task,status) values('bad','c','c','task',$1)", [state]))
        .rejects.toMatchObject({ code: "23514" });
    }
    await db.query(
      "insert into samebot.schedules(channel,creator,task,zone,cadence,due,remaining,anchor_day) values " +
      "($1,$2,'old','Not/AZone','once',1,1,1),($1,$2,'fix','UTC','once',2,1,1)",
      [DEFAULT_IDS.mainChannelId, server.discord.user("anshu").id],
    );
    await expect.poll(async () => (await db.query("select thread<>channel as standalone,scheduled from samebot.jobs")).rows,
      { timeout: 10000 }).toEqual([{ standalone: true, scheduled: true }]);
    expect(server.trace.events.some((e) => e.msg === "schedule failed")).toBe(true);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 20000);
