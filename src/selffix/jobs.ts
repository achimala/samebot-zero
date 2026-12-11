import { AttachmentBuilder, type Client, type Message } from "discord.js";
import type { Logger } from "pino";
import type { DiscordAdapter } from "../adapters/discord";
import type { AgentMessage } from "../agent/types";
import type { Brain, ChannelIO } from "../brain/brain";
import { REPO_PATH } from "../brain/config";

export interface SelfFixDeps {
  brain: Brain;
  discord: Client;
  adapter: DiscordAdapter;
  /** Runs one of the brain's custom tools in the job's thread. */
  runTool: (name: string, input: Record<string, unknown>, channelId: string) => Promise<string>;
  logger: Logger;
  /** The job's spending cap, in US cents. */
  budgetCents: string;
  /** Whether the repo is mounted in the sandbox (GITHUB_TOKEN set), or a test run. */
  canChangeCode: boolean;
}

export interface StartRequest {
  /** The channel the request came from. */
  channelId: string;
  /** The message that asked for the fix. */
  messageId: string;
  request: string;
  requester: string;
  /** Recent messages in the channel, for context. */
  history: AgentMessage[];
}

const jobKey = (threadId: string) => `fix:${threadId}`;

/**
 * Self-fix jobs. Each job gets its own Discord thread and its own Managed
 * Agents session (its own sandbox and spending cap) and follows
 * docs/self-fix.md: reproduce in fakecord, fix on a branch, record before
 * and after, open a PR. Everything the job says goes to its thread, and
 * messages in the thread that are for samebot go to the job.
 */
export class SelfFixJobs {
  private readonly ios = new Map<string, ChannelIO>();

  constructor(private readonly deps: SelfFixDeps) {}

  async start(request: StartRequest): Promise<string> {
    if (!this.deps.canChangeCode) {
      return "can't start a self-fix job: the repo isn't mounted (GITHUB_TOKEN isn't set)";
    }
    const thread = await this.openThread(request);
    if (!thread) {
      return "couldn't open a thread for the job";
    }
    const parent = thread.parent;
    const text = kickoff(request, parent ? `#${parent.name}` : "a channel", this.deps.budgetCents);
    this.deps.logger.info({ threadId: thread.id, request: request.request }, "Starting self-fix job");
    void this.deps.brain
      .send(jobKey(thread.id), `fix: ${request.request.slice(0, 60)}`, text, this.io(thread.id), {
        budgetCents: this.deps.budgetCents,
        onBudget: "stop",
        mountRepo: true,
      })
      .catch(async (error: unknown) => {
        this.deps.logger.error({ err: error, threadId: thread.id }, "Failed to start self-fix job");
        await this.deps.adapter.sendMessage(thread.id, "-# couldn't start the job, see the logs");
      });
    return `started a self-fix job in <#${thread.id}>. it posts its progress and the PR there; don't repeat its work here.`;
  }

  /** After a restart: reconnects to jobs that are still working, so their tool calls get answered. */
  async resume() {
    const resumed = await this.deps.brain.resume("fix:", (channelKey) => {
      const threadId = channelKey.slice("fix:".length);
      return {
        title: `fix thread ${threadId}`,
        io: this.io(threadId),
        options: { budgetCents: this.deps.budgetCents, onBudget: "stop", mountRepo: true },
      };
    });
    if (resumed.length > 0) {
      this.deps.logger.info({ jobs: resumed }, "Resumed self-fix jobs");
    }
  }

  /** Whether a channel is a self-fix job's thread (also after a restart). */
  async isJobThread(channelId: string): Promise<boolean> {
    return this.ios.has(channelId) || (await this.deps.brain.findSession(jobKey(channelId)).catch(() => null)) !== null;
  }

  /** Passes a message from a job's thread to the job, e.g. feedback on its PR. */
  async forward(message: Message, note = "") {
    const author = message.member?.displayName ?? message.author.displayName ?? message.author.username;
    const text = `${note ? `${note}\n` : ""}[msg ${message.id}] ${author}: ${message.content}`;
    await this.deps.brain.send(
      jobKey(message.channelId),
      `fix thread ${message.channelId}`,
      text,
      this.io(message.channelId),
      { budgetCents: this.deps.budgetCents, onBudget: "stop", mountRepo: true },
    );
  }

  /** Sends text to a job from samebot's own code (not a Discord message). */
  async tell(threadId: string, text: string) {
    await this.deps.brain.send(jobKey(threadId), `fix thread ${threadId}`, text, this.io(threadId), {
      budgetCents: this.deps.budgetCents,
      onBudget: "stop",
        mountRepo: true,
    });
  }

  private async openThread(request: StartRequest) {
    const name = `fix: ${request.request.replace(/\s+/g, " ").slice(0, 80)}`;
    try {
      const channel = await this.deps.discord.channels.fetch(request.channelId);
      if (!channel || !channel.isTextBased() || channel.isDMBased() || channel.isThread()) {
        return null;
      }
      const message = await channel.messages.fetch(request.messageId).catch(() => null);
      if (message) {
        return await message.startThread({ name, autoArchiveDuration: 1440 });
      }
      return "threads" in channel ? await channel.threads.create({ name, autoArchiveDuration: 1440 }) : null;
    } catch (error) {
      this.deps.logger.error({ err: error, channelId: request.channelId }, "Failed to open a self-fix thread");
      return null;
    }
  }

  private io(threadId: string): ChannelIO {
    let io = this.ios.get(threadId);
    if (!io) {
      const { adapter, discord, runTool } = this.deps;
      io = {
        say: async (text) => {
          await adapter.sendMessage(threadId, text);
        },
        sendFiles: async (files) => {
          const channel = await discord.channels.fetch(threadId);
          if (channel?.isSendable()) {
            await channel.send({ files: files.map((file) => new AttachmentBuilder(file.data, { name: file.name })) });
          }
        },
        // Returns the request so callers that wait for it (see #86) can.
        typing: () => adapter.sendTyping(threadId).catch(() => undefined),
        runTool: (name, input) =>
          name === "start_self_fix"
            ? Promise.resolve("you're already a self-fix job; do the work here")
            : runTool(name, input, threadId),
      };
      this.ios.set(threadId, io);
    }
    return io;
  }
}

function kickoff(request: StartRequest, channelLabel: string, budgetCents: string): string {
  const context = request.history
    .slice(-12)
    .map((message) => `${message.id === request.messageId ? "→ " : "  "}[msg ${message.id}] ${message.role === "assistant" ? "samebot (you)" : (message.author ?? "someone")}: ${message.content}`)
    .join("\n");
  return [
    `you're a self-fix job, started by ${request.requester} in ${channelLabel}.`,
    `what they asked for: "${request.request}"`,
    context ? `the conversation it came from (→ marks their message):\n${context}` : "",
    `everything you write is posted in this job's own discord thread, where people can follow along and give feedback, so keep messages short.`,
    `this job has its own spending cap of $${(Number(budgetCents) / 100).toFixed(0)}.`,
    `follow ${REPO_PATH}/docs/self-fix.md step by step. start by reading it.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
