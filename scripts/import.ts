/** One-off, explicitly scoped import. No legacy SDK or live Discord connection.
 *  pnpm import 123 notes-and-messages.json [--apply]
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { Client } from "pg";

const [channel, file, flag] = process.argv.slice(2);
if (!channel || !/^\d+$/.test(channel) || !file || (flag && flag !== "--apply")) {
  throw new Error("usage: pnpm import <channel-id> <file.json> [--apply]");
}
const records: unknown = JSON.parse(readFileSync(file, "utf8"));
if (!Array.isArray(records) || !records.length) throw new Error("Expected a nonempty JSON array");
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
for (const row of records) {
  if (row?.channel !== channel || !text(row.body)) throw new Error("Missing scope, scope mismatch or empty text");
  if (
    row.kind === "message" &&
    text(row.author) &&
    text(row.id) &&
    /^\d+$/.test(row.id) &&
    text(row.created) &&
    Number.isFinite(Date.parse(row.created))
  )
    continue;
  if (row.kind === "note" && text(row.name) && text(row.source)) continue;
  throw new Error("Invalid record. See README.md for the format.");
}
console.log(`Validated ${records.length} records for channel ${channel}`);
if (flag === "--apply") {
  const uri = process.env.SUPABASE_DB_CONNECTION_URI;
  if (!uri) throw new Error("Set SUPABASE_DB_CONNECTION_URI");
  const client = new Client({ connectionString: uri.replace("postgresql+psycopg://", "postgresql://") });
  await client.connect();
  try {
    await client.query("begin");
    await client.query(readFileSync("rust/schema.sql", "utf8"));
    let added = 0;
    for (const row of records.sort((a, b) => Date.parse(a.created ?? 0) - Date.parse(b.created ?? 0))) {
      const result =
        row.kind === "message"
          ? await client.query(
              "insert into samebot.chat(channel,id,author,body,created) values($1,$2,$3,$4,$5) on conflict do nothing",
              [channel, row.id, row.author, row.body, row.created],
            )
          : await client.query(
              "insert into samebot.notes(channel,name,body,source) values($1,$2,$3,$4) on conflict do nothing",
              [channel, row.name, row.body, row.source],
            );
      added += result.rowCount ?? 0;
    }
    await client.query("commit");
    console.log(`Inserted ${added}. Skipped ${records.length - added} existing records.`);
  } finally {
    await client.end();
  }
}
