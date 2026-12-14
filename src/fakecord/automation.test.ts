import { Client } from "pg";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { DEFAULT_IDS, Fakecord } from "./server";

it("keeps a quiet backlog, checks relevance after restart and delivers one saved report per slot", async () => {
  const server = new Fakecord({
    diagram: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const launch = (time: string) =>
    startBot(server, { brain: "scripted", env: { FAKECORD_NOW: time, AUTOMATION_MONTHLY_USD: "2.50" } });
  let child = launch("2030-01-06T06:30:00Z"); // Saturday 22:30 Pacific
  const posts = () => server.read("general", Infinity).filter((m) => m.author.bot);
  const wait = (f: () => boolean | Promise<boolean>) => expect.poll(f, { interval: 80, timeout: 10000 }).toBe(true);
  const ask = async (input: Record<string, unknown>, user = "alice", channel = "general") => {
    server.brain.setScript({
      replies: [
        { instructions: "Reconsider", steps: [{ say: '{"message":null}' }] },
        { steps: [{ tool: "schedule", input }, { say: "$result" }] },
      ],
    });
    const replies = () => server.read(channel, Infinity).filter((m) => m.author.bot);
    const n = replies().length;
    server.say(channel, user, "@samebot schedule this");
    await wait(() => replies().length > n);
    return replies().at(-1)!.content;
  };
  const state = async (id: number) =>
    (await db.query("select status from samebot.jobs where schedule_id=$1 order by scheduled_at desc limit 1", [id]))
      .rows[0]?.status;
  const runs = () => server.trace.events.filter((e) => e.kind === "agent" && e.path === "/v1/agents/sessions");
  const checks = () =>
    server.trace.events.filter((e) => e.kind === "brain.request" && String(e.instructions).startsWith("Reconsider"));
  try {
    await server.gateway.ready;
    const schedule = {
      action: "create",
      kind: "artifact",
      task: "Compare releases, cite sources and make a poster",
      at: "2030-01-06T10:00",
      repeat: "weekly",
      count: 4,
    };
    expect(await ask(schedule)).toContain('"saved":1');
    expect(await ask({ action: "list" })).toContain("poster");
    expect(await ask({ action: "cancel", id: 1 }, "bob")).toContain("No matching");
    expect(await ask({ action: "list" }, "alice", "other")).not.toContain("poster");
    const idea = { action: "create", kind: "idea", task: "How did the demo go?", at: "2030-01-05T23:00" };
    expect(await ask(idea)).toContain('"saved":2');
    expect(await ask({ ...idea, kind: "reminder", task: "take the cake out" })).toContain('"saved":3');
    expect(await ask({ ...schedule, action: "replace", id: 1, at: "2000-01-01T10:00" })).toContain("future");
    expect(await ask({ ...idea, kind: "reminder", task: "old reminder" })).toContain('"saved":4');
    expect(await ask({ ...idea, action: "replace", id: 4, kind: "reminder", task: "new reminder" })).toContain(
      '"saved":5',
    );
    expect(await ask({ action: "cancel", id: 5 })).toContain("Cancelled");
    await stopBot(child);
    child = launch("2030-01-06T07:01:00Z");
    await wait(() => posts().some((m) => m.content === "take the cake out"));
    expect(await state(2)).toBeUndefined();
    expect(checks()).toHaveLength(0);
    expect(runs()).toHaveLength(0);
    await stopBot(child);
    child = launch("2030-01-06T18:01:00Z");
    await wait(async () => (await state(2)) === "skipped" && (await state(1)) === "done");
    expect(checks()).toHaveLength(1);
    expect(posts().filter((m) => m.content === "research finished" && m.attachments.length === 1)).toHaveLength(1);
    expect(posts().some((m) => m.content.includes('"message":null'))).toBe(false);
    const row = (await db.query("select remaining,due from samebot.schedules where id=1")).rows[0];
    expect(row.remaining).toBe(3);
    expect(Number(row.due)).toBe(Date.parse("2030-01-13T18:00Z") / 1000);
    await stopBot(child);
    child = launch("2030-01-27T18:01:00Z");
    await wait(
      async () =>
        Number(
          (await db.query("select count(*) as n from samebot.jobs where schedule_id=1 and status='done'")).rows[0].n,
        ) === 2,
    );
    expect(runs()).toHaveLength(2);
    const spend = JSON.parse(await ask({ action: "usage" }));
    expect(spend.automation_month_usd).toBeCloseTo(0.06028, 5);
    expect(spend.reserved_usd).toBe(0);
    expect(spend.automation_limit_usd).toBe(2.5);
    expect((await db.query("select due from samebot.schedules where id=1")).rows[0].due).toBeNull();
    expect(posts().filter((m) => m.content === "take the cake out")).toHaveLength(1);
    expect(await state(4)).toBeUndefined();
    expect(await state(5)).toBeUndefined();
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 45000);

it("checks only a relevant channel, limits speculative wakes and reserves budget before research", async () => {
  const server = new Fakecord({
    brainScript: { replies: [{ instructions: "Reconsider", steps: [{ say: '{"message":"how did the demo go?"}' }] }] },
  });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const child = startBot(server, {
    brain: "scripted",
    env: { FAKECORD_NOW: "2030-06-01T19:00:00Z", AUTOMATION_MONTHLY_USD: "0.50" },
  });
  const wait = (f: () => Promise<boolean>) => expect.poll(f, { interval: 75, timeout: 9000 }).toBe(true);
  try {
    await server.gateway.ready;
    const ch = DEFAULT_IDS.mainChannelId;
    await db.query(
      "insert into samebot.chat(id,channel,author,body) values('100',$1,'alice','demo yesterday'),('101','other','bob','unrelated details')",
      [ch],
    );
    await db.query(
      `insert into samebot.schedules(channel,creator,kind,task,zone,cadence,due,remaining,anchor_day)
      select $1,'fixture',k,k||' test','America/Los_Angeles','once',1906480800,1,1 from unnest(array['report','idea','idea','reminder']) k`,
      [ch],
    );
    await wait(
      async () =>
        Number(
          (
            await db.query(
              "select count(*) as n from samebot.jobs where status in ('done','skipped','budget_exhausted')",
            )
          ).rows[0].n,
        ) === 4,
    );
    const jobs = (await db.query("select status,receipt,reserved from samebot.jobs order by schedule_id")).rows;
    expect(jobs[0].status).toBe("budget_exhausted");
    expect(jobs.filter((j) => j.status === "skipped")).toHaveLength(1);
    expect(jobs.filter((j) => j.receipt)).toHaveLength(2);
    const checks = server.trace.events.filter((e) => e.kind === "brain.request");
    expect(checks).toHaveLength(1);
    expect(checks[0]!.text).toContain("demo yesterday");
    expect(checks[0]!.text).not.toContain("unrelated details");
    expect(server.trace.events.some((e) => e.kind === "agent")).toBe(false);
    expect(server.read("general", Infinity).filter((m) => m.content === "how did the demo go?")).toHaveLength(1);
    expect(server.read("general", Infinity).filter((m) => m.content === "reminder test")).toHaveLength(1);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 25000);

it("recovers staged output after restart without rerunning research or blindly repeating a send", async () => {
  const server = new Fakecord();
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  let child = startBot(server, { brain: "scripted" });
  try {
    await server.gateway.ready;
    await stopBot(child);
    const ch = DEFAULT_IDS.mainChannelId;
    await db.query(
      "insert into samebot.schedules(channel,creator,kind,task,zone,cadence,anchor_day) values ($1,'eve','artifact','award','UTC','weekly',1)",
      [ch],
    );
    await db.query(
      `insert into samebot.jobs (id,channel,thread,task,status,schedule_id,scheduled_at,publication)
     values ('stage1',$1,$1,'award','ready',1,1,$2),('stage2',$1,$1,'award','sending',1,2,$3)`,
      [
        ch,
        { text: "prepared result", file: { name: "award.txt", data: Buffer.from("saved award").toString("base64") } },
        { text: "uncertain result" },
      ],
    );
    child = startBot(server, { brain: "scripted" });
    await expect
      .poll(async () => (await db.query("select status from samebot.jobs order by id")).rows.map((r) => r.status), {
        timeout: 10000,
      })
      .toEqual(["done", "delivery_unknown"]);
    const messages = server.read("general", Infinity).filter((m) => m.author.bot);
    expect(messages.map((m) => m.content)).toEqual(["prepared result"]);
    expect(messages[0]!.attachments[0]!.filename).toBe("award.txt");
    expect(server.trace.events.some((e) => e.kind === "agent")).toBe(false);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 25000);
