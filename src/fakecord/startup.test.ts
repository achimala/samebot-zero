import { Client } from "pg";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";

it("greets only after recovering a lost lease with active main-channel history", async () => {
  const server = new Fakecord({
    brainScript: {
      replies: [
        { instructions: "a hyper-intelligent, lowercase-talking friend", steps: [{ say: "i'm back." }] },
        { steps: [{ say: "ready" }] },
      ],
    },
  });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const launch = () => startBot(server, { brain: "scripted", env: { FAKECORD_NOW:"2030-01-06T18:00:00Z", RENDER_INSTANCE_ID: "worker-" + process.pid } });
  const posts = () => server.read("general").filter((m) => m.author.bot).map((m) => m.content);
  const lease = async () => (await db.query("select owner_id from public.samebot_runtime_locks")).rows[0]?.owner_id;
  const start = async (overlap = false) => {
    const last = server.gateway.identifiedAt;
    child = launch();
    if (overlap) {
      const waiting = () => server.trace.events.some((e) => e.kind === "bot.log" && e.msg === "waiting for Discord lease");
      await expect.poll(waiting, { timeout: 5000 }).toBe(true);
      expect(server.gateway.identifiedAt).toBe(last);
      expect(await lease()).toBe("other");
      await db.query("delete from public.samebot_runtime_locks where owner_id='other'");
    }
    await expect.poll(() => server.gateway.identifiedAt !== last, { timeout: 8000 }).toBe(true);
    const n = server.read("probe").length;
    server.say("probe", "alice", "samebot ready?");
    await expect.poll(() => server.read("probe").length, { timeout: 5000 }).toBe(n + 2);
  };
  const old = server.say("general", "alice", "yesterday");
  old.timestamp = new Date(Date.now() - 25 * 3600000).toISOString();
  let child!: ReturnType<typeof launch>;
  try {
    await start();
    expect((await db.query("select body from samebot.chat where id=$1", [old.id])).rows[0]?.body).toBe("yesterday");
    const owner = await lease();
    await stopBot(child);
    expect(await lease()).toBeUndefined();
    const stale = () =>
      db.query("insert into public.samebot_runtime_locks values('samebot-zero.discord','other',now()-interval '1 second')");
    await stale();
    await start();
    expect(posts()).toEqual([]);
    await stopBot(child);
    server.say("general", "alice", "how long is a piece of string?");
    await db.query("insert into public.samebot_runtime_locks values('samebot-zero.discord','other',now()+interval '1 minute')");
    await start(true);
    expect(posts()).toEqual([]);
    await stopBot(child);
    await stale();
    await start();
    expect(posts()).toEqual(["i'm back."]);
    const greeting = server.trace.events.find((e) => e.kind === "brain.request" && String(e.text).includes("crashing"));
    expect(greeting?.text).toContain("This is not a reply");
    expect(greeting?.items).toBe(2);
    await stopBot(child);
    // On the same instance a restarted worker may immediately reclaim its own unexpired lease.
    await db.query("insert into public.samebot_runtime_locks values('samebot-zero.discord',$1,now()+interval '1 minute')", [
      owner,
    ]);
    await start();
    expect(await lease()).not.toBe(owner);
    expect(posts()).toEqual(["i'm back.", "i'm back."]);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    if (child) await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 45000);
