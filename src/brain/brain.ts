import { createHash } from "node:crypto";
import type { AgentCreateParams } from "@anthropic-ai/sdk/resources/beta/agents/agents";
import type {
  BetaManagedAgentsEnvironmentVariableCreateParams,
  BetaManagedAgentsEnvironmentVariableUpdateParams,
} from "@anthropic-ai/sdk/resources/beta/vaults/credentials";
import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import type { Logger } from "pino";
import { Agent as HttpAgent, fetch as undiciFetch } from "undici";
import {
  AGENT_SYSTEM,
  BRAIN_MODEL,
  BRAIN_NAME,
  CUSTOM_TOOLS,
  INSTRUCTIONS,
  REPO_PATH,
  REPO_URL,
  SESSION_BUDGET_CENTS,
} from "./config";
import { composeTurn, type RecallItem } from "./input";
import type { SessionStore } from "./session-store";

const MAX_STREAM_RECONNECTS = 20;
const TYPING_INTERVAL_MS = 8000;
/** Stop showing "typing" if nothing comes back for this long. */
const TYPING_TIMEOUT_MS = 3 * 60_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/**
 * Each instruction update is appended to a session's context, so after this
 * many the session is rolled over (with a handoff) instead.
 */
const MAX_INSTRUCTION_UPDATES = 8;
/** How long a session being replaced gets to save its notes. */
const HANDOFF_TIMEOUT_MS = 3 * 60_000;
const MEMORY_PATH = `/mnt/memory/${BRAIN_NAME}`;
/** A chat session is handed off and replaced once it has spent this share of its budget. */
const RETIRE_AT_BUDGET_SHARE = 0.9;

const AGENT_TOOLS = [
  {
    type: "agent_toolset_20260401" as const,
    // Unattended: nobody is there to approve tool calls, and the
    // sandbox holds no secrets (vault credentials are injected at egress).
    default_config: { enabled: true, permission_policy: { type: "always_allow" as const } },
  },
  ...CUSTOM_TOOLS,
];

const version = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);
/** Recorded in each session's metadata, to tell when a live session needs updating. */
export const INSTRUCTIONS_VERSION = version(INSTRUCTIONS);
export const TOOLS_VERSION = version(AGENT_TOOLS);

/**
 * Secrets the sandbox can use without seeing them. Render's key is not one of
 * them: Render keys can't be limited to reading, so the gateway reads logs for
 * the brain instead (the read_logs tool).
 */
export interface BrainSecrets {
  githubToken?: string;
}

/** Credentials earlier versions put in the vault that must not be there any more. */
const RETIRED_SECRETS = ["RENDER_API_KEY"];

export interface SessionOptions {
  /** Spending cap in US cents; default SESSION_BUDGET_CENTS. */
  budgetCents?: string;
  /** What to do when the cap is hit: start a fresh session (chat channels) or stop (jobs). */
  onBudget?: "replace" | "stop";
  /** Mount the samebot repo in the sandbox (self-fix jobs). Fixed when the session is created. */
  mountRepo?: boolean;
}

/** Memory that goes in with a turn, besides the chat itself. */
export interface TurnMemory {
  /** Core notes. Sent only when `version` differs from what the session last got. */
  core?: { version: string; text: string } | null;
  /** Looked-up memories. Items the session already got are dropped. */
  recall?: RecallItem[];
}

export interface OutputFile {
  name: string;
  data: Buffer;
}

/** How a channel's session talks back to the chat. */
export interface ChannelIO {
  say(text: string): Promise<void>;
  sendFiles(files: OutputFile[]): Promise<void>;
  typing(): Promise<void>;
  runTool(name: string, input: Record<string, unknown>): Promise<string>;
  /** Called when the agent finishes a turn and goes idle. */
  turnEnded?(): void;
}

export type SessionEvent = Awaited<
  ReturnType<Anthropic["beta"]["sessions"]["events"]["stream"]>
> extends AsyncIterable<infer E>
  ? E
  : never;

interface Setup {
  agentId: string;
  environmentId: string;
  memoryStoreId: string;
  vaultId: string | null;
}

