/** Trial-only read adapter. The worker gets a throwaway Fakecord token. */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { RestRequest, RestResponse } from "../src/fakecord/rest";
import { Fakecord } from "../src/fakecord/server";

const id = (s: string | undefined): s is string => !!s && /^[1-9][0-9]{0,19}$/.test(s);

// With no credential, any call reaching the transport fails before network I/O.
function adapter(channel: string, guild: string, bot: string, token?: string, signal = new AbortController().signal) {
  const base = "/channels/" + channel;
  const g = "/guilds/" + guild;
  let requests = 0;
  let limited = 0;
  let retries = 0;
  let waitUntil = 0;
  let stopped = false;
  const consecutive = new Map<string, number>();
  let actor = "";
  const routes = { lists: 0, context: 0, single: 0, search: 0, permissions: 0 };
  // A single origin and method. Never forward headers, bodies, arbitrary URLs or redirects.
  async function read(path: string, query = new URLSearchParams(), worker = false): Promise<RestResponse> {
    const message = path.startsWith(base + "/messages/") && id(path.slice((base + "/messages/").length));
    const list = path === base + "/messages";
    const search = path === g + "/messages/search";
    const meta =
      path === base || path === g || path === g + "/members/" + bot || (actor && path === g + "/members/" + actor);
    if (!message && !list && !search && !meta) throw Error("Out-of-scope Discord route");
    const allowed = list
      ? ["limit", "before", "after", "around"]
      : search
        ? ["channel_id", "limit", "min_id", "max_id", "author_id", "content", "sort_by", "sort_order"]
        : [];
    for (const [key, value] of query) {
      if (
        !allowed.includes(key) ||
        query.getAll(key).length !== 1 ||
        (!["content", "sort_by", "sort_order"].includes(key) && !/^\d{1,20}$/.test(value))
      ) {
        throw Error("Unexpected Discord parameter");
      }
    }
    if (search && query.get("channel_id") !== channel) throw Error("Out-of-scope search");
    const url = new URL("https://discord.com/api/v10" + path);
    url.search = query.toString();
    const route = list
      ? query.has("around")
        ? "context"
        : "lists"
      : message
        ? "single"
        : search
          ? "search"
          : "permissions";
    // Match the production walk's pace and leave capacity for the live bot.
    // Discord can change its buckets. Honor its actual reset and retry times.
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      if (list) await delay(1000, undefined, { signal });
      while (Date.now() < waitUntil) await delay(waitUntil - Date.now(), undefined, { signal });
      if (stopped) throw Error("Discord trial stopped");
      requests++;
      if (!token) throw Error("Unexpected upstream read during isolation check");
      routes[route]++;
      const res = await fetch(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        headers: { Authorization: "Bot " + token },
      }).catch(() => null);
      if (!res || res.status >= 500) {
        await res?.body?.cancel();
        if (attempt >= 3) throw Error("Discord GET unavailable");
        retries++;
        await delay(1000 * 2 ** attempt);
        continue;
      }
      const bucket = res.headers.get("x-ratelimit-bucket") ?? route;
      if (res.headers.has("x-ratelimit-remaining") && Number(res.headers.get("x-ratelimit-remaining")) <= 1) {
        const reset = Number(res.headers.get("x-ratelimit-reset-after"));
        if (Number.isFinite(reset)) waitUntil = Math.max(waitUntil, Date.now() + Math.ceil(reset * 1000));
      }
      const body = await res.json();
      if (res.status === 429) {
        limited++;
        const strikes = (consecutive.get(bucket) ?? 0) + 1;
        consecutive.set(bucket, strikes);
        const seconds = Number(body.retry_after ?? res.headers.get("retry-after"));
        if (body.global || strikes > 3 || !Number.isFinite(seconds) || seconds < 0) {
          stopped = true;
          throw Error("Shared Discord rate limit");
        }
        waitUntil = Math.max(waitUntil, Date.now() + Math.ceil(Math.max(1, seconds) * 1000));
        // The normal Rust transport handles proxied 429s. The independent
        // comparison walk retries its own reads against the same fixed bound.
        if (!worker) continue;
      } else consecutive.delete(bucket);
      if (res.status >= 400 && res.status !== 429 && !(message && res.status === 404 && body.code === 10008))
        throw Error("Discord read rejected");
      if (res.status === 200) {
        if (
          (path === base && (body.id !== channel || body.guild_id !== guild)) ||
          (path === g && body.id !== guild) ||
          (meta && path.startsWith(g + "/members/") && body.user?.id !== path.slice((g + "/members/").length)) ||
          (message && body.id !== path.slice((base + "/messages/").length))
        )
          throw Error("Unexpected Discord identity");
        const messages = list ? body : message ? [body] : search ? body.messages.flat() : [];
        for (const m of messages) {
          if (m.channel_id !== channel || (m.guild_id && m.guild_id !== guild)) throw Error("Unexpected message scope");
          if (
            m.referenced_message?.channel_id !== channel ||
            (m.referenced_message?.guild_id && m.referenced_message.guild_id !== guild)
          )
            delete m.referenced_message;
          if (m.referenced_message) delete m.referenced_message.referenced_message;
          delete m.message_snapshots;
        }
      }
      return { status: res.status, body };
    }
  }

  function bind(server: Fakecord, trialToken: string, maxRows: number, requester: string, newest?: string) {
    actor = requester;
    const local = server.rest.handle.bind(server.rest);
    let failed = false;
    let fetched = 0;
    const forward = async (request: RestRequest) => {
      if (request.method !== "GET" || request.headers.authorization !== "Bot " + trialToken)
        throw Error("Rejected live request");
      // A sample must stay partial. Never substitute a successful empty page.
      if (request.path === base + "/messages" && request.query.get("limit") === "100" && fetched >= maxRows)
        return { status: 503, body: {} };
      // The two REST walks and the worker's normal 50-message refresh all
      // need the same upper boundary even if new posts arrive during the run.
      const query = new URLSearchParams(request.query);
      if (newest && request.path === base + "/messages" && !query.has("around") && !query.has("after")) {
        const before = query.get("before");
        if (!before || (id(before) && BigInt(before) > BigInt(newest)))
          query.set("before", String(BigInt(newest) + 1n));
      }
      const result = await read(request.path, query, true);
      if (result.status === 200 && request.path === base + "/messages" && request.query.get("limit") === "100") {
        fetched += (result.body as unknown[]).length;
      }
      return result;
    };
    server.rest.handle = async (req, match) => {
      if (req.method !== "GET" || !/^\/(channels|guilds)\//.test(req.path)) return local(req, match);
      if (req.path === g + "/channels") return { status: 200, body: [] };
      if (req.path === g + "/emojis") return local(req, match);
      try {
        return await forward(req);
      } catch {
        failed = true;
        return { status: 403, body: {} };
      }
    };
    return {
      server,
      channel,
      newest,
      trialToken,
      read,
      counts: () => ({ requests, limited, retries, fetched, failed, routes: { ...routes } }),
    };
  }

  return { read, bind };
}

