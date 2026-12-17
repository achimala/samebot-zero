import type { FakeAttachment, FakeDiscord, FakeMessage, FakeUser } from "./discord";
import { snowflake } from "./snowflake";
import type { Trace } from "./trace";

export interface RestRequest {
  method: string;
  /** Path after /api/v10, without the query. */
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface RestResponse {
  status: number;
  body?: unknown;
}

interface ParsedBody {
  json: Record<string, unknown>;
  files: Array<{ index: number; name: string; data: Buffer; contentType: string }>;
}

type Handler = (request: RestRequest, params: string[], body: ParsedBody) => RestResponse | Promise<RestResponse>;

interface Route {
  method: string;
  pattern: RegExp;
  /** Name used in traces and for --latency (e.g. typing, message.create). */
  name: string;
  handler: Handler;
}

/** An interaction a fake user started, so the bot's responses land in the right place. */
export interface PendingInteraction {
  id: string;
  token: string;
  channelId: string;
  user: FakeUser;
  /** The message whose component was clicked. */
  sourceMessageId?: string;
  /** The bot's reply to the interaction, once it makes one. */
  replyMessageId?: string;
  name: string;
}

const ok = (body?: unknown): RestResponse => (body === undefined ? { status: 204 } : { status: 200, body });
const notFound = (what: string, code: number): RestResponse => ({
  status: 404,
  body: { message: `Unknown ${what}`, code },
});

/**
 * The REST endpoints samebot uses, under /api/v10. Anything else is logged
 * loudly as an unknown route and answered with a 404.
 */
export class FakeRest {
  private readonly routes: Route[] = [];
  readonly interactions = new Map<string, PendingInteraction>();

