import { EventEmitter } from "node:events";
import { snowflake } from "./snowflake";
import type { Trace } from "./trace";

/** How long one typing request shows "typing", as in Discord. */
export const TYPING_MS = 10_000;

export interface FakeUser {
  id: string;
  username: string;
  global_name: string | null;
  discriminator: string;
  avatar: null;
  bot?: boolean;
}

export interface FakeChannel {
  id: string;
  type: number;
  name: string;
  guild_id: string;
  position: number;
  parent_id?: string | null;
  owner_id?: string;
  thread_metadata?: Record<string, unknown>;
  permission_overwrites: unknown[];
  nsfw: boolean;
  topic: string | null;
  last_message_id: string | null;
  rate_limit_per_user: number;
}

export interface FakeAttachment {
  id: string;
  filename: string;
  size: number;
  url: string;
  proxy_url: string;
  content_type: string;
  description?: string;
  width?: number;
  height?: number;
}

export interface FakeMessage {
  id: string;
  channel_id: string;
  guild_id: string;
  author: FakeUser;
  member?: Record<string, unknown>;
  content: string;
  timestamp: string;
  edited_timestamp: string | null;
  tts: boolean;
  mention_everyone: boolean;
  mentions: FakeUser[];
  mention_roles: string[];
  attachments: FakeAttachment[];
  embeds: unknown[];
  components: unknown[];
  reactions?: Array<{ emoji: { id: string | null; name: string; animated?: boolean }; count: number; me: boolean; users: string[] }>;
  pinned: boolean;
  type: number;
  flags: number;
  message_reference?: { message_id: string; channel_id: string; guild_id: string };
  referenced_message?: FakeMessage | null;
  interaction_metadata?: Record<string, unknown>;
  thread?: FakeChannel;
  /** fakecord only: visible to this user alone (ephemeral interaction replies). */
  ephemeral_to?: string;
}

export interface StoredFile {
  data: Buffer;
  contentType: string;
}

export interface FakeDiscordOptions {
  botId: string;
  botName?: string;
  guildId: string;
  mainChannelId: string;
  mainChannelName?: string;
  baseUrl: string;
}

interface TypingState {
  until: number;
  timer: NodeJS.Timeout;
}

/**
 * The world as fakecord's Discord sees it: one guild, its channels, users and
 * messages. Changes go to the bot as gateway dispatches ("dispatch" events)
 * and into the trace.
 */
export class FakeDiscord extends EventEmitter {
  readonly bot: FakeUser;
  readonly guildId: string;
  readonly channels = new Map<string, FakeChannel>();
  readonly users = new Map<string, FakeUser>();
  readonly messages = new Map<string, FakeMessage[]>();
  readonly files = new Map<string, StoredFile>();
  /** Slash commands the bot registered, by name. */
  readonly commands = new Map<string, Record<string, unknown>>();
  readonly emojis: Array<{ id: string; name: string; animated: boolean }> = [];
  private readonly typing = new Map<string, TypingState>();
  /** Where each attachment's bytes were saved next to the trace, by URL. */
  private readonly savedFiles = new Map<string, string>();
  readonly baseUrl: string;

  constructor(
    readonly options: FakeDiscordOptions,
    readonly trace: Trace,
  ) {
    super();
    this.baseUrl = options.baseUrl;
    this.guildId = options.guildId;
    this.bot = {
      id: options.botId,
      username: options.botName ?? "samebot",
      global_name: options.botName ?? "samebot",
      discriminator: "0",
      avatar: null,
      bot: true,
    };
    this.users.set(this.bot.id, this.bot);
    this.addChannel(options.mainChannelName ?? "general", options.mainChannelId);
  }

  // ---- lookup -------------------------------------------------------------