export async function checkIsolation() {
  const trialToken = randomBytes(32).toString("hex");
  const server = new Fakecord({ trialToken });
  await server.start();
  try {
    const { guildId, bot } = server.discord;
    const channel = server.discord.findChannel("general")!.id;
    const source = adapter(channel, guildId, bot.id).bind(server, trialToken, 100, server.discord.user("anshu").id);
    const headers = { authorization: "Bot " + trialToken, "content-type": "application/json" };
    const root = server.url + "/api/v10";
    const messages = root + "/channels/" + channel + "/messages";
    const sent = await fetch(messages, { method: "POST", headers, body: JSON.stringify({ content: "local only" }) });
    const message = (await sent.json()) as { id: string };
    if (!sent.ok || !server.discord.findMessage(channel, message.id)) throw Error("Missing local send");
    const url = messages + "/" + message.id;
    const changed = await fetch(url, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ content: "changed locally" }),
    });
    if (!changed.ok || server.discord.findMessage(channel, message.id)?.content !== "changed locally")
      throw Error("Missing local edit");
    const removed = await fetch(url, { method: "DELETE", headers });
    if (!removed.ok || server.discord.findMessage(channel, message.id)) throw Error("Missing local delete");
    const reads = [
      "/channels/2/messages",
      "/guilds/" + guildId + "/messages/search?channel_id=" + channel + "&channel_id=2",
      "/channels/" + channel + "/messages?before=https%3A%2F%2Fexample.com",
    ];
    for (const path of reads) {
      if ((await fetch(root + path, { headers })).status !== 403) throw Error("Read outside trial scope");
    }
    if (source.counts().requests || server.trace.events.length || server.unknownRoutes.length)
      throw Error("Trial escaped isolation");
    return { localWrites: 3, deniedReads: reads.length, upstream: 0 };
  } finally {
    await server.stop();
  }
}

