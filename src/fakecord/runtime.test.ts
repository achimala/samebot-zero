import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";

/** Exercise the built Rust binary through the wire protocols it uses on Render. */
describe.sequential("Rust worker", () => {
  const server = new Fakecord();
  const launch = () => startBot(server, { brain: "scripted" });
  let child: ReturnType<typeof startBot>;
  const until = (predicate: () => boolean) => expect.poll(predicate, { timeout: 15000, interval: 100 }).toBe(true);
  const says = (channel: string, text: string) =>
    server.read(channel).some((m) => m.author.bot && m.content.includes(text));
  beforeAll(async () => {
    await server.start();
    await server.startDb();
    child = launch();
    await server.gateway.ready;
  }, 30000);
  afterAll(async () => {
    if (child) await stopBot(child);
    await server.stop();
  });

  it("recovers an interrupted tool turn, deduplicates deliveries and scopes notes", async () => {
    server.brain.setScript({
      replies: [
        {
          match: "remember",
          steps: [
            { tool: "remember", input: { name: "drink", text: "jasmine tea" } },
            { delay: 2000 },
            { say: "saved" },
          ],
        },
        {
          match: "retrieve",
          steps: [{ tool: "search_memory", input: { query: "jasmine" } }, { say: "found $result" }],
        },
      ],
    });
    const msg = server.say("general", "alice", "@samebot remember");
    await until(() => server.trace.events.some((e) => e.kind === "brain.request" && e.previous !== undefined));
    await stopBot(child);
    const last = server.gateway.identifiedAt;
    child = launch();
    await until(() => last !== server.gateway.identifiedAt && says("general", "saved"));
    server.discord.emit("dispatch", "MESSAGE_CREATE", server.discord.publicMessage(msg));
    server.say("general", "alice", "@samebot retrieve");
    server.say("private", "alice", "@samebot retrieve");
    await until(() => says("general", "jasmine tea") && says("private", "found"));
    expect(says("private", "jasmine tea")).toBe(false);
    expect(server.read("general").filter((m) => m.content === "saved")).toHaveLength(1);
  });

  it("replays a lost continuation without repeating the external issue", async () => {
    server.brain.setScript({
      replies: [
        {
          steps: [
            { tool: "file_issue", input: { title: "sample", description: "fixture" } },
            { disconnect: true },
            { say: "filed $result" },
          ],
        },
      ],
    });
    server.say("design", "eve", "@samebot file a report");
    await until(() => says("design", "/issues/42"));
    expect(
      server.trace.events.filter(
        (e) => e.kind === "github" && e.method === "POST" && String(e.path).endsWith("/issues"),
      ),
    ).toHaveLength(1);
    expect(server.trace.events.some((e) => e.kind === "brain.request" && e.http)).toBe(true);
  });

  it("recovers rejected requests once, including after a tool, without leaking errors", async () => {
    const start = server.trace.events.length;
    const events = () => server.trace.events.slice(start);
    const error = { code: "unsupported_parameter", message: "hidden provider text" };
    server.brain.setScript({
      replies: [
        { once: true, steps: [{ error }] },
        { steps: [
          { tool: "remember", input: { name: "fixture", text: "test" } },
          { error: { ...error, param: "previous_response_id" } },
          { say: "recovered" },
        ] },
      ],
    });
    server.say("rejection", "alice", "samebot remember this");
    await until(() => says("rejection", "recovered"));
    expect(events().filter(e => e.kind === "brain.request").map(e => e.http)).toEqual([false, true, false, true]);
    expect(events().filter(e => e.kind === "reaction.add")).toHaveLength(0);
    expect(events().filter(e => e.msg === "model usage")).toHaveLength(2);
    expect(events().filter(e => e.msg === "model request rejected").map(e => e.data)).toMatchObject([
      { transport: "websocket", code: error.code, param: null },
      { transport: "websocket", code: error.code, param: "previous_response_id" },
    ]);
    expect(JSON.stringify(events().filter(e => e.kind === "bot.log"))).not.toContain(error.message);
  });

  it("stops after one HTTP rejection and keeps private provider text out of logs", async () => {
    const start = server.trace.events.length;
    const events = () => server.trace.events.slice(start);
    const error = { code: "unsupported_parameter", param: "tools[0].type", message: "hidden provider text" };
    server.brain.setScript({ replies: [{ steps: [{ error }] }] });
    server.say("bad-request", "alice", "samebot hello");
    await until(() => events().some(e => e.msg === "event failed"));
    expect(events().filter(e => e.kind === "brain.request").map(e => e.http)).toEqual([false, true]);
    expect(events().filter(e => e.kind === "reaction.add").map(e => e.emoji)).toEqual(["⚠️"]);
    expect(events().find(e => e.msg === "model request rejected" && e.data &&
      (e.data as { transport: string }).transport === "http")?.data).toMatchObject({ status: 400, param: error.param });
    expect(JSON.stringify(events().filter(e => e.kind === "bot.log"))).not.toContain(error.message);
  });

  it("uploads a reference from a slash command and includes it in a matching image request", async () => {
    const data = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const m = server.say("general", "alice", "photos", [{ name: "bird.png", contentType: "image/png", data }]);
    server.slash("general", "alice", "rememberimage", { name: "bird", image: m.attachments[0]!.id });
    await until(() => says("general", "Created new entity **bird**"));
    server.slash("general", "alice", "img", { prompt: "a tiny bird" });
    await until(() => server.read("general").some((m) => m.attachments.some((a) => a.filename === "samebot-image.jpg")));
    expect(server.trace.events.find((e) => e.kind === "gemini")?.references).toBe(1);
  });

  it("captions only private Edit form submissions, never an already visible chat request", async () => {
    const images = () => server.read("general").filter((m) => m.attachments.some((a) => a.filename === "samebot-image.jpg"));
    const start = images().length;
    server.slash("general", "alice", "img", { prompt: "a sunset" });
    await until(() => images().length === start + 1);
    server.click("general", "alice", images().at(-1)!.id, "image:edit");
    await until(() => server.trace.events.some((e) => e.kind === "interaction.modal"));
    server.editImage("general", "alice", "Make the sky blue");
    await until(() => images().length === start + 2);
    server.brain.setScript({
      replies: [{ steps: [{ tool: "generate_media", input: { kind: "img", prompt: "add stars", aspect_ratio: null, edit_message_id: images().at(-1)!.id } }, { say: "done" }] }],
    });
    server.say("general", "alice", "Samebot, add three stars", [], images().at(-1)!.id);
    await until(() => images().length === start + 3);
    expect(images().slice(start).map((m) => m.content)).toEqual(["", "Make the sky blue", ""]);
    expect(server.trace.events.filter((e) => e.kind === "gemini").at(-1)?.references).toBe(1);
  });

  it("keeps the prompt chain on the Discord attachment across repeated edits", async () => {
    const images = () => server.read("general").filter((m) => m.attachments.some((a) => a.filename === "samebot-image.jpg"));
    const initial = images().length;
    server.slash("general", "alice", "img", { prompt: "a fox" });
    await until(() => images().length === initial + 1);
    let description = "a fox";
    expect(images().at(-1)?.attachments[0]?.description).toBe(description);
    for (const prompt of ["add a hat", "turn it blue"]) {
      const before = images().length;
      const modals = () => server.trace.events.filter((e) => e.kind === "interaction.modal").length;
      const previous = modals();
      server.click("general", "alice", images().at(-1)!.id, "image:edit");
      await until(() => modals() > previous);
      const modal = server.trace.events.filter((e) => e.kind === "interaction.modal").at(-1)?.modal;
      expect(modal).toMatchObject({title:"Edit Image", components:[{components:[{value:description.split(" → ").at(-1)}]}]});
      server.editImage("general", "alice", prompt);
      await until(() => images().length > before);
      description += " → " + prompt;
      expect(images().at(-1)?.attachments[0]?.description).toBe(description);
    }
  });

  it("edits old scrapbook buttons in landscape with the original chain and visible modal request", async () => {
    const ch = server.discord.channelOrCreate("general");
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const attachment = server.discord.storeFile(ch.id, "scrapbook-memory.png", bytes, "application/octet-stream", "an old quote");
    const note = server.discord.storeFile(ch.id, "note.txt", Buffer.from("note"), "text/plain", "ignore this");
    const post = server.discord.createMessage(ch.id, server.discord.bot, { attachments: [note, attachment] });
    server.click("general", "alice", post.id, "scrapbook-edit-" + post.id);
    await until(() =>
      server.trace.events.some((e) => e.kind === "interaction.modal" && JSON.stringify(e.modal).includes(post.id)),
    );
    const modal = server.trace.events.filter((e) => e.kind === "interaction.modal").at(-1)?.modal;
    expect(modal).toMatchObject({ title: "Edit Scrapbook Image", components: [{ components: [{ value: "an old quote" }] }] });
    server.editImage("general", "alice", "Add a ribbon");
    const edited = () => server.read("general").find((msg) => msg.content === "Add a ribbon");
    await until(() => !!edited());
    expect(edited()?.attachments[0]).toMatchObject({
      filename: "scrapbook-memory.jpg",
      description: "an old quote → Add a ribbon",
    });
    expect(server.trace.events.filter((e) => e.kind === "gemini").at(-1)?.format).toMatchObject({ aspect_ratio: "16:9" });
  });

  it("rejects a forged tool caller before fetching an issue or creating a thread", async () => {
    server.brain.setScript({
      replies: [{ steps: [
        { invalidCall: { tool: "start_fix", input: { task: "example", issue: 42, actor: server.discord.user("anshu").id } } },
        { say: "$result" },
      ] }],
    });
    const start = server.trace.events.length;
    server.say("general", "eve", "Samebot fix #42");
    await until(() => says("general", "only the owner"));
    expect(server.trace.events.slice(start).filter((e) => ["agent", "github", "thread.create"].includes(e.kind))).toEqual([]);
  });

  it("allows only the owner to start and merge a reviewed fix with passing checks", async () => {
    server.brain.setScript({
      replies: [{ steps: [
        { tool: "start_fix", input: { task: "example", issue: null } },
        { say: "$result" },
      ] }],
    });
    server.say("general", "anshu", "Samebot, would you implement the example?");
    const thread = "fix: example";
    await until(() => says(thread, "/pull/101"));
    const uploads = server.read(thread).filter((m) => m.attachments.length);
    expect(uploads.map((m) => [m.content, m.attachments[0]?.filename, m.attachments[0]?.content_type])).toEqual([
      ["**Before** · Fakecord", "before.mp4", "video/mp4"],
      ["**After** · Fakecord", "after.mp4", "video/mp4"],
    ]);
    const pull = server.github.pulls.get(101)!;
    const original = pull.headSha;
    const reviews = () => server.read(thread).filter((m) => m.content.includes("/pull/101")).length;
    server.say(thread, "eve", "Samebot, revise this for me");
    await until(() => says(thread, "only the owner"));
    expect(pull.headSha).toBe(original);
    server.say(thread, "anshu", "Can you only do this for button edits?");
    await until(() => reviews() === 2);
    expect(server.github.pulls.size).toBe(1);
    expect(pull.headSha).not.toBe(original);
    expect(server.trace.events.some((e) => e.kind === "github" && String(e.path).endsWith("/tarball/" + original))).toBe(true);
    server.github.setChecks(101, "success");
    server.click(thread, "anshu", "button:selffix:merge:101", "selffix:merge:101");
    await until(() => says(thread, "this review is stale"));
    expect(pull.merged).toBe(false);

    const previous = pull.headSha;
    const changes = "selffix:changes:101:" + previous;
    server.click(thread, "anshu", "button:" + changes, changes);
    await until(() => says(thread, "reply here"));
    server.say(thread, "anshu", "Please add the test too");
    await until(() => reviews() === 3);
    expect(pull.headSha).not.toBe(previous);
    expect(server.github.pulls.size).toBe(1);
    const button = "selffix:merge:101:" + pull.headSha;
    const merge = (user: string) => server.click(thread, user, "button:" + button, button);
    server.github.setChecks(101, "success");
    merge("eve");
    await until(() => says(thread, "only the owner can ship"));
    expect(pull.merged).toBe(false);
    server.github.setChecks(101, "failure");
    merge("anshu");
    await until(() => says(thread, "waiting for passing CI"));
    expect(pull.merged).toBe(false);
    server.github.setChecks(101, "success");
    merge("anshu");
    await until(() => says(thread, "merged #101"));
    expect(pull.merged).toBe(true);
    server.click(thread, "anshu", "button:selffix:revert:101", "selffix:revert:101");
    await until(() => says(thread, "/pull/102"));
    expect(server.github.pulls.get(102)?.merged).toBe(false);
    expect(server.unknownRoutes).toEqual([]);
  });

  it("resolves the issue selected by a follow-up and queues it once across a disconnect", async () => {
    server.brain.setScript({
      replies: [
        { match: "file", steps: [
          { tool: "file_issue", input: { title: "sample", description: "fixture" } },
          { say: "opened $result" },
        ] },
        { steps: [
          { tool: "start_fix", input: { issue: 42, task: "keep CamelCase" } },
          { disconnect: true },
          { say: "$result" },
        ] },
      ],
    });
    const start = server.trace.events.length;
    server.say("general", "alice", "Samebot, file a bug");
    await until(() => says("general", "opened"));
    server.say("general", "anshu", "Can you implement this?", [], "last-bot");
    await until(() => says("fix: Fix #42: bug fix please keep CamelCase", "/pull/103"));
    const events = server.trace.events.slice(start);
    expect(events.filter((e) => e.kind === "github" && String(e.path).endsWith("/issues/42"))).toHaveLength(1);
    expect(events.filter((e) => e.kind === "agent" && e.path === "/v1/agents/sessions")).toHaveLength(1);
    expect(events.some((e) => e.kind === "brain.request" && e.http)).toBe(true);
  });

  it("starts inference during typing but finishes typing before text and tool posts", async () => {
    const route = server.rest.match("POST", "/channels/123/typing")!.route;
    const handle = route.handler;
    server.brain.setScript({
      replies: [
        { match: "picture", steps: [{ tool: "generate_media", input: { kind: "img", prompt: "duck", aspect_ratio: null, edit_message_id: null } }, { say: "" }] },
        { steps: [{ say: "quack" }] },
      ],
    });
    for (const prompt of ["say quack", "draw a picture"]) {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      route.handler = async (...args) => {
        await hold;
        return handle(...args);
      };
      const index = server.trace.events.length;
      const events = () => server.trace.events.slice(index);
      const msg = server.say("gallery", "alice", "samebot " + prompt);
      try {
        await until(() => events().some((e) => e.kind === "bot.log" && e.msg === "model usage"));
        expect(events().some((e) => e.kind === "typing.start")).toBe(false);
        expect(events().filter((e) => e.kind === "message.create")).toHaveLength(1);
      } finally {
        route.handler = handle;
        release();
      }
      await until(() => events().some((e) => e.kind === "typing.stop" && e.reason === "message"));
      await until(() => prompt === "say quack" ? says("gallery", "quack") :
        server.read("gallery").some((m) => m.author.bot && m.attachments.length === 1));
      expect(server.discord.isTyping(msg.channel_id, server.discord.bot.id)).toBe(false);
    }
  }, 35000);

  it("retries only event completion and stops a turn on a lost action receipt", async () => {
    const db = new Client({ connectionString: server.db!.url });
    await db.connect();
    const start = server.trace.events.length;
    const events = () => server.trace.events.slice(start);
    const issue = { tool: "file_issue", input: { title: "sample", description: "fixture" } } as const;
    server.brain.setScript({ replies: [
      { match: "report", steps: [issue, issue, { say: "filed" }] },
      { steps: [{ say: "one answer" }] },
    ] });
    try {
      await db.query("alter table samebot.events add constraint hold check(state <> 'done') not valid");
      server.say("receipts", "eve", "@samebot hello");
      await until(() => events().some((e) => e.msg === "event completion failed"));
      await db.query("alter table samebot.events drop constraint hold");
      await db.query("alter table samebot.actions add constraint lost check(id not like '%-call_resp_%' or result is null) not valid");
      server.say("receipts", "eve", "@samebot file a report");
      await until(() => events().some((e) => e.msg === "event failed"));
      expect(events().filter((e) => e.kind === "github" && e.method === "POST")).toHaveLength(1);
      expect(server.read("receipts").filter((m) => m.author.bot).map((m) => m.content)).toEqual(["one answer"]);
      expect(child.exitCode).toBeNull();
    } finally {
      await db.query("alter table samebot.actions drop constraint if exists lost");
      await db.query("alter table samebot.events drop constraint if exists hold");
      await db.end();
    }
  }, 20000);
});
