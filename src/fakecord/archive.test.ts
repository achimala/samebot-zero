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
  const first = server.say("general", "alice", "orchard before");
  const reply = server.say("general", "bob", "good idea", [], first.id);
  const gone = server.say("general", "alice", "old address");
  const launch = () => startBot(server, { brain: "scripted" });
  let child = launch();
  const read = async (id: string) =>
    (await db.query("select body,reply from samebot.chat where id=$1", [id])).rows[0];
  try {
    await server.gateway.ready;
    await expect.poll(() => read(reply.id)).toMatchObject({ reply: expect.stringContaining("orchard before") });
    first.content = "orchard after";
    first.edited_timestamp = new Date().toISOString();
    // Partial update from the gateway. The authoritative message lives on REST.
    server.discord.emit("dispatch", "MESSAGE_UPDATE", { id: first.id, channel_id: first.channel_id });
    await expect.poll(() => read(first.id), { timeout: 5000 }).toMatchObject({ body: "orchard after" });
    expect((await read(reply.id)).reply).not.toContain("orchard before");
    // Leave the stale reply and address in REST to exercise resurrection on startup.
    server.discord.emit("dispatch", "MESSAGE_DELETE_BULK", { ids: [gone.id, reply.id], channel_id: first.channel_id });
    await expect.poll(() => read(gone.id)).toMatchObject({ body: "" });
    await stopBot(child);
    first.content = "orchard before";
    first.edited_timestamp = null;
    const last = server.gateway.identifiedAt;
    child = launch();
    await expect.poll(() => server.gateway.identifiedAt).not.toBe(last);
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
