import {
  AttachmentBuilder,
  SnowflakeUtil,
  type ChatInputCommandInteraction,
  type Message,
} from "discord.js";
import { DateTime } from "luxon";
import { type Feature, type RuntimeContext } from "../core/runtime";
import { Agent } from "../agent/agent";
import { ResponseDecision } from "../agent/response-decision";
import type {
  AgentContext,
  AgentMessage,
  IncomingMessage,
} from "../agent/types";
import { DiscordAdapter } from "../adapters/discord";
import type { ChannelIO } from "../brain/brain";
import { DiscordTools } from "../brain/discord-tools";
import { formatBrainInput, type RecallItem } from "../brain/input";
import { buildCore, NotesReader, type CoreNotes } from "../memory/notes";
import type { DayOfChat } from "../memory/consolidate";
import { SELF_FIX_BUDGET_CENTS } from "../brain/config";
import { SelfFixJobs } from "../selffix/jobs";
import { FileFixStore, PostgresFixStore } from "../selffix/fix-store";
import { GitHub } from "../selffix/github";
import { FixShipping } from "../selffix/ship";
import {
  shouldConvertToAphorism,
  convertToAphorism,
} from "../utils/aphorism-converter";
import type { ModelTier } from "../llm/claude";

const AUTO_REACT_PROBABILITY = 0.15;
const HISTORY_LIMIT = 50;
/** At most this many unseen messages go to the brain in one go. */
const MAX_BRAIN_BACKLOG = 30;
/** A thread's new session gets this many messages from its parent channel. */
const THREAD_SEED_MESSAGES = 15;

interface ConversationState {
  history: AgentMessage[];
  isDm: boolean;
  channelId: string;
  lastResponseAt?: number;
  /** Whether history has been backfilled from Discord since startup. */
  initialized: boolean;
  /** Timestamp of the newest message already passed to the brain. */
  brainCursor?: number;
  /** Ids of messages the brain itself posted, which it doesn't need to see again. */
  brainPosted: Set<string>;
  label: string;
  /** For a thread: its parent channel's id and label. */
  parentId?: string;
  parentLabel?: string;
  io?: ChannelIO;
}

export class ConversationFeature implements Feature {
  private ctx!: RuntimeContext;
  private botUserId?: string;
  private readonly contexts = new Map<string, ConversationState>();
  private agent!: Agent;
  private adapter!: DiscordAdapter;
  private responseDecision!: ResponseDecision;
  private tools!: DiscordTools;
  private notes!: NotesReader;
  selfFix!: SelfFixJobs;
  ship!: FixShipping;
  /** Only announce a restart when the previous run crashed, not on deploys. */
  private announceStartup = false;
  /** Per-channel promise chains so messages in a channel are handled in order. */
  private readonly channelQueues = new Map<string, Promise<void>>();

  setAnnounceStartup(announce: boolean) {
    this.announceStartup = announce;
  }

  getContext(channelId: string): AgentContext | undefined {
    const context = this.contexts.get(channelId);
    if (!context) {
      return undefined;
    }
    return {
      history: context.history,
      isDm: context.isDm,
      channelId: context.channelId,
    };
  }

  formatContext(context: AgentContext): string {
    return this.agent.formatContextText(context);
  }

  chatWithContext(
    channelId: string,
    options: {
      systemMessage: string;
      userMessage: string;
      webSearch?: boolean;
      preserveWhitespace?: boolean;
      model?: ModelTier;
    },
  ) {
    const context = this.getContext(channelId) ?? {
      history: [],
      isDm: false,
      channelId,
    };
    return this.agent.chatWithContext(context, options);
  }

  getAllContexts(): Array<{ channelId: string; context: AgentContext }> {
    const results: Array<{ channelId: string; context: AgentContext }> = [];
    for (const [channelId, state] of this.contexts.entries()) {
      if (state.history.length > 0) {
        results.push({
          channelId,
          context: {
            history: state.history,
            isDm: state.isDm,
            channelId: state.channelId,
          },
        });
      }
    }
    return results;
  }