/**
 * samebot's brain: one long-lived Claude Managed Agents session per chat
 * channel, each with its own persistent sandbox. Messages go in as
 * user.message events; a stream that stays open for the session's lifetime
 * posts whatever the agent says, whenever it says it (including results of
 * background work that finishes later).
 *
 * Sessions outlive deploys. A session keeps the agent version it was created
 * with, so the agent's own prompt only points at the instructions, which are
 * sent into the session as a system message and sent again when they change.
 * New tools are swapped into live sessions. Only a model change, or too many
 * instruction updates, replaces a session, and the old one first saves what
 * matters to long-term memory.
 */
export class Brain {
  readonly client: Anthropic;
  private setup: Promise<Setup> | undefined;
  private readonly sessions = new Map<string, ChannelSession>();

  constructor(
    private readonly apiKey: string | undefined,
    private readonly store: SessionStore,
    private readonly secrets: BrainSecrets,
    private readonly logger: Logger,
  ) {
    // A short timeout with retries: a connection that hangs is retried
    // instead of stalling the channel. For streams it only covers getting
    // the response started, not how long the stream stays open.
    this.client = this.newClient();
  }

  /**
   * A client with its own connection pool. Each event stream gets one: on
   * Node's shared pool, other requests hang while a stream is open.
   */
  newClient() {
    const dispatcher = new HttpAgent();
    const options = {
      timeout: 30_000,
      maxRetries: 4,
      fetch: undiciFetch as unknown as typeof fetch,
      fetchOptions: { dispatcher } as unknown as ClientOptions["fetchOptions"],
    };
    return new Anthropic(this.apiKey ? { apiKey: this.apiKey, ...options } : options);
  }

  /** Sends text to the channel's session, creating the session if needed. */
  async send(
    channelKey: string,
    title: string,
    text: string,
    io: ChannelIO,
    options: SessionOptions = {},
    memory: TurnMemory = {},
  ) {
    let session = this.sessions.get(channelKey);
    if (!session) {
      session = new ChannelSession(this, channelKey, title, io, this.logger, options);
      this.sessions.set(channelKey, session);
    }
    await session.send(text, memory);
  }

  /** Archives a channel's session (a finished job's, say) and forgets it. */
  async archive(channelKey: string) {
    const sessionId = this.sessions.get(channelKey)?.liveSessionId() ?? (await this.store.get(channelKey));
    this.sessions.delete(channelKey);
    if (sessionId) {
      await this.client.beta.sessions.archive(sessionId);
    }
  }

  /** The memory store every session gets, which samebot's code also reads. */
  async memoryStoreId(): Promise<string> {
    return (await this.ensureSetup()).memoryStoreId;
  }

  /**
   * When the channel's live session last got chat, or null if it has no live
   * session. After a restart, messages older than this were already sent.
   */
  async lastSentAt(channelKey: string): Promise<number | null> {
    const sessionId = this.sessions.get(channelKey)?.liveSessionId() ?? (await this.store.get(channelKey));
    if (!sessionId) {
      return null;
    }
    const session = await this.client.beta.sessions.retrieve(sessionId).catch(() => null);
    if (!session || session.status === "terminated" || session.archived_at) {
      return null;
    }
    const page = await this.client.beta.sessions.events.list(sessionId, { order: "desc", types: ["user.message"], limit: 1 });
    const last = page.data[0];
    return last && "processed_at" in last && typeof last.processed_at === "string" ? Date.parse(last.processed_at) : null;
  }

  /**
   * Reconnects to sessions under a key prefix that are still working, e.g.
   * self-fix jobs after a restart: nothing else listens to them, so their
   * tool calls and replies would go unanswered. Returns the keys resumed.
   */
  async resume(
    prefix: string,
    open: (channelKey: string) => { title: string; io: ChannelIO; options?: SessionOptions },
  ): Promise<string[]> {
    const resumed: string[] = [];
    for (const channelKey of await this.store.list(prefix)) {
      if (this.sessions.has(channelKey)) {
        continue;
      }
      const { title, io, options } = open(channelKey);
      const session = new ChannelSession(this, channelKey, title, io, this.logger, options);
      try {
        if (await session.resume()) {
          this.sessions.set(channelKey, session);
          resumed.push(channelKey);
        }
      } catch (error) {
        this.logger.warn({ err: error, channelKey }, "Failed to resume brain session");
      }
    }
    return resumed;
  }

