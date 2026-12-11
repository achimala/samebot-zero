import { readFile, writeFile } from "node:fs/promises";
import { Pool } from "pg";

/** Which Managed Agents session belongs to which chat channel. */
export interface SessionStore {
  get(channelKey: string): Promise<string | null>;
  set(channelKey: string, sessionId: string): Promise<void>;
  /** Channel keys starting with prefix, updated in the last week. */
  list(prefix: string): Promise<string[]>;
}

/** Production store: a table next to the deployment lock in Supabase Postgres. */
export class PostgresSessionStore implements SessionStore {
  private readonly pool: Pool;
  private ready: Promise<void> | undefined;

  constructor(connectionUri: string) {
    const url = new URL(connectionUri.replace(/^postgresql\+psycopg:\/\//, "postgresql://"));
    url.searchParams.delete("sslmode");
    this.pool = new Pool({
      connectionString: url.toString(),
      ssl: { rejectUnauthorized: false },
      max: 2,
      idleTimeoutMillis: 10_000,
    });
    // The Supabase pooler drops idle connections; an idle client erroring is harmless.
    this.pool.on("error", () => undefined);
  }

  async get(channelKey: string) {
    await this.ensureTable();
    const result = await this.pool.query<{ session_id: string }>(
      "select session_id from public.samebot_brain_sessions where channel_key = $1",
      [channelKey],
    );
    return result.rows[0]?.session_id ?? null;
  }

  async set(channelKey: string, sessionId: string) {
    await this.ensureTable();
    await this.pool.query(
      `insert into public.samebot_brain_sessions (channel_key, session_id, updated_at)
       values ($1, $2, now())
       on conflict (channel_key) do update set session_id = excluded.session_id, updated_at = now()`,
      [channelKey, sessionId],
    );
  }

  async list(prefix: string) {
    await this.ensureTable();
    const result = await this.pool.query<{ channel_key: string }>(
      `select channel_key from public.samebot_brain_sessions
       where starts_with(channel_key, $1) and updated_at > now() - interval '7 days'`,
      [prefix],
    );
    return result.rows.map((row) => row.channel_key);
  }

  private ensureTable() {
    this.ready ??= this.pool
      .query(
        `create table if not exists public.samebot_brain_sessions (
          channel_key text primary key,
          session_id text not null,
          updated_at timestamptz not null default now()
        )`,
      )
      .then(() => undefined)
      .catch((error: unknown) => {
        this.ready = undefined;
        throw error;
      });
    return this.ready;
  }
}

/** Local store for the terminal harness: a JSON file. */
export class FileSessionStore implements SessionStore {
  constructor(private readonly path: string) {}

  async get(channelKey: string) {
    return (await this.read())[channelKey] ?? null;
  }

  async set(channelKey: string, sessionId: string) {
    const data = await this.read();
    data[channelKey] = sessionId;
    await writeFile(this.path, JSON.stringify(data, null, 2));
  }

  async list(prefix: string) {
    return Object.keys(await this.read()).filter((key) => key.startsWith(prefix));
  }

  private async read(): Promise<Record<string, string>> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as Record<string, string>;
    } catch {
      return {};
    }
  }
}
