import { Client } from "pg";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";

it("restores contextual robot emoji, edits a preview across restart, saves at capacity and cancels GIF rerolls", async () => {
  const server = new Fakecord({
    brainScript: {
      replies: [
        {
          instructions: "You are generating a prompt for an emoji",
          steps: [{ say: '{"prompt":"A soggy owl caught in the rain"}' }],
        },
        { instructions: "Generate a short, descriptive emoji name", steps: [{ say: '{"name":"Wet Owl"}' }] },
      ],
    },
  });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const launch = () => startBot(server, { brain: "scripted" });
  let child = launch();
  const until = (f: () => boolean) => expect.poll(f, { timeout: 10000 }).toBe(true);
  const events = (kind: string) => server.trace.events.filter((event) => event.kind === kind);
  const messages = () => server.read("general");
  const find = (text: string) => messages().find((m) => m.content.includes(text));
  try {
    await server.gateway.ready;
    const data = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    server.say("general", "alice", "It is raining", [{ name: "owl.png", contentType: "image/png", data }]);
    const target = server.say("general", "bob", "And I forgot my umbrella");
    server.react("general", "alice", target.id, "🤖");
    server.react("general", "bob", target.id, "🤖");
    await until(() => !!find("**:wet_owl:**") && events("reaction.remove").some((e) => e.emoji === "⏳"));
    expect(events("reaction.add").some((e) => e.emoji === "⏳")).toBe(true);
    expect((await db.query("select 1 from samebot.events where kind='MESSAGE_REACTION_ADD'")).rows).toHaveLength(1);
    const robot = events("brain.request").find((e) => String(e.instructions).includes("TARGET MESSAGE"));
    expect(robot?.text).toContain("alice: It is raining\n[TARGET MESSAGE] bob: And I forgot my umbrella");
    expect(events("gemini").at(-1)).toMatchObject({ references: 1, format: { background: "transparent" } });
    const first = find("**:wet_owl:**")!;
    expect(first.content).toBe("**:wet_owl:** A soggy owl caught in the rain");
    expect(first.attachments[0]).toMatchObject({ filename: "wet_owl.png", content_type: "image/png" });
    const original = first.attachments[0]?.id;
    const last = server.gateway.identifiedAt;
    await stopBot(child);
    child = launch();
    await until(() => server.gateway.identifiedAt !== last);
    server.click("general", "alice", first.id, "emoji-reroll");
    await until(() => events("interaction.modal").length === 1);
    expect(JSON.stringify(events("interaction.modal")[0]?.modal)).toContain("A soggy owl caught in the rain");
    server.editImage("general", "alice", "Add a yellow umbrella", "edit");
    await until(() => !!find("**:wet_owl:** Add a yellow umbrella"));
    const edited = find("**:wet_owl:** Add a yellow umbrella")!;
    expect(edited.id).toBe(first.id);
    expect(edited.attachments).toHaveLength(1);
    expect(edited.attachments[0]?.id).not.toBe(original);
    expect(events("gemini").at(-1)).toMatchObject({ references: 1 });
    server.discord.emojis.push({ id: "1", name: "animated", animated: true });
    for (let i = 0; i < 50; i++) server.discord.emojis.push({ id: String(10 + i), name: "item_" + i, animated: false });
    server.click("general", "alice", first.id, "emoji-save");
    await until(() => !!find("✅ Saved!"));
    expect(find("Purged old emoji")?.content).toContain(":item_0:");
    expect(server.discord.emojis.some((x) => x.name === "animated")).toBe(true);
    expect(server.discord.emojis.some((x) => x.name === "wet_owl" && !x.animated)).toBe(true);
    expect(find("✅ Saved!")?.components).toEqual([]);
    server.slash("general", "alice", "gifemoji", { prompt: "Flying owl", frames: "30", fps: "8", loop_delay: "2" });
    await until(() => !!find("**:wet_owl:** Flying owl"));
    const gif = find("**:wet_owl:** Flying owl")!;
    expect(events("gemini").at(-1)?.prompt).toContain("#FF00FF");
    expect(gif.attachments[0]).toMatchObject({ filename: "wet_owl.gif", content_type: "image/gif" });
    expect(JSON.stringify(gif.components)).toContain("gifemoji-reroll-30.8.2");
    server.click("general", "alice", gif.id, "gifemoji-reroll-30.8.2");
    await until(() => events("interaction.modal").length === 2);
    expect(JSON.stringify(events("interaction.modal")[1]?.modal)).toContain("30,8,2");
    server.editImage("general", "alice", "Owl flying backwards", "fresh");
    await until(() => !!find("**:wet_owl:** Owl flying backwards"));
    expect(events("gemini").at(-1)).toMatchObject({ references: 0 });
    expect(JSON.stringify(find("Owl flying backwards")?.components)).toContain("gifemoji-reroll-30.8.2");
    server.click("general", "alice", gif.id, "gifemoji-cancel");
    await until(() => !messages().some((m) => m.id === gif.id));
    const legacy = server.discord.createMessage(gif.channel_id, server.discord.bot, {
      content: "**:sleepy_owl:** An old animated preview",
      attachments: gif.attachments,
      components: [{ type: 1, components: [{ type: 2, label: "Save", style: 3, custom_id: "gifemoji-save-old" }] }],
    });
    server.click("general", "bob", legacy.id, "gifemoji-save-old");
    await until(() => !!find("✅ Saved animated emoji! <a:sleepy_owl:"));
    expect(server.discord.emojis.some((e) => e.name === "sleepy_owl" && e.animated)).toBe(true);
    expect(server.discord.emojis.filter((e) => !e.animated)).toHaveLength(50);
    expect((await db.query("select 1 from samebot.chat where author='samebot'")).rows).toEqual([]);
    server.slash("general", "alice", "img", { prompt: "a flying kite" });
    const generated = () => messages().find((m) => m.attachments[0]?.description === "a flying kite");
    await until(() => !!generated());
    await expect
      .poll(async () => (await db.query("select id,body,images from samebot.chat where author='samebot'")).rows)
      .toEqual([{ id: generated()!.id, body: "(silent)", images: [generated()!.attachments[0]!.url] }]);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 45000);
