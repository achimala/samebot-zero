import ffmpeg from "@ffmpeg-installer/ffmpeg";
import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ScriptedBrain, type BrainScript } from "./brain";
import { FakeDiscord, type FakeMessage } from "./discord";
import { FakeGateway } from "./gateway";
import { FakeGitHub, type FakeGitHubOptions } from "./github";
import { FakeRest } from "./rest";
import { snowflake } from "./snowflake";
import { Trace } from "./trace";

export interface FakecordOptions {
  /** Override a hosted session response, falling through to fixtures on undefined. */
  agent?: (path: string, body: unknown) => unknown;
  oauthUser?: string;
  port?: number;
  host?: string;
  /** Extra ms before a route is handled, by route name or prefix ("typing", "message", "*"). */
  latency?: Record<string, number>;
  tracePath?: string;
  /** Authenticate the loopback gateway and Discord REST, disable control and recording. */
  trialToken?: string;
  brainScript?: BrainScript;
  /** Probability answered for each decisions question, by name. Default 0 (fail closed). */
  decisions?: Record<string, number>;
  /** Lines the fake Render API returns for samebot's prod logs. */
  renderLogs?: FakeRenderLog[];
  /** PRs the fake GitHub API (for the Merge and Revert buttons) knows. */
  github?: FakeGitHubOptions;
  /** Optional coding job diagram alongside both MP4s. */
  diagram?: Buffer;
  botId?: string;
  guildId?: string;
  mainChannelId?: string;
}

export interface FakeRenderLog {
  /** How long before the request the line was logged. */
  minutesAgo?: number;
  level?: number;
  msg: string;
  err?: string;
  reason?: string;
}

export const DEFAULT_IDS = {
  botId: "1100000000000000001",
  guildId: "1100000000000000002",
  mainChannelId: "1100000000000000003",
};

/**
 * fakecord: a local Discord (REST under /api/v10, gateway at /gateway), a
 * Responses simulator under /v1, stubs for Supabase and decisions, and
 * a control API under /_fakecord for agents and scenarios.
 */
export class Fakecord {
  db?: Awaited<ReturnType<typeof import("./database").temporaryDb>>;
  async startDb() {
    this.db = await (await import("./database")).temporaryDb();
  }
  readonly trace: Trace;
  discord!: FakeDiscord;
  gateway!: FakeGateway;
  rest!: FakeRest;
  brain: ScriptedBrain;
  github: FakeGitHub;
  private server: Server | undefined;
  private lastActivityAt = Date.now();
  private inFlight = 0;
  url = "";
  private decisions: Record<string, number>;
  readonly claudeRuns: { id: string; user: string; cap: string; task: string }[] = [];
  claudeBusy = false;
  geminiFailure = false;
  readonly references = new Map<string, Buffer>();
  private latency: Record<string, number>;
  unknownRoutes: string[] = [];

  get privateTrial() {
    return !!this.options.trialToken;
  }

  constructor(private readonly options: FakecordOptions = {}) {
    if (options.trialToken && (options.tracePath || options.host)) throw new Error("Private trials require unrecorded loopback");
    this.trace = new Trace(options.tracePath, !!options.trialToken);
    this.brain = new ScriptedBrain(options.brainScript ?? {}, this.trace, () => this.touch());
    this.github = new FakeGitHub(options.github ?? {}, this.trace);
    this.decisions = options.decisions ?? {};
    this.latency = options.latency ?? {};
  }

