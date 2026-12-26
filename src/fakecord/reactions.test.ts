import { Client } from "pg";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { DEFAULT_IDS, Fakecord } from "./server";

const channel = DEFAULT_IDS.mainChannelId;
const until = (f: () => boolean | Promise<boolean>) => expect.poll(f, { timeout: 10000, interval: 80 }).toBe(true);

it("records reactions in chat context, updates on removal, clears on delete, and works in DMs", async () => {
  const server = new Fakecord({
    brainScript: {
      replies: [
        { match: "hot take", steps: [{ say: "pineapple belongs on pizza" }] },
        { match: "check reactions", steps: [{ say: "noted the reactions" }] },
        { match: "after unreact", steps: [{ say: "updated" }] },
        { match: "dm hello", steps: [{ say: "hey in dm" }] },
        { match: "dm check", steps: [{ say: "saw your dm react" }] },
      ],
    },
  });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const events = (kind: string) => server.trace.events.filter((e) => e.kind === kind);
  const posts = (ch = "general") => server.read(ch).filter((m) => m.author.bot);
  const child = startBot(server, { brain: "scripted" });
  try {
    await server.gateway.ready;
    const prompt = server.say("general", "alice", "@samebot give me a hot take");
    await until(() => posts().some((m) => m.content === "pineapple belongs on pizza"));
    const reply = posts().find((m) => m.content === "pineapple belongs on pizza")!;

    // Add Unicode and custom reactions on both bot and user messages.
    server.react("general", "alice", reply.id, "👍");
    server.react("general", "bob", reply.id, "👎");
    server.react("general", "carol", reply.id, "👍");
    server.react("general", "alice", reply.id, "hat:123456789012345678");
    server.react("general", "bob", prompt.id, "😂");
    await until(async () => (await db.query("select 1 from samebot.reactions")).rows.length === 5);

    // Non-robot reactions do not enqueue samebot.events rows.
    expect((await db.query("select 1 from samebot.events where kind='MESSAGE_REACTION_ADD'")).rows).toHaveLength(0);

    server.say("general", "alice", "@samebot check reactions");
    await until(() => posts().some((m) => m.content === "noted the reactions"));
    const context = (events("brain.request").at(-1)?.context as string[]).join("\n");
    expect(context).toContain(
      `samebot (you): pineapple belongs on pizza\n  (reactions: 👍 alice, carol; 👎 bob; :hat: alice)`,
    );
    expect(context).toContain(`alice: @samebot give me a hot take\n  (reactions: 😂 bob)`);

    // Removing a reaction removes it from subsequent context.
    server.unreact("general", "bob", reply.id, "👎");
    await until(async () => (await db.query("select 1 from samebot.reactions where message_id=$1", [reply.id])).rows.length === 3);

    server.say("general", "alice", "@samebot after unreact");
    await until(() => posts().some((m) => m.content === "updated"));
    const afterUnreact = (events("brain.request").at(-1)?.context as string[]).join("\n");
    expect(afterUnreact).toContain(
      `samebot (you): pineapple belongs on pizza\n  (reactions: 👍 alice, carol; :hat: alice)`,
    );
    expect(afterUnreact).not.toContain("👎");

    // Deleting a message removes its stored reactions.
    server.discord.deleteMessage(channel, reply.id);
    await until(async () => (await db.query("select 1 from samebot.reactions where message_id=$1", [reply.id])).rows.length === 0);

    // DM reactions (no guild_id or member) resolve the reactor from chat history.
    const dm = server.discord.addChannel("dm-alice", undefined, { type: 1, guild_id: "" });
    server.say(dm.id, "alice", "dm hello");
    await until(() => posts(dm.id).some((m) => m.content === "hey in dm"));
    const dmReply = posts(dm.id).find((m) => m.content === "hey in dm")!;
    server.react(dm.id, "alice", dmReply.id, "👍");
    await until(
      async () => (await db.query("select 1 from samebot.reactions where channel=$1 and message_id=$2", [dm.id, dmReply.id])).rows.length === 1,
    );

    server.say(dm.id, "alice", "dm check");
    await until(() => posts(dm.id).some((m) => m.content === "saw your dm react"));
    const dmContext = (events("brain.request").at(-1)?.context as string[]).join("\n");
    expect(dmContext).toContain(`samebot (you): hey in dm\n  (reactions: 👍 alice)`);

    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await db.end();
    await stopBot(child);
    await server.stop();
  }
}, 30000);
