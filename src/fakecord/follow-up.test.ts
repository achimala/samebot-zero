import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";

it("answers a second follow-up but stays out of replies to another human", async () => {
  const server = new Fakecord({
    brainScript: { replies: [{ steps: [{ say: "answer" }] }] },
    decisions: { should_respond: 0.45 },
  });
  await server.start();
  await server.startDb();
  const bot = startBot(server, { brain: "scripted" });
  const answers = () => server.read("general").filter((m) => m.author.bot).length;
  const scores = () =>
    server.trace.events.filter((e) => e.kind === "decisions" && Object.hasOwn(e.answers as object, "should_respond"))
      .length;
  try {
    await server.gateway.ready;
    const initial = server.say("general", "alice", "@samebot show me the draft");
    await expect.poll(answers).toBe(1);
    server.say("general", "alice", "can you change the title?");
    await expect.poll(scores).toBe(1);
    server.setDecisions({ should_respond: 0.86 });
    server.say("general", "alice", "hello?");
    await expect.poll(answers).toBe(2);
    server.say("general", "alice", "> can you send this?");

    server.setDecisions({ should_respond: 0.55 });
    // People can respond to a visible post before Discord returns its receipt.
    // The resulting history must use Discord time for both people and the bot.
    const route = server.rest.match("POST", "/channels/123/messages")!.route;
    const send = route.handler;
    let release!: () => void;
    const receipt = new Promise<void>((resolve) => { release = resolve; });
    route.handler = async (...args) => {
      const post = await send(...args);
      await receipt;
      return post;
    };
    try {
      server.say("general", "alice", "more formal please");
      await expect.poll(answers).toBe(3);
      await expect.poll(scores).toBe(3);
      server.setDecisions({ should_respond: 0.99 });
      server.say("general", "bob", "could you clarify?", [], initial.id);
      server.say("general", "alice", "yes, can you see it?");
    } finally {
      route.handler = send;
      release();
    }

    // The channel queue is serial. Drain preceding work before counting replies.
    server.say("general", "alice", "@samebot back to you");
    await expect.poll(() => server.read("general").at(-1)?.author.bot).toBe(true);
    expect(answers()).toBe(4);
    expect(scores()).toBe(3);
  } finally {
    await stopBot(bot);
    await server.stop();
  }
});

it("keeps caps on aphorisms and picks up to three reactions including custom emoji", async () => {
  const server = new Fakecord({
    decisions: { has_substance: 0.5, should_react: 0.6 },
    brainScript: {
      replies: [
        { instructions: "You are converting a user message", steps: [{ say: "keep moving." }] },
        {
          instructions: "You are picking emoji reactions",
          steps: [{ say: JSON.stringify({ emojis: ["duck", "🍞", "🥖", "😃"] }) }],
        },
      ],
    },
  });
  await server.start();
  await server.startDb();
  server.discord.emojis.push({ id: "1430000000000000001", name: "duck", animated: false });
  // Fixed snowflakes put one post in each stable sample.
  const caps = server.say("wisdom", "alice", "NEVER STOP MOVING");
  caps.id = "1500000000000000011";
  const bread = server.say("bakery", "bob", "the duck ate the evidence");
  bread.id = "1500000000000000039";
  const child = startBot(server, { brain: "scripted" });
  try {
    await server.gateway.ready;
    for (const message of [caps, bread]) {
      server.discord.emit("dispatch", "MESSAGE_CREATE", server.discord.publicMessage(message));
    }
    await expect.poll(() => server.read("wisdom").at(-1)?.content).toBe("KEEP MOVING.");
    await expect.poll(() => bread.reactions?.map((r) => r.emoji.name)).toEqual(["duck", "🍞", "🥖"]);
    expect(bread.reactions?.[0]?.emoji.id).toBe("1430000000000000001");
    expect(server.read("bakery")).toHaveLength(1);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
});