  /** Runs one of the brain's tools outside any channel's session (the nightly memory job). */
  runTool(name: string, input: Record<string, unknown>) {
    return this.tools.run(name, input, { history: [], isDm: false, channelId: this.ctx.config.mainChannelId });
  }

  /**
   * Every message between `since` and `until` in the main server's channels
   * and active threads, and in DMs samebot has had, for the memory job.
   */
  async chatSince(since: number, until = Date.now(), perChannel = 500): Promise<DayOfChat[]> {
    const channels = new Map<string, string>();
    const guild = this.ctx.discord.guilds.cache.get(this.ctx.config.mainGuildId);
    if (guild) {
      const threads = await guild.channels.fetchActiveThreads().catch(() => null);
      for (const channel of [...guild.channels.cache.values(), ...(threads?.threads.values() ?? [])]) {
        if (!channel.isTextBased() || !channel.lastMessageId) {
          continue;
        }
        if (SnowflakeUtil.timestampFrom(channel.lastMessageId) < since) {
          continue;
        }
        channels.set(
          channel.id,
          channel.isThread() ? `thread "${channel.name}" in #${channel.parent?.name ?? "?"}` : `#${channel.name}`,
        );
      }
    }
    for (const state of this.contexts.values()) {
      if (state.isDm) {
        channels.set(state.channelId, state.label);
      }
    }
    const chats: DayOfChat[] = [];
    for (const [channelId, label] of channels) {
      if (await this.selfFix.isJobThread(channelId)) {
        continue;
      }
      const messages: Message[] = [];
      let before: string | undefined = until < Date.now() ? SnowflakeUtil.generate({ timestamp: until }).toString() : undefined;
      while (messages.length < perChannel) {
        const page = await this.adapter.fetchRecentMessages(channelId, 100, before).catch(() => []);
        const recent = page.filter((message) => message.createdTimestamp >= since);
        messages.push(...recent);
        if (page.length < 100 || recent.length < page.length) {
          break;
        }
        before = page.reduce((oldest, message) => (message.createdTimestamp < oldest.createdTimestamp ? message : oldest)).id;
      }
      chats.push({ label, messages: await this.toHistory(messages) });
    }
    return chats;
  }

  register(context: RuntimeContext): void {
    this.ctx = context;

    this.adapter = new DiscordAdapter(
      context.discord,
      context.messenger,
      context.customEmoji,
      context.logger,
    );

    this.agent = new Agent(context.llm, context.logger, context.customEmoji);
    this.notes = new NotesReader(() => context.brain.client, () => context.brain.memoryStoreId(), context.logger);
    this.selfFix = new SelfFixJobs({
      brain: context.brain,
      discord: context.discord,
      adapter: this.adapter,
      runTool: (name, input, channelId) =>
        this.tools.run(name, input, { history: [], isDm: false, channelId }),
      logger: context.logger,
      budgetCents: SELF_FIX_BUDGET_CENTS,
      canChangeCode: !!context.config.githubToken || context.config.testMode === true,
    });
    this.ship = new FixShipping({
      discord: context.discord,
      github: shippingGitHub(context),
      store: context.config.testMode
        ? new FileFixStore(process.env.SELF_FIXES_FILE ?? ".fakecord/self-fixes.json")
        : new PostgresFixStore(context.config.supabaseDbConnectionUri),
      jobs: this.selfFix,
      ...(process.env.RENDER_GIT_COMMIT && { deployedCommit: process.env.RENDER_GIT_COMMIT }),
      logger: context.logger,
    });
    this.tools = new DiscordTools({
      logs: context.renderLogs,
      selfFix: this.selfFix,
      ship: this.ship,
      adapter: this.adapter,
      image: context.image,
      llm: context.llm,
      memory: context.memory,
      scrapbook: context.scrapbook,
      logger: context.logger,
    });

    this.responseDecision = new ResponseDecision({
      decisions: context.decisions,
      logger: context.logger,
    });

    context.discord.once("clientReady", (client) => {
      this.botUserId = client.user.id;
      this.responseDecision = new ResponseDecision({
        decisions: context.decisions,
        botUserId: client.user.id,
        logger: context.logger,
      });
      this.enqueue(context.config.mainChannelId, () => this.handleStartup());
      void this.selfFix.resume().catch((error: unknown) => {
        context.logger.warn({ err: error }, "Couldn't resume self-fix jobs");
      });
      void this.ship.announceDeploy().catch((error: unknown) => {
        context.logger.warn({ err: error }, "Couldn't announce deployed self-fixes");
      });
    });

    context.discord.on("messageCreate", (message) => {
      this.enqueue(message.channelId || message.author.id, () =>
        this.handleMessage(message),
      );
    });

    context.discord.on("interactionCreate", (interaction) => {
      if (this.ship.handle(interaction)) {
        return;
      }
      if (!interaction.isChatInputCommand()) {
        return;
      }
      if (interaction.commandName === "debug") {
        void this.handleDebug(interaction);
      }
    });
  }

