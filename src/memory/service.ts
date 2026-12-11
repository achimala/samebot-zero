import {
  Honcho,
  type Peer,
  type Session,
} from "@honcho-ai/sdk";
import type { Logger } from "pino";
import type { AppConfig } from "../core/config";
import type { AgentContext, AgentMessage } from "../agent/types";

const GLOBAL_SEARCH_PEER_LIMIT = 100;
/** Per-turn recall: at most this many speakers, items per speaker, items and characters (~400 tokens). */
const RECALL_MAX_SPEAKERS = 3;
const RECALL_PER_SPEAKER = 3;
const RECALL_MAX_ITEMS = 5;
const RECALL_MAX_CHARS = 1_600;
const RECALL_QUERY_CHARS = 1_000;
const RECALL_TIMEOUT_MS = 2_000;

export interface RecallResult {
  /** The conclusion's id, so a session never gets it twice. */
  id: string;
  text: string;
}

export interface HonchoSearchResult {
  content: string;
  source: "conclusion" | "message";
  peerId?: string;
  peerName?: string;
  createdAt?: string;
}

interface Participant {
  peerId: string;
  displayName: string;
  discordUserId: string;
}

interface SyncMessageInput {
  message: AgentMessage;
  channelId: string;
  isDm: boolean;
}