  async findSession(channelKey: string): Promise<string | null> {
    return this.store.get(channelKey);
  }

  async createSession(channelKey: string, title: string, options: SessionOptions = {}): Promise<string> {
    const { agentId, environmentId, memoryStoreId, vaultId } = await this.ensureSetup();
    const session = await this.client.beta.sessions.create({
      agent: agentId,
      environment_id: environmentId,
      title: `${BRAIN_NAME}: ${title}`,
      // Instructions go in with the first message (see ChannelSession.send).
      metadata: { samebot_tools: TOOLS_VERSION, samebot_instructions: "none", samebot_updates: "0" },
      budget: {
        type: "limit",
        max_list_cost: { amount: options.budgetCents ?? SESSION_BUDGET_CENTS, currency: "USD" },
      },
      ...(vaultId && { vault_ids: [vaultId] }),
      resources: [
        {
          type: "memory_store",
          memory_store_id: memoryStoreId,
          access: "read_write",
          instructions:
            "samebot's long-term memory, shared across all channels. Keep notes small, one topic per file.",
        },
        ...(options.mountRepo && this.secrets.githubToken
          ? [
              {
                type: "github_repository" as const,
                url: REPO_URL,
                mount_path: REPO_PATH,
                authorization_token: this.secrets.githubToken,
              },
            ]
          : []),
      ],
    });
    await this.store.set(channelKey, session.id);
    this.logger.info({ sessionId: session.id, channelKey }, "Created brain session");
    return session.id;
  }

  private ensureSetup() {
    this.setup ??= this.provision().catch((error: unknown) => {
      this.setup = undefined;
      throw error;
    });
    return this.setup;
  }

  /** Finds samebot's agent, environment, memory store and vault by name, creating or updating them. */
  private async provision(): Promise<Setup> {
    const agentConfig = {
      name: BRAIN_NAME,
      model: { id: BRAIN_MODEL, effort: "medium" as const },
      system: AGENT_SYSTEM,
      tools: AGENT_TOOLS,
      multiagent: {
        type: "multiagent_20261001" as const,
        workflows: { type: "enabled" as const },
      },
    } satisfies AgentCreateParams;

    let agent;
    for await (const candidate of this.client.beta.agents.list()) {
      if (candidate.name === BRAIN_NAME) {
        agent = candidate;
        break;
      }
    }
    if (!agent) {
      agent = await this.client.beta.agents.create(agentConfig);
      this.logger.info({ agentId: agent.id }, "Created brain agent");
    } else {
      // Updates that change nothing don't create a new version.
      const updated = await this.client.beta.agents.update(agent.id, {
        version: agent.version,
        ...agentConfig,
      });
      if (updated.version !== agent.version) {
        this.logger.info({ agentId: agent.id, version: updated.version }, "Updated brain agent");
      }
      agent = updated;
    }

    let environment;
    for await (const candidate of this.client.beta.environments.list()) {
      if (candidate.name === BRAIN_NAME) {
        environment = candidate;
        break;
      }
    }
    environment ??= await this.client.beta.environments.create({
      name: BRAIN_NAME,
      config: { type: "cloud", networking: { type: "unrestricted" } },
    });

    let memoryStore;
    for await (const candidate of this.client.beta.memoryStores.list()) {
      if (candidate.name === BRAIN_NAME) {
        memoryStore = candidate;
        break;
      }
    }
    memoryStore ??= await this.client.beta.memoryStores.create({
      name: BRAIN_NAME,
      description:
        "samebot's own notes about the people in its discord group chat, running jokes, ongoing projects and lessons learned.",
    });

    return {
      agentId: agent.id,
      environmentId: environment.id,
      memoryStoreId: memoryStore.id,
      vaultId: await this.provisionVault(),
    };
  }

