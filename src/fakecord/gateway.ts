import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { FakeDiscord } from "./discord";
import type { Trace } from "./trace";

const HEARTBEAT_INTERVAL_MS = 41_250;

interface Connection {
  socket: WebSocket;
  sequence: number;
  identified: boolean;
}

/**
 * Discord's gateway, JSON encoding, no compression: hello, identify, ready,
 * guild create, then dispatches whenever the fake world changes.
 */
export class FakeGateway {
  private readonly server = new WebSocketServer({ noServer: true });
  private readonly connections = new Set<Connection>();
  /** Resolves when a bot has identified and been sent its guild. */
  readonly ready: Promise<void>;
  private markReady!: () => void;
  identifiedAt: number | null = null;

  constructor(
    private readonly discord: FakeDiscord,
    private readonly trace: Trace,
    private readonly onActivity: () => void,
    private readonly trialToken?: string,
  ) {
    this.ready = new Promise((resolve) => {
      this.markReady = resolve;
    });
    this.server.on("connection", (socket) => this.accept(socket));
    discord.on("dispatch", (event: string, data: unknown) => this.dispatchAll(event, data));
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    this.server.handleUpgrade(request, socket, head, (ws) => this.server.emit("connection", ws, request));
  }

  close() {
    for (const connection of this.connections) {
      connection.socket.terminate();
    }
    this.server.close();
  }

  /** Lose the current session but keep accepting gateway connections. */
  disconnect() {
    for (const connection of this.connections) connection.socket.close(4009);
  }

  private accept(socket: WebSocket) {
    const connection: Connection = { socket, sequence: 0, identified: false };
    this.connections.add(connection);
    this.trace.record("gateway.connect");
    socket.on("close", (code) => {
      this.connections.delete(connection);
      this.trace.record("gateway.close", { code });
    });
    socket.on("message", (raw) => {
      let payload: { op: number; d: unknown };
      try {
        payload = JSON.parse(raw.toString()) as { op: number; d: unknown };
      } catch {
        this.trace.record("gateway", { dir: "in", error: "unparseable frame" });
        return;
      }
      this.receive(connection, payload);
    });
    this.send(connection, { op: 10, d: { heartbeat_interval: HEARTBEAT_INTERVAL_MS }, s: null, t: null });
  }

  private receive(connection: Connection, payload: { op: number; d: unknown }) {
    switch (payload.op) {
      case 1:
        this.send(connection, { op: 11, d: null, s: null, t: null });
        return;
      case 2:
        if (this.trialToken && (payload.d as {token?:string})?.token !== "Bot " + this.trialToken) {
          connection.socket.close(4004);
          return;
        }
        this.trace.record("gateway", { dir: "in", op: 2, event: "IDENTIFY" });
        this.onActivity();
        this.identify(connection);
        return;
      case 3:
        return;
      case 6:
        // No resumes: tell the bot to identify again.
        this.trace.record("gateway", { dir: "in", op: 6, event: "RESUME" });
        this.send(connection, { op: 9, d: false, s: null, t: null });
        return;
      default:
        this.trace.record("gateway", { dir: "in", op: payload.op, unknown: true });
        console.error(`[fakecord] unknown gateway op ${payload.op} from the bot`);
    }
  }

  private identify(connection: Connection) {
    connection.identified = true;
    const sessionId = `fakecord-${Date.now()}`;
    this.dispatch(connection, "READY", {
      v: 10,
      user: { ...this.discord.bot, verified: true, mfa_enabled: false, flags: 0 },
      guilds: [{ id: this.discord.guildId, unavailable: true }],
      session_id: sessionId,
      resume_gateway_url: `${this.discord.baseUrl.replace(/^http/, "ws")}/gateway`,
      shard: [0, 1],
      application: { id: this.discord.bot.id, flags: 0 },
      user_settings: {},
      private_channels: [],
      presences: [],
      relationships: [],
      guild_join_requests: [],
      geo_ordered_rtc_regions: [],
    });
    this.dispatch(connection, "GUILD_CREATE", this.discord.guildPayload());
    this.identifiedAt = Date.now();
    this.markReady();
  }

  private dispatchAll(event: string, data: unknown) {
    for (const connection of this.connections) {
      if (connection.identified) {
        this.dispatch(connection, event, data);
      }
    }
  }

  private dispatch(connection: Connection, event: string, data: unknown) {
    connection.sequence += 1;
    this.trace.record("gateway", { dir: "out", op: 0, event, s: connection.sequence });
    this.send(connection, { op: 0, d: data, s: connection.sequence, t: event });
  }

  private send(connection: Connection, payload: unknown) {
    if (connection.socket.readyState === connection.socket.OPEN) {
      connection.socket.send(JSON.stringify(payload));
    }
  }
}