  constructor(
    private readonly discord: FakeDiscord,
    private readonly trace: Trace,
  ) {
    const d = discord;
    this.add("GET", /^\/gateway\/bot$/, "gateway", () =>
      ok({
        url: `${d.baseUrl.replace(/^http/, "ws")}/gateway`,
        shards: 1,
        session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 },
      }),
    );
    this.add("GET", /^\/gateway$/, "gateway", () => ok({ url: `${d.baseUrl.replace(/^http/, "ws")}/gateway` }));
    this.add("GET", /^\/users\/(?:@|%40)me$/, "user", () => ok(d.bot));
    this.add("GET", /^\/users\/(\d+)$/, "user", (_req, [id]) => {
      const user = d.users.get(id ?? "");
      return user ? ok(user) : notFound("User", 10013);
    });
    this.add("GET", /^\/applications\/@me$/, "application", () =>
      ok({ id: d.bot.id, name: d.bot.username, flags: 0, bot: d.bot, owner: d.bot }),
    );
    this.add("PUT", /^\/applications\/(\d+)\/guilds\/(\d+)\/commands$/, "commands", (_req, _params, body) => {
      const list = Array.isArray(body.json) ? (body.json as Array<Record<string, unknown>>) : [];
      const registered: Array<Record<string, unknown>> = list.map((command) => ({
        ...command,
        id: snowflake(),
        application_id: d.bot.id,
        guild_id: d.guildId,
        version: snowflake(),
      }));
      for (const command of registered) {
        d.commands.set(String(command.name), command);
      }
      return ok(registered);
    });
    this.add("PUT", /^\/applications\/(\d+)\/commands$/, "commands", (_req, _params, body) =>
      ok(Array.isArray(body.json) ? body.json : []),
    );
    this.add("GET", /^\/guilds\/(\d+)\/messages\/search$/, "messages.search", ({ query }, [guild]) => {
      const channel = d.channels.get(query.get("channel_id") ?? "");
      if (!channel || channel.guild_id !== guild) return notFound("Channel", 10003);
      const limit = Number(query.get("limit") ?? 25);
      if (!Number.isInteger(limit) || limit < 1 || limit > 25) return { status: 400 };
      const min = query.get("min_id");
      const max = query.get("max_id");
      const author = query.get("author_id");
      // Approximate Discord's default token proximity for simple scripted queries.
      const tokens = (value: string): string[] => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      const terms = tokens(query.get("content") ?? "");
      const hits = d.channelMessages(channel.id).filter(m => {
        if (m.ephemeral_to || (author && author !== m.author.id)) return false;
        if (min && BigInt(m.id) <= BigInt(min)) return false;
        if (max && BigInt(m.id) >= BigInt(max)) return false;
        if (!terms.length) return true;
        const words = tokens(m.content);
        return words.some((word, i) => {
          if (word !== terms[0]) return false;
          let previous = i;
          for (const term of terms.slice(1)) {
            const next = words.indexOf(term, previous + 1);
            if (next < 0 || next > previous + 3) return false;
            previous = next;
          }
          return true;
        });
      });
      return ok({
        doing_deep_historical_index: false,
        total_results: hits.length,
        messages: hits.slice(-limit).reverse().map(hit => [d.publicMessage(hit)]),
      });
    });
    this.add("GET", /^\/guilds\/(\d+)$/, "guild", () => ok(d.guildPayload()));
    this.add("GET", /^\/guilds\/(\d+)\/channels$/, "guild", () => ok(d.guildPayload().channels));
    this.add("POST", /^\/guilds\/(\d+)\/emojis$/, "emoji.create", (_req, _, body) => {
      const animated = String(body.json.image).startsWith("data:image/gif;");
      const emoji = { id: snowflake(), name: String(body.json.name), animated };
      d.emojis.push(emoji);
      return ok(emoji);
    });
    this.add("DELETE", /^\/guilds\/(\d+)\/emojis\/(\d+)$/, "emoji.delete", (_req, [, id]) => {
      const index = d.emojis.findIndex((emoji) => emoji.id === id);
      if (index < 0) return notFound("Emoji", 10014);
      d.emojis.splice(index, 1);
      return ok();
    });
    this.add("GET", /^\/guilds\/(\d+)\/emojis$/, "emojis", () => ok(d.guildPayload().emojis));
    this.add("GET", /^\/guilds\/(\d+)\/members\/(\d+)$/, "member", (_req, [, userId]) => {
      const user = d.users.get(userId ?? "");
      return user ? ok(d.member(user)) : notFound("Member", 10007);
    });
    this.add("GET", /^\/channels\/(\d+)$/, "channel", (_req, [channelId]) => {
      const channel = d.channels.get(channelId ?? "");
      return channel ? ok(channel) : notFound("Channel", 10003);
    });
    this.add("GET", /^\/channels\/(\d+)\/messages$/, "messages.list", (req, [channelId]) =>
      this.listMessages(channelId ?? "", req.query),
    );
    this.add("GET", /^\/channels\/(\d+)\/messages\/(\d+)$/, "message.get", (_req, [channelId, messageId]) => {
      const message = d.findMessage(channelId ?? "", messageId ?? "");
      return message && !message.ephemeral_to ? ok(d.publicMessage(message)) : notFound("Message", 10008);
    });
    this.add("POST", /^\/channels\/(\d+)\/messages$/, "message.create", (_req, [channelId], body) =>
      this.createMessage(channelId ?? "", body),
    );
    this.add("PATCH", /^\/channels\/(\d+)\/messages\/(\d+)$/, "message.edit", (_req, [channelId, messageId], body) =>
      this.editMessage(channelId ?? "", messageId ?? "", body),
    );
    this.add("DELETE", /^\/channels\/(\d+)\/messages\/(\d+)$/, "message.delete", (_req, [channelId, messageId]) =>
      d.deleteMessage(channelId ?? "", messageId ?? "") ? ok() : notFound("Message", 10008),
    );
    this.add("POST", /^\/channels\/(\d+)\/typing$/, "typing", (_req, [channelId]) => {
      if (!d.channels.has(channelId ?? "")) {
        return notFound("Channel", 10003);
      }
      d.startTyping(channelId ?? "", d.bot);
      return ok();
    });
    this.add(
      "PUT",
      /^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/(?:@|%40)me$/,
      "reaction.add",
      (_req, [channelId, messageId, emoji]) =>
        d.addReaction(channelId ?? "", messageId ?? "", d.bot, emoji ?? "") ? ok() : notFound("Message", 10008),
    );
    this.add(
      "DELETE",
      /^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/(?:@|%40)me$/,
      "reaction.remove",
      (_req, [channelId, messageId, emoji]) =>
        d.removeReaction(channelId ?? "", messageId ?? "", d.bot, emoji ?? "") ? ok() : notFound("Message", 10008),
    );
    this.add(
      "POST",
      /^\/channels\/(\d+)\/messages\/(\d+)\/threads$/,
      "thread.create",
      (_req, [channelId, messageId], body) => {
        const name = typeof body.json.name === "string" ? body.json.name : "thread";
        return ok(d.startThread(channelId ?? "", name, d.bot.id, messageId));
      },
    );
    this.add("POST", /^\/channels\/(\d+)\/threads$/, "thread.create", (_req, [channelId], body) => {
      const name = typeof body.json.name === "string" ? body.json.name : "thread";
      return ok(d.startThread(channelId ?? "", name, d.bot.id));
    });
    this.add("PUT", /^\/channels\/(\d+)\/thread-members\/(?:@|%40)me$/, "thread.join", () => ok());
    this.add("POST", /^\/interactions\/(\d+)\/([^/]+)\/callback$/, "interaction.callback", (req, [, token], body) =>
      this.interactionCallback(token ?? "", req.query, body),
    );
    this.add(
      "GET",
      /^\/webhooks\/(\d+)\/([^/]+)\/messages\/(?:@|%40)original$/,
      "interaction.original",
      (_req, [, token]) => {
        const reply = this.interactionReply(token ?? "");
        return reply ? ok(d.publicMessage(reply)) : notFound("Message", 10008);
      },
    );
    this.add(
      "PATCH",
      /^\/webhooks\/(\d+)\/([^/]+)\/messages\/(?:@|%40)original$/,
      "interaction.edit",
      (_req, [, token], body) => this.editInteractionReply(token ?? "", body),
    );
    this.add(
      "DELETE",
      /^\/webhooks\/(\d+)\/([^/]+)\/messages\/(?:@|%40)original$/,
      "interaction.delete",
      (_req, [, token]) => {
        const reply = this.interactionReply(token ?? "");
        return reply && d.deleteMessage(reply.channel_id, reply.id) ? ok() : notFound("Message", 10008);
      },
    );
    this.add("POST", /^\/webhooks\/(\d+)\/([^/]+)$/, "interaction.followup", (_req, [, token], body) => {
      const interaction = this.interactions.get(token ?? "");
      if (!interaction) {
        return notFound("Webhook", 10015);
      }
      return ok(d.publicMessage(this.postFromBody(interaction.channelId, body, interaction)));
    });
  }