  /** Secrets the sandbox can use without seeing them: substituted into requests at egress. */
  private async provisionVault(): Promise<string | null> {
    const wanted = [
      this.secrets.githubToken && {
        name: "GH_TOKEN",
        value: this.secrets.githubToken,
        hosts: ["api.github.com", "github.com", "uploads.github.com"],
      },
    ].filter((secret) => !!secret);

    let vault;
    for await (const candidate of this.client.beta.vaults.list()) {
      if (candidate.display_name === BRAIN_NAME) {
        vault = candidate;
        break;
      }
    }
    if (!vault && wanted.length === 0) {
      return null;
    }
    vault ??= await this.client.beta.vaults.create({ display_name: BRAIN_NAME });

    const existing = new Map<string, string>();
    for await (const credential of this.client.beta.vaults.credentials.list(vault.id)) {
      if (credential.auth.type === "environment_variable") {
        existing.set(credential.auth.secret_name, credential.id);
      }
    }
    // Sessions created earlier still have this vault attached, so take
    // retired secrets out of it rather than just not adding them.
    for (const name of RETIRED_SECRETS) {
      const credentialId = existing.get(name);
      if (credentialId) {
        await this.client.beta.vaults.credentials.delete(credentialId, { vault_id: vault.id });
        existing.delete(name);
        this.logger.info({ secret: name }, "Removed retired secret from the brain's vault");
      }
    }
    if (wanted.length === 0) {
      return null;
    }
    for (const secret of wanted) {
      // `satisfies` makes the compiler reject fields the API doesn't take (a
      // plain object in a variable would slip extra fields past it).
      const settings = {
        type: "environment_variable",
        secret_value: secret.value,
        networking: { type: "limited", allowed_hosts: secret.hosts },
        injection_location: { header: true, body: false },
      } satisfies BetaManagedAgentsEnvironmentVariableUpdateParams;
      const credentialId = existing.get(secret.name);
      if (credentialId) {
        // An update can't rename the secret: the API rejects secret_name here.
        await this.client.beta.vaults.credentials.update(credentialId, {
          vault_id: vault.id,
          auth: settings,
        });
      } else {
        await this.client.beta.vaults.credentials.create(vault.id, {
          display_name: secret.name,
          auth: { ...settings, secret_name: secret.name } satisfies BetaManagedAgentsEnvironmentVariableCreateParams,
        });
      }
    }
    return vault.id;
  }
}

/**
 * One channel's session. Keeps an event stream open for as long as the
 * process runs, so replies to queued messages and results of background
 * workflow runs reach the chat whenever they arrive.
 */
class ChannelSession {
  private sessionId: string | null = null;
  /** What the live session has, from its metadata. */
  private instructionsVersion = "none";
  private instructionUpdates = 0;
  private toolsVersion = TOOLS_VERSION;
  /** Created by this process and not yet sent anything. */
  private fresh = false;
  private streaming = false;
  private readonly seenEvents = new Set<string>();
  private readonly sentFiles = new Set<string>();
  private lastEventAt: string | null = null;
  /** Version of the core notes the session last got. */
  private coreVersion = "none";
  /** Recall items this session already got (since this process started). */
  private readonly recalled = new Set<string>();
  /** Set once the session has spent RETIRE_AT_BUDGET_SHARE of its budget: it's replaced after this turn. */
  private retireAfterTurn = false;
  /** A handoff in progress; nothing is sent until it's done. */
  private retiring: Promise<void> | null = null;
  private typingTimer: NodeJS.Timeout | undefined;
  private typingSince = 0;
  private typingRequest: Promise<void> = Promise.resolve();
  /** Separate from the brain's client so the open stream can't block sends. */
  private readonly streamClient: Anthropic;

  constructor(
    private readonly brain: Brain,
    private readonly channelKey: string,
    private readonly title: string,
    private readonly io: ChannelIO,
    private readonly logger: Logger,
    private readonly options: SessionOptions = {},
  ) {
    this.streamClient = brain.newClient();
  }

  liveSessionId() {
    return this.sessionId;
  }

