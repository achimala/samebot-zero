import {
  AttachmentBuilder,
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
import { formatBrainInput } from "../brain/input";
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

  register(context: RuntimeContext): void {
    this.ctx = context;

    this.adapter = new DiscordAdapter(
      context.discord,
      context.messenger,
      context.customEmoji,
      context.logger,
    );

    this.agent = new Agent(context.llm, context.logger, context.customEmoji);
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
    // Warm memory in parallel with the reply decision.
    this.ctx.memory.prefetchPromptContext(this.toAgentContext(context));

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

  /** Passes the messages the brain hasn't seen yet to the channel's session. */
  private async askBrain(context: ConversationState, triggerId: string) {
    const unseen = context.history
      .filter(
        (entry) =>
          (context.brainCursor === undefined || entry.timestamp > context.brainCursor) &&
          !context.brainPosted.has(entry.id),
      )
      .slice(-MAX_BRAIN_BACKLOG);
    let text = formatBrainInput(context.label, unseen, triggerId);
    if (context.brainCursor === undefined) {
      const emoji = this.agent.buildEmojiList();
      text = `(samebot restarted; some of these you may have seen already.${emoji ? ` custom emoji here: ${emoji}` : ""})\n${text}`;
    }
    context.brainCursor = context.history.at(-1)?.timestamp ?? Date.now();
    try {
      await this.ctx.brain.send(context.channelId, context.label, text, this.brainIO(context));
    } catch (error) {
      this.ctx.logger.error({ err: error, channelId: context.channelId }, "Failed to reach the brain");
      await this.adapter.react(context.channelId, triggerId, "⚠️");
    }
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
      const newMessages: AgentMessage[] = [];

      for (const msg of messages) {
        if (existingMessageIds.has(msg.id)) {
          continue;
        }

        if (msg.author.bot || msg.system) {
          if (msg.author.id === this.botUserId) {
            const content = msg.content.trim();
            if (content.length === 0) {
              continue;
            }
            newMessages.push({
              id: msg.id,
              role: "assistant",
              content,
              timestamp: msg.createdTimestamp,
            });
          }
          continue;
        }

        const incomingMessage = await this.adapter.toIncomingMessage(
          msg,
          this.botUserId,
        );
        newMessages.push(this.toAgentMessage(incomingMessage));
      }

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