  /** Finds the route for a request; undefined means fakecord doesn't implement it. */
  match(method: string, path: string): { route: Route; params: string[] } | undefined {
    for (const route of this.routes) {
      if (route.method !== method) {
        continue;
      }
      const match = route.pattern.exec(path);
      if (match) {
        return { route, params: match.slice(1).map((part) => decodeURIComponent(part)) };
      }
    }
    return undefined;
  }

  async handle(request: RestRequest, matched: { route: Route; params: string[] }): Promise<RestResponse> {
    const body = await parseBody(request);
    return matched.route.handler(request, matched.params, body);
  }

  // ---- messages -----------------------------------------------------------

  private listMessages(channelId: string, query: URLSearchParams): RestResponse {
    if (!this.discord.channels.has(channelId)) {
      return notFound("Channel", 10003);
    }
    const limit = Math.min(Number(query.get("limit") ?? 50) || 50, 100);
    let list = this.discord.channelMessages(channelId).filter((message) => !message.ephemeral_to);
    const around = query.get("around");
    if (around) {
      const index = list.findIndex((m) => m.id === around);
      if (index < 0) return ok([]);
      const half = Math.floor(limit / 2);
      list = list.slice(Math.max(0, index - half), index + half + 1);
    }
    const before = query.get("before");
    const after = query.get("after");
    if (before) {
      list = list.filter((message) => BigInt(message.id) < BigInt(before));
    }
    if (after) {
      list = list.filter((message) => BigInt(message.id) > BigInt(after));
      list = list.slice(0, limit);
    } else {
      list = list.slice(-limit);
    }
    // Newest first, as Discord returns them.
    return ok(list.reverse().map((message) => this.discord.publicMessage(message)));
  }