  async send(text: string, memory: TurnMemory = {}) {
    const sessionId = await this.ensureSession();
    await this.updateTools(sessionId);
    this.startTyping();
    const updating = this.instructionsVersion !== INSTRUCTIONS_VERSION;
    const core = memory.core && memory.core.version !== this.coreVersion ? memory.core : null;
    const recall = (memory.recall ?? []).filter((item) => !this.recalled.has(item.id));
    const chat = this.fresh
      ? `(new session for this channel: your sandbox starts empty, and none of the earlier conversation is here. your notes say what you knew.)\n${text}`
      : text;
    const message = composeTurn({ ...(core && { core: core.text }), chat, recall });
    if (core || recall.length > 0) {
      this.logger.info(
        { sessionId, coreVersion: core?.version, coreChars: core?.text.length ?? 0, recallItems: recall.length, recallChars: recall.reduce((sum, item) => sum + item.text.length, 0) },
        "Sent memory with brain turn",
      );
    }
    await this.brain.client.beta.sessions.events.send(sessionId, {
      events: [
        { type: "user.message", content: [{ type: "text", text: message }] },
        // Must come straight after the message it goes with.
        ...(updating ? [{ type: "system.message" as const, content: [{ type: "text" as const, text: INSTRUCTIONS }] }] : []),
      ],
    });
    this.fresh = false;
    for (const item of recall) {
      this.recalled.add(item.id);
    }
    if (core) {
      this.coreVersion = core.version;
      await this.brain.client.beta.sessions.update(sessionId, { metadata: { samebot_core: core.version } }).catch((error: unknown) => {
        this.logger.warn({ err: error, sessionId }, "Failed to record brain session's core notes");
      });
    }
    if (updating) {
      // A session's first set isn't an update.
      if (this.instructionsVersion !== "none") {
        this.instructionUpdates += 1;
      }
      this.instructionsVersion = INSTRUCTIONS_VERSION;
      this.logger.info({ sessionId, version: INSTRUCTIONS_VERSION, updates: this.instructionUpdates }, "Sent instructions to brain session");
      await this.brain.client.beta.sessions
        .update(sessionId, {
          metadata: { samebot_instructions: INSTRUCTIONS_VERSION, samebot_updates: String(this.instructionUpdates) },
        })
        .catch((error: unknown) => {
          this.logger.warn({ err: error, sessionId }, "Failed to record brain session's instructions");
        });
    }
  }

  /**
   * Picks up a stored session that's still working (running, or waiting on
   * a tool call nobody answered), opens its stream and answers those calls.
   * Returns false, touching nothing, if the session has nothing in flight.
   */
  async resume(): Promise<boolean> {
    const existing = await this.brain.findSession(this.channelKey);
    const session = existing ? await this.brain.client.beta.sessions.retrieve(existing).catch(() => null) : null;
    if (!session || session.status === "terminated" || session.archived_at) {
      return false;
    }
    const pending = await this.unansweredToolCalls(session.id);
    if (session.status !== "running" && pending.length === 0) {
      return false;
    }
    await this.adopt(session);
    await this.ensureSession();
    this.logger.info({ sessionId: session.id, channelKey: this.channelKey, pending: pending.length }, "Resumed brain session");
    for (const event of pending) {
      await this.handle(session.id, event);
    }
    return true;
  }

  private async adopt(session: { id: string; metadata?: Record<string, string> | null }) {
    const metadata = session.metadata ?? {};
    this.sessionId = session.id;
    this.instructionsVersion = metadata.samebot_instructions ?? "none";
    this.instructionUpdates = Number(metadata.samebot_updates ?? 0);
    this.toolsVersion = metadata.samebot_tools ?? "none";
    this.coreVersion = metadata.samebot_core ?? "none";
    await this.markExistingFilesSent();
  }

  /** Custom tool calls in the session's recent events that never got a result. */
  private async unansweredToolCalls(sessionId: string): Promise<SessionEvent[]> {
    const calls: Array<{ id: string; event: SessionEvent }> = [];
    const answered = new Set<string>();
    let seen = 0;
    for await (const event of this.brain.client.beta.sessions.events.list(sessionId, { order: "desc", limit: 100 })) {
      if (event.type === "user.custom_tool_result") {
        answered.add(event.custom_tool_use_id);
      } else if (event.type === "agent.custom_tool_use") {
        calls.push({ id: event.id, event: event as SessionEvent });
      }
      if (++seen >= 200) {
        break;
      }
    }
    return calls
      .filter((call) => !answered.has(call.id))
      .map((call) => call.event)
      .reverse();
  }

  /** Swaps the current tools into a session created with older ones. */
  private async updateTools(sessionId: string) {
    if (this.toolsVersion === TOOLS_VERSION) {
      return;
    }
    try {
      await this.brain.client.beta.sessions.update(sessionId, {
        agent: { tools: AGENT_TOOLS },
        metadata: { samebot_tools: TOOLS_VERSION },
      });
      this.toolsVersion = TOOLS_VERSION;
      this.logger.info({ sessionId, version: TOOLS_VERSION }, "Updated brain session's tools");
    } catch (error) {
      // Not while it's mid-turn, for one. The next message tries again.
      this.logger.warn({ err: error, sessionId }, "Failed to update brain session's tools");
    }
  }

