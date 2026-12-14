import type {ScrapAction} from "./tools.generated";
import { Client } from "pg";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { DEFAULT_IDS, Fakecord } from "./server";

const quote = "that is a proper spicy meme";
const scene = "A chili pepper wears oven mitts in a pickle jar.";
const caption = "too hot for breakfast";
const formatted = "> " + quote + "\n— alice";

it("saves conservatively, remembers context across a restart, and illustrates the saved moment before posting", async () => {
  const server = new Fakecord({ decisions: { key_message: 0.69 } });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const launch = (time = "18:00") =>
    startBot(server, { brain: "scripted", env: { FAKECORD_NOW: "2030-01-06T" + time + ":00Z" } });
  let child = launch();
  const until = (f: () => boolean | Promise<boolean>) => expect.poll(f, { timeout: 8000, interval: 80 }).toBe(true);
  const events = (kind: string) => server.trace.events.filter((e) => e.kind === kind);
  const posts = () => server.read("general").filter((m) => m.author.bot);
  const rows = async () => (await db.query("select key_message,author,context from public.scrapbook_memories")).rows;
  const complete = async (id: string) =>
    until(async () => (await db.query("select state from samebot.events where id=$1", [id])).rows[0]?.state === "done");
  const describeScene = {
    instructions: "You write image generation prompts",
    steps: [{ say: JSON.stringify({ prompt: scene }) }],
  };
  const tool = async (action: ScrapAction, query: string | null, success = true) => {
    server.brain.setScript({
      replies: [
        success ? describeScene : { instructions: describeScene.instructions, steps: [{ say: "invalid JSON" }] },
        { steps: [{ tool: "scrapbook", input: { action, query } }, { say: "$result" }] },
      ],
    });
    await complete(server.say("general", "alice", "samebot " + action).id);
  };
  const batch = async () => {
    let last = "";
    for (let i = 0; i < 6; i++) last = server.say("general", "bob", "additional context " + i).id;
    await complete("detect-" + last);
    return last;
  };
  try {
    await server.gateway.ready;
    const initial = server.say("general", "alice", quote);
    for (const text of ["lol", "pickled peppers", "in the pantry", "wear gloves"]) server.say("general", "bob", text);
    const sixth = server.say("general", "bob", "pickle jar");
    await complete("detect-" + sixth.id);
    expect(await rows()).toEqual([]);
    const detection = events("decisions").filter((e) => Object.hasOwn(e.answers as object, "key_message"));
    expect(detection).toHaveLength(1);
    expect(detection[0]).toMatchObject({
      request: { state: expect.stringContaining("[" + initial.id + "] alice: " + quote) },
    });
    server.setDecisions({ key_message: 0.7 });
    await batch();
    expect(await rows()).toEqual([
      {
        key_message: quote,
        author: "alice",
        context: expect.arrayContaining([
          { author: "alice", content: quote, timestamp: expect.any(Number) },
          { author: "bob", content: "pickle jar", timestamp: expect.any(Number) },
        ]),
      },
    ]);
    // Port of ScrapbookService.saveMemory. A new process can pick the same ID from backfilled history.
    const lastConnection = server.gateway.identifiedAt;
    await stopBot(child);
    child = launch();
    await until(() => server.gateway.identifiedAt !== lastConnection);
    const last = await batch();
    expect(await rows()).toHaveLength(1);
    server.brain.setScript({ replies: [describeScene] });
    // An old queued event loses to the latest message. The new deadline survives a restart.
    await db.query("insert into samebot.events(id,channel,kind,data) values($1,$2,'SCHEDULE',$3)", [
      "idle-" + sixth.id, DEFAULT_IDS.mainChannelId, { task: "idle", last: sixth.id },
    ]);
    await complete("idle-" + sixth.id);
    expect(posts()).toEqual([]);
    const idle = await db.query("select due from samebot.schedules where builtin=$1", [{ task: "idle", last }]);
    expect(idle.rows).toEqual([{ due: String(Date.parse("2030-01-06T19:30:00Z") / 1000) }]);
    await stopBot(child);
    child = launch("19:30");
    await complete("idle-" + last);
    const idea = events("brain.request").at(-1)!;
    expect(idea.instructions).toContain("ONE focal point");
    expect(idea.text).toContain("<bob> pickle jar");
    expect(idea.text).toContain('Key quote: "' + quote + '" - alice');
    const image = events("gemini").at(-1)!;
    expect(image).toMatchObject({
      format: { image_size: "2K", aspect_ratio: "16:9" },
      thinking: "high",
      prompt: expect.stringContaining(scene),
    });
    expect(server.trace.events.indexOf(image)).toBeLessThan(
      server.trace.events.findIndex(
        (e) => e.kind === "message.create" && (e.message as { content: string }).content === formatted,
      ),
    );
    expect(posts().map((m) => m.content)).toEqual([formatted, ""]);
    expect(posts()[1]!.attachments[0]).toMatchObject({
      filename: "scrapbook-memory.jpg",
      content_type: "image/jpeg",
      description: scene,
    });
    expect(JSON.stringify(posts()[1]!.components)).toContain("scrapbook:edit");

    await tool("search", "spicy maymay");
    expect(posts().at(-2)).toMatchObject({
      content: formatted,
      attachments: [{ filename: "samebot-image.jpg", description: scene }],
    });
    expect(events("gemini").at(-1)).toMatchObject({ format: { aspect_ratio: "16:9", image_size: "1K" } });
    await tool("random", null, false);
    expect(posts().at(-2)).toMatchObject({ content: formatted, attachments: [] });
    await tool("context", quote);
    expect(posts().at(-2)?.content).toContain("<bob> pickle jar");
    await tool("delete", "spicy");
    expect(await rows()).toHaveLength(1);
    await tool("delete", quote);
    expect(await rows()).toHaveLength(0);
    await db.query(
      "insert into public.scrapbook_memories(key_message,author) select trim(repeat('chili ', i)),'bob' from generate_series(1,6) i",
    );
    const start = server.trace.events.length;
    await tool("search", "chili");
    const search = server.trace.events.slice(start);
    const firstPost = search.findIndex(
      (e) => e.kind === "message.create" && (e.message as { author: { bot: boolean } }).author.bot,
    );
    expect(firstPost).toBeGreaterThan(0);
    expect(search.slice(0, firstPost).filter((e) => e.kind === "gemini")).toHaveLength(5);
    expect(posts().slice(-6, -1).map((m) => m.content)).toEqual(
      [6, 5, 4, 3, 2].map((n) => "> " + "chili ".repeat(n).trim() + "\n— bob"),
    );
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 45000);

it("uses only the last day of chat for the morning meme and posts its caption separately", async () => {
  const server = new Fakecord({
    brainScript: {
      replies: [{ instructions: "Create a JSON object", steps: [{ say: JSON.stringify({ prompt: scene, caption }) }] }],
    },
  });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  const launch = (hour: string) =>
    startBot(server, { brain: "scripted", env: { FAKECORD_NOW: "2030-01-06T" + hour + ":00Z" } });
  let child = launch("12:00");
  try {
    await server.gateway.ready;
    await db.connect();
    // Only private maintenance runs at 4 am Pacific. No activity means no idle timer.
    const done = async (id: string) =>
      expect.poll(async () => (await db.query("select state from samebot.events where id=$1", [id])).rows[0]?.state,
        { timeout: 6000 }).toBe("done");
    await done("summary-2030-01-06");
    expect((await db.query("select id from samebot.schedules")).rowCount).toBe(2);
    expect(server.trace.events.filter((e) => e.kind === "brain.request")).toHaveLength(0);
    await stopBot(child);
    const ch = DEFAULT_IDS.mainChannelId;
    await db.query(
      "insert into samebot.chat(id,channel,author,body,created) values('1',$1,'alice','yesterday',now()-interval '25 hours'),('2',$1,'alice','today',now()),('3',$1,'bob','one',now()),('4',$1,'bob','two',now())",
      [ch],
    );
    child = launch("16:01");
    await done("daily-2030-01-06");
    expect(server.read("general")).toHaveLength(2);
    const next = await db.query("select due from samebot.schedules where builtin=$1", [{ task: "daily" }]);
    expect(next.rows).toEqual([{ due: String(Date.parse("2030-01-07T16:00:00Z") / 1000) }]);
    const idea = server.trace.events.find((e) => e.kind === "brain.request")!;
    expect(idea.text).toBe("Date: Sunday, Jan 06. Keep caption under 120 characters.");
    expect(idea.instructions).toContain("alice: today");
    expect(idea.instructions).not.toContain("yesterday");
    expect(server.trace.events.find((e) => e.kind === "gemini")).toMatchObject({
      format: { aspect_ratio: "1:1", image_size: "2K" },
      thinking: "high",
    });
    const [image, post] = server.read("general");
    expect(image?.attachments[0]).toMatchObject({
      filename: "image-of-the-day.jpg",
      content_type: "image/jpeg",
      description: caption,
    });
    expect(image?.content).toBe("");
    expect(post?.content).toBe(caption);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 20000);