  private createMessage(channelId: string, body: ParsedBody): RestResponse {
    if (!this.discord.channels.has(channelId)) {
      return notFound("Channel", 10003);
    }
    return ok(this.discord.publicMessage(this.postFromBody(channelId, body)));
  }

  private postFromBody(channelId: string, body: ParsedBody, interaction?: PendingInteraction): FakeMessage {
    const json = body.json;
    const reference = json.message_reference as { message_id?: string } | undefined;
    const flags = typeof json.flags === "number" ? json.flags : 0;
    return this.discord.createMessage(channelId, this.discord.bot, {
      content: typeof json.content === "string" ? json.content : "",
      attachments: this.attachmentsFromBody(channelId, body, []),
      embeds: Array.isArray(json.embeds) ? json.embeds : [],
      components: Array.isArray(json.components) ? json.components : [],
      flags,
      ...(reference?.message_id && { reply_to: reference.message_id }),
      ...(interaction && {
        interaction_metadata: {
          id: interaction.id,
          type: 3,
          user: interaction.user,
          authorizing_integration_owners: {},
          name: interaction.name,
        },
      }),
      ...(interaction && flags & 64 && { ephemeral_to: interaction.user.id }),
    });
  }

  private editMessage(channelId: string, messageId: string, body: ParsedBody): RestResponse {
    const message = this.discord.findMessage(channelId, messageId);
    if (!message) {
      return notFound("Message", 10008);
    }
    if (message.author.id !== this.discord.bot.id) {
      return { status: 403, body: { message: "Cannot edit a message authored by another user", code: 50005 } };
    }
    this.applyEdit(message, body);
    return ok(this.discord.publicMessage(message));
  }

  private applyEdit(message: FakeMessage, body: ParsedBody) {
    const json = body.json;
    if (typeof json.content === "string" || json.content === null) {
      message.content = json.content ?? "";
    }
    if (Array.isArray(json.embeds)) {
      message.embeds = json.embeds;
    }
    if (Array.isArray(json.components)) {
      message.components = json.components;
    }
    if (Array.isArray(json.attachments) || body.files.length > 0) {
      message.attachments = this.attachmentsFromBody(message.channel_id, body, message.attachments);
    }
    if (typeof json.flags === "number") {
      message.flags = json.flags;
    }
    message.edited_timestamp = new Date().toISOString();
    this.discord.updateMessage(message);
  }

  /**
   * Attachments after a send or edit: existing ones the payload lists by id
   * are kept (all of them if it lists none), plus the uploaded files.
   */
  private attachmentsFromBody(channelId: string, body: ParsedBody, existing: FakeAttachment[]): FakeAttachment[] {
    const listed = Array.isArray(body.json.attachments)
      ? (body.json.attachments as Array<{ id?: string | number; filename?: string; description?: string }>)
      : undefined;
    const kept = listed
      ? existing.filter((attachment) => listed.some((entry) => String(entry.id) === attachment.id))
      : existing;
    const uploaded = body.files.map((file) => {
      const entry = listed?.find((candidate) => String(candidate.id) === String(file.index));
      return this.discord.storeFile(
        channelId,
        entry?.filename ?? file.name,
        file.data,
        file.contentType,
        entry?.description,
      );
    });
    return [...kept, ...uploaded];
  }