  private enqueue(key: string, task: () => Promise<void>) {
    const previous = this.channelQueues.get(key) ?? Promise.resolve();
    const next = previous
      .then(task)
      .catch((error: unknown) => {
        this.ctx.logger.error({ err: error, channelId: key }, "Failed to handle message");
      })
      .finally(() => {
        if (this.channelQueues.get(key) === next) {
          this.channelQueues.delete(key);
        }
      });
    this.channelQueues.set(key, next);
  }

  private async handleMessage(message: Message) {
    if (message.author.bot || message.system) {
      return;
    }
    if (!message.inGuild() && !message.channel.isDMBased()) {
      return;
    }
    // A self-fix job's thread belongs to the job: messages for samebot there go to it.
    if (message.channel.isThread() && (await this.selfFix.isJobThread(message.channelId))) {
      if (await this.ship.takeFeedback(message)) {
        return;
      }
      if (this.isForSamebot(message)) {
        await this.selfFix.forward(message);
      }
      return;
    }

    const key = message.channelId || message.author.id;
    const isDm = !message.inGuild();
    const context = this.contexts.get(key) ?? this.newState(key, isDm);
    context.isDm = isDm;
    context.label = isDm
      ? `dm with ${message.author.username}`
      : `#${"name" in message.channel ? message.channel.name : key}`;
    if (message.channel.isThread()) {
      const parentName = message.channel.parent?.name ?? "a channel";
      if (message.channel.parentId) {
        context.parentId = message.channel.parentId;
      }
      context.parentLabel = `#${parentName}`;
      context.label = `thread "${message.channel.name}" in #${parentName}`;
    }
    this.contexts.set(key, context);

    if (!context.initialized) {
      await this.backfillMessages(message.channelId, context, message.id);
      context.initialized = true;
    }

    if (context.history.some((msg) => msg.id === message.id)) {
      return;
    }

    const incomingMessage = await this.adapter.toIncomingMessage(
      message,
      this.botUserId,
    );

    this.appendHistory(context, this.toAgentMessage(incomingMessage));

    const agentContext = this.toAgentContext(context);
    const shouldRespond = await this.responseDecision.shouldRespond(
      incomingMessage,
      agentContext,
    );

    if (!shouldRespond) {
      const userMessageContent = incomingMessage.content || "";
      if (
        userMessageContent.length > 0 &&
        (await shouldConvertToAphorism(
          userMessageContent,
          this.ctx.decisions,
          this.ctx.logger,
        ))
      ) {
        const aphorism = await convertToAphorism(
          userMessageContent,
          this.ctx.llm,
          this.ctx.logger,
        );
        if (aphorism) {
          await this.sendReply(message.channelId, context, aphorism);
          return;
        }
      }
      if (Math.random() < AUTO_REACT_PROBABILITY) {
        await this.handleAutoReact(message, agentContext);
      }
      return;
    }

    await this.askBrain(context, message.id);
  }

