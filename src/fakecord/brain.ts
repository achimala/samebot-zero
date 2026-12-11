import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { basename } from "node:path";
import { BRAIN_MODEL } from "../brain/config";
import { bodyError, CREDENTIAL_CREATE, CREDENTIAL_UPDATE, VAULT_CREATE, type Shape } from "./strict";
import type { Trace } from "./trace";

/**
 * What the scripted brain does when a message reaches it. Each step runs in
 * order; `$trigger` in strings is replaced by the id of the message it was
 * called for.
 */
export type BrainStep =
  | { delay: number }
  | { say: string }
  | { tool: string; input?: Record<string, unknown> }
  | { workflow: string; ms?: number; result?: string }
  /** Save a file to the session's outputs; samebot attaches it when the turn ends. */
  | { file: string; name?: string };

export interface BrainReply {
  /** Regex (case-insensitive) matched against the message samebot was called for. */
  match?: string;
  steps: BrainStep[];
  /** Use this reply once, then fall through to the next match. */
  once?: boolean;
}

export interface BrainScript {
  replies?: BrainReply[];
  /** Files in the fake memory store, by path ("/people/alice.md": "..."), which samebot's code reads. */
  memory?: Record<string, string>;
  /** Text for plain Messages API calls (startup announcements, aphorisms). */
  messages?: string;
}

interface Session {
  id: string;
  title: string;
  streams: Set<ServerResponse>;
  queue: Promise<void>;
  events: Array<Record<string, unknown>>;
  pendingTools: Map<string, (result: string) => void>;
  files: Array<{ id: string; filename: string; data: Buffer }>;
  metadata: Record<string, string>;
  archived: boolean;
  /** As the real API reports it: running mid-turn, idle between turns and while waiting on a tool. */
  status: "idle" | "running";
}

interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Buffer;
}

const DEFAULT_REPLY: BrainStep[] = [{ delay: 1500 }, { say: "(scripted brain has no reply for that)" }];

let counter = 0;
const id = (prefix: string) => `${prefix}_fake${(++counter).toString().padStart(6, "0")}`;

/**
 * A stand-in for the Claude Managed Agents API (agents, environments, memory
 * stores, sessions and their event streams) plus the Messages API. samebot's
 * real Brain talks to it over HTTP, so its streaming, typing and tool handling
 * all run as in prod; only the agent's replies are canned.
 */
export class ScriptedBrain {
  private readonly sessions = new Map<string, Session>();
  /**
   * Vaults and their credentials, kept for the life of the server (across
   * samebot restarts), so a second startup sees what the first one made.
   */
  private readonly vaults = new Map<string, { vault: Record<string, unknown>; credentials: Array<Record<string, unknown>> }>();
  private readonly used = new Set<BrainReply>();
  /** Turns started but not finished, for wait-idle. */
  busy = 0;

  constructor(
    private script: BrainScript,
    private readonly trace: Trace,
    private readonly onActivity: () => void,
  ) {}

  setScript(script: BrainScript) {
    this.script = script;
    this.used.clear();
  }

