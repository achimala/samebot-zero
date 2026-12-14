// Type-check the worker against a fresh copy of the real schema. No service credentials.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { temporaryDb } from "../src/fakecord/database";

const db = await temporaryDb();
const output = mkdtempSync(join(tmpdir(), "samebot-sql-"));
try {
  const client = new Client({ connectionString: db.url });
  await client.connect();
  try {
    await client.query(readFileSync("rust/schema.sql", "utf8"));
  } finally {
    await client.end();
  }
  // Force only the final crate to expand its macros even on a warm build.
  const check = spawn(
    "cargo",
    ["rustc", "--profile", "check", "--locked", "--bin", "samebot", "--", "--cfg", "sqlx_prepare_" + Date.now()],
    {
      stdio: "inherit",
      env: { ...process.env, DATABASE_URL: db.url, SQLX_OFFLINE: "false", SQLX_OFFLINE_DIR: output },
    },
  );
  await new Promise<void>((resolve, reject) => {
    check.on("error", reject);
    check.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("SQL verification failed"))));
  });
  const files = readdirSync(output);
  if (!files.length) throw new Error("SQLx wrote no metadata");
  mkdirSync(".sqlx", { recursive: true });
  const saved = readdirSync(".sqlx").filter((f) => /^query-[a-f0-9]{64}\.json$/.test(f));
  const stale = saved.filter((f) => !files.includes(f));
  const changed = files.filter(
    (f) => !saved.includes(f) || !readFileSync(join(output, f)).equals(readFileSync(join(".sqlx", f))),
  );
  if (process.argv.includes("--write")) {
    for (const file of changed) writeFileSync(join(".sqlx", file), readFileSync(join(output, file)));
    for (const file of stale) rmSync(join(".sqlx", file));
  } else if (changed.length || stale.length) {
    throw new Error("Run pnpm exec tsx scripts/check-sql.ts --write and commit .sqlx");
  }
  console.log("Verified", files.length, "SQL queries");
} finally {
  await db.stop();
  rmSync(output, { recursive: true, force: true });
}