  private async ensureSession(): Promise<string> {
    if (this.retiring) {
      await this.retiring;
    }
    if (!this.sessionId) {
      const existing = await this.brain.findSession(this.channelKey);
      const session = existing ? await this.brain.client.beta.sessions.retrieve(existing).catch(() => null) : null;
      if (session && session.status !== "terminated" && !session.archived_at) {
        const metadata = session.metadata ?? {};
        const instructions = metadata.samebot_instructions ?? "none";
        const updates = Number(metadata.samebot_updates ?? 0);
        const model = typeof session.agent.model === "string" ? session.agent.model : session.agent.model.id;
        const replaceBecause =
          model !== BRAIN_MODEL
            ? `model changed from ${model}`
            : instructions !== INSTRUCTIONS_VERSION && updates >= MAX_INSTRUCTION_UPDATES
              ? `${updates} instruction updates`
              : null;
        if (replaceBecause) {
          await this.handOff(session.id, replaceBecause);
        } else {
          await this.adopt(session);
        }
      }
      if (!this.sessionId) {
        this.sessionId = await this.brain.createSession(this.channelKey, this.title, this.options);
        this.instructionsVersion = "none";
        this.instructionUpdates = 0;
        this.toolsVersion = TOOLS_VERSION;
        this.coreVersion = "none";
        this.recalled.clear();
        this.retireAfterTurn = false;
        this.fresh = true;
      }
    }
    if (!this.streaming) {
      this.streaming = true;
      const sessionId = this.sessionId;
      // Open the stream before the caller sends, so no events are missed.
      const opened = new Promise<void>((resolve) => {
        void this.follow(sessionId, resolve).finally(() => {
          this.streaming = false;
        });
      });
      await opened;
    }
    return this.sessionId;
  }

