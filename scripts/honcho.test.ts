import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "pg";
import { expect, it } from "vitest";
import { temporaryDb } from "../src/fakecord/database";

it("copies the latest scoped messages once and refuses a wrongly attributed DM", async () => {
  const db = await temporaryDb();
  const client = new Client({ connectionString: db.url });
  const run = (apply: boolean) =>
    promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/honcho.ts", ...(apply ? ["--apply"] : [])], {
      env: { PATH: process.env.PATH, SUPABASE_DB_CONNECTION_URI: db.url, HONCHO_WORKSPACE_ID: "test" },
    });
  try {
    await client.connect();
    await client.query(`
      create schema honcho;
      create table honcho.messages(workspace_name text, metadata jsonb, session_name text,
        seq_in_session bigint, content text, created_at timestamptz);
      insert into honcho.messages
      select 'test', jsonb_build_object('source','samebot-zero','discordMessageId',id,
        'discordAuthorName','samebot','discordRole','assistant','discordChannelId',ch,'isDm',dm),
        session, seq, body, now()
      from (values ('100','1',false,'discord-channel-1',1,'old'),
                   ('100','1',false,'discord-channel-1',2,'new'),
                   ('sent_22','2',true,'discord-channel-2',1,'private'))
      as m(id,ch,dm,session,seq,body);
    `);
    await expect(run(true)).rejects.toThrow("invalid scope");
    await client.query("update honcho.messages set session_name='discord-dm-2' where content='private'");
    await run(false);
    expect((await client.query("select to_regclass('samebot.chat') as chat")).rows[0].chat).toBeNull();
    expect((await run(true)).stdout).toContain("Inserted 2");
    expect((await run(true)).stdout).toContain("Inserted 0");
    expect((await client.query("select channel,body from samebot.chat order by channel")).rows).toEqual([
      { channel: "1", body: "new" },
      { channel: "2", body: "private" },
    ]);
  } finally {
    await client.end();
    await db.stop();
  }
});
