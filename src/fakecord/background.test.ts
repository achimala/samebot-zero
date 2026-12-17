import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";
import { snowflake } from "./snowflake";

it("delegates eight years of history, rechecks the requester after restart and returns privately to Samebot", async () => {
  const task = "Estimate the total size of our Discord text history over the past 8 years and compare it to an LLM context size.";
  const results: { call_id: string; turn_id: string; success: boolean; output?: string }[] = [];
  const sessions: unknown[] = [];
  const downloads: string[] = [];
  const call = (call_id: string, name: string, args: object) =>
    ({ type: "function_call", turn_id: "turn", call_id, name, arguments: args });
  const search = { start: "2018-12-17", end: "2026-12-17", keywords: [], author_id: null, before: null };
  let pending: ReturnType<typeof call>[] = [];
  let done = false;
  const server = new Fakecord({
    agent(path, body) {
      if (path.endsWith("/sessions")) sessions.push(body);
      if (path.endsWith("/events")) {
        if ((body as {events: {type:string}[]}).events[0]?.type === "agent.session.input.cancel") {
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
      if (path.endsWith("/items")) return { data: [{
        type: "message", role: "assistant", content: [{ type: "output_text", text: "internal worksheet: 800 words" }],
      }, { type: "function_call", name: "search_history", arguments: search, call_id: "count" }] };
      if (!done && path.includes("/background_")) return {
        status: pending.length ? "requires_action" : "in_progress", required_actions: pending, usage: null, spend_control: { limit: 200, consumed: null },
      };
      return undefined;
    },
    brainScript: { replies: [
      { match: "internal worksheet", steps: [{ say: "About 1% of a 100k context for this channel.", attachments: ["/workspace/outputs/estimate.csv"] }] },
      { match: "Estimate", steps: [{ tool: "background_task", input: { task, environment: "private" } }, { say: "Checking." }] },
    ] },
  });
  await server.start();
  await server.startDb();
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
  const launch = () => startBot(server, { brain: "scripted" });
  let child = launch();
  const replies = () => server.read("archive").filter(m => m.author.bot).map(m => m.content);
  const wait = (f: () => boolean) => expect.poll(f, { timeout: 10000 }).toBe(true);
  try {
    await server.gateway.ready;
    server.say("archive", "alice", "Samebot " + task);
    // Wait for the first poll so the worker has durably saved the session ID.
    await wait(() => replies().includes("Checking.") &&
      server.trace.events.some(e => e.kind === "agent" && String(e.path).includes("/background_")));
    expect(sessions[0]).toMatchObject({
      input: task, environment: { network: { access: "disabled" } },
      agent: { multi_agent: { enabled: false }, tools: expect.arrayContaining([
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
    server.say("archive", "alice", "Samebot " + task);
    await wait(() => replies().length > 3);
    expect(replies().slice(-2)).toEqual(["Checking.", "About 1% of a 100k context for this channel."]);
    expect(downloads).toEqual([expect.stringMatching(/\/artifacts\/table\/content$/)]);
    expect(server.read("archive").flatMap(m => m.attachments.map(a => a.filename))).toEqual(["estimate.csv"]);
    expect(sessions).toHaveLength(2);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 30000);