export async function discordTrial(maxRows: number, signal: AbortSignal) {
  const { DISCORD_TOKEN: token, MAIN_CHANNEL_ID: channel, MAIN_GUILD_ID: guild, DISCORD_APP_ID: bot } = process.env;
  if (!token || !id(channel) || !id(guild) || !id(bot)) throw Error("Missing main channel Discord configuration");
  const trialToken = randomBytes(32).toString("hex");

  const { read, bind } = adapter(channel, guild, bot, token, signal);
  const g = "/guilds/" + guild;
  const base = "/channels/" + channel;
  // Resolve the configured owner's hash against the guild owner or recent authors.
  const digest = readFileSync(new URL("../rust/owner.sha256", import.meta.url), "utf8").trim();
  const match = (value: string) => id(value) && createHash("sha256").update(value).digest("hex") === digest;
  const info = await read(g);
  if (info.status !== 200) throw Error("Discord guild unavailable");
  const owner = (info.body as { owner_id: string }).owner_id;
  const recent = await read(base + "/messages", new URLSearchParams({ limit: "100" }));
  if (recent.status !== 200) throw Error("Discord messages unavailable");
  const page = recent.body as { id: string; author: { id: string } }[];
  const newest = page[0]?.id;
  if (!id(newest)) throw Error("No high-water mark");
  const authors = page.map((m) => m.author.id);
  const actor = [owner, ...authors].find(match) ?? "";
  if (!actor) throw Error("Cannot verify main requester");
  const server = new Fakecord({ botId: bot, guildId: guild, mainChannelId: channel, trialToken });
  await server.start();
  const user = server.discord.user("anshu");
  server.discord.users.delete(user.id);
  user.id = actor;
  server.discord.users.set(actor, user);

  return bind(server, trialToken, maxRows, actor, newest);
}

export type Restored = { newest_id: string; scanned: number; included: number };

// The oracle is a second, independently bounded REST walk. Compare exact raw
// content and links without copying texts into a report or accepting SQL counts
// in place of message equality. Concurrent changes must be investigated.
export async function verifyLiveWalk(
  db: import("pg").Client,
  live: Awaited<ReturnType<typeof discordTrial>>,
  progress: (scanned: number) => void,
  restored?: Restored,
) {
  const { channel, server, read } = live;
  const state = (
    await db.query(
      "select newest_id, before_id, scanned::int, completed is not null as complete from samebot.history_sync where channel=$1",
      [channel],
    )
  ).rows[0];
  if (!state?.newest_id) throw Error("Empty archive scope");
  // Start at the preflight boundary even if the worker missed the first post.
  let before = String(BigInt(live.newest ?? state.newest_id) + 1n);
  const expected = state.scanned - (restored?.scanned ?? 0);
  if (expected < 0) throw Error("Restored walk lost its checkpoint");
  let scanned = 0,
    included = 0,
    replies = 0,
    edits = 0;
  const route = "/channels/" + channel + "/messages";
  while (scanned < expected) {
    const result = await read(
      route,
      new URLSearchParams({ before, limit: String(Math.min(100, expected - scanned)) }),
    );
    const page = result.body as import("../src/fakecord/discord").FakeMessage[];
    if (result.status !== 200 || !page.length) throw Error("Discord verification page missing");
    const lower = page.at(-1)!.id;
    if (restored && BigInt(lower) <= BigInt(restored.newest_id)) throw Error("Seed counted twice");
    const rows = (
      await db.query(
        `select id,author_id,created,edited,reply_id,coalesce(original,body) as content
      from samebot.chat where channel=$1 and author_id is not null
      and lpad(id,20,'0')>=lpad($2,20,'0') and lpad(id,20,'0')<lpad($3,20,'0') order by lpad(id,20,'0') desc`,
        [channel, lower, before],
      )
    ).rows;
    let i = 0;
    for (const m of page) {
      if (![0, 19, 20, 23].includes(m.type) || JSON.stringify(m).includes("sk-ant-")) continue;
      if (
        m.author.bot &&
        (m.author.id !== server.discord.bot.id ||
          m.content.startsWith("**:") ||
          (!m.content &&
            !m.attachments.some(
              (a) => a.content_type?.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(a.filename),
            )))
      )
        continue;
      const row = rows[i++];
      const ref = m.message_reference;
      const reply = ref && (!ref.channel_id || ref.channel_id === channel) ? (ref.message_id ?? null) : null;
      const edit = m.edited_timestamp ? Date.parse(m.edited_timestamp) : null;
      if (
        !row ||
        m.id !== row.id ||
        row.author_id !== m.author.id ||
        row.content !== m.content ||
        row.created.getTime() !== Date.parse(m.timestamp) ||
        row.reply_id !== reply ||
        (row.edited?.getTime() ?? null) !== edit
      )
        throw Error("Discord and stored history differ");
      if (reply) replies++;
      if (edit) edits++;
    }
    if (i !== rows.length) throw Error("Unexpected stored messages");
    included += i;
    scanned += page.length;
    if (scanned % 10000 === 0) progress(scanned);
    before = lower;
  }
  if (state.before_id && state.before_id !== before) throw Error("History shifted during comparison");
  if (state.complete) {
    const last = await read(route, new URLSearchParams({ before, limit: restored ? "1" : "100" }));
    if (last.status !== 200 || !Array.isArray(last.body) ||
        last.body.some((m) => !restored || BigInt(m.id) > BigInt(restored.newest_id)))
      throw Error("Unverified end of history");
  }
  return { scanned, included, replies, edits, complete: state.complete };
}