  /** Handles /v1/... ; returns false if the path isn't one it knows. */
  async handle(request: Request, response: ServerResponse): Promise<boolean> {
    const { method, path } = request;
    const json = () => (request.body.length > 0 ? (JSON.parse(request.body.toString("utf8")) as Record<string, unknown>) : {});
    const send = (body: unknown, status = 200) => {
      response.writeHead(status, { "content-type": "application/json", "request-id": id("req") });
      response.end(JSON.stringify(body));
      return true;
    };
    const page = (data: unknown[] = []) => send({ data, next_page: null, has_more: false, first_id: null, last_id: null });
    const now = new Date().toISOString();

    let match: RegExpExecArray | null;
    if (method === "POST" && path === "/v1/messages") {
      const body = json();
      return send({
        id: id("msg"),
        type: "message",
        role: "assistant",
        model: body.model ?? "claude-fake",
        content: [{ type: "text", text: this.script.messages ?? "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }
    if (method === "GET" && path === "/v1/files") {
      const session = this.sessions.get(request.query.get("scope_id") ?? "");
      return page(
        (session?.files ?? []).map((file) => ({
          id: file.id,
          type: "file",
          filename: file.filename,
          size_bytes: file.data.length,
          mime_type: "application/octet-stream",
          created_at: now,
          downloadable: true,
        })),
      );
    }
    if (method === "GET" && (match = /^\/v1\/files\/([^/]+)\/content$/.exec(path))) {
      const file = [...this.sessions.values()].flatMap((session) => session.files).find((candidate) => candidate.id === match?.[1]);
      if (!file) {
        return send({ type: "error", error: { type: "not_found_error", message: "no such file" } }, 404);
      }
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": file.data.length });
      response.end(file.data);
      return true;
    }
    if (method === "GET" && /^\/v1\/memory_stores\/[^/]+\/memories$/.test(path)) {
      return page(
        Object.entries(this.script.memory ?? {}).map(([memoryPath, content]) => ({
          type: "memory",
          id: memoryId(memoryPath),
          path: memoryPath,
          content_sha256: createHash("sha256").update(content).digest("hex"),
        })),
      );
    }
    if (method === "GET" && (match = /^\/v1\/memory_stores\/[^/]+\/memories\/([^/]+)$/.exec(path))) {
      const entry = Object.entries(this.script.memory ?? {}).find(([memoryPath]) => memoryId(memoryPath) === match?.[1]);
      return entry
        ? send({ type: "memory", id: match[1], path: entry[0], content: entry[1] })
        : send({ type: "error", error: { type: "not_found_error", message: "no such memory" } }, 404);
    }
    // Vaults are faked strictly: bodies the real API would reject get its 400.
    const strict = (shape: Shape): Record<string, unknown> | null => {
      const body = json();
      const error = bodyError(body, shape);
      if (error) {
        this.trace.record("brain.api_error", { method, path, error });
        send({ type: "error", error: { type: "invalid_request_error", message: error } }, 400);
        return null;
      }
      return body;
    };
    if (method === "GET" && path === "/v1/vaults") {
      return page([...this.vaults.values()].map((entry) => entry.vault));
    }
    if (method === "POST" && path === "/v1/vaults") {
      const body = strict(VAULT_CREATE);
      if (!body) {
        return true;
      }
      const vault = { id: id("vlt"), type: "vault", created_at: now, updated_at: now, metadata: {}, ...body };
      this.vaults.set(vault.id, { vault, credentials: [] });
      return send(vault);
    }
    if ((match = /^\/v1\/vaults\/([^/]+)\/credentials(?:\/([^/]+))?$/.exec(path))) {
      const entry = this.vaults.get(match[1] ?? "");
      if (!entry) {
        return send({ type: "error", error: { type: "not_found_error", message: "no such vault" } }, 404);
      }
      const credentialId = match[2];
      const credential = credentialId ? entry.credentials.find((candidate) => candidate.id === credentialId) : undefined;
      if (credentialId && !credential) {
        return send({ type: "error", error: { type: "not_found_error", message: "no such credential" } }, 404);
      }
      // Like the API, never return a secret's value.
      const view = (item: Record<string, unknown>) => {
        const { secret_value: _secret, ...auth } = item.auth as Record<string, unknown>;
        return { ...item, auth };
      };
      if (method === "GET" && !credential) {
        return page(entry.credentials.map(view));
      }
      if (method === "GET" && credential) {
        return send(view(credential));
      }
      if (method === "POST" && !credential) {
        const body = strict(CREDENTIAL_CREATE);
        if (!body) {
          return true;
        }
        const created = { id: id("vcrd"), type: "vault_credential", vault_id: entry.vault.id, created_at: now, updated_at: now, ...body };
        entry.credentials.push(created);
        return send(view(created));
      }
      if (method === "POST" && credential) {
        const body = strict(CREDENTIAL_UPDATE);
        if (!body) {
          return true;
        }
        const { auth, ...rest } = body;
        Object.assign(credential, rest, { updated_at: now });
        credential.auth = { ...(credential.auth as Record<string, unknown>), ...(auth as Record<string, unknown> | undefined) };
        return send(view(credential));
      }
      if (method === "DELETE" && credential) {
        entry.credentials.splice(entry.credentials.indexOf(credential), 1);
        return send({ id: credential.id, type: "vault_credential_deleted" });
      }
    }
    if (method === "GET" && /^\/v1\/(agents|environments|memory_stores)$/.test(path)) {
      return page();
    }
    if (method === "POST" && (match = /^\/v1\/(agents|environments|memory_stores)$/.exec(path))) {
      const body = json();
      return send({ id: id(match[1] ?? "x"), version: 1, created_at: now, updated_at: now, ...body });
    }
    if (method === "POST" && (match = /^\/v1\/agents\/([^/]+)$/.exec(path))) {
      return send({ id: match[1], version: 1, ...json() });
    }
    if (method === "POST" && path === "/v1/sessions") {
      const body = json();
      const session: Session = {
        id: id("sesn"),
        title: typeof body.title === "string" ? body.title : "",
        streams: new Set(),
        queue: Promise.resolve(),
        events: [],
        pendingTools: new Map(),
        files: [],
        metadata: (body.metadata ?? {}) as Record<string, string>,
        archived: false,
        status: "idle",
      };
      this.sessions.set(session.id, session);
      this.trace.record("brain.session", { sessionId: session.id, title: session.title, budget: body.budget, resources: body.resources, vaults: body.vault_ids });
      return send(this.sessionPayload(session));
    }
    if (method === "POST" && (match = /^\/v1\/sessions\/([^/]+)(\/archive)?$/.exec(path))) {
      const session = this.sessions.get(match[1] ?? "");
      if (!session) {
        return send({ type: "error", error: { type: "not_found_error", message: "no such session" } }, 404);
      }
      if (match[2]) {
        session.archived = true;
      } else {
        const body = json();
        Object.assign(session.metadata, body.metadata ?? {});
        this.trace.record("brain.session_update", { sessionId: session.id, update: body });
      }
      return send(this.sessionPayload(session));
    }
    if (method === "GET" && (match = /^\/v1\/sessions\/([^/]+)$/.exec(path))) {
      const session = this.sessions.get(match[1] ?? "");
      return session ? send(this.sessionPayload(session)) : send({ type: "error", error: { type: "not_found_error", message: "no such session" } }, 404);
    }
    if (method === "GET" && (match = /^\/v1\/sessions\/([^/]+)\/events\/stream$/.exec(path))) {
      const session = this.sessions.get(match[1] ?? "");
      if (!session) {
        return send({ type: "error", error: { type: "not_found_error", message: "no such session" } }, 404);
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.write(": stream open\n\n");
      session.streams.add(response);
      response.on("close", () => session.streams.delete(response));
      return true;
    }
    if (method === "GET" && (match = /^\/v1\/sessions\/([^/]+)\/events$/.exec(path))) {
      const session = this.sessions.get(match[1] ?? "");
      const since = request.query.get("created_at[gte]");
      const types = request.query.getAll("types[]");
      let events = (session?.events ?? []).filter(
        (event) => (!since || String(event.processed_at) >= since) && (types.length === 0 || types.includes(String(event.type))),
      );
      if (request.query.get("order") === "desc") {
        events = [...events].reverse();
      }
      const limit = Number(request.query.get("limit") ?? 0);
      return page(limit > 0 ? events.slice(0, limit) : events);
    }
    if (method === "POST" && (match = /^\/v1\/sessions\/([^/]+)\/events$/.exec(path))) {
      const session = this.sessions.get(match[1] ?? "");
      if (!session) {
        return send({ type: "error", error: { type: "not_found_error", message: "no such session" } }, 404);
      }
      const events = (json().events ?? []) as Array<Record<string, unknown>>;
      for (const event of events) {
        this.receive(session, event);
      }
      return send({ data: events.map((event) => ({ ...event, id: id("sevt"), processed_at: now })) });
    }
    return false;
  }

  close() {
    for (const session of this.sessions.values()) {
      for (const stream of session.streams) {
        stream.end();
      }
    }
  }

  private sessionPayload(session: Session) {
    return {
      id: session.id,
      type: "session",
      title: session.title,
      status: session.status,
      archived_at: session.archived ? new Date().toISOString() : null,
      created_at: new Date().toISOString(),
      metadata: session.metadata,
      agent: { type: "agent", model: { id: BRAIN_MODEL } },
      budget: null,
    };
  }

  private receive(session: Session, event: Record<string, unknown>) {
    if (event.type === "user.custom_tool_result") {
      const content = (event.content ?? []) as Array<{ type: string; text?: string }>;
      const text = content.map((block) => block.text ?? "").join("");
      this.trace.record("brain.tool_result", { sessionId: session.id, toolUseId: event.custom_tool_use_id, result: text });
      session.pendingTools.get(String(event.custom_tool_use_id))?.(text);
      return;
    }
    if (event.type === "system.message") {
      this.trace.record("brain.system", { sessionId: session.id, chars: JSON.stringify(event.content ?? []).length });
      return;
    }
    if (event.type !== "user.message") {
      return;
    }
    const content = (event.content ?? []) as Array<{ type: string; text?: string }>;
    const text = content.map((block) => block.text ?? "").join("");
    session.events.push({ ...event, id: id("sevt"), processed_at: new Date().toISOString() });
    this.busy += 1;
    this.trace.record("brain.input", { sessionId: session.id, text });
    // One turn at a time per session, as the real API does.
    session.queue = session.queue
      .then(() => this.runTurn(session, text))
      .catch((error: unknown) => {
        console.error("[fakecord] scripted brain turn failed", error);
      })
      .finally(() => {
        this.busy -= 1;
        this.onActivity();
      });
  }

  private async runTurn(session: Session, text: string) {
    const trigger = triggerOf(text);
    const reply = this.pickReply(trigger.content);
    const fill = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll("$trigger", trigger.id)) as T;
    session.status = "running";
    this.emit(session, { type: "session.status_running" });
    for (const step of reply) {
      this.onActivity();
      if ("delay" in step) {
        await sleep(step.delay);
      } else if ("say" in step) {
        this.trace.record("brain.say", { sessionId: session.id, text: fill(step.say) });
        this.emit(session, { type: "agent.message", content: [{ type: "text", text: fill(step.say) }] });
      } else if ("tool" in step) {
        const toolId = id("sevt");
        const result = new Promise<string>((resolve) => session.pendingTools.set(toolId, resolve));
        this.trace.record("brain.tool_use", { sessionId: session.id, name: step.tool, input: fill(step.input ?? {}) });
        this.emit(session, { id: toolId, type: "agent.custom_tool_use", name: step.tool, input: fill(step.input ?? {}) });
        session.status = "idle";
        this.emit(session, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [toolId] } });
        await result;
        session.pendingTools.delete(toolId);
        session.status = "running";
        this.emit(session, { type: "session.status_running" });
      } else if ("file" in step) {
        const filename = step.name ?? basename(step.file);
        session.files.push({ id: id("file"), filename, data: readFileSync(step.file) });
        this.trace.record("brain.file", { sessionId: session.id, filename });
      } else if ("workflow" in step) {
        const runId = id("wfrun");
        this.emit(session, { type: "workflow_run.created", workflow_run_id: runId, name: step.workflow });
        await sleep(step.ms ?? 1000);
        this.emit(session, {
          type: "workflow_run.status_ended",
          workflow_run_id: runId,
          result: { type: step.result ?? "success" },
        });
      }
    }
    session.status = "idle";
    this.emit(session, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
  }

  private pickReply(content: string): BrainStep[] {
    for (const reply of this.script.replies ?? []) {
      if (reply.once && this.used.has(reply)) {
        continue;
      }
      if (!reply.match || new RegExp(reply.match, "i").test(content)) {
        if (reply.once) {
          this.used.add(reply);
        }
        return reply.steps;
      }
    }
    return DEFAULT_REPLY;
  }

  private emit(session: Session, event: Record<string, unknown>) {
    const full: Record<string, unknown> = { id: id("sevt"), processed_at: new Date().toISOString(), ...event };
    session.events.push(full);
    this.trace.record("brain.event", { sessionId: session.id, type: full.type });
    for (const stream of session.streams) {
      stream.write(`event: ${String(full.type)}\ndata: ${JSON.stringify(full)}\n\n`);
    }
  }
}

/** The message samebot was called for: the line before "→ reply to this". */
export function triggerOf(text: string): { id: string; content: string } {
  const lines = text.split("\n");
  const marker = lines.findIndex((line) => line.startsWith("→ reply to this"));
  for (let index = marker - 1; index >= 0; index--) {
    const match = /^\[msg (\d+)\] \[[^\]]*\] [^:]+: (.*)$/.exec(lines[index] ?? "");
    if (match) {
      return { id: match[1] ?? "", content: match[2] ?? "" };
    }
  }
  return { id: "", content: text };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const memoryId = (path: string) => `mem_${createHash("sha256").update(path).digest("hex").slice(0, 12)}`;