  async start(): Promise<string> {
    const server = createServer((request, response) => {
      void this.route(request, response).catch((error: unknown) => {
        if (!this.options.trialToken) console.error("[fakecord] handler failed", error);
        if (!response.headersSent) {
          response.writeHead(500, { "content-type": "application/json" });
        }
        response.end(JSON.stringify({ message: "fakecord error", code: 0 }));
      });
    });
    this.server = server;
    await new Promise<void>((resolve) =>
      server.listen(this.options.port ?? 0, this.options.host ?? "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;

    this.discord = new FakeDiscord(
      {
        botId: this.options.botId ?? DEFAULT_IDS.botId,
        guildId: this.options.guildId ?? DEFAULT_IDS.guildId,
        mainChannelId: this.options.mainChannelId ?? DEFAULT_IDS.mainChannelId,
        baseUrl: this.url,
      },
      this.trace,
    );
    this.rest = new FakeRest(this.discord, this.trace);
    this.gateway = new FakeGateway(this.discord, this.trace, () => this.touch(), this.options.trialToken);
    server.on("upgrade", (request, socket, head) => {
      if (request.url?.startsWith("/gateway")) {
        this.gateway.handleUpgrade(request, socket, head);
      } else if (request.url === "/v1/responses") {
        this.brain.upgrade(request, socket, head);
      } else {
        socket.destroy();
      }
    });
    this.trace.record("fakecord.start", {
      url: this.url,
      latency: this.latency,
      botId: this.discord.bot.id,
      guildId: this.discord.guildId,
      mainChannelId: this.options.mainChannelId ?? DEFAULT_IDS.mainChannelId,
    });
    return this.url;
  }

  async stop() {
    this.trace.record("fakecord.stop");
    await this.db?.stop();
    this.brain.close();
    this.gateway.close();
    await new Promise<void>((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  setLatency(latency: Record<string, number>) {
    this.latency = latency;
  }

  setDecisions(decisions: Record<string, number>) {
    this.decisions = decisions;
  }

  // ---- what fake users do -------------------------------------------------

  /** replyTo ("last", "last-bot" or an id) makes it a Discord reply, without pinging the replied user. */
  say(
    channelRef: string,
    userRef: string,
    content: string,
    files: Array<{ name: string; data: Buffer; contentType: string }> = [],
    replyTo?: string,
  ) {
    const channel = this.discord.channelOrCreate(channelRef);
    const user = this.discord.user(userRef);
    const attachments = files.map((file) => this.discord.storeFile(channel.id, file.name, file.data, file.contentType));
    const reply_to = replyTo ? this.resolveMessageId(channel.id, replyTo) : undefined;
    this.trace.record("user.say", {
      channelId: channel.id,
      user: user.username,
      content,
      ...(reply_to && { replyTo: reply_to }),
    });
    this.touch();
    return this.discord.createMessage(channel.id, user, { content, attachments, ...(reply_to && { reply_to }) });
  }

  /** A fake user starts a thread in a channel, from a message or not. */
  startThread(channelRef: string, userRef: string, name: string, fromRef?: string) {
    const channel = this.discord.channelOrCreate(channelRef);
    const user = this.discord.user(userRef);
    this.touch();
    return this.discord.startThread(
      channel.id,
      name,
      user.id,
      fromRef ? this.resolveMessageId(channel.id, fromRef) : undefined,
    );
  }

  react(channelRef: string, userRef: string, messageId: string, emoji: string) {
    const channel = this.discord.channelOrCreate(channelRef);
    this.touch();
    return this.discord.addReaction(
      channel.id,
      this.resolveMessageId(channel.id, messageId),
      this.discord.user(userRef),
      emoji,
    );
  }

  unreact(channelRef: string, userRef: string, messageId: string, emoji: string) {
    const channel = this.discord.channelOrCreate(channelRef);
    this.touch();
    return this.discord.removeReaction(
      channel.id,
      this.resolveMessageId(channel.id, messageId),
      this.discord.user(userRef),
      emoji,
    );
  }

  /** A fake user clicks a button (or picks from a select) on a message. */
  click(channelRef: string, userRef: string, messageRef: string, customId: string, values?: string[]) {
    const channel = this.discord.channelOrCreate(channelRef);
    const user = this.discord.user(userRef);
    const message = this.discord.findMessage(channel.id, this.resolveMessageId(channel.id, messageRef));
    if (!message) {
      throw new Error(`no message ${messageRef} in #${channel.name}`);
    }
    const interaction = this.newInteraction(channel.id, user, customId, message.id);
    this.trace.record("interaction", {
      kind: "component",
      channelId: channel.id,
      user: user.username,
      customId,
      messageId: message.id,
    });
    this.touch();
    this.discord.emit("dispatch", "INTERACTION_CREATE", {
      ...this.interactionBase(interaction.id, interaction.token, channel.id, user),
      type: 3,
      message: this.discord.publicMessage(message),
      data: { custom_id: customId, component_type: values ? 3 : 2, ...(values && { values }) },
    });
    return interaction;
  }

  /** Submit the last Edit image modal from this user. */
  editImage(channelRef: string, userRef: string, prompt: string, mode?: string) {
    const channel = this.discord.channelOrCreate(channelRef);
    const user = this.discord.user(userRef);
    const last = [...this.trace.events]
      .reverse()
      .find(
        (event) =>
          event.kind === "interaction.modal" &&
          [...this.rest.interactions.values()].some(
            (i) => i.user.id === user.id && i.channelId === channel.id && i.id === event.interactionId,
          ),
      );
    type Input = { type: number; custom_id: string; value?: string; options?: { value: string; default?: boolean }[] };
    const modal = last?.modal as { custom_id?: string; components?: { component?: Input; components?: Input[] }[] };
    const key = modal?.custom_id;
    if (!key) throw new Error("No open edit modal");
    const components = modal.components?.map((row) => {
      const field = row.component ?? row.components?.[0];
      if (!field) throw new Error("Empty form field");
      const { type, custom_id } = field;
      const entry = type === 3
        ? { type, custom_id, values: [mode ?? field.options?.find(o => o.default)?.value ?? field.options?.[0]?.value] }
        : { type, custom_id, value: custom_id.includes("prompt") ? prompt : field.value ?? "" };
      return row.component ? {type:18, component:entry} : {type:1, components:[entry]};
    });
    const interaction = this.newInteraction(channel.id, user, key);
    this.touch();
    this.discord.emit("dispatch", "INTERACTION_CREATE", {
      ...this.interactionBase(interaction.id, interaction.token, channel.id, user),
      type: 5,
      data: {
        custom_id: key,
        components,
      },
    });
  }

  /** A fake user runs a slash command the bot registered. */
  slash(channelRef: string, userRef: string, name: string, options: Record<string, string> = {}) {
    const channel = this.discord.channelOrCreate(channelRef);
    const user = this.discord.user(userRef);
    const command = this.discord.commands.get(name.replace(/^\//, ""));
    if (!command) {
      throw new Error(`the bot hasn't registered /${name}`);
    }
    const defined = (command.options ?? []) as Array<{ name: string; type: number }>;
    const interaction = this.newInteraction(channel.id, user, String(command.name));
    this.trace.record("interaction", {
      kind: "slash",
      channelId: channel.id,
      user: user.username,
      command: command.name,
      options,
    });
    this.touch();
    this.discord.emit("dispatch", "INTERACTION_CREATE", {
      ...this.interactionBase(interaction.id, interaction.token, channel.id, user),
      type: 2,
      data: {
        id: command.id,
        name: command.name,
        type: 1,
        guild_id: this.discord.guildId,
        resolved: {
          attachments: Object.fromEntries(
            this.discord
              .channelMessages(channel.id)
              .flatMap((m) => m.attachments)
              .filter((file) => Object.values(options).includes(file.id))
              .map((file) => [file.id, file]),
          ),
        },
        options: Object.entries(options).map(([key, value]) => {
          const type = defined.find((option) => option.name === key)?.type ?? 3;
          return {
            name: key,
            type,
            value: type === 4 || type === 10 ? Number(value) : type === 5 ? value === "true" : value,
          };
        }),
      },
    });
    return interaction;
  }

  /** Messages in a channel, oldest first. */
  read(channelRef: string, limit = 20): FakeMessage[] {
    const channel = this.discord.findChannel(channelRef);
    return channel ? this.discord.channelMessages(channel.id).slice(-limit) : [];
  }

  /**
   * Resolves once nothing has happened for `quietMs`: no requests in flight,
   * no scripted brain turn running and (unless ignoreTyping) the bot not
   * shown as typing.
   */
  async waitIdle(options: { quietMs?: number; timeoutMs?: number; ignoreTyping?: boolean } = {}) {
    const quiet = options.quietMs ?? 1500;
    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    for (;;) {
      const botTyping =
        !options.ignoreTyping && this.discord.typingNow().some((key) => key.endsWith(`:${this.discord.bot.id}`));
      if (this.inFlight === 0 && this.brain.busy === 0 && !botTyping && Date.now() - this.lastActivityAt >= quiet) {
        return true;
      }
      if (Date.now() > deadline) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private resolveMessageId(channelId: string, ref: string): string {
    const list = this.discord.channelMessages(channelId);
    if (ref === "last") {
      return list.at(-1)?.id ?? "";
    }
    if (ref.startsWith("button:")) {
      // The newest message carrying a button with this custom id.
      const customId = ref.slice("button:".length);
      const withButton = list
        .filter((message) => JSON.stringify(message.components).includes(JSON.stringify(customId)))
        .at(-1);
      return withButton?.id ?? list.filter((message) => message.author.bot).at(-1)?.id ?? "";
    }
    if (ref === "last-bot") {
      return list.filter((message) => message.author.bot).at(-1)?.id ?? "";
    }
    return ref;
  }

  private newInteraction(
    channelId: string,
    user: ReturnType<FakeDiscord["user"]>,
    name: string,
    sourceMessageId?: string,
  ) {
    const interaction = {
      id: snowflake(),
      token: `fakecord-token-${snowflake()}`,
      channelId,
      user,
      name,
      ...(sourceMessageId && { sourceMessageId }),
    };
    this.rest.interactions.set(interaction.token, interaction);
    return interaction;
  }

  private interactionBase(id: string, token: string, channelId: string, user: ReturnType<FakeDiscord["user"]>) {
    const channel = this.discord.channels.get(channelId);
    return {
      id,
      token,
      application_id: this.discord.bot.id,
      guild_id: this.discord.guildId,
      channel_id: channelId,
      channel,
      member: { ...this.discord.member(user), permissions: "2251799813685247" },
      version: 1,
      app_permissions: "2251799813685247",
      locale: "en-US",
      guild_locale: "en-US",
      entitlements: [],
      authorizing_integration_owners: { "0": this.discord.guildId },
      context: 0,
      attachment_size_limit: 26214400,
    };
  }

  private touch() {
    this.lastActivityAt = Date.now();
  }

  // ---- HTTP ---------------------------------------------------------------

  private async route(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", this.url);
    const body = await readBody(request);
    const path = url.pathname;

    if (this.options.trialToken && (!path.startsWith("/api/v10/") ||
        request.headers.authorization !== "Bot " + this.options.trialToken)) {
      return json(response, 403, {});
    }
    if (path.startsWith("/_fakecord/")) {
      await this.control(path.slice("/_fakecord/".length), url.searchParams, body, response);
      return;
    }

    this.inFlight += 1;
    this.touch();
    try {
      if (path.startsWith("/tweets/")) {
        if (path === "/tweets/fx/status/101") {
          return json(response, 200, { code: 200, tweet: {
            id: "101", text: "The observatory opens at dusk.",
            quote: { id: "99", text: "Bring binoculars." },
            media: { all: [{ url: "https://pbs.twimg.com/media/sky.jpg" }] },
          } });
        }
        if (path === "/tweets/fx/status/103") {
          response.writeHead(302, { location: "/tweets/fx/status/101" });
          return response.end();
        }
        if (path === "/tweets/vx/Twitter/status/103") {
          response.writeHead(200, { "content-type": "application/json" });
          response.write(" ".repeat(600_000));
          return response.end("{}");
        }
        if (path === "/tweets/fx/status/102") return json(response, 503, {});
        if (path === "/tweets/vx/Twitter/status/102") {
          return json(response, 200, { tweetID: "102", text: "Admission is free." });
        }
        return json(response, 404, {});
      }
      if (path === "/identity/oauth2/authorize") {
        // Only for a local browser rehearsal. Never redirect to an external application.
        const redirect = url.searchParams.get("redirect_uri") ?? "";
        const user = this.options.oauthUser;
        if (!user || !/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirect)) return json(response,400,{});
        const params = new URLSearchParams({code:user,state:url.searchParams.get("state") ?? ""});
        response.writeHead(302,{location:redirect+"?"+params}).end();
      } else if (path === "/identity/api/v10/oauth2/token") {
        const params = new URLSearchParams(body.toString());
        if (params.get("client_secret") !== "fixture") return json(response, 400, {});
        json(response, 200, { access_token: params.get("code") });
      } else if (path === "/identity/api/v10/users/@me") {
        const user = this.discord.user(String(request.headers.authorization).slice(7));
        json(response, 200, { id: user.id, username: user.username });
      } else if (path.startsWith("/claude/v1/")) {
        const key = String(request.headers["x-api-key"]);
        if (key === "fixture-denied") return json(response, 403, { error: "private upstream details" });
        if (key === "fixture-throttled") return json(response, 429, {});
        if (key === "fixture-malformed") return json(response, 200, {});
        const user = /^(?:sk-ant-api03-)?fixture-(alice|bob)$/.exec(key)?.[1];
        if (!user) return json(response, 401, {});
        const endpoint = path.slice("/claude/v1/".length);
        const session = url.searchParams.get("scope_id") ?? endpoint.split("/")[1];
        if (endpoint === "agents" && request.method === "GET") return json(response, 200, { data: [] });
        if (endpoint === "sessions") {
          const data = JSON.parse(body.toString());
          const id = "run_" + this.claudeRuns.length;
          this.claudeRuns.push({ id, user, cap: data.budget.max_list_cost.amount, task: data.initial_events[0].content[0].text });
          this.trace.record("claude", { id, user });
          return json(response, 200, { id, status: "running" });
        }
        if (endpoint.startsWith("sessions/") || (endpoint === "files" && request.method === "GET")) {
          if (!this.claudeRuns.some((run) => run.id === session && run.user === user)) return json(response, 403, {});
          if (endpoint === "files") return json(response, 200, { data: ["before.mp4","after.mp4","change.json"].map(filename => ({filename,id:filename})) });
          return json(response, 200, { status: this.claudeBusy ? "running" : "idle", usage: { list_cost: { amount: "22", currency:"USD" } } });
        }
        if (endpoint.endsWith("change.json/content")) return json(response, 200, {title:"sample fix",summary:"tested",files:[{path:"rust/chat.rs",content:"// synthetic"}]});
        if (endpoint.endsWith(".mp4/content")) {
          response.end(execFileSync(ffmpeg.path, ["-loglevel","error","-f","lavfi","-i","color=c=blue:s=64x64","-t","1","-c:v","libx264","-movflags","frag_keyframe+empty_moov","-f","mp4","pipe:1"]));
          return;
        }
        if (endpoint === "files" && !body.includes("fixture")) return json(response,400,{});
        json(response,200,{id:"fixture_"+endpoint});
      } else if (path.startsWith("/api/")) {
        await this.discordRest(request, url, body, response);
      } else if (path.startsWith("/attachments/")) {
        const file = this.discord.files.get(decodeURIComponent(path.slice("/attachments/".length)));
        if (!file) {
          response.writeHead(404).end();
        } else {
          response
            .writeHead(200, { "content-type": file.contentType, "content-length": file.data.length })
            .end(file.data);
        }
      } else if (path === "/interactions") {
        const { response_format, input, generation_config } = JSON.parse(body.toString());
        const { type } = response_format;
        const format =
          type === "video"
            ? ["-t", "2", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4"]
            : ["-frames:v", "1", "-vcodec", response_format.mime_type === "image/jpeg" ? "mjpeg" : "png", "-f", "image2pipe"];
        const data = execFileSync(ffmpeg.path, [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=s=64x64:r=12",
          ...format,
          "pipe:1",
        ]).toString("base64");
        this.trace.record("gemini", {
          type,
          format: response_format,
          thinking: generation_config?.thinking_level,
          prompt: input.filter((p: { type: string }) => p.type === "text").map((p: { text:string }) => p.text).join("\n"),
          references: input.filter((p: { type: string }) => p.type === "image").length,
        });
        if (this.geminiFailure) json(response, 200, { status: "failed", error: { message: "quota" } });
        else json(response, 200, { status: "completed", steps: [{ type: "model_output", content: [{ type, data }] }] });
      } else if (path.startsWith("/v1/agents/sessions")) {
        this.trace.record("agent", { path });
        const scripted = this.options.agent?.(path, body.length ? JSON.parse(body.toString()) : null);
        if (scripted !== undefined) return json(response, 200, scripted);
        if (path.endsWith("/sessions")) {
          const { metadata, environment, spend_control, expires_after } = JSON.parse(body.toString());
          json(response, 200, {
            id: (environment.files ? "code_" : "background_") + metadata.samebot_job,
            environment: { id: "fixture", type: environment.type, network: environment.network },
            spend_control, expires_after,
          });
        } else if (path.endsWith("/turns")) {
          json(response, 200, { data: [{ status: "completed" }] });
        } else if (path.endsWith("/artifacts")) {
          const outputs = ["after.mp4", "before.html", "change.json", "before.mp4"];
          if (this.options.diagram) outputs.unshift("diagram.png");
          json(response, 200, {
            data: path.includes("code_")
              ? outputs.map((id) => ({ id, path: "/workspace/outputs/" + id }))
              : [],
          });
        } else if (path.endsWith("/items")) {
          json(response, 200, {
            data: [
              { role: "assistant", type: "message", content: [{ type: "output_text", text: "task finished" }] },
            ],
          });
        } else if (path.endsWith("/change.json/content")) {
          json(response, 200, {
            title: "sample fix",
            summary: "tested",
            files: [{ path: "rust/main.rs", content: "fn main(){}" }],
          });
        } else if (path.endsWith(".mp4/content")) {
          const color = path.endsWith("/before.mp4/content") ? "red" : "green";
          response.end(execFileSync(ffmpeg.path, [
            "-loglevel", "error", "-f", "lavfi", "-i", `color=c=${color}:s=64x64`,
            "-t", "1", "-c:v", "libx264", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1",
          ]));
        } else if (path.endsWith("/diagram.png/content")) {
          response.end(this.options.diagram);
        } else if (path.endsWith(".html/content")) {
          response.end("<html>replay</html>");
        } else json(response, 200, { status: "idle", usage: {}, spend_control: { consumed: 3 } });
      } else if (/^\/v1\/containers\/cntr_resp_\d+\/files$/.test(path)) {
        const files = this.brain.files.get(path.split("/")[3]!) ?? [];
        // One file per page exercises the cursor even in small scenarios.
        const after = url.searchParams.get("after");
        const start = after ? files.findIndex((file) => file.id === after) + 1 : 0;
        json(response, 200, { data: files.slice(start, start + 1), has_more: start + 1 < files.length });
      } else if (/^\/v1\/containers\/cntr_resp_\d+\/files\/file_\d+\/content$/.test(path)) {
        this.trace.record("computer.download", { path });
        response.end("9876");
      } else if (path === "/v1/responses") {
        const result = await this.brain.reply(JSON.parse(body.toString()), true);
        json(response, result && "error" in result ? 400 : 200, result);
      } else if (path.startsWith("/github/")) {
        const method = request.method ?? "GET";
        const answer = this.github.handle(method, path.slice("/github".length), url.searchParams, body);
        this.trace.record("github", { method, path: path.slice("/github".length), status: answer?.status ?? 404 });
        if (!answer) {
          this.unknown("github", method, path);
          json(response, 404, { message: "fakecord: unknown GitHub route" });
        } else if (answer.raw) {
          response.writeHead(answer.status, { "content-type": "application/octet-stream" }).end(answer.raw);
        } else {
          json(response, answer.status, answer.body);
        }
      } else if (path.startsWith("/render/v1/")) {
        this.answerRender(path.slice("/render/v1".length), url.searchParams, response);
      } else if (path === "/decisions") {
        this.answerDecisions(body, response);
      } else if (path.startsWith("/supabase/storage/v1/object/")) {
        const key = decodeURIComponent(path.slice("/supabase/storage/v1/object/".length));
        this.trace.record("storage", { key, method: request.method });
        if (key === "list/reference-images") {
          const { prefix, offset = 0, limit = 100 } = JSON.parse(body.toString());
          const files = [...this.references.keys()].map((k) => k.split("/"));
          const rows = prefix
            ? files.filter((parts) => parts[1] === prefix).map((parts) => ({ name: parts[2], id: "file" }))
            : [...new Set(files.map((parts) => parts[1]))].map((name) => ({ name, id: null }));
          json(response, 200, rows.slice(offset, offset + limit));
        } else if (request.method === "POST") {
          this.references.set(key, body);
          json(response, 200, { Key: key });
        } else if (this.references.has(key)) {
          response.end(this.references.get(key));
        } else {
          json(response, 404, { message: "No such reference" });
        }
      } else {
        this.unknown("other", request.method ?? "GET", path);
        json(response, 404, { message: "fakecord: unknown route" });
      }
    } finally {
      this.inFlight -= 1;
      this.touch();
    }
  }

  private async discordRest(request: IncomingMessage, url: URL, body: Buffer, response: ServerResponse) {
    const method = request.method ?? "GET";
    const path = url.pathname.replace(/^\/api(\/v\d+)?/, "");
    const matched = this.rest.match(method, path);
    if (!matched) {
      this.unknown("discord", method, path);
      json(response, 404, { message: `fakecord doesn't implement ${method} ${path}`, code: 0 });
      return;
    }
    const latencyMs = this.latencyFor(matched.route.name);
    const startedAt = Date.now();
    if (latencyMs > 0) {
      // Before handling: the request reaches "Discord" late, as on a slow network.
      await new Promise((resolve) => setTimeout(resolve, latencyMs));
    }
    const result = await this.rest.handle(
      { method, path, query: url.searchParams, headers: request.headers, body },
      matched,
    );
    this.trace.record("rest", {
      method,
      path,
      route: matched.route.name,
      status: result.status,
      latencyMs,
      sentAt: startedAt - this.trace.startedAt,
      ms: Date.now() - startedAt,
    });
    if (result.status === 204) {
      response.writeHead(204).end();
    } else {
      json(response, result.status, result.body);
    }
  }

  private latencyFor(route: string): number {
    for (const [key, ms] of Object.entries(this.latency)) {
      if (key === route || route.startsWith(`${key}.`)) {
        return ms;
      }
    }
    return this.latency["*"] ?? 0;
  }

  private unknown(area: string, method: string, path: string) {
    const line = `${method} ${path}`;
    this.unknownRoutes.push(line);
    this.trace.record("unknown-route", { area, method, path });
    if (!this.options.trialToken) console.error(`\x1b[41m\x1b[97m[fakecord] UNKNOWN ${area.toUpperCase()} ROUTE: ${line}\x1b[0m`);
  }

  /** Render's logs and events endpoints, from the scenario's renderLogs. */
  private answerRender(path: string, query: URLSearchParams, response: ServerResponse) {
    this.trace.record("render", { path, query: Object.fromEntries(query) });
    const now = Date.now();
    if (path === "/logs") {
      const levels = query.getAll("level");
      const logs = (this.options.renderLogs ?? [])
        .map((line, index) => {
          const level = line.level ?? 30;
          const name = level >= 50 ? "error" : level >= 40 ? "warn" : "info";
          return {
            id: `log-${index}`,
            timestamp: new Date(now - (line.minutesAgo ?? 1) * 60_000).toISOString(),
            labels: [{ name: "level", value: name }],
            message: JSON.stringify({ level, msg: line.msg, reason: line.reason, ...(line.err && { err: { message: line.err } }) }),
            name,
          };
        })
        .filter((log) => levels.length === 0 || levels.includes(log.name))
        .map(({ name: _name, ...log }) => log)
        .reverse();
      json(response, 200, { hasMore: false, logs });
    } else if (/^\/services\/[^/]+\/events$/.test(path)) {
      json(response, 200, [
        {
          event: {
            id: "evt-1",
            timestamp: new Date(now - 3_600_000).toISOString(),
            type: "deploy_ended",
            details: { status: "succeeded" },
          },
        },
      ]);
    } else {
      this.unknown("render", "GET", path);
      json(response, 404, { message: "fakecord: unknown Render route" });
    }
  }

  private answerDecisions(body: Buffer, response: ServerResponse) {
    const request = JSON.parse(body.toString("utf8") || "{}") as {
      questions?: Record<string, { type: string; criteria?: Record<string, unknown> }>;
    };
    const answers: Record<string, unknown> = {};
    for (const [name, question] of Object.entries(request.questions ?? {})) {
      const probability = this.decisions[name] ?? 0;
      if (question.type === "choice") {
        const keys = Object.keys(question.criteria ?? {});
        const choice = name === "key_message"
          ? (probability ? keys.find((key) => key !== "none") : "none") ?? "none"
          : keys[0] ?? "";
        const confidence = choice === "none" || !probability ? 1 : probability;
        answers[name] = { type: "choice", choice, confidence, probabilities: { [choice]: confidence } };
      } else {
        answers[name] = { type: "noul", noul: probability };
      }
    }
    this.trace.record("decisions", { answers, request });
    json(response, 200, { model: "fakecord", answers, usage: { input_tokens: 0, output_tokens: 0 } });
  }

  private async control(command: string, query: URLSearchParams, body: Buffer, response: ServerResponse) {
    const input = body.length > 0 ? (JSON.parse(body.toString("utf8")) as Record<string, unknown>) : {};
    const text = (key: string) => String(input[key] ?? query.get(key) ?? "");
    try {
      switch (command) {
        case "state":
          json(response, 200, {
            url: this.url,
            ready: this.gateway.identifiedAt !== null,
            channels: [...this.discord.channels.values()].map((channel) => ({
              id: channel.id,
              name: channel.name,
              type: channel.type,
            })),
            typing: this.discord.typingNow(),
            commands: [...this.discord.commands.keys()],
            unknownRoutes: this.unknownRoutes,
          });
          return;
        case "say": {
          const files = ((input.files ?? []) as Array<{ name: string; base64: string; contentType: string }>).map(
            (file) => ({
              name: file.name,
              data: Buffer.from(file.base64, "base64"),
              contentType: file.contentType,
            }),
          );
          const message = this.say(text("channel"), text("user"), text("content"), files);
          json(response, 200, this.discord.forTrace(message));
          return;
        }
        case "react":
          json(response, 200, { ok: this.react(text("channel"), text("user"), text("message"), text("emoji")) });
          return;
        case "click": {
          const values = Array.isArray(input.values) ? input.values.map(String) : undefined;
          const interaction = this.click(text("channel"), text("user"), text("message"), text("customId"), values);
          json(response, 200, { interactionId: interaction.id });
          return;
        }
        case "slash": {
          const interaction = this.slash(
            text("channel"),
            text("user"),
            text("command"),
            (input.options ?? {}) as Record<string, string>,
          );
          json(response, 200, { interactionId: interaction.id });
          return;
        }
        case "read":
          json(
            response,
            200,
            this.read(text("channel"), Number(query.get("limit") ?? input.limit ?? 20)).map((message) =>
              this.discord.forTrace(message),
            ),
          );
          return;
        case "wait-idle": {
          const idle = await this.waitIdle({
            quietMs: Number(query.get("quiet") ?? input.quiet ?? 1500),
            timeoutMs: Number(query.get("timeout") ?? input.timeout ?? 120_000),
            ignoreTyping: (query.get("ignoreTyping") ?? String(input.ignoreTyping ?? "")) === "true",
          });
          json(response, idle ? 200 : 408, { idle });
          return;
        }
        case "ready":
          await Promise.race([
            this.gateway.ready,
            new Promise((resolve) => setTimeout(resolve, Number(query.get("timeout") ?? 60_000))),
          ]);
          json(response, this.gateway.identifiedAt ? 200 : 408, { ready: this.gateway.identifiedAt !== null });
          return;
        case "brain":
          this.brain.setScript(input as BrainScript);
          json(response, 200, { ok: true });
          return;
        case "latency":
          this.setLatency(input as Record<string, number>);
          json(response, 200, { ok: true });
          return;
        case "decisions":
          this.setDecisions(input as Record<string, number>);
          json(response, 200, { ok: true });
          return;
        case "mark":
          this.trace.record("scenario.step", { label: text("label") });
          json(response, 200, { ok: true });
          return;
        default:
          json(response, 404, { error: `unknown control command ${command}` });
      }
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  }
}

function json(response: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  response.end(text);
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}
