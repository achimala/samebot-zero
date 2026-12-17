import { Client } from "pg";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";
import { snowflake } from "./snowflake";

it("delegates eight years of history, rechecks the requester after restart and returns privately to Samebot", async () => {
  const task = "Estimate the total size of our Discord text history over the past 8 years and compare it to an LLM context size.";
  const results: { call_id: string; turn_id: string; success: boolean; output?: string }[] = [];
  const sessions: unknown[] = [];
  const inputs: string[] = [];
  const downloads: string[] = [];
  const call = (call_id: string, name: string, args: object) =>
    ({ type: "function_call", turn_id: "turn", call_id, name, arguments: args });
  const search = { start: "2018-12-17", end: "2026-12-17", keywords: [], author_id: null, before: null };
  let pending: ReturnType<typeof call>[] = [];
  let done = false;
  let onReport: (() => void) | undefined;
  const server = new Fakecord({
    agent(path, body) {
      if (path.endsWith("/sessions")) {
        sessions.push(body);
        if (sessions.length === 3) return {
          ...(body as object), id: "unsafe", environment: { type: "openai_hosted", id: "fixture", network: {access: "enabled"} },
        };
      }
      if (path.endsWith("/events")) {
        const event = (body as {events: {type: string, input: {content: {text:string}[]}[]}[]}).events[0];
        if (event?.type === "agent.session.input.message") {
          inputs.push(event.input[0]!.content[0]!.text);
          return {};
        }
        if (event?.type === "agent.session.input.cancel") {
          done = true;
          return {};
        }
        results.push(...(body as {events: typeof results}).events);
        pending = [];
        return {};
      }
      if (path.endsWith("/artifacts")) return { data: [
        { id: "draft", path: "/workspace/outputs/private-draft.txt" },
        { id: "table", path: "/workspace/outputs/estimate.csv" },
      ] };
      if (path.endsWith("/content")) {
        downloads.push(path);
        return "count,words";
      }
      if (path.endsWith("/items")) {
        onReport?.();
        const text = onReport ? "internal worksheet: withdrawn" : "internal worksheet: 800 words";
        return { data: [{
          type: "message", role: "assistant", content: [{ type: "output_text", text }],
        }, { type: "function_call", name: "search_history", arguments: search, call_id: "count" }] };
      }
      if (!done && path.includes("/background_")) return {
        status: pending.length ? "requires_action" : "in_progress", required_actions: pending, usage: null, spend_control: { limit: 200, consumed: null },
      };
      return undefined;
    },
    brainScript: { replies: [
      { match: "internal worksheet", steps: [{ say: "About 1% of a 100k context for this channel.", attachments: ["/workspace/outputs/estimate.csv"] }] },
      { match: "Use Astra|Revisit", steps: [
        { tool: "background_task", input: { task, environment: "private", requested_model: "astra" } },
        { say: "Checking." },
      ] },
      { match: "Estimate", steps: [
        { tool: "background_task", input: { task, environment: "private", requested_model: null } },
        { delay: 800 }, { say: "Checking." },
      ] },
    ] },
  });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const channel = server.discord.addChannel("archive");
  const author = server.discord.user("alice");
  const other = server.discord.addChannel("elsewhere");
  server.discord.createMessage(other.id, author, { content: "unrelated conversation" });
  const messages = Array.from({ length: 80 }, (_, i) => {
    const m = server.discord.createMessage(channel.id, author, { content: "This is one example message in our synthetic data set." });
    const time = Date.UTC(2019 + Math.floor(i / 10), 0, 1 + i % 10);
    m.id = snowflake(time);
    m.timestamp = new Date(time).toISOString();
    return m;
  });
  const anchor = messages.at(-1)!;
  // Synchronization alone must not attach the channel to a private job.
  // This job explicitly chose individual lookups, including after restart.
  // The acknowledgement crosses a cent boundary while a job is queued.
  const limit = 1.0005;
  const launch = () => startBot(server, { brain: "scripted", env: { HISTORY_CHANNELS: channel.id, MONTHLY_USD: String(limit) } });
  let child = launch();
  const replies = () => server.read("archive").filter(m => m.author.bot).map(m => m.content);
  const wait = (f: () => boolean) => expect.poll(f, { timeout: 10000 }).toBe(true);
  try {
    await server.gateway.ready;
    server.say("archive", "alice", "Samebot " + task);
    await wait(() => replies().includes("Checking.") && sessions.length === 1);
    expect((await db.query("select sum(usd) as reserved from samebot.usage")).rows[0].reserved).toBeLessThanOrEqual(limit);
    expect(sessions[0]).not.toHaveProperty("input");
    await wait(() => inputs.length === 1);
    expect(inputs).toEqual([task]);
    expect(sessions[0]).toMatchObject({
      environment: { network: { access: "disabled" } },
      agent: { model: "gpt-6.2-sol", multi_agent: { enabled: false }, tools: expect.arrayContaining([
        expect.objectContaining({ name: "search_history" }), expect.objectContaining({ name: "history_context" }),
      ]) },
    });
    await stopBot(child);
    pending = [call("count", "search_history", search), call("sample", "history_context", { message_id: anchor.id })];
    child = launch();
    await wait(() => results.length === 2);
    expect(results[0]).toMatchObject({ call_id: "count", turn_id: "turn", success: true });
    expect(results[0]?.output).toContain("80 matches");
    expect(results[0]?.output).toContain(anchor.id);
    expect(results[1]?.output).toContain(messages.at(-2)!.id);
    expect(replies()).toEqual(["Checking."]);

    pending = [
      call("forged", "search_history", { ...search, channel_id: other.id }),
      call("recursive", "background_task", { task }),
      call("post", "react", { message_id: anchor.id, emoji: "👍" }),
      call("schedule", "schedule", { request: { action: "cancel", id: 1 } }),
    ];
    await wait(() => results.length === 6);
    expect(results.slice(2).every(r => !r.success)).toBe(true);

    const guild = server.discord.guildPayload.bind(server.discord);
    server.discord.guildPayload = () => {
      const data = guild();
      data.roles[0]!.permissions = "66560";
      return data;
    };
    channel.permission_overwrites = [{ id: author.id, type: 1, allow: "0", deny: "65536" }];
    pending = [call("denied", "history_context", { message_id: anchor.id })];
    await wait(() => done && replies().length === 2);
    expect(results).toHaveLength(6);
    expect(downloads).toEqual([]);
    expect(replies().join(" ")).not.toContain("internal worksheet");

    channel.permission_overwrites = [];
    pending = [];
    server.say("archive", "alice", "Samebot Use Astra. " + task);
    await wait(() => replies().length > 3);
    expect(sessions[1]).toMatchObject({agent: {model: "gpt-6.3-astra"}});
    expect(replies().slice(-2)).toEqual(["Checking.", "About 1% of a 100k context for this channel."]);
    expect(downloads).toEqual([expect.stringMatching(/\/artifacts\/table\/content$/)]);
    expect(server.read("archive").flatMap(m => m.attachments.map(a => a.filename))).toEqual(["estimate.csv"]);
    // If the host enables networking against our instructions, no question
    // or result is allowed to cross the boundary.
    server.say("archive", "alice", "Samebot " + task);
    await wait(() => replies().length === 6);
    expect(sessions).toHaveLength(3);
    expect(sessions[2]).not.toHaveProperty("input");
    expect(inputs).toEqual([task,task]);
    // Access can disappear while the hosted report is in flight. Even a
    // failed delivery must not send that report through a new model call.
    onReport = () => {
      channel.permission_overwrites = [{ id: author.id, type: 1, allow: "0", deny: "65536" }];
    };
    server.say("archive", "alice", "Samebot " + task);
    await wait(() => channel.permission_overwrites.length > 0 && replies().length === 8);
    expect(server.trace.events.some(e => e.kind === "brain.request" && String(e.text).includes("withdrawn"))).toBe(false);
    expect(downloads).toHaveLength(1);
    // A model name in a previous request or referenced post is not a new
    // request. Even a syntactically valid override must not launch a session.
    channel.permission_overwrites = [];
    const previous = server.read("archive", 50).find((m) => m.content.includes("Use Astra"))!;
    const again = server.say("archive", "alice", "Samebot Revisit that calculation", [], previous.id);
    await wait(() => replies().length === 9);
    expect(sessions).toHaveLength(4);
    expect((await db.query("select 1 from samebot.jobs where id=$1", [again.id])).rowCount).toBe(0);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 30000);