  private isForSamebot(message: Message) {
    return (
      message.content.toLowerCase().includes("samebot") ||
      (this.botUserId !== undefined && message.mentions.users.has(this.botUserId))
    );
  }

  /**
   * Passes the messages the brain hasn't seen yet to the channel's session,
   * with the core notes (when they changed) and what memory recalls for them.
   */
  private async askBrain(context: ConversationState, triggerId: string) {
    let since = context.brainCursor;
    let fresh = false;
    let restarted = false;
    if (since === undefined) {
      restarted = true;
      // First turn since samebot started: the session, if there is one, has
      // seen everything up to its last message, so send only what's newer.
      const last = await this.ctx.brain.lastSentAt(context.channelId).catch((error: unknown) => {
        this.ctx.logger.warn({ err: error, channelId: context.channelId }, "Couldn't tell what the brain last saw");
        return null;
      });
      fresh = last === null;
      since = last ?? undefined;
    }
    const unseen = context.history
      .filter(
        (entry) =>
          (since === undefined || entry.timestamp > since) &&
          !context.brainPosted.has(entry.id) &&
          // After a restart samebot's own messages since then are the session's replies, which it has.
          !(restarted && !fresh && entry.role === "assistant"),
      )
      .slice(-MAX_BRAIN_BACKLOG);
    context.brainCursor = context.history.at(-1)?.timestamp ?? Date.now();

    const [core, recall, seed] = await Promise.all([
      this.coreNotes(context),
      this.recall(unseen),
      fresh ? this.freshSessionNote(context) : Promise.resolve(""),
    ]);
    const text = [seed, formatBrainInput(context.label, unseen, triggerId)].filter(Boolean).join("\n\n");
    try {
      await this.ctx.brain.send(context.channelId, context.label, text, this.brainIO(context), {}, { core, recall });
    } catch (error) {
      this.ctx.logger.error({ err: error, channelId: context.channelId }, "Failed to reach the brain");
      await this.adapter.react(context.channelId, triggerId, "⚠️");
    }
  }

  /** The core notes for this channel (a thread gets its parent's), or null if they can't be read. */
  private async coreNotes(context: ConversationState): Promise<CoreNotes | null> {
    try {
      return buildCore(await this.notes.all(), [context.parentLabel ?? context.label]);
    } catch (error) {
      this.ctx.logger.warn({ err: error }, "Couldn't read memory notes");
      return null;
    }
  }

  private async recall(messages: AgentMessage[]): Promise<RecallItem[]> {
    const results = await this.ctx.memory.recall(messages);
    return results.map((result) => ({ id: result.id, text: result.text }));
  }

  /** What a new session needs besides the chat: custom emoji, and for a thread, where it came from. */
  private async freshSessionNote(context: ConversationState): Promise<string> {
    const parts: string[] = [];
    const emoji = this.agent.buildEmojiList();
    if (emoji) {
      parts.push(`(custom emoji here: ${emoji})`);
    }
    if (context.parentId) {
      try {
        // A thread's id is the id of the message it was started from, so this includes that message.
        const before = (BigInt(context.channelId) + 1n).toString();
        const parent = await this.toHistory(
          await this.adapter.fetchRecentMessages(context.parentId, THREAD_SEED_MESSAGES, before),
        );
        if (parent.length > 0) {
          parts.push(
            formatBrainInput(`(this thread branched off ${context.parentLabel}. what was said there just before it`, parent, "").replace(
              ", messages since you last looked:",
              ")",
            ),
          );
        }
      } catch (error) {
        this.ctx.logger.warn({ err: error, channelId: context.channelId }, "Couldn't read a thread's parent channel");
      }
    }
    return parts.join("\n\n");
  }

