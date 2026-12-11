import type { Logger } from "pino";

/** samebot's Render background worker (see AGENTS.md). */
export const RENDER_SERVICE_ID = "srv-d4gk1v95pdvs738l9160";
export const RENDER_OWNER_ID = "tea-d4gjus95pdvs738l6vv0";
const MAX_OUTPUT_CHARS = 24_000;
const TIMEOUT_MS = 20_000;

export interface ReadLogsInput {
  /** "logs" (default) or "events" (deploys, crashes, restarts). */
  kind?: string;
  /** How far back to look, in minutes (default 60, at most a week). */
  minutes?: number;
  /** ISO 8601 window, instead of minutes. */
  start?: string;
  end?: string;
  /** "all" (default), "warn" (warnings and errors) or "error". */
  level?: string;
  /** Only lines containing this text (case-insensitive). */
  query?: string;
  limit?: number;
}

interface RenderLog {
  id?: string;
  message?: string;
  timestamp?: string;
  labels?: Array<{ name: string; value: string }>;
}

/**
 * Reads samebot's prod logs from Render on the brain's behalf. The Render API
 * key stays in the gateway: Render keys can't be limited to reading, so the
 * sandbox (and anything that talks it into running code) never holds one.
 * Only GETs, only samebot's own service.
 */
export class RenderLogs {
  constructor(
    private readonly apiKey: string | undefined,
    private readonly logger: Logger,
    private readonly baseUrl = process.env.RENDER_API_URL ?? "https://api.render.com/v1",
  ) {}

  get available() {
    return !!this.apiKey;
  }

  async read(input: ReadLogsInput): Promise<string> {
    if (!this.apiKey) {
      return "can't read prod logs: RENDER_API_KEY isn't set on samebot's gateway";
    }
    try {
      return input.kind === "events" ? await this.events(input) : await this.logs(input);
    } catch (error) {
      this.logger.warn({ err: error }, "read_logs failed");
      return `failed to read logs: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private async logs(input: ReadLogsInput): Promise<string> {
    const limit = clamp(input.limit ?? 100, 1, 100);
    const minutes = clamp(input.minutes ?? 60, 1, 7 * 24 * 60);
    const end = input.end ? new Date(input.end) : new Date();
    const start = input.start ? new Date(input.start) : new Date(end.getTime() - minutes * 60_000);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      return "start and end must be ISO 8601 times";
    }
    const params = new URLSearchParams({
      ownerId: RENDER_OWNER_ID,
      resource: RENDER_SERVICE_ID,
      direction: "backward",
      limit: String(limit),
      startTime: start.toISOString(),
      endTime: end.toISOString(),
    });
    if (input.level === "warn") {
      params.append("level", "warn");
      params.append("level", "error");
    } else if (input.level === "error") {
      params.append("level", "error");
    }
    if (input.query) {
      params.set("text", input.query);
    }
    const body = (await this.get(`/logs?${params.toString()}`)) as { logs?: RenderLog[]; hasMore?: boolean };
    const query = input.query?.toLowerCase();
    // Sorted, not reversed: Render returns a page oldest first even when paging backward.
    const lines = [...(body.logs ?? [])]
      .sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""))
      .map(formatLog)
      .filter((line) => !query || line.toLowerCase().includes(query));
    if (lines.length === 0) {
      return `no matching log lines between ${start.toISOString()} and ${end.toISOString()}`;
    }
    const header = `${lines.length} log lines, oldest first, ${start.toISOString()} to ${end.toISOString()}${body.hasMore ? " (more before these; narrow the window)" : ""}:`;
    return truncate([header, ...lines].join("\n"));
  }

  private async events(input: ReadLogsInput): Promise<string> {
    const limit = clamp(input.limit ?? 20, 1, 100);
    const body = (await this.get(`/services/${RENDER_SERVICE_ID}/events?limit=${limit}`)) as Array<{
      event?: { timestamp?: string; type?: string; details?: unknown };
    }>;
    const lines = (Array.isArray(body) ? body : [])
      .map(({ event }) => `${event?.timestamp ?? "?"} ${event?.type ?? "?"} ${JSON.stringify(event?.details ?? {})}`)
      .reverse();
    return lines.length > 0 ? truncate(`recent deploys, crashes and restarts, oldest first:\n${lines.join("\n")}`) : "no events";
  }

  private async get(path: string): Promise<unknown> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      headers: { authorization: `Bearer ${this.apiKey ?? ""}`, accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Render API ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    return response.json();
  }
}

/** One Render log line as "time LEVEL msg — error", from samebot's pino JSON. */
export function formatLog(log: RenderLog): string {
  const time = log.timestamp ?? "";
  const message = log.message ?? "";
  try {
    const record = JSON.parse(message) as { level?: number; msg?: string; err?: { message?: string; stack?: string } } & Record<string, unknown>;
    const level = { 10: "TRACE", 20: "DEBUG", 30: "INFO", 40: "WARN", 50: "ERROR", 60: "FATAL" }[record.level ?? 30] ?? "INFO";
    const { level: _level, msg, err, time: _time, pid: _pid, hostname: _hostname, ...rest } = record;
    let line = `${time} ${level} ${msg ?? ""}`;
    if (Object.keys(rest).length > 0) {
      line += ` ${JSON.stringify(rest).slice(0, 300)}`;
    }
    if (err?.message) {
      line += ` — ${err.message}`;
      const frame = err.stack?.split("\n").find((part) => part.includes("/src/"));
      if (frame) {
        line += ` (${frame.trim()})`;
      }
    }
    return line;
  } catch {
    const level = log.labels?.find((label) => label.name === "level")?.value?.toUpperCase() ?? "";
    return `${time} ${level} ${message}`.replace(/\s+/g, " ").trim();
  }
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Math.round(Number(value) || min)));
}

function truncate(text: string) {
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n… (cut; ask for a narrower window)` : text;
}
