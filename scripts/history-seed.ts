/** A portable copy of one verified Discord walk. No live event or worker state. */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import type { Client } from "pg";

interface Seed {
  channel: string;
  newest_id: string;
  started: string;
  completed: string;
  scanned: number;
  excluded: number;
  rows: {
    id: string;
    author_id: string;
    author: string;
    body: string;
    created: string;
    edited: string | null;
    reply_id: string | null;
  }[];
}

const keyFile = (file: string) => join(".fakecord", basename(file) + ".key");

export async function captureSeed(db: Client, channel: string): Promise<Seed> {
  const info = (await db.query<Omit<Seed, "rows">>(`
    select channel,newest_id,started::text,completed::text,scanned::int,excluded::int
    from samebot.history_sync where channel=$1 and completed is not null and newest_id is not null`, [channel])).rows[0];
  if (!info) throw Error("A complete walk is required");
  const { rows } = await db.query<Seed["rows"][number]>(`
    select id,author_id,author,coalesce(original,body) as body,created::text,edited::text,reply_id
    from samebot.chat where channel=$1 and author_id is not null and lpad(id,20,'0')<=lpad($2,20,'0')
    order by lpad(id,20,'0')`, [channel, info.newest_id]);
  if (!rows.length || rows.length !== info.scanned - info.excluded) throw Error("Unexpected seed population");
  return { ...info, rows };
}

export async function saveSeed(db: Client, channel: string) {
  const seed = await captureSeed(db, channel);
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = gzipSync(JSON.stringify(seed));
  const sealed = Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  const file = join("fakecord-out", "rollout", Date.now() + ".history.enc");
  mkdirSync("fakecord-out/rollout", { recursive: true, mode: 0o700 });
  mkdirSync(".fakecord", { recursive: true, mode: 0o700 });
  const options = { flag: "wx", mode: 0o600, flush: true };
  writeFileSync(keyFile(file), key, options);
  writeFileSync(file, sealed, options);
  return { file, messages: seed.rows.length, bytes: sealed.length };
}

export function readSeed(file: string, channel: string): Seed {
  const bytes = readFileSync(file);
  const cipher = createDecipheriv("aes-256-gcm", readFileSync(keyFile(file)), bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(-16));
  const data = Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
  const seed: Seed = JSON.parse(gunzipSync(data).toString("utf8"));
  if (seed.channel !== channel || !seed.rows.length || seed.rows.length !== seed.scanned - seed.excluded)
    throw Error("Seed channel or population mismatch");
  const newest = BigInt(seed.newest_id);
  let previous = 0n;
  for (const row of seed.rows) {
    const id = BigInt(row.id);
    if (id <= previous || id > newest || !/^\d+$/.test(row.author_id) || typeof row.body !== "string")
      throw Error("Invalid history seed");
    previous = id;
  }
  return seed;
}

// Older rows can have local receipt times. Match the Discord walk's identity
// and timestamp while keeping display enrichment unless the source was edited.
// Never move a live cursor, undo a newer observation or restore a deletion.
export async function installSeed(db: Client, seed: Seed) {
  await db.query("begin");
  try {
    await db.query("set local lock_timeout='2s'");
    const claimed = await db.query(`
      insert into samebot.history_sync(channel,newest_id,started,last_page,scanned,excluded)
      values($1,$2,$3,$4,$5,$6) on conflict do nothing`,
      [seed.channel, seed.newest_id, seed.started, seed.completed, seed.scanned, seed.excluded]);
    if (!claimed.rowCount) throw Error("History already initialized. Kept the existing checkpoint.");
    let changed = 0;
    for (let i = 0; i < seed.rows.length; i += 2000) {
      const rows = seed.rows.slice(i, i + 2000);
      const saved = await db.query(`
        insert into samebot.chat as c (channel,id,author,author_id,body,created,edited,reply_id,origin)
        select $1,id,author,author_id,body,created,edited,reply_id,'history'
        from jsonb_to_recordset($2) as m(id text,author text,author_id text,body text,
                                         created timestamptz,edited timestamptz,reply_id text)
        on conflict(id) do update set author_id=excluded.author_id,author=excluded.author,
          created=excluded.created,reply_id=excluded.reply_id,edited=excluded.edited,
          body=case when excluded.edited is null then c.body else excluded.body end,
          original=case when excluded.edited is null and c.body<>excluded.body then excluded.body end
        where c.channel=excluded.channel and c.origin='live' and c.author_id is null and c.edited is null`,
        [seed.channel, JSON.stringify(rows)]);
      changed += saved.rowCount ?? 0;
    }
    await db.query(`update samebot.chat c set reply='' from samebot.chat p
      where c.channel=$1 and p.channel=c.channel and c.reply_id=p.id and c.reply<>''
      and (p.edited is not null or p.origin='deleted')`, [seed.channel]);
    await db.query("commit");
    return { insertedOrAttributed: changed, kept: seed.rows.length - changed };
  } catch (error) {
    await db.query("rollback");
    throw error;
  }
}