  /** A channel by id, name or #name. */
  findChannel(ref: string): FakeChannel | undefined {
    const name = ref.replace(/^#/, "");
    return this.channels.get(ref) ?? [...this.channels.values()].find((channel) => channel.name === name);
  }

  channelOrCreate(ref: string): FakeChannel {
    return this.findChannel(ref) ?? this.addChannel(ref.replace(/^#/, ""));
  }

  /** A user by id or name, created on first use. */
  user(ref: string): FakeUser {
    const existing = this.users.get(ref) ?? [...this.users.values()].find((user) => user.username === ref);
    if (existing) {
      return existing;
    }
    const user: FakeUser = { id: snowflake(), username: ref, global_name: ref, discriminator: "0", avatar: null };
    this.users.set(user.id, user);
    return user;
  }

  member(user: FakeUser) {
    return {
      user,
      nick: null,
      roles: [],
      joined_at: new Date(0).toISOString(),
      deaf: false,
      mute: false,
      flags: 0,
      pending: false,
    };
  }

  channelMessages(channelId: string): FakeMessage[] {
    let list = this.messages.get(channelId);
    if (!list) {
      list = [];
      this.messages.set(channelId, list);
    }
    return list;
  }

  findMessage(channelId: string, messageId: string): FakeMessage | undefined {
    return this.messages.get(channelId)?.find((message) => message.id === messageId);
  }

  // ---- channels -----------------------------------------------------------

  addChannel(name: string, id = snowflake(), extra: Partial<FakeChannel> = {}): FakeChannel {
    const channel: FakeChannel = {
      id,
      type: 0,
      name,
      guild_id: this.guildId,
      position: this.channels.size,
      parent_id: null,
      permission_overwrites: [],
      nsfw: false,
      topic: null,
      last_message_id: null,
      rate_limit_per_user: 0,
      ...extra,
    };
    this.channels.set(id, channel);
    this.emit("dispatch", extra.type === 11 ? "THREAD_CREATE" : "CHANNEL_CREATE", {
      ...channel,
      ...(extra.type === 11 && { newly_created: true }),
    });
    this.trace.record(extra.type === 11 ? "thread.create" : "channel.create", { channel });
    return channel;
  }

  startThread(channelId: string, name: string, ownerId: string, messageId?: string): FakeChannel {
    const thread = this.addChannel(name, snowflake(), {
      type: 11,
      parent_id: channelId,
      owner_id: ownerId,
      thread_metadata: {
        archived: false,
        auto_archive_duration: 1440,
        archive_timestamp: new Date().toISOString(),
        locked: false,
      },
    });
    if (messageId) {
      const message = this.findMessage(channelId, messageId);
      if (message) {
        message.thread = thread;
        this.updateMessage(message);
      }
    }
    return thread;
  }

  // ---- messages -----------------------------------------------------------

  createMessage(
    channelId: string,
    author: FakeUser,
    body: {
      content?: string;
      attachments?: FakeAttachment[];
      embeds?: unknown[];
      components?: unknown[];
      reply_to?: string;
      flags?: number;
      interaction_metadata?: Record<string, unknown>;
      ephemeral_to?: string;
    },
  ): FakeMessage {
    const channel = this.channelOrCreate(channelId);
    const now = Date.now();
    let content = body.content ?? "";
    const mentions: FakeUser[] = [];
    // "@name" from fake users becomes a real mention, so the bot sees one.
    if (!author.bot) {
      content = content.replace(/@([\w-]+)/g, (match, name: string) => {
        const user = [...this.users.values()].find((candidate) => candidate.username === name);
        if (!user) {
          return match;
        }
        mentions.push(user);
        return `<@${user.id}>`;
      });
    }
    for (const match of content.matchAll(/<@!?(\d+)>/g)) {
      const user = match[1] ? this.users.get(match[1]) : undefined;
      if (user && !mentions.includes(user)) {
        mentions.push(user);
      }
    }
    const reference = body.reply_to ? this.findMessage(channel.id, body.reply_to) : undefined;
    const dm = channel.type === 1;
    const message: FakeMessage = {
      id: snowflake(now),
      channel_id: channel.id,
      guild_id: channel.guild_id,
      author,
      ...(dm ? {} : { member: this.member(author) }),
      content,
      timestamp: new Date(now).toISOString(),
      edited_timestamp: null,
      tts: false,
      mention_everyone: false,
      mentions,
      mention_roles: [],
      attachments: body.attachments ?? [],
      embeds: body.embeds ?? [],
      components: body.components ?? [],
      pinned: false,
      type: reference ? 19 : body.interaction_metadata ? 20 : 0,
      flags: body.flags ?? 0,
      ...(reference && {
        message_reference: { message_id: reference.id, channel_id: channel.id, guild_id: channel.guild_id },
        referenced_message: reference,
      }),
      ...(body.interaction_metadata && { interaction_metadata: body.interaction_metadata }),
      ...(body.ephemeral_to && { ephemeral_to: body.ephemeral_to }),
    };
    this.channelMessages(channel.id).push(message);
    channel.last_message_id = message.id;
    // A message from someone clears their typing indicator, as in Discord.
    this.stopTyping(channel.id, author.id, "message");
    this.trace.record("message.create", { message: this.forTrace(message) });
    if (!message.ephemeral_to) {
      this.emit("dispatch", "MESSAGE_CREATE", {
        ...this.publicMessage(message),
        ...(dm ? {} : { member: this.member(author) }),
      });
    }
    return message;
  }

  updateMessage(message: FakeMessage) {
    this.trace.record("message.update", { message: this.forTrace(message) });
    this.emit("dispatch", "MESSAGE_UPDATE", this.publicMessage(message));
  }

  deleteMessage(channelId: string, messageId: string): boolean {
    const list = this.messages.get(channelId);
    const index = list?.findIndex((message) => message.id === messageId) ?? -1;
    if (!list || index < 0) {
      return false;
    }
    list.splice(index, 1);
    this.trace.record("message.delete", { channelId, messageId });
    this.emit("dispatch", "MESSAGE_DELETE", { id: messageId, channel_id: channelId, guild_id: this.guildId });
    return true;
  }

  /** The message as Discord sends it (without fakecord's own fields). */
  publicMessage(message: FakeMessage) {
    const { ephemeral_to: _ephemeral, reactions, ...rest } = message;
    return {
      ...rest,
      ...(reactions && {
        reactions: reactions.map(({ users, ...reaction }) => ({
          ...reaction,
          me: users.includes(this.bot.id),
          count_details: { burst: 0, normal: users.length },
          burst_colors: [],
          me_burst: false,
          burst_count: 0,
        })),
      }),
    };
  }

  /** Enough of a message to replay it, without nesting the replied-to message. */
  forTrace(message: FakeMessage) {
    return {
      id: message.id,
      channelId: message.channel_id,
      author: { id: message.author.id, name: message.author.global_name ?? message.author.username, bot: !!message.author.bot },
      content: message.content,
      /** The text as Discord shows it, with mentions as @names. */
      display: message.content.replace(/<@!?(\d+)>/g, (match, id: string) => {
        const user = this.users.get(id);
        return user ? `@${user.global_name ?? user.username}` : match;
      }),
      attachments: message.attachments.map((attachment) => ({
        filename: attachment.filename,
        url: attachment.url,
        contentType: attachment.content_type,
        size: attachment.size,
        ...(this.savedFiles.has(attachment.url) && { file: this.savedFiles.get(attachment.url) }),
        ...(attachment.description && { description: attachment.description }),
      })),
      embeds: message.embeds,
      components: message.components,
      reactions: message.reactions?.map((reaction) => ({
        emoji: reaction.emoji.id ? `${reaction.emoji.name}:${reaction.emoji.id}` : reaction.emoji.name,
        count: reaction.users.length,
      })),
      replyTo: message.message_reference?.message_id,
      threadId: message.thread?.id,
      ephemeralTo: message.ephemeral_to,
      edited: message.edited_timestamp !== null,
    };
  }

  storeFile(channelId: string, filename: string, data: Buffer, contentType: string, description?: string): FakeAttachment {
    const id = snowflake();
    const safeName = filename.replace(/[^\w.-]/g, "_");
    const url = `${this.baseUrl}/attachments/${channelId}/${id}/${safeName}`;
    this.files.set(`${channelId}/${id}/${safeName}`, { data, contentType });
    const saved = this.trace.saveFile(`${id}-${safeName}`, data);
    if (saved) {
      this.savedFiles.set(url, saved);
    }
    const size = imageSize(data);
    return {
      id,
      filename,
      size: data.length,
      url,
      proxy_url: url,
      content_type: contentType,
      ...(description && { description }),
      ...(size && { width: size.width, height: size.height }),
    };
  }

  // ---- reactions ----------------------------------------------------------

  addReaction(channelId: string, messageId: string, user: FakeUser, emoji: string): boolean {
    const message = this.findMessage(channelId, messageId);
    if (!message) {
      return false;
    }
    const parsed = parseEmoji(emoji);
    message.reactions ??= [];
    let reaction = message.reactions.find(
      (candidate) => candidate.emoji.name === parsed.name && candidate.emoji.id === parsed.id,
    );
    if (!reaction) {
      reaction = { emoji: parsed, count: 0, me: false, users: [] };
      message.reactions.push(reaction);
    }
    if (!reaction.users.includes(user.id)) {
      reaction.users.push(user.id);
      reaction.count = reaction.users.length;
    }
    const dm = this.channels.get(channelId)?.type === 1;
    this.trace.record("reaction.add", { channelId, messageId, userId: user.id, user: user.username, emoji });
    this.emit("dispatch", "MESSAGE_REACTION_ADD", {
      user_id: user.id,
      channel_id: channelId,
      message_id: messageId,
      ...(dm ? {} : { guild_id: this.guildId, member: this.member(user) }),
      emoji: parsed,
      burst: false,
      type: 0,
      message_author_id: message.author.id,
    });
    return true;
  }

  removeReaction(channelId: string, messageId: string, user: FakeUser, emoji: string): boolean {
    const message = this.findMessage(channelId, messageId);
    const parsed = parseEmoji(emoji);
    const reaction = message?.reactions?.find(
      (candidate) => candidate.emoji.name === parsed.name && candidate.emoji.id === parsed.id,
    );
    if (!message || !reaction) {
      return false;
    }
    reaction.users = reaction.users.filter((id) => id !== user.id);
    reaction.count = reaction.users.length;
    message.reactions = (message.reactions ?? []).filter((candidate) => candidate.count > 0);
    const dm = this.channels.get(channelId)?.type === 1;
    this.trace.record("reaction.remove", { channelId, messageId, userId: user.id, user: user.username, emoji });
    this.emit("dispatch", "MESSAGE_REACTION_REMOVE", {
      user_id: user.id,
      channel_id: channelId,
      message_id: messageId,
      ...(dm ? {} : { guild_id: this.guildId }),
      emoji: parsed,
      burst: false,
      type: 0,
    });
    return true;
  }

  // ---- typing -------------------------------------------------------------

  /**
   * Discord's rule: a typing request shows "<user> is typing" for 10s from
   * when it arrives, and a message from that user clears it.
   */
  startTyping(channelId: string, user: FakeUser) {
    const key = `${channelId}:${user.id}`;
    const now = Date.now();
    const existing = this.typing.get(key);
    const details = { channelId, userId: user.id, user: user.username };
    this.trace.record("typing.request", details);
    if (existing) {
      clearTimeout(existing.timer);
      this.trace.record("typing.refresh", { ...details, until: now + TYPING_MS });
    } else {
      this.trace.record("typing.start", { ...details, until: now + TYPING_MS });
    }
    const timer = setTimeout(() => this.stopTyping(channelId, user.id, "expired"), TYPING_MS);
    timer.unref();
    this.typing.set(key, { until: now + TYPING_MS, timer });
    this.emit("dispatch", "TYPING_START", {
      channel_id: channelId,
      guild_id: this.guildId,
      user_id: user.id,
      timestamp: Math.floor(now / 1000),
      member: this.member(user),
    });
  }

  stopTyping(channelId: string, userId: string, reason: "expired" | "message") {
    const key = `${channelId}:${userId}`;
    const state = this.typing.get(key);
    if (!state) {
      return;
    }
    clearTimeout(state.timer);
    this.typing.delete(key);
    this.trace.record("typing.stop", { channelId, userId, user: this.users.get(userId)?.username, reason });
  }

  /** Users shown as typing right now, as "channelId:userId". */
  typingNow(): string[] {
    return [...this.typing.keys()];
  }

  isTyping(channelId: string, userId: string) {
    return this.typing.has(`${channelId}:${userId}`);
  }

  // ---- gateway payloads ---------------------------------------------------

  guildPayload() {
    const everyone = {
      id: this.guildId,
      name: "@everyone",
      color: 0,
      colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
      hoist: false,
      icon: null,
      unicode_emoji: null,
      position: 0,
      permissions: "2251799813685247",
      managed: false,
      mentionable: false,
      flags: 0,
    };
    const channels = [...this.channels.values()];
    return {
      id: this.guildId,
      name: "fakecord",
      icon: null,
      splash: null,
      discovery_splash: null,
      owner_id: this.bot.id,
      afk_channel_id: null,
      afk_timeout: 300,
      verification_level: 0,
      default_message_notifications: 0,
      explicit_content_filter: 0,
      roles: [everyone],
      emojis: this.emojis.map((emoji) => ({
        ...emoji,
        roles: [],
        require_colons: true,
        managed: false,
        available: true,
      })),
      features: [],
      mfa_level: 0,
      application_id: null,
      system_channel_id: this.options.mainChannelId,
      system_channel_flags: 0,
      rules_channel_id: null,
      vanity_url_code: null,
      description: null,
      banner: null,
      premium_tier: 0,
      preferred_locale: "en-US",
      public_updates_channel_id: null,
      nsfw_level: 0,
      stickers: [],
      premium_progress_bar_enabled: false,
      joined_at: new Date(0).toISOString(),
      large: false,
      unavailable: false,
      member_count: this.users.size,
      voice_states: [],
      members: [this.member(this.bot)],
      channels: channels.filter((channel) => channel.type !== 11),
      threads: channels.filter((channel) => channel.type === 11),
      presences: [],
      stage_instances: [],
      guild_scheduled_events: [],
      soundboard_sounds: [],
    };
  }
}

export function parseEmoji(emoji: string): { id: string | null; name: string; animated?: boolean } {
  const decoded = decodeURIComponent(emoji);
  const custom = decoded.match(/^<?(a)?:?([^:]+):(\d+)>?$/);
  if (custom?.[2] && custom[3]) {
    return { id: custom[3], name: custom[2], ...(custom[1] && { animated: true }) };
  }
  return { id: null, name: decoded };
}

/** Width and height of a PNG, GIF or JPEG, if it is one. */
export function imageSize(data: Buffer): { width: number; height: number } | null {
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (data.length > 10 && data.toString("ascii", 0, 3) === "GIF") {
    return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  }
  if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < data.length) {
      if (data[offset] !== 0xff) {
        return null;
      }
      const marker = data[offset + 1] ?? 0;
      const length = data.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
      }
      offset += 2 + length;
    }
  }
  return null;
}