  private brainIO(context: ConversationState): ChannelIO {
    context.io ??= {
      say: async (text) => {
        const { messageId } = await this.adapter.sendMessage(context.channelId, text);
        if (messageId) {
          context.brainPosted.add(messageId);
          this.appendHistory(context, {
            id: messageId,
            role: "assistant",
            content: text,
            timestamp: Date.now(),
          });
        }
        context.lastResponseAt = Date.now();
      },
      sendFiles: async (files) => {
        const channel = await this.ctx.discord.channels.fetch(context.channelId);
        if (channel?.isSendable()) {
          await channel.send({
            files: files.map((file) => new AttachmentBuilder(file.data, { name: file.name })),
          });
        }
      },
      typing: () => this.adapter.sendTyping(context.channelId),
      runTool: (name, input) => this.tools.run(name, input, this.toAgentContext(context)),
    };
    return context.io;
  }

  private async sendReply(
    channelId: string,
    context: ConversationState,
    text: string,
  ) {
    const sendResult = await this.adapter.sendMessage(channelId, text);
    if (sendResult.messageId) {
      this.appendHistory(context, {
        id: sendResult.messageId,
        role: "assistant",
        content: text,
        timestamp: Date.now(),
      });
    }
    context.lastResponseAt = Date.now();
  }

  /** Adds a message to the in-memory history and syncs it to memory in the background. */
  private appendHistory(context: ConversationState, message: AgentMessage) {
    context.history.push(message);
    context.history = context.history.slice(-HISTORY_LIMIT);
    void this.ctx.memory
      .syncMessage({ message, channelId: context.channelId, isDm: context.isDm })
      .catch((error: unknown) => {
        this.ctx.logger.warn({ err: error, messageId: message.id }, "Failed to sync message to memory");
      });
  }

  private async backfillMessages(
    channelId: string,
    context: ConversationState,
    beforeMessageId?: string,
    limit = HISTORY_LIMIT,
  ) {
    try {
      const messages = await this.adapter.fetchRecentMessages(
        channelId,
        limit,
        beforeMessageId,
      );

      const existingMessageIds = new Set(context.history.map((msg) => msg.id));
      const newMessages = await this.toHistory(messages.filter((msg) => !existingMessageIds.has(msg.id)));

      if (newMessages.length > 0) {
        context.history.push(...newMessages);
        context.history.sort((a, b) => a.timestamp - b.timestamp);
        context.history = context.history.slice(-HISTORY_LIMIT);
        void this.ctx.memory
          .syncMessages(this.toAgentContext(context), newMessages)
          .catch((error: unknown) => {
            this.ctx.logger.warn({ err: error, channelId }, "Failed to sync backfilled messages");
          });
      }
    } catch (error) {
      this.ctx.logger.error(
        { err: error, channelId },
        "Failed to backfill messages",
      );
    }
  }

  /** Discord messages as history, oldest first: people's, and samebot's own. */
  private async toHistory(messages: Message[]): Promise<AgentMessage[]> {
    const history: AgentMessage[] = [];
    for (const msg of messages) {
      if (msg.author.bot || msg.system) {
        const content = msg.content.trim();
        if (msg.author.id === this.botUserId && content.length > 0) {
          history.push({ id: msg.id, role: "assistant", content, timestamp: msg.createdTimestamp });
        }
        continue;
      }
      history.push(this.toAgentMessage(await this.adapter.toIncomingMessage(msg, this.botUserId)));
    }
    return history.sort((a, b) => a.timestamp - b.timestamp);
  }

  private newState(channelId: string, isDm: boolean): ConversationState {
    return {
      history: [],
      isDm,
      channelId,
      initialized: false,
      brainPosted: new Set(),
      label: channelId,
    };
  }

