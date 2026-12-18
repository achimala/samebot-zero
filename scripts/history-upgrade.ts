/** Rehearse an existing installation through upgrade, backfill and disabling sync. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { startBot, stopBot } from "../src/fakecord/bot";
import { Fakecord } from "../src/fakecord/server";
import { captureSeed, installSeed } from "./history-seed";

const baseline = process.argv[2];
const target = process.env.CARGO_TARGET_DIR ?? join(process.cwd(), "target");
if (!baseline || ![baseline, target].every((directory) => existsSync(join(directory, "debug", "samebot")))) {
  throw Error("Build both revisions and pass the old Cargo target directory. See docs/history-rollout.md.");
}
process.env.FAKECORD_POSTGRES = "docker";
const server = new Fakecord({ latency: { "messages.list": 120 } });
await server.start();
await server.startDb();
const db = new Client({ connectionString: server.db!.url });
await db.connect();
const first = server.say("general", "alice", "old orchard");
const reply = server.say("general", "bob", "taking the bus", [], first.id);
const stale = server.say("general", "bob", "old address");
const keep = server.say("general", "cathy", "the harbour");
const mention = server.say("general", "alice", "thanks @bob");
const corrected = server.say("general", "bob", "turn left");
const preview = server.say("general", "alice", "okay", [], corrected.id);
const channel = first.channel_id;

async function until(f: () => Promise<boolean>) {
  const deadline = Date.now() + 20000;
  while (!(await f())) {
    if (Date.now() > deadline) throw Error("upgrade timeout");
    await delay(55);
  }
}

const inspect = async (id: string) => (await db.query("select * from samebot.chat where id=$1", [id])).rows[0];
process.env.CARGO_TARGET_DIR = baseline;
let child = startBot(server, { brain: "scripted" });
process.env.CARGO_TARGET_DIR = target;
try {
  await Promise.race([
    server.gateway.ready,
    new Promise((_, reject) => child.once("exit", () => reject(Error("Baseline worker exited")))),
  ]);
  await until(async () => !!(await inspect(preview.id)));
  const cli = (cmd: string) =>
    execFileSync(process.execPath, ["--import", "tsx", "scripts/prod.ts", cmd], {
      env: { PATH: process.env.PATH, SUPABASE_DB_CONNECTION_URI: server.db!.url },
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  assert.ok(!cli("history").includes(channel));
  assert.ok(cli("sessions").includes(channel));
  cli("usage");
  const old = await inspect(reply.id);
  assert.equal(old.reply_id, undefined);
  assert.ok(old.reply.includes("old orchard"));
  const saved = await inspect(keep.id);
  const originalMention = await inspect(mention.id);
  const originalText = await inspect(corrected.id);
  const originalPreview = await inspect(preview.id);
  assert.notEqual(originalMention.body, mention.content);
  assert.ok(originalPreview.reply.includes(corrected.content));
  assert.equal(saved.author_id, undefined);
  await db.query("insert into samebot.notes(channel,name,body,source) values($1,'test','pottery',$2)", [
    channel,
    keep.id,
  ]);
  await db.query(
    "insert into samebot.jobs(id,channel,thread,task,status) values('legacy',$1,$1,'closed example','done')",
    [channel],
  );
  await stopBot(child);

  corrected.content = "turn right";
  corrected.edited_timestamp = new Date().toISOString();
  server.discord.updateMessage(corrected);
  for (let i = 0; i < 166; i++) server.say("general", "bob", "new item " + i);
  server.discord.deleteMessage(channel, stale.id);
  let last = server.gateway.identifiedAt;
  child = startBot(server, { brain: "scripted" });
  await until(async () => last !== server.gateway.identifiedAt);
  const upgraded = await inspect(reply.id);
  assert.equal(upgraded.reply_id, first.id);
  assert.equal(upgraded.author_id, null);
  assert.equal(upgraded.seq, old.seq);
  assert.equal((await inspect(keep.id)).body, saved.body);
  server.discord.deleteMessage(channel, first.id);
  await until(async () => (await inspect(reply.id)).reply === "");
  console.log("Upgrade preserved legacy rows and restored reply IDs. Deletion cleared the quoted text.");
  await stopBot(child);

  const launchArchive = () => startBot(server, { brain: "scripted", env: { HISTORY_CHANNELS: channel } });
  // Hold the real transaction after the first checkpoint write, before
  // commit. Neither its data nor its cursor may survive a worker stop.
  await db.query(`select pg_advisory_lock(41289);
    create function hold_first_page() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock(41289); return new; end $$;
    create trigger first_page after insert on samebot.history_sync
    for each row execute function hold_first_page()`);
  child = launchArchive();
  await until(async () =>
    !!(await db.query("select 1 from pg_locks where locktype='advisory' and objid=41289 and not granted")).rowCount,
  );
  await stopBot(child);
  await db.query("select pg_advisory_unlock(41289)");
  await db.query("drop trigger first_page on samebot.history_sync");
  assert.equal((await db.query("select 1 from samebot.chat where origin='history'")).rowCount, 0);
  assert.equal((await db.query("select 1 from samebot.history_sync")).rowCount, 0);
  console.log("Stopping before the first page commit rolled back both rows and checkpoint.");
  last = server.gateway.identifiedAt;
  child = launchArchive();
  await until(async () => last !== server.gateway.identifiedAt);
  await until(
    async () => !!(await db.query("select 1 from samebot.history_sync where completed is not null")).rowCount,
  );
  const progress = cli("history");
  assert.ok(progress.includes(channel) && !progress.includes("orchard"));
  assert.ok(cli("sessions").includes(channel));
  console.log("Read-only inspection works before and after upgrade.");
  const refreshed = await inspect(keep.id);
  assert.equal(refreshed.seq, saved.seq);
  assert.equal(refreshed.author_id, keep.author.id);
  assert.equal((await inspect(stale.id)).origin, "deleted");
  assert.equal((await inspect(reply.id)).reply, "");
  assert.equal((await inspect(first.id)).origin, "deleted");
  const expected = server.discord.channelMessages(channel).map((message) => message.id).sort();
  const actual = (await db.query("select id from samebot.chat where channel=$1 and origin<>'deleted'", [channel])).rows;
  assert.deepEqual(actual.map((row) => row.id).sort(), expected);
  assert.equal((await db.query("select count(*) as n from samebot.usage")).rows[0].n, "0");
  console.log("Backfill preserved ordering, found a missed deletion and restored author IDs without model calls.");
  const seed = await captureSeed(db, channel);
  const checkpoint = (await db.query("select completed::text,scanned from samebot.history_sync")).rows;
  const retained = (await db.query("select id from samebot.chat where origin='history' order by id")).rows;
  assert.ok(retained.length > 0);
  await stopBot(child);

  last = server.gateway.identifiedAt;
  child = startBot(server, { brain: "scripted", env: { CHAT_MODEL: "terra" } });
  await until(async () => last !== server.gateway.identifiedAt);
  await delay(1000);
  assert.deepEqual((await db.query("select completed::text,scanned from samebot.history_sync")).rows, checkpoint);
  assert.deepEqual((await db.query("select id from samebot.chat where origin='history' order by id")).rows, retained);
  assert.equal((await db.query("select body from samebot.notes where name='test'")).rows[0].body, "pottery");
  assert.equal((await db.query("select status from samebot.jobs where id='legacy'")).rows[0].status, "done");
  assert.equal((await db.query("select count(*) as n from samebot.usage")).rows[0].n, "0");
  server.brain.setScript({ replies: [{ steps: [{ say: "ordinary reply" }] }] });
  server.say("general", "alice", "@samebot are you still here?");
  await until(async () => server.read("general").some((m) => m.author.bot && m.content === "ordinary reply"));
  const costs = cli("usage");
  assert.ok(costs.includes("chat") && costs.includes("gpt-6.1-terra"));
  console.log("Disabling sync preserved the checkpoint, imports, note and job. Ordinary chat still replied.");

  // Simulate installing that older capture in a database with newer live
  // traffic. Preserve the old worker's later changes and erased messages.
  keep.content = "a later correction";
  keep.edited_timestamp = new Date().toISOString();
  server.discord.updateMessage(keep);
  server.discord.deleteMessage(channel, reply.id);
  await until(async () => (await inspect(keep.id)).body === keep.content && (await inspect(reply.id)).origin === "deleted");
  await stopBot(child);
  await db.query("delete from samebot.history_sync");
  await db.query("delete from samebot.chat where origin='history'");
  // Put back these rows exactly as the old worker left them before the walk.
  for (const row of [originalMention, originalText, originalPreview]) {
    await db.query("update samebot.chat set author_id=null,edited=null,original=null,body=$2,reply=$3 where id=$1",
      [row.id, row.body, row.reply]);
  }
  // Legacy rows may have only the local receipt time and an old display name.
  await db.query("update samebot.chat set created=created+interval '3 seconds',author='old name' where id=$1", [mention.id]);
  const current = await inspect(keep.id);
  await installSeed(db, seed);
  await assert.rejects(installSeed(db, seed));
  assert.deepEqual(await inspect(keep.id), current);
  const attributed = await inspect(mention.id);
  assert.equal(attributed.body, originalMention.body);
  assert.equal(attributed.original, mention.content);
  assert.equal(attributed.seq, originalMention.seq);
  assert.equal(attributed.created.getTime(), Date.parse(mention.timestamp));
  assert.equal(attributed.author, originalMention.author);
  assert.equal((await inspect(corrected.id)).body, corrected.content);
  assert.equal((await inspect(preview.id)).reply, "");
  assert.equal((await inspect(reply.id)).origin, "deleted");
  for (let i = 0; i < 145; i++) server.say("general", "alice", "after capture " + i);
  let pages = 0;
  const handle = server.rest.handle.bind(server.rest);
  server.rest.handle = async (req, match) => {
    if (req.path.endsWith("/messages") && req.query.get("limit") === "100") pages++;
    return handle(req, match);
  };
  child = launchArchive();
  await until(async () => !!(await db.query("select 1 from samebot.history_sync where completed is not null")).rowCount);
  const restored = (await db.query("select id from samebot.chat where origin<>'deleted' order by id")).rows;
  assert.deepEqual(restored.map((m) => m.id), server.discord.channelMessages(channel).map((m) => m.id).sort());
  assert.equal(pages, 2, "Activation re-read the seeded prefix");
  const newer = server.discord.channelMessages(channel).filter((m) => BigInt(m.id) > BigInt(seed.newest_id));
  const stats = (await db.query("select scanned::int, newest_id from samebot.history_sync")).rows[0];
  assert.equal(stats.scanned, seed.scanned + newer.length);
  assert.equal(stats.newest_id, newer.map((m) => m.id).sort().at(-1));
  console.log("Seed preserved newer edits and deletions and caught up 145 missed messages in two pages.");
  await stopBot(child);
  server.discord.deleteMessage(channel, keep.id);
  child = launchArchive();
  await until(async () => (await inspect(keep.id)).origin === "deleted" &&
    !!(await db.query("select 1 from samebot.history_sync where completed is not null")).rowCount);
  assert.equal((await inspect(keep.id)).body, "");
  console.log("The next startup reconciled a deletion below the seed boundary.");
} finally {
  await stopBot(child);
  await db.end();
  await server.stop();
}
