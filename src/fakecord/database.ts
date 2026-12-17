import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { createServer, type AddressInfo } from "node:net";

export async function temporaryDb() {
  if (process.env.FAKECORD_POSTGRES === "docker") return dockerDb();
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as AddressInfo).port;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  const db = await PGlite.create({ extensions: { vector } });
  const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port, maxConnections: 12 });
  await server.start();
  return {
    url: `postgresql://postgres@127.0.0.1:${port}/postgres?sslmode=disable`,
    async stop() {
      await server.stop();
      await db.close();
    },
  };
}

// Opt in for trials that need real transaction isolation, locks and the query planner.
// Never accept a connection string. No data volume, published network or SQL logs.
async function dockerDb() {
  const password = randomBytes(32).toString("hex");
  const docker = (...args: string[]) => execFileSync("docker", args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, POSTGRES_PASSWORD: password },
  }).trim();
  const id = docker("run", "--rm", "-d", "--log-driver=none", "--tmpfs", "/var/lib/postgresql/data:rw",
    "-e", "POSTGRES_PASSWORD", "-p", "127.0.0.1::5432", "pgvector/pgvector:pg17");
  const stop = async () => { docker("stop", "-t", "2", id); };
  try {
    const address = docker("port", id, "5432/tcp");
    if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error("Unexpected Postgres address");
    const deadline = Date.now() + 30000;
    while (true) {
      try {
        docker("exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
        break;
      } catch {
        if (Date.now() > deadline) throw new Error("Temporary Postgres unavailable");
        await delay(150);
      }
    }
    return { url: `postgresql://postgres:${password}@${address}/postgres?sslmode=disable`, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