  // ---- interactions -------------------------------------------------------

  private interactionReply(token: string): FakeMessage | undefined {
    const interaction = this.interactions.get(token);
    const messageId = interaction?.replyMessageId ?? interaction?.sourceMessageId;
    return interaction && messageId ? this.discord.findMessage(interaction.channelId, messageId) : undefined;
  }

  private interactionCallback(token: string, query: URLSearchParams, body: ParsedBody): RestResponse {
    const interaction = this.interactions.get(token);
    if (!interaction) {
      return notFound("Interaction", 10062);
    }
    const type = body.json.type;
    const data = { json: (body.json.data ?? {}) as Record<string, unknown>, files: body.files };
    this.trace.record("interaction.response", { interactionId: interaction.id, type });
    let message: FakeMessage | undefined;
    switch (type) {
      case 4:
        message = this.postFromBody(interaction.channelId, data, interaction);
        interaction.replyMessageId = message.id;
        break;
      case 5:
        // Deferred: Discord shows "<bot> is thinking..." until the reply is edited in.
        message = this.discord.createMessage(interaction.channelId, this.discord.bot, {
          content: "",
          flags: 128 | ((data.json.flags as number | undefined) ?? 0),
          interaction_metadata: { id: interaction.id, type: 2, user: interaction.user, name: interaction.name },
          ...(((data.json.flags as number | undefined) ?? 0) & 64 && { ephemeral_to: interaction.user.id }),
        });
        interaction.replyMessageId = message.id;
        break;
      case 6:
        break;
      case 7: {
        const source = interaction.sourceMessageId
          ? this.discord.findMessage(interaction.channelId, interaction.sourceMessageId)
          : undefined;
        if (source) {
          this.applyEdit(source, data);
          message = source;
        }
        break;
      }
      case 9:
        this.trace.record("interaction.modal", { interactionId: interaction.id, modal: data.json });
        break;
      default:
        console.error(`[fakecord] unknown interaction response type ${String(type)}`);
    }
    if (query.get("with_response") === "true") {
      return ok({
        interaction: {
          id: interaction.id,
          type: 3,
          response_message_id: message?.id,
          response_message_loading: type === 5,
          response_message_ephemeral: false,
        },
        resource: { type, ...(message && { message: this.discord.publicMessage(message) }) },
      });
    }
    return ok();
  }

  private editInteractionReply(token: string, body: ParsedBody): RestResponse {
    const reply = this.interactionReply(token);
    if (!reply) {
      return notFound("Message", 10008);
    }
    reply.flags &= ~128;
    this.applyEdit(reply, body);
    return ok(this.discord.publicMessage(reply));
  }

  private add(method: string, pattern: RegExp, name: string, handler: Handler) {
    this.routes.push({ method, pattern, name, handler });
  }
}

async function parseBody(request: RestRequest): Promise<ParsedBody> {
  const type = String(request.headers["content-type"] ?? "");
  if (request.body.length === 0) {
    return { json: {}, files: [] };
  }
  if (type.startsWith("multipart/form-data")) {
    // Node's own Request parses multipart for us.
    const form = await new Request("http://fakecord/", {
      method: "POST",
      headers: { "content-type": type },
      body: new Uint8Array(request.body),
    }).formData();
    const json = JSON.parse(String(form.get("payload_json") ?? "{}")) as Record<string, unknown>;
    const files: ParsedBody["files"] = [];
    for (const [key, value] of form.entries()) {
      const match = /^files\[(\d+)\]$/.exec(key);
      if (match && typeof value !== "string") {
        files.push({
          index: Number(match[1]),
          name: value.name,
          data: Buffer.from(await value.arrayBuffer()),
          contentType: value.type || "application/octet-stream",
        });
      }
    }
    return { json, files };
  }
  try {
    return { json: JSON.parse(request.body.toString("utf8")) as Record<string, unknown>, files: [] };
  } catch {
    return { json: {}, files: [] };
  }
}