  /** Streams the session's events until it ends, reconnecting when the stream drops. */
  private async follow(sessionId: string, onOpen: () => void) {
    for (let attempt = 0; attempt <= MAX_STREAM_RECONNECTS; attempt++) {
      try {
        const stream = await this.streamClient.beta.sessions.events.stream(sessionId);
        onOpen();
        if (attempt > 0) {
          await this.catchUp(sessionId);
        }
        try {
          for await (const event of stream) {
            attempt = 0;
            if (await this.handle(sessionId, event)) {
              return;
            }
          }
        } finally {
          stream.controller.abort();
        }
      } catch (error) {
        this.logger.warn({ err: error, sessionId }, "Brain stream failed");
        onOpen();
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** attempt, 30_000)));
    }
    this.logger.error({ sessionId }, "Gave up on brain stream");
  }

  /** Handles events that arrived while the stream was down. */
  private async catchUp(sessionId: string) {
    if (!this.lastEventAt) {
      return;
    }
    const page = await this.brain.client.beta.sessions.events.list(sessionId, {
      "created_at[gte]": this.lastEventAt,
      order: "asc",
    });
    for (const event of page.data) {
      await this.handle(sessionId, event);
    }
  }

  /** Returns true when the session is over and the stream should stop. */
  private async handle(sessionId: string, event: SessionEvent): Promise<boolean> {
    const eventId = "id" in event && typeof event.id === "string" ? event.id : null;
    if (eventId) {
      if (this.seenEvents.has(eventId)) {
        return false;
      }
      this.seenEvents.add(eventId);
    }
    if ("processed_at" in event && typeof event.processed_at === "string") {
      this.lastEventAt = event.processed_at;
    }

    switch (event.type) {
      case "agent.message": {
        const text = event.content
          .map((block) => (block.type === "text" ? block.text : ""))
          .join("")
          .trim();
        if (text) {
          // Stop first and let any typing request in flight land, or Discord
          // shows "typing" for another 10s after the message.
          this.stopTyping();
          await this.typingRequest;
          await this.io.say(text);
        }
        return false;
      }
      case "agent.custom_tool_use": {
        this.logger.info({ tool: event.name, input: event.input }, "Brain tool call");
        let result: string;
        try {
          result = await this.io.runTool(event.name, event.input);
        } catch (error) {
          this.logger.error({ err: error, tool: event.name }, "Brain tool failed");
          result = `error: ${error instanceof Error ? error.message : "tool failed"}`;
        }
        await this.brain.client.beta.sessions.events.send(sessionId, {
          events: [
            {
              type: "user.custom_tool_result",
              custom_tool_use_id: event.id,
              content: [{ type: "text", text: result }],
            },
          ],
        });
        return false;
      }
      case "agent.tool_use": {
        const input = JSON.stringify(event.input ?? {});
        if (input.includes(MEMORY_PATH)) {
          // Which notes it reads and writes, to see whether memory gets used.
          this.logger.info({ tool: event.name, memory: memoryTarget(event.input) }, "Brain memory tool call");
        } else {
          this.logger.info({ tool: event.name }, "Brain sandbox tool call");
        }
        return false;
      }
      case "agent.thread_context_compacted":
        this.logger.info({ sessionId }, "Brain session context compacted");
        return false;
      case "session.usage": {
        const spent = Number(event.usage.list_cost?.amount ?? 0);
        const budget = Number(this.options.budgetCents ?? SESSION_BUDGET_CENTS);
        if (!this.retireAfterTurn && this.options.onBudget !== "stop" && spent >= budget * RETIRE_AT_BUDGET_SHARE) {
          this.retireAfterTurn = true;
          this.logger.info({ sessionId, spentCents: spent, budgetCents: budget }, "Brain session near its budget; replacing it after this turn");
        }
        return false;
      }
      case "workflow_run.created":
        this.logger.info({ run: event.workflow_run_id, name: event.name }, "Brain started workflow run");
        return false;
      case "workflow_run.status_ended":
        this.logger.info({ run: event.workflow_run_id, result: event.result.type }, "Brain workflow run ended");
        return false;
      case "session.error":
        this.logger.warn({ error: event.error, sessionId }, "Brain session error");
        return false;
      case "session.status_idle":
        if (event.stop_reason.type === "requires_action") {
          return false;
        }
        this.stopTyping();
        await this.sendNewFiles(sessionId);
        this.io.turnEnded?.();
        if (event.stop_reason.type === "budget_reached" && this.options.onBudget === "stop") {
          this.logger.warn({ sessionId }, "Brain job hit its budget; stopping it");
          await this.io.say("-# hit this job's spending cap, so i've stopped. whatever's pushed so far is on the branch.");
          return true;
        }
        if (event.stop_reason.type === "budget_reached") {
          this.logger.warn({ sessionId }, "Brain session hit its budget; replacing it");
          await this.io.say("-# hit my spending cap for this channel, starting a fresh session next time");
          // Replace it now so the stored id never points at the spent session.
          this.sessionId = null;
          await this.brain.createSession(this.channelKey, this.title, this.options).catch((error: unknown) => {
            this.logger.error({ err: error }, "Failed to replace brain session");
          });
          return true;
        }
        if (event.stop_reason.type === "retries_exhausted") {
          this.logger.error({ sessionId }, "Brain turn failed after retries");
        }
        if (this.retireAfterTurn) {
          // Stop following it first, so nothing it says while handing off is posted.
          this.sessionId = null;
          this.retireAfterTurn = false;
          this.retiring = this.handOff(sessionId, "near its budget").finally(() => {
            this.retiring = null;
          });
          return true;
        }
        return false;
      case "session.status_terminated":
        this.logger.warn({ sessionId }, "Brain session terminated");
        this.stopTyping();
        this.sessionId = null;
        return true;
      default:
        return false;
    }
  }

  /**
   * Before a session is replaced: asks it to save what the next session will
   * need to long-term memory (nothing it says is posted), then archives it.
   */
  private async handOff(sessionId: string, reason: string) {
    this.logger.info({ sessionId, channelKey: this.channelKey, reason }, "Handing off brain session");
    const client = this.brain.newClient();
    try {
      const stream = await client.beta.sessions.events.stream(sessionId);
      const timeout = setTimeout(() => stream.controller.abort(), HANDOFF_TIMEOUT_MS);
      try {
        await this.brain.client.beta.sessions.events.send(sessionId, {
          events: [{ type: "user.message", content: [{ type: "text", text: handoffMessage(this.title) }] }],
        });
        // Ignore anything from before the handoff turn started.
        let started = false;
        for await (const event of stream) {
          if (event.type === "session.status_running" || event.type.startsWith("agent.")) {
            started = true;
          }
          if (event.type === "agent.custom_tool_use") {
            await this.brain.client.beta.sessions.events.send(sessionId, {
              events: [
                {
                  type: "user.custom_tool_result",
                  custom_tool_use_id: event.id,
                  content: [{ type: "text", text: "not available while handing off; only save notes" }],
                },
              ],
            });
          }
          if (
            event.type === "session.status_terminated" ||
            (started && event.type === "session.status_idle" && event.stop_reason.type !== "requires_action")
          ) {
            break;
          }
        }
      } finally {
        clearTimeout(timeout);
        stream.controller.abort();
      }
    } catch (error) {
      this.logger.warn({ err: error, sessionId }, "Brain session handoff failed");
    }
    await this.brain.client.beta.sessions.archive(sessionId).catch((error: unknown) => {
      this.logger.warn({ err: error, sessionId }, "Failed to archive replaced brain session");
    });
  }

  private async markExistingFilesSent() {
    if (!this.sessionId) {
      return;
    }
    for (const file of await this.listFiles(this.sessionId)) {
      this.sentFiles.add(file.id);
    }
  }

  private async listFiles(sessionId: string) {
    const files: Array<{ id: string; name: string; size: number }> = [];
    try {
      for await (const file of this.brain.client.beta.files.list({
        scope_id: sessionId,
        betas: ["managed-agents-2026-04-01"],
      })) {
        files.push({ id: file.id, name: file.filename, size: file.size_bytes });
      }
    } catch (error) {
      this.logger.warn({ err: error, sessionId }, "Failed to list brain output files");
    }
    return files;
  }

  /** Attaches files the agent saved to its outputs directory since last time. */
  private async sendNewFiles(sessionId: string) {
    // Outputs can land a few seconds after the session goes idle.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const fresh = (await this.listFiles(sessionId)).filter((file) => !this.sentFiles.has(file.id));
    const files: OutputFile[] = [];
    for (const file of fresh.slice(0, 10)) {
      this.sentFiles.add(file.id);
      if (file.size > MAX_FILE_BYTES) {
        continue;
      }
      const response = await this.brain.client.beta.files.download(file.id);
      files.push({ name: file.name, data: Buffer.from(await response.arrayBuffer()) });
    }
    if (files.length > 0) {
      await this.io.sendFiles(files);
    }
  }

  private startTyping() {
    this.typingSince = Date.now();
    if (this.typingTimer) {
      return;
    }
    this.ping();
    this.typingTimer = setInterval(() => {
      if (Date.now() - this.typingSince > TYPING_TIMEOUT_MS) {
        this.stopTyping();
        return;
      }
      this.ping();
    }, TYPING_INTERVAL_MS);
  }

  private ping() {
    this.typingRequest = this.io.typing().catch(() => undefined);
  }

  private stopTyping() {
    clearInterval(this.typingTimer);
    this.typingTimer = undefined;
  }
}

function handoffMessage(title: string): string {
  return [
    `(from samebot's code, not the chat: this session is being replaced, and it ends after this turn, sandbox included. the next session for ${title} starts with an empty sandbox and none of this conversation.`,
    `before it ends, save what the next one will need in ${MEMORY_PATH}/: what's going on in ${title} right now, anything you promised or are in the middle of, and anything in your sandbox worth keeping (copy small files over; for big ones, note where they came from). update existing notes rather than adding duplicates.`,
    `nothing you write now is posted to the chat, so don't write a message, just save the notes.)`,
  ].join("\n\n");
}

/** The memory path a tool call reads or writes, or the start of its command. */
function memoryTarget(input: unknown): string {
  if (input && typeof input === "object") {
    const fields = input as Record<string, unknown>;
    for (const key of ["path", "file_path"]) {
      if (typeof fields[key] === "string") {
        return fields[key];
      }
    }
    if (typeof fields.command === "string") {
      return fields.command.slice(0, 200);
    }
  }
  return JSON.stringify(input).slice(0, 200);
}
