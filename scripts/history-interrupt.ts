/** Interrupt the actual worker at one narrowly defined point in a live-model synthetic trial.
 * Only called on the runner's throwaway Docker PostgreSQL connection. The held
 * advisory lock makes a crash reproducible without production failpoints.
 */
import { once } from "node:events";
import type { ChildProcess } from "node:child_process";
import { Client } from "pg";
import type { Fakecord } from "../src/fakecord/server";

export function revokeAccess(server: Fakecord) {
  const guild = server.discord.guildPayload.bind(server.discord);
  server.discord.guildPayload = () => {
    const info = guild();
    info.roles[0]!.permissions = "66560";
    return info;
  };
  server.discord.findChannel("general")!.permission_overwrites = [
    { id: server.discord.user("anshu").id, type: 1, allow: "0", deny: "65536" },
  ];
}

export async function interrupt(db: Client, server: Fakecord, point: string) {
  if (server.privateTrial || !["response", "saved", "submitted", "running", "upload", "dispatch"].includes(point)) {
    throw Error("Use a supported interruption point on a synthetic run");
  }
  let paused = false;
  let resume: () => void = () => {};
  if (point === "saved" || point === "upload") {
    // For uploads, let snapshot creation and the first part through, then
    // interrupt at the next permission check. For answers, wait for commit.
    let checks = 0;
    const query =
      point === "saved"
        ? "select 1 from samebot.usage where replay is not null limit 1"
        : "select 1 from samebot.jobs where status='starting' and session is not null limit 1";
    const rest = server.rest.handle.bind(server.rest);
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    server.rest.handle = async (req, match) => {
      if (req.method === "GET" && req.path === "/channels/" + server.discord.findChannel("general")!.id) {
        const reader = new Client({ connectionString: server.db!.url });
        await reader.connect();
        try {
          if ((await reader.query(query)).rowCount && (point === "saved" || ++checks === 3)) {
            paused = true;
            server.rest.handle = rest;
          }
        } finally {
          await reader.end();
        }
        if (paused) await gate;
      }
      return rest(req, match);
    };
  } else if (point !== "running") {
    await db.query("select pg_advisory_lock(41288)");
    const intercept =
      point === "dispatch"
        ? "insert on samebot.usage for each row when (new.research_job is not null and new.model<>'hosted reservation')"
        : `update on samebot.usage for each row when (${point === "response" ? "new.replay is not null" : "old.replay is not null and new.replay is null"})`;
    await db.query(`create function stop_inference() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock(41288); return new; end $$;
      create trigger pause_inference before ${intercept}
      execute function stop_inference()`);
  }
  return async (child: ChildProcess) => {
    if (point === "running") paused = server.trace.events.some((event) => event.msg === "history snapshot attached");
    if (
      !paused &&
      !(await db.query("select 1 from pg_locks where locktype='advisory' and objid=41288 and not granted")).rowCount
    )
      return false;
    if (point === "dispatch") {
      // Access changes while the actual worker is reserving the first call.
      revokeAccess(server);
      await db.query("select pg_advisory_unlock(41288)");
      return true;
    }
    const terminated = once(child, "exit");
    child.kill("SIGKILL");
    await terminated;
    if (point === "response" || point === "submitted") {
      await db.query("select pg_advisory_unlock(41288)");
      await db.query("drop trigger pause_inference on samebot.usage");
    }
    resume();
    return true;
  };
}
