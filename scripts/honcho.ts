/** One-time copy before the Rust worker starts. Never print chat or write an export file. */
import "dotenv/config";
import { readFileSync } from "node:fs";
import type { Client } from "pg";
import { databaseClient } from "./database";

const workspace = process.env.HONCHO_WORKSPACE_ID;
const args = process.argv.slice(2);
if (!workspace || (args.length && (args.length !== 1 || args[0] !== "--apply"))) {
  throw new Error("Set HONCHO_WORKSPACE_ID and run pnpm exec tsx scripts/honcho.ts [--apply]");
}

async function copy(client: Client, apply: boolean) {
  await client.query(apply ? "begin isolation level repeatable read" : "begin read only");
  const source = `
    select metadata->>'discordMessageId' as id, metadata->>'discordChannelId' as channel,
           metadata->>'discordAuthorName' as author, content as body, created_at as created,
           seq_in_session, session_name, metadata->>'isDm' as dm, metadata->>'discordRole' as role
    from honcho.messages
    where workspace_name=$1 and metadata->>'source'='samebot-zero'`;
  const { rows: [stats] } = await client.query(`
    with messages as (${source})
    select count(*) as records, count(distinct channel) as channels, count(distinct id) as messages,
           count(distinct (id,body)) - count(distinct id) as alternate_bodies,
           count(distinct (id,channel,author)) - count(distinct id) as conflicts,
           count(*) filter (where (
             channel ~ '^[0-9]+$' and dm in ('true','false')
             and session_name = (case when dm='true' then 'discord-dm-' else 'discord-channel-' end) || channel
             and (id ~ '^[0-9]+$' or (role='assistant' and id ~ '^sent_[0-9]+$'))
             and length(trim(author))>0 and length(trim(body))>0 and created is not null
             and seq_in_session is not null
           ) is not true) as invalid
    from messages`, [workspace]);
  console.table([stats]);
  if (!Number(stats.messages) || Number(stats.invalid) || Number(stats.conflicts)) {
    throw new Error("Empty workspace, invalid scope or conflicting message identity. No import performed.");
  }
  if (apply) {
    await client.query(readFileSync("rust/schema.sql", "utf8"));
    const result = await client.query(`
      with messages as (${source}), latest as (
        select distinct on (id) * from messages order by id, seq_in_session desc
      )
      insert into samebot.chat(id,channel,author,body,created)
      select id,channel,author,body,created from latest order by created,seq_in_session
      on conflict (id) do nothing`, [workspace]);
    console.log("Inserted", result.rowCount);
  }
  await client.query("commit");
}

const client = databaseClient();
await client.connect();
try {
  await copy(client, args[0] === "--apply");
} finally {
  await client.end();
}