  private toAgentMessage(incoming: IncomingMessage): AgentMessage {
    const message: AgentMessage = {
      id: incoming.id,
      role: "user",
      content: incoming.content,
      authorId: incoming.authorId,
      author: incoming.authorName,
      timestamp: incoming.timestamp,
    };
    if (incoming.images.length > 0) {
      message.images = incoming.images;
    }
    if (incoming.replyTo) {
      message.replyTo = incoming.replyTo;
    }
    return message;
  }

  private toAgentContext(state: ConversationState): AgentContext {
    return {
      history: state.history,
      isDm: state.isDm,
      channelId: state.channelId,
    };
  }

  private async handleStartup() {
    const mainChannelId = this.ctx.config.mainChannelId;

    try {
      const context =
        this.contexts.get(mainChannelId) ?? this.newState(mainChannelId, false);
      this.contexts.set(mainChannelId, context);
      await this.backfillMessages(mainChannelId, context, undefined, 10);

      if (!this.announceStartup) {
        return;
      }
      const mostRecent = context.history[context.history.length - 1];
      const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
      if (!mostRecent || mostRecent.timestamp < oneDayAgo) {
        return;
      }

      const startupResponse = await this.agent.chatWithContext(
        this.toAgentContext(context),
        {
          systemMessage: `you are samebot, a hyper-intelligent, lowercase-talking friend with a dry, sarcastic British tone.\nCurrent date: ${DateTime.now().toISO()}\nRespond in lowercase only.`,
          userMessage:
            "You just came back online after crashing unexpectedly. Write a brief announcement letting the channel know you're back. This is not a reply: do not answer or respond to any of the messages above, they will be handled separately. Keep it short; the conversation is only there to set the tone.",
        },
      );

      if (startupResponse.isOk()) {
        await this.sendReply(mainChannelId, context, startupResponse.value);
      } else {
        this.ctx.logger.warn(
          { err: startupResponse.error },
          "Failed to generate startup message",
        );
      }
    } catch (error) {
      this.ctx.logger.warn(
        { err: error, channelId: mainChannelId },
        "Failed to process channel for startup message",
      );
    }
  }

  private async handleDebug(interaction: ChatInputCommandInteraction) {
    const key = interaction.channelId || interaction.user.id;
    const context = this.contexts.get(key);
    if (!context) {
      await interaction.reply({ content: "no context yet", ephemeral: true });
      return;
    }

    const agentContext = this.toAgentContext(context);
    const contextText = this.agent.formatContextText(agentContext);
    const emojiList = this.agent.buildEmojiList();

    const payload = `=== CONTEXT (${context.history.length} messages) ===\n${contextText}\n\n=== EMOJI ===\n${emojiList || "(none)"}`;

    await interaction.reply({
      content: `\`\`\`\n${payload.slice(-1900)}\n\`\`\``,
      ephemeral: true,
    });
  }

  private async handleAutoReact(message: Message, context: AgentContext) {
    const shouldReact = await this.responseDecision.shouldReact(
      context,
      message.content || "(silent)",
    );
    if (!shouldReact) {
      return;
    }

    const emojis = await this.agent.generateAutoReact(
      context,
      message.content || "(silent)",
    );

    if (emojis.length === 0) {
      return;
    }

    this.ctx.logger.info(
      { emojis, messageId: message.id },
      "Auto-reacting to message",
    );

    for (const emojiInput of emojis) {
      const emoji = this.adapter.resolveEmoji(emojiInput);
      if (emoji) {
        await this.adapter.react(message.channelId, message.id, emoji);
      }
    }
  }
}

/**
 * The GitHub client the Merge and Revert buttons use: samebot's own token in
 * prod. A test run uses fakecord's fake GitHub, never the real one.
 */
function shippingGitHub(context: RuntimeContext): GitHub | null {
  const { githubToken, testMode } = context.config;
  if (testMode) {
    return process.env.GITHUB_API_URL ? new GitHub(githubToken || "fakecord", context.logger) : null;
  }
  return githubToken ? new GitHub(githubToken, context.logger) : null;
}
