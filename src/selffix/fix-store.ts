import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Pool } from "pg";

/**
 * A self-fix PR posted for approval, and what happened to it. Kept outside
 * the process so the instance a merge deploys can say it's back, in the
 * right thread.
 */
export interface FixRecord {
  pr: number;
  threadId: string;
  title: string;
  url: string;
  /** The message with the Merge / Request changes buttons. */
  messageId?: string;
  state: "proposed" | "merged" | "deployed" | "reverted";
  mergeSha?: string;
  mergedBy?: string;
  /** The message with the Revert button. */
  deployedMessageId?: string;
  revertPr?: number;
  updatedAt: string;
}

export interface FixStore {
  get(pr: number): Promise<FixRecord | null>;
  put(record: FixRecord): Promise<void>;
  /** Fixes merged but not yet announced as deployed. */
  merged(): Promise<FixRecord[]>;
}

/** Production store: a table in Supabase Postgres, next to the brain's sessions. */
export class PostgresFixStore implements FixStore {
  private readonly pool: Pool;
  private ready: Promise<void> | undefined;

  constructor(connectionUri: string) {
    const url = new URL(connectionUri.replace(/^postgresql\+psycopg:\/\//, "postgresql://"));
    url.searchParams.delete("sslmode");
    this.pool = new Pool({
      connectionString: url.toString(),
      ssl: { rejectUnauthorized: false },
      max: 1,
      idleTimeoutMillis: 10_000,
    });
    this.pool.on("error", () => undefined);
  }

  async get(pr: number) {
    await this.ensureTable();
    const result = await this.pool.query<{ data: FixRecord }>("select data from public.samebot_self_fixes where pr = $1", [pr]);
    return result.rows[0]?.data ?? null;
  }

  async put(record: FixRecord) {
    await this.ensureTable();
    await this.pool.query(
      `insert into public.samebot_self_fixes (pr, state, data, updated_at)
       values ($1, $2, $3, now())
       on conflict (pr) do update set state = excluded.state, data = excluded.data, updated_at = now()`,
      [record.pr, record.state, JSON.stringify(record)],
    );
  }

  async merged() {
    await this.ensureTable();
    const result = await this.pool.query<{ data: FixRecord }>(
      "select data from public.samebot_self_fixes where state = 'merged' order by updated_at",
    );
    return result.rows.map((row) => row.data);
  }

  private ensureTable() {
    this.ready ??= this.pool
      .query(
        `create table if not exists public.samebot_self_fixes (
          pr integer primary key,
          state text not null,
          data jsonb not null,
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

/** Test-mode store: a JSON file. */
export class FileFixStore implements FixStore {
  constructor(private readonly path: string) {}

  async get(pr: number) {
    return (await this.read())[String(pr)] ?? null;
  }

  async put(record: FixRecord) {
    const data = await this.read();
    data[String(record.pr)] = record;
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, JSON.stringify(data, null, 2));
  }

  async merged() {
    return Object.values(await this.read()).filter((record) => record.state === "merged");
  }

  private async read(): Promise<Record<string, FixRecord>> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as Record<string, FixRecord>;
    } catch {
      return {};
    }
  }
}
