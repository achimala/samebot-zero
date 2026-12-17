import { Client } from "pg";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";

it("replaces edited text, forgets deleted quotes and cannot restore them from stale REST after restart", async () => {
  const server = new Fakecord();
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const outside = server.say("general", "alice", "a much older quote");
  for (let i = 0; i < 50; i++) server.say("general", "alice", "intervening post " + i);
  const recent = server.say("general", "bob", "a reply to the old post", [], outside.id);
  const first = server.say("general", "alice", "orchard before");
  const reply = server.say("general", "bob", "good idea", [], first.id);
  const gone = server.say("general", "alice", "old address");
  const launch = () => startBot(server, { brain: "scripted" });
  let child = launch();
  const read = async (id: string) => (await db.query("select body,reply from samebot.chat where id=$1", [id])).rows[0];
  try {
    await server.gateway.ready;
    await expect.poll(() => read(reply.id)).toMatchObject({ reply: expect.stringContaining("orchard before") });
    expect(await read(outside.id)).toBeUndefined();
    expect((await read(recent.id)).reply).toContain(outside.content);
    // The referenced post itself is outside the normal 50-message backfill.
    outside.content = "changed outside the window";
    outside.edited_timestamp = new Date().toISOString();
    server.discord.updateMessage(outside);
    first.content = "orchard after";
    first.edited_timestamp = new Date().toISOString();
    // Partial update from the gateway. The authoritative message lives on REST.
    server.discord.emit("dispatch", "MESSAGE_UPDATE", { id: first.id, channel_id: first.channel_id });
    await expect.poll(() => read(first.id), { timeout: 5000 }).toMatchObject({ body: "orchard after" });
    expect((await read(recent.id)).reply).not.toContain("a much older quote");
    expect(await read(outside.id)).toBeUndefined();
    expect((await read(reply.id)).reply).not.toContain("orchard before");
    // Leave the stale reply and address in REST to exercise resurrection on startup.
    server.discord.emit("dispatch", "MESSAGE_DELETE_BULK", { ids: [gone.id, reply.id], channel_id: first.channel_id });
    await expect.poll(() => read(gone.id)).toMatchObject({ body: "" });
    await stopBot(child);
    first.content = "orchard before";
    first.edited_timestamp = null;
    const last = server.gateway.identifiedAt;
    child = launch();
    await expect.poll(() => server.gateway.identifiedAt, { timeout: 8000 }).not.toBe(last);
    const probe = server.say("general", "alice", "samebot what is left?");
    await expect.poll(async () => !!(await read(probe.id))).toBe(true);
    expect((await read(first.id)).body).toBe("orchard after");
    expect((await read(reply.id)).body).toBe("");
    expect((await read(gone.id)).body).toBe("");
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 30000);

it("resumes a channel scan across a filtered page and reconciles missed edits and deletes without waking chat", async () => {
  const server = new Fakecord({ latency: { "messages.list": 120 } });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const empty = server.discord.addChannel("empty");
  const channel = server.discord.addChannel("history", undefined, {
    type: 11,
    parent_id: server.discord.findChannel("general")!.id,
  });
  const alice = server.discord.user("alice");
  const pages = Array.from({ length: 245 }, (_, i) => {
    const message = server.discord.createMessage(channel.id, alice, { content: "entry " + i });
    if (i >= 45 && i < 145) message.type = 6;
    return message;
  });
  const launch = () => startBot(server, { brain: "scripted", env: { HISTORY_CHANNELS: empty.id + "," + channel.id } });
  const cursor = async (id = channel.id) =>
    (
      await db.query(
        "select scanned::int,excluded::int,completed is not null as done from samebot.history_sync where channel=$1",
        [id],
      )
    ).rows[0];
  const read = async () =>
    (await db.query("select id,body from samebot.chat where channel=$1 and origin='history' order by id", [channel.id]))
      .rows;
  let child = launch();
  try {
    await server.gateway.ready;
    await expect.poll(cursor, { timeout: 8000, interval: 30 }).toMatchObject({ scanned: 100, done: false });
    expect(await cursor(empty.id)).toEqual({ scanned: 0, excluded: 0, done: true });
    await stopBot(child);
    const checkpoint = await cursor();
    expect(checkpoint.done).toBe(false);
    // A gateway outage can also hide changes *inside* the committed pages.
    pages[197]!.content = "changed after checkpoint";
    pages[197]!.edited_timestamp = new Date().toISOString();
    const [boundary] = pages.splice(pages.length - checkpoint.scanned, 1);
    server.discord.deleteMessage(channel.id, boundary!.id);
    // This is a non-home channel. Startup's recent-message read cannot fill
    // either this gap at the head or the unfinished tail of the archive.
    for (let n = 0; n < 245; n++) {
      pages.push(server.discord.createMessage(channel.id, alice, { content: "while down " + n }));
    }
    const list = server.rest.handle.bind(server.rest);
    let denied = true;
    let attempts = 0;
    const retries: unknown[] = [];
    server.rest.handle = async (request, match) => {
      if (request.path.endsWith(channel.id + "/messages")) {
        if (denied) return { status: 403, body: { code: 50001 } };
        if (++attempts <= 3) {
          retries.push(await cursor());
          if (attempts === 1) return { status: 200, body: [{ ...pages.at(-1), channel_id: channel.parent_id }] };
          if (attempts === 2) return { status: 429, body: { retry_after: 0.05 } };
        }
      }
      return list(request, match);
    };
    child = launch();
    await expect
      .poll(() => server.trace.events.some((e) => e.msg === "history scan failed"), { timeout: 5000 })
      .toBe(true);
    expect(await cursor()).toEqual(checkpoint);
    denied = false;
    await expect.poll(cursor, { timeout: 8000 }).toMatchObject({ done: true });
    expect(retries).toEqual([checkpoint, checkpoint, checkpoint]);
    const resumed = await read();
    expect(resumed).toEqual(pages.filter((m) => m.type === 0).map(({ id, content }) => ({ id, body: content })));
    expect(await cursor()).toMatchObject({ scanned: pages.length, excluded: 100 });
    await stopBot(child);
    pages[0]!.content = "revised while down";
    pages[0]!.edited_timestamp = new Date().toISOString();
    server.discord.deleteMessage(channel.id, pages[2]!.id);
    child = launch();
    await expect.poll(cursor, { timeout: 8000 }).toMatchObject({ scanned: pages.length - 1, done: true });
    const rows = await read();
    expect(rows[0]?.body).toBe("revised while down");
    expect(rows.some((m) => m.id === pages[2]!.id)).toBe(false);
    // The process survives, but Discord invalidates its resumable session.
    // REST is the only way it can observe this missed event.
    const connected = server.gateway.identifiedAt;
    server.gateway.disconnect();
    const missed = server.discord.createMessage(channel.id, alice, { content: "lost between sessions" });
    await expect.poll(() => server.gateway.identifiedAt, { timeout: 15000 }).not.toBe(connected);
    await expect.poll(async () => (await read()).some((m) => m.id === missed.id), { timeout: 5000 }).toBe(true);
    expect(server.trace.events.some((e) => e.kind === "brain.request")).toBe(false);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 45000);
