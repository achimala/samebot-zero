import { inflateRawSync } from "node:zlib";
import { Client } from "pg";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { snowflake } from "./snowflake";
import { DEFAULT_IDS, Fakecord } from "./server";

const channel = DEFAULT_IDS.mainChannelId;
const until = (f: () => boolean | Promise<boolean>) => expect.poll(f, { timeout: 10000, interval: 80 }).toBe(true);

it("restores backfill, thread context, directed reactions, debug, and both special replies", async () => {
  const server = new Fakecord();
  await server.start();
  await server.startDb();
  const guild = server.discord.guildId;
  server.discord.emojis.push({ id: "123456789012345678", name: "hat", animated: false });
  const target = server.say("general", "bob", "meet at the stables");
  server.brain.setScript({
    replies: [
      { instructions: "portmanteau", steps: [{ say: "dankstable" }] },
      { instructions: "ASCII art cowboy", steps: [{ say: "    /\\\n    ||" }] },
      {
        match: "react",
        steps: [{ tool: "react", input: { message_id: target.id, emoji: ":hat:" } }, { say: "reacted" }],
      },
      { steps: [{ say: "giddy up" }] },
    ],
  });
  const events = (kind: string) => server.trace.events.filter((e) => e.kind === kind);
  const child = startBot(server, { brain: "scripted" });
  const posts = () => server.read("general").filter((m) => m.author.bot);
  try {
    await server.gateway.ready;
    const msg = server.say(
      "general",
      "alice",
      "@samebot react for <@&" + guild + "> in <#" + channel + ">",
      [],
      target.id,
    );
    await until(() => posts().some((m) => m.content === "reacted"));
    expect(target.reactions?.[0]?.emoji).toMatchObject({ name: "hat", id: "123456789012345678" });
    const request = events("brain.request")[0]!;
    expect(request.text).toContain("[msg " + msg.id + "] [just now] alice: @samebot react for @everyone in #general");
    expect(request.text).toContain("(replying to [msg " + target.id + '] bob: "meet at the stables")\n→ reply to this');
    expect(request.text).not.toContain("memories that may be relevant");
    expect(request.context).toContainEqual(expect.stringContaining("(custom emoji here: hat)"));
    expect(request.context).toContainEqual(expect.stringContaining("bob: meet at the stables"));
    // Simulate a gateway reply that only contains message_reference.
    server.discord.emit("dispatch", "MESSAGE_CREATE", {
      ...server.discord.publicMessage(target),
      id: snowflake(),
      content: "thanks!",
      timestamp: new Date().toISOString(),
      message_reference: { channel_id: channel, message_id: posts()[0]!.id },
    });
    await until(() => posts().some((m) => m.content === "giddy up"));
    expect(events("brain.request").at(-1)?.text).toContain('samebot (you): "reacted"');
    server.say("general", "bob", "dank");
    const usa = server.say("general", "bob", "USA!");
    await until(() => posts().some((m) => m.message_reference?.message_id === usa.id));
    const replies = posts();
    expect(replies.some((m) => m.content === "dankstable")).toBe(true);
    expect(replies.find((m) => m.message_reference)?.content).toContain("    /\\\n    ||");
    server.slash("general", "alice", "debug");
    const debug = () => posts().find((m) => m.attachments?.some((a) => a.filename === "samebot-debug.zip"));
    await until(() => !!debug());
    const zipAttachment = debug()!.attachments!.find((a) => a.filename === "samebot-debug.zip")!;
    const zipBytes = server.discord.files.get(`${channel}/${zipAttachment.id}/${zipAttachment.filename}`)!.data;
    const files = new Map<string, string>();
    let offset = 0;
    while (offset + 30 <= zipBytes.length && zipBytes.readUInt32LE(offset) === 0x04034b50) {
      const compLen = zipBytes.readUInt32LE(offset + 18);
      const nameLen = zipBytes.readUInt16LE(offset + 26);
      const extraLen = zipBytes.readUInt16LE(offset + 28);
      const name = zipBytes.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
      const dataStart = offset + 30 + nameLen + extraLen;
      files.set(name, inflateRawSync(zipBytes.subarray(dataStart, dataStart + compLen)).toString("utf8"));
      offset = dataStart + compLen;
    }
    expect(files.get("emojis.txt")).toContain("hat");
    for (const reply of replies) expect(files.get("context.txt")).toContain(reply.content);
    const thread = server.discord.startThread(channel, "trail", server.discord.user("bob").id, usa.id);
    server.say(thread.id, "alice", "samebot go");
    await until(() => server.read(thread.id).some((m) => m.content === "giddy up"));
    expect(events("brain.request").at(-1)?.context).toContainEqual(
      expect.stringMatching(/this thread branched off #general[\s\S]*meet at the stables/),
    );
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 30000);

it("sends only selected files with their caption and reuses its computer only in the same channel", async () => {
  const server = new Fakecord({
    brainScript: {
      replies: [
        {
          match: "make",
          steps: [
            {
              file: ["total.txt", "chart.png"],
              caption: "Final total",
              privateFiles: ["preview.txt"],
            },
          ],
        },
        { steps: [{ say: "done" }] },
      ],
    },
  });
  await server.start();
  await server.startDb();
  const child = startBot(server, { brain: "scripted" });
  const requests = () => server.trace.events.filter((e) => e.kind === "brain.request");
  try {
    await server.gateway.ready;
    server.say("general", "alice", "samebot make a file");
    const replies = () => server.read("general").filter((m) => m.author.bot);
    await until(() => replies().length > 0);
    expect(replies().map((m) => [m.content, m.attachments.map((a) => a.filename)])).toEqual([
      ["Final total", ["total.txt", "chart.png"]],
    ]);
    expect(server.trace.events.filter((e) => e.kind === "computer.download").map((e) => e.path)).toEqual([
      "/v1/containers/cntr_resp_1/files/file_1/content",
      "/v1/containers/cntr_resp_1/files/file_2/content",
    ]);
    server.say("general", "alice", "samebot continue");
    await until(() => server.read("general").some((m) => m.content === "done"));
    server.say("other", "alice", "samebot continue");
    await until(() => server.read("other").some((m) => m.content === "done"));
    expect(requests().map((e) => e.computer)).toEqual([{ type: "auto" }, "cntr_resp_1", { type: "auto" }]);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 25000);

it("edits the exact image by id and uses recent photos as references for a new scene", async () => {
  const server = new Fakecord();
  await server.start();
  await server.startDb();
  const child = startBot(server, { brain: "scripted" });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const posts = () => server.read("general").filter((m) => m.author.bot && m.attachments.length);
  const requests = () => server.trace.events.filter((e) => e.kind === "gemini");
  const edit = (prompt: string, id: string | null, replyTo?: string) => {
    server.brain.setScript({
      replies: [
        {
          steps: [
            { tool: "generate_media", input: { kind: "img", prompt, aspect_ratio: "16:9", edit_message_id: id } },
            { say: "$result" },
          ],
        },
      ],
    });
    server.say("general", "alice", "samebot " + prompt, [], replyTo);
  };
  try {
    await server.gateway.ready;
    server.slash("general", "alice", "img", { prompt: "an owl" });
    await until(() => posts().length === 1);
    const first = posts()[0]!;
    const files = ["sky", "moon"].map((name) => ({ name: name + ".png", data: png, contentType: "image/png" }));
    const source = server.say("general", "bob", "backgrounds", files);
    server.brain.setScript({
      replies: [{ steps: [{ tool: "read_images", input: { message_id: source.id } }, { say: "two references" }] }],
    });
    server.say("general", "alice", "samebot inspect the backgrounds");
    await until(() => server.read("general").some((m) => m.content === "two references"));
    expect(server.trace.events.some((e) => e.kind === "brain.request" && e.images === 2)).toBe(true);
    edit("give it a crown", first.id);
    await until(() => posts().length === 2);
    expect(posts()[1]!.attachments[0]!.description).toBe("an owl → give it a crown");
    expect(posts()[1]!.content).toBe("");
    expect(requests().at(-1)).toMatchObject({ references: 1, prompt: expect.stringContaining("the image to edit") });
    edit("a new mountain scene", null, first.id);
    await until(() => posts().length === 3);
    expect(requests().at(-1)?.references).toBe(4);
    expect(requests().at(-1)?.prompt).not.toContain("the image to edit");
    expect(posts()[2]!.attachments[0]!.description).toBe("a new mountain scene");
    expect(server.read("general").some((m) => m.content.includes("generating..."))).toBe(false);
    edit("fix a missing picture", "123456789012345678");
    await until(() => server.read("general").some((m) => m.content.includes("couldn't find an image on message")));
    expect(requests()).toHaveLength(3);
    server.click("general", "alice", first.id, "image:edit");
    await until(() => server.trace.events.some((e) => e.kind === "interaction.modal"));
    server.discord.deleteMessage(channel, first.id);
    server.editImage("general", "alice", "add a hat");
    await until(() => server.read("general").some((m) => m.content === "Couldn't find the original image to edit."));
    expect(requests()).toHaveLength(3);
    server.geminiFailure = true;
    server.brain.setScript({
      replies: [
        {
          steps: [
            {
              tool: "generate_media",
              input: { kind: "gif", prompt: "a slow wave", aspect_ratio: null, edit_message_id: null },
            },
            { say: "$result" },
          ],
        },
      ],
    });
    server.say("general", "alice", "samebot animate a wave");
    await until(() => server.read("general").some((m) => m.content === "failed to generate GIF"));
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 30000);

it("consolidates a busy day, protects concurrent edits and puts core notes before chat and recall after it", async () => {
  const server = new Fakecord({
    brainScript: {
      replies: [
        {
          instructions: "memory job",
          steps: [
            { delay: 450 },
            {
              say: JSON.stringify({
                summary: "orchard plans",
                idea: { topic: "did the apple trees bloom?", at: "2040-04-15T10:00" },
                notes: [
                  { name: "people/alice.md", text: "alice plants apple trees" },
                  { name: "people/bob.md", text: "stale edit" },
                ],
              }),
            },
          ],
        },
        {
          match: "project",
          steps: [{ tool: "search_memory", input: { query: "projects/orchard.md" } }, { say: "$result" }],
        },
        { steps: [{ say: "hello" }] },
      ],
    },
  });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const child = startBot(server, { brain: "scripted" });
  const requests = () => server.trace.events.filter((e) => e.kind === "brain.request");
  try {
    await server.gateway.ready;
    await db.query(
      "insert into samebot.chat(id,channel,author,body) select i::text,$1,'alice','orchard '||i from generate_series(1,175) i",
      [channel],
    );
    // A history backfill may insert older messages after the most recent turn.
    await db.query(
      "insert into samebot.chat(id,channel,author,body,created) values('late',$1,'bob','old arrival',now()-interval '1 day')",
      [channel],
    );
    await db.query(
      "insert into samebot.notes(channel,name,body,source) values ($1,'people/bob.md','initial','test'),($1,'/people/alice.md','first card','legacy'),($1,'projects/orchard.md','hidden project','test'),('other','people/alice.md','confidential','test')",
      [channel],
    );
    await db.query("insert into samebot.events(id,channel,kind,data) values('night',$1,'SCHEDULE',$2)", [
      channel,
      { task: "summary" },
    ]);
    await until(() => requests().length > 0);
    await db.query("update samebot.notes set body='latest',updated=now() where name='people/bob.md'");
    await until(
      async () => (await db.query("select state from samebot.events where id='night'")).rows[0]?.state === "done",
    );
    expect((await db.query("select task,channel from samebot.schedules")).rows).toEqual([
      { task: "did the apple trees bloom?", channel },
    ]);
    expect(requests()[0]!.text).toMatch(/orchard 1\n[\s\S]*orchard 175/);
    expect((await db.query("select through from samebot.summaries")).rows[0]?.through).toBe("176");
    expect((await db.query("select body from samebot.notes where name='people/bob.md'")).rows[0]?.body).toBe("latest");
    expect(
      (await db.query("select name,body from samebot.notes where channel=$1 and name like '%alice.md'", [channel]))
        .rows,
    ).toEqual([{ name: "/people/alice.md", body: "alice plants apple trees" }]);
    expect(server.read("general")).toHaveLength(0);
    server.say("general", "alice", "samebot hi");
    await until(() => server.read("general").some((m) => m.content === "hello"));
    const input = (requests().at(-1)!.context as string[]).join("\n\n");
    expect(input).toMatch(
      /=== people\/alice.md ===\nalice plants apple trees[\s\S]*orchard 175[\s\S]*samebot hi\n→ reply to this\n\n\(from samebot's code: memories[\s\S]*- alice: alice plants apple trees/,
    );
    expect(input).not.toMatch(/confidential|hidden project|first card|old arrival/);
    const thread = server.discord.startThread(channel, "apple", server.discord.user("alice").id);
    server.say(thread.id, "alice", "samebot hi");
    await until(() => server.read(thread.id).some((m) => m.content === "hello"));
    const inherited = (requests().at(-1)!.context as string[]).join("\n");
    expect(inherited).toContain("alice plants apple trees");
    expect(inherited).not.toMatch(/confidential|hidden project|orchard plans/);
    server.say("general", "alice", "samebot project?");
    await until(() => server.read("general").some((m) => m.content.includes("hidden project")));
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 30000);

it("keeps the full 50-message history and ranks competing speaker notes across one backfill", async () => {
  const server = new Fakecord({ brainScript: { replies: [{ steps: [{ say: "ok" }] }] } });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const older = Array.from({ length: 50 }, (_, i) => server.say("museum", i === 49 ? "bob" : "cara", "row " + i));
  for (const m of older) m.timestamp = "2025-03-10T12:00:00.000Z";
  const child = startBot(server, { brain: "scripted" });
  try {
    await server.gateway.ready;
    // Fakecord embeds the query on the first axis. The older card should win on distance.
    const vector = (a: number) => JSON.stringify([a, 1 - a, ...Array(510).fill(0)]);
    await db.query(
      `insert into samebot.notes(channel,name,body,source,embedding,updated) values
      ($1,'/people/alice.md','old match','legacy',$2,now()-interval '1 day'),
      ($1,'projects/art.md','newer miss','ALICE',$3,now()),
      ($1,'people/cara.md','third speaker','legacy',NULL,now()),
      ('other','people/bob.md','wrong scope','bob',NULL,now())`,
      [older[0]!.channel_id, vector(1), vector(0)],
    );
    const trigger = server.say("museum", "alice", "samebot next");
    await until(() => server.read("museum").some((m) => m.content === "ok"));
    const request = server.trace.events.find((e) => e.kind === "brain.request")!;
    const history = (request.context as string[]).at(-2)!;
    expect([...history.matchAll(/row (\d+)/g)].map((m) => m[1])).toEqual(older.map((_, i) => String(i)));
    expect(history).not.toContain(trigger.id);
    expect(request.text).toContain("- alice: old match\n- cara: third speaker\n- alice: newer miss");
    expect(request.text).not.toContain("wrong scope");
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 30000);

it("reads older Discord messages without indexing them and rechecks access on each call", async () => {
  const server = new Fakecord();
  await server.start();
  await server.startDb();
  const channel = server.discord.addChannel("archive");
  const old = server.discord.createMessage(channel.id, server.discord.user("bob"), { content: "Orchard plan" });
  for (let i = 0; i < 120; i++) server.discord.createMessage(channel.id, old.author, { content: "later " + i });
  const launch = () => startBot(server, { brain: "scripted", env: { RENDER_INSTANCE_ID: channel.id } });
  let child = launch();
  try {
    await server.gateway.ready;
    const says = (name: string, text: string) => server.read(name).some(m => m.author.bot && m.content === text);
    const start = old.timestamp.slice(0, 10);
    const end = new Date(Date.parse(start) + 86400000).toISOString().slice(0, 10);
    const search = {
      tool: "search_history" as const,
      input: { start, end, keywords: ["ORCHARD", "plan"], before: null, author_id: old.author.id },
    };
    const context = { tool: "history_context" as const, input: { message_id: old.id } };
    server.brain.setScript({
      replies: [{ steps: [search, context, { say: "finished lookup" }] }],
    });
    const route = server.rest.match("GET", `/guilds/${channel.guild_id}/messages/search`)!.route;
    const handle = route.handler;
    const queries: URLSearchParams[] = [];
    route.handler = (...args) => {
      queries.push(args[0].query);
      if (queries.length === 1) return { status: 202, body: { code: 110000, retry_after: 0.05 } };
      if (queries.length === 2) return { status: 429, body: { retry_after: 0.05 } };
      return handle(...args);
    };
    const user = server.say("archive", "alice", "@samebot look up the plan").author;
    await until(() => says("archive", "finished lookup"));
    expect(queries).toHaveLength(3);
    const midnight = (BigInt(Date.parse(start)) - 1420070400000n) << 22n;
    for (const query of queries) {
      expect(query.getAll("channel_id")).toEqual([channel.id]);
      expect(Object.fromEntries(query)).toEqual({
        channel_id: channel.id, author_id: old.author.id, content: "ORCHARD plan",
        min_id: String(midnight - 1n), max_id: String(midnight + (86400000n << 22n)),
        sort_by: "timestamp", sort_order: "desc", limit: "8",
      });
    }
    const [hits, nearby] = server.brain.toolResults.slice(-2);
    expect(hits).toContain("Orchard plan");
    expect(hits).toContain(`https://discord.com/channels/${channel.guild_id}/${channel.id}/${old.id}`);
    expect(nearby).toContain("later 0");
    expect(nearby).not.toContain("later 54");
    // Remove Administrator from the synthetic @everyone role so member denies apply.
    const original = server.discord.guildPayload.bind(server.discord);
    server.discord.guildPayload = () => {
      const guild = original();
      guild.roles[0]!.permissions = "66560";
      return guild;
    };
    channel.permission_overwrites = [{ id: user.id, type: 1, allow: "0", deny: "65536" }];
    server.brain.setScript({ replies: [{ steps: [search, context, { say: "checked access" }] }] });
    const beforeDenial = server.brain.toolResults.length;
    server.say("archive", "alice", "@samebot try again");
    await until(() => server.read("archive").filter(m => m.author.bot).length === 2);
    expect(says("archive", "checked access")).toBe(false);
    expect(queries).toHaveLength(3);
    expect(server.brain.toolResults).toHaveLength(beforeDenial);

    const denied = channel.permission_overwrites;
    channel.permission_overwrites = [];
    const handlePost = server.rest.handle.bind(server.rest);
    // Also lose access while a previously authorized read is in flight.
    server.rest.handle = async (req, match) => {
      const result = await handlePost(req, match);
      if (req.query.has("around")) channel.permission_overwrites = denied;
      return result;
    };
    const sent = server.brain.toolResults.length;
    server.brain.setScript({ replies: [{ steps: [context, { say: "stale lookup" }] }] });
    server.say("archive", "alice", "samebot fetch nearby");
    await until(() => server.read("archive").filter(m => m.author.bot).length === 3);
    expect(server.brain.toolResults.slice(sent).join(" ")).not.toContain(old.content);
    expect(says("archive", "stale lookup")).toBe(false);

    // Interrupt the second read with the first result already journaled.
    // Losing access while down must prevent resending the journal to the model.
    channel.permission_overwrites = [];
    const db = new Client({ connectionString: server.db!.url });
    await db.connect();
    try {
      let reads = 0;
      server.rest.handle = async (req, match) => {
        if (req.query.has("around") && ++reads === 2) child.kill("SIGKILL");
        return handlePost(req, match);
      };
      server.brain.setScript({ replies: [{ steps: [context, context, { say: "old result" }] }] });
      const interrupted = server.say("archive", "alice", "samebot double check");
      await until(() => child.signalCode === "SIGKILL");
      const saved = await db.query("select items from samebot.turns where id=$1", [interrupted.id]);
      expect(JSON.stringify(saved.rows)).toContain(old.content);
      const requests = () => server.trace.events.filter(e => e.kind === "brain.request").length;
      const prior = requests();
      channel.permission_overwrites = denied;
      child = launch();
      await until(async () =>
        !!(await db.query("select 1 from samebot.events where id=$1 and state='done'", [interrupted.id])).rowCount);
      expect(requests()).toBe(prior);
      expect(says("archive", "old result")).toBe(false);

      // Revoke again just after the first part of a long Discord reply.
      channel.permission_overwrites = [];
      server.rest.handle = async (req, match) => {
        const result = await handlePost(req, match);
        if (req.method === "POST" && req.path === `/channels/${channel.id}/messages`) {
          channel.permission_overwrites = denied;
        }
        return result;
      };
      const first = "a".repeat(2000);
      server.brain.setScript({ replies: [{ steps: [context, { say: first + "\nprivate continuation" }] }] });
      const request = server.say("archive", "alice", "samebot find the earlier plan");
      await until(async () => {
        const state = await db.query("select state from samebot.events where id=$1", [request.id]);
        return ["done", "failed"].includes(state.rows[0]?.state);
      });
      expect((await db.query("select id from samebot.chat where id=$1", [old.id])).rows).toEqual([]);
      expect(says("archive", first)).toBe(true);
      expect(says("archive", "private continuation")).toBe(false);
    } finally {
      await db.end();
    }
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 30000);

it("paginates native thread hits and fails closed on foreign rows and exhausted retries", async () => {
  const server = new Fakecord();
  await server.start();
  await server.startDb();
  const bob = server.discord.user("bob");
  const thread = server.discord.startThread(channel, "orchard", bob.id);
  const parent = server.discord.createMessage(channel, bob, { content: "apple & pear parent" });
  const rows = Array.from({ length: 9 }, (_, i) =>
    server.discord.createMessage(thread.id, bob, { content: "apple & pear " + i }),
  );
  server.discord.createMessage(thread.id, bob, { content: "apple pie with lots of pear" });
  const child = startBot(server, { brain: "scripted" });
  try {
    await server.gateway.ready;
    const search = (before: string | null) => ({
      tool: "search_history" as const,
      input: { start: null, end: null, keywords: ["apple & pear"], author_id: null, before },
    });
    const route = server.rest.match("GET", `/guilds/${thread.guild_id}/messages/search`)!.route;
    const handle = route.handler;
    const queries: URLSearchParams[] = [];
    route.handler = (...args) => {
      queries.push(args[0].query);
      return handle(...args);
    };
    const cursor = rows[1]!.id;
    server.brain.setScript({ replies: [{ steps: [search(null), search(cursor), { say: "paged" }] }] });
    server.say(thread.id, "alice", "samebot find fruit");
    await until(() => server.read(thread.id).some(m => m.content === "paged"));
    const [first, second] = server.brain.toolResults.slice(-2);
    expect(queries.map(q => q.get("channel_id"))).toEqual([thread.id, thread.id]);
    expect(queries.map(q => q.get("max_id"))).toEqual([null, cursor]);
    expect(queries[0]!.get("content")).toBe("apple & pear");
    expect(first).toContain("before=" + cursor);
    expect(first).not.toContain("pear 0");
    expect(second).toContain("pear 0");
    expect(second).not.toContain("parent");

    let attempts = 0;
    route.handler = () => {
      attempts++;
      if (attempts === 1) return { status: 200, body: {
        total_results: 1, doing_deep_historical_index: false, messages: [[parent]],
      } };
      return { status: attempts <= 5 ? 202 : 429, body: { retry_after: 0.01 } };
    };
    const reply = server.brain.reply.bind(server.brain);
    let offered: (string | undefined)[] = [];
    server.brain.reply = (req, http) => {
      offered = req.tools?.map(t => t.name) ?? [];
      return reply(req, http);
    };
    server.brain.setScript({ replies: [{ steps: [
      search(null), search(null), search(null),
      { tool: "history_context", input: { message_id: rows[0]!.id } },
      { say: "checked" },
    ] }] });
    server.say(thread.id, "alice", "samebot check again");
    await until(() => server.read(thread.id).some(m => m.content === "checked"));
    expect(attempts).toBe(9);
    const [foreign, indexing, limited, last] = server.brain.toolResults.slice(-4);
    expect(foreign).toContain("unavailable");
    expect(foreign).not.toContain("parent");
    expect(indexing).toContain("indexing");
    expect(limited).toContain("rate limited");
    expect(last).toContain(rows[0]!.id);
    expect(offered).toContain("background_task");
    expect(offered).not.toContain("search_history");
    expect(offered).not.toContain("history_context");
    const gaps = server.trace.events.filter(e => e.msg === "history coverage limited").map(e => e.data);
    expect(gaps).toEqual([expect.objectContaining({ status: 202 }), expect.objectContaining({ status: 429 })]);
    expect(JSON.stringify(gaps)).not.toContain("pear");
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 30000);