export class HonchoMemoryService {
  private readonly honcho: Honcho;
  private readonly peerCache = new Map<string, Promise<Peer>>();
  private readonly sessionCache = new Map<string, Promise<Session>>();
  /** Session/peer pairs already registered, so we only call addPeers once. */
  private readonly sessionPeers = new Set<string>();

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
  ) {
    this.honcho = new Honcho({
      apiKey: config.honchoApiKey,
      workspaceId: config.honchoWorkspaceId,
      baseURL: config.honchoUrl,
      environment: "production",
    });
  }

  /**
   * Adds a message to its Honcho session. Pass checkExisting for messages
   * that may already have been synced (e.g. history backfilled on startup).
   */
  async syncMessage(
    input: SyncMessageInput,
    options: { checkExisting?: boolean } = {},
  ): Promise<void> {
    const session = await this.getSession(input.channelId, input.isDm);
    const peer = await this.getMessagePeer(input.message);

    const sessionPeerKey = `${session.id}:${peer.id}`;
    if (!this.sessionPeers.has(sessionPeerKey)) {
      await session.addPeers([
        [
          this.config.honchoAssistantPeerId,
          {
            observeMe: true,
            observeOthers: true,
          },
        ],
        // Only samebot observes others: we only ever read samebot's view of
        // each person, and Honcho caps a session at 10 observers.
        [
          peer.id,
          {
            observeMe: true,
            observeOthers: false,
          },
        ],
      ]);
      this.sessionPeers.add(sessionPeerKey);
    }

    if (options.checkExisting) {
      const existing = await session.messages({
        filters: {
          metadata: {
            discordMessageId: input.message.id,
          },
        },
        size: 1,
      });
      if (existing.length > 0) {
        return;
      }
    }

    const content = this.buildMessageContent(input.message);
    await session.addMessages(
      peer.message(content, {
        createdAt: new Date(input.message.timestamp),
        metadata: {
          source: "samebot-zero",
          discordMessageId: input.message.id,
          discordChannelId: input.channelId,
          discordRole: input.message.role,
          discordAuthorId:
            input.message.role === "assistant"
              ? this.config.honchoAssistantPeerId
              : input.message.authorId,
          discordAuthorName:
            input.message.role === "assistant"
              ? "samebot"
              : input.message.author,
          isDm: input.isDm,
          imageCount: input.message.images?.length ?? 0,
        },
      }),
    );
  }

  async syncMessages(
    context: AgentContext,
    messages: AgentMessage[],
  ): Promise<void> {
    for (const message of messages) {
      await this.syncMessage(
        {
          message,
          channelId: context.channelId,
          isDm: context.isDm,
        },
        { checkExisting: true },
      );
    }
  }

  /**
   * Looks up what samebot has concluded about the people who just spoke that
   * bears on what they said, for the gateway to add to the turn. Gives up
   * after RECALL_TIMEOUT_MS: memory helps, but shouldn't hold up a reply.
   */
  async recall(messages: AgentMessage[]): Promise<RecallResult[]> {
    const speakers = new Map<string, Participant>();
    for (const message of [...messages].reverse()) {
      if (message.role !== "user" || !message.authorId || speakers.size >= RECALL_MAX_SPEAKERS) {
        continue;
      }
      speakers.set(message.authorId, {
        peerId: this.discordPeerId(message.authorId),
        discordUserId: message.authorId,
        displayName: message.author ?? message.authorId,
      });
    }
    const query = messages
      .filter((message) => message.role === "user")
      .map((message) => message.content)
      .join("\n")
      .slice(-RECALL_QUERY_CHARS)
      .trim();
    if (speakers.size === 0 || !query) {
      return [];
    }
    const lookup = (async () => {
      const assistant = await this.getAssistantPeer();
      const perSpeaker = await Promise.all(
        [...speakers.values()].map(async (speaker) => {
          const peer = await this.getDiscordPeer(speaker);
          const conclusions = await assistant.conclusionsOf(peer).query(query, RECALL_PER_SPEAKER);
          return conclusions.map((conclusion) => ({
            id: conclusion.id,
            text: `${speaker.displayName}: ${conclusion.content}`,
          }));
        }),
      );
      // Round-robin, so one chatty speaker doesn't crowd out the rest.
      const results: RecallResult[] = [];
      let chars = 0;
      for (let rank = 0; rank < RECALL_PER_SPEAKER; rank++) {
        for (const items of perSpeaker) {
          const item = items[rank];
          if (!item || results.length >= RECALL_MAX_ITEMS || chars + item.text.length > RECALL_MAX_CHARS) {
            continue;
          }
          results.push(item);
          chars += item.text.length;
        }
      }
      return results;
    })();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), RECALL_TIMEOUT_MS);
    });
    try {
      const result = await Promise.race([lookup, timeout]);
      if (result === "timeout") {
        this.logger.warn({ speakers: speakers.size }, "Memory recall timed out");
        lookup.catch(() => undefined);
        return [];
      }
      return result;
    } catch (error) {
      this.logger.warn({ err: error }, "Memory recall failed");
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async searchMemories(
    query: string,
    topK: number,
    context?: AgentContext,
  ): Promise<HonchoSearchResult[]> {
    const assistant = await this.getAssistantPeer();
    const peers =
      context !== undefined
        ? await Promise.all(
            this.getParticipants(context).map((participant) =>
              this.getDiscordPeer(participant),
            ),
          )
        : await this.getKnownDiscordPeers();

    const results: HonchoSearchResult[] = [];
    const seen = new Set<string>();

    for (const peer of peers) {
      const conclusions = await assistant
        .conclusionsOf(peer)
        .query(query, topK);
      for (const conclusion of conclusions) {
        if (seen.has(conclusion.content)) {
          continue;
        }
        seen.add(conclusion.content);
        const result: HonchoSearchResult = {
          content: conclusion.content,
          source: "conclusion",
          peerId: peer.id,
          createdAt: conclusion.createdAt,
        };
        const peerName = this.getPeerDisplayName(peer);
        if (peerName !== undefined) {
          result.peerName = peerName;
        }
        results.push(result);
      }
    }

    const messages = await this.honcho.search(query, { limit: topK });
    for (const message of messages) {
      const content = `${message.peerId}: ${message.content}`;
      if (seen.has(content)) {
        continue;
      }
      seen.add(content);
      results.push({
        content,
        source: "message",
        peerId: message.peerId,
        createdAt: message.createdAt,
      });
    }

    return results.slice(0, topK);
  }

  private async getAssistantPeer(): Promise<Peer> {
    return this.getPeer(this.config.honchoAssistantPeerId, {
      source: "samebot-zero",
      role: "assistant",
      displayName: "samebot",
    });
  }

  private async getMessagePeer(message: AgentMessage): Promise<Peer> {
    if (message.role === "assistant") {
      return this.getAssistantPeer();
    }
    if (!message.authorId) {
      throw new Error(`Cannot sync user message ${message.id} without authorId`);
    }
    return this.getPeer(this.discordPeerId(message.authorId), {
      source: "discord",
      role: "user",
      discordUserId: message.authorId,
      displayName: message.author ?? message.authorId,
    });
  }

  private getDiscordPeer(participant: Participant): Promise<Peer> {
    return this.getPeer(participant.peerId, {
      source: "discord",
      role: "user",
      discordUserId: participant.discordUserId,
      displayName: participant.displayName,
    });
  }

  private getPeer(
    peerId: string,
    metadata: Record<string, unknown>,
  ): Promise<Peer> {
    const cached = this.peerCache.get(peerId);
    if (cached) {
      return cached;
    }

    const peer = this.honcho.peer(peerId, {
      metadata,
      configuration: {
        observeMe: true,
      },
    });
    this.peerCache.set(peerId, peer);
    return peer;
  }

  private getSession(channelId: string, isDm: boolean): Promise<Session> {
    const sessionId = this.sessionId(channelId, isDm);
    const cached = this.sessionCache.get(sessionId);
    if (cached) {
      return cached;
    }

    const session = this.honcho.session(sessionId, {
      metadata: {
        source: "discord",
        discordChannelId: channelId,
        isDm,
      },
      configuration: {
        reasoning: {
          enabled: true,
        },
        peerCard: {
          use: true,
          create: true,
        },
        summary: {
          enabled: true,
        },
        dream: {
          enabled: true,
        },
      },
      peers: [
        [
          this.config.honchoAssistantPeerId,
          {
            observeMe: true,
            observeOthers: true,
          },
        ],
      ],
    });
    this.sessionCache.set(sessionId, session);
    return session;
  }

  private async getKnownDiscordPeers(): Promise<Peer[]> {
    const page = await this.honcho.peers({
      filters: {
        metadata: {
          source: "discord",
        },
      },
      size: GLOBAL_SEARCH_PEER_LIMIT,
    });
    return page.items;
  }

  private getParticipants(context: AgentContext): Participant[] {
    const participants = new Map<string, Participant>();
    for (const message of context.history) {
      if (message.role !== "user" || !message.authorId) {
        continue;
      }
      const peerId = this.discordPeerId(message.authorId);
      // Re-insert so the map ends up ordered by each participant's latest message.
      participants.delete(peerId);
      participants.set(peerId, {
        peerId,
        discordUserId: message.authorId,
        displayName: message.author ?? message.authorId,
      });
    }
    return Array.from(participants.values());
  }

  private buildMessageContent(message: AgentMessage): string {
    const imageCount = message.images?.length ?? 0;
    if (imageCount === 0) {
      return message.content;
    }
    return `${message.content}\n[${imageCount} image${
      imageCount === 1 ? "" : "s"
    } attached]`;
  }

  private discordPeerId(discordUserId: string): string {
    return `discord-user-${discordUserId}`;
  }

  private sessionId(channelId: string, isDm: boolean): string {
    return isDm ? `discord-dm-${channelId}` : `discord-channel-${channelId}`;
  }

  private getPeerDisplayName(peer: Peer): string | undefined {
    const displayName = peer.metadata?.displayName;
    if (typeof displayName === "string") {
      return displayName;
    }
    return undefined;
  }
}
