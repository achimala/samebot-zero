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
  const scores = () => server.trace.events.filter((e) => e.kind === "decisions").length;
  try {
    await server.gateway.ready;
    const initial = server.say("general", "alice", "@samebot show me the draft");
    await expect.poll(answers).toBe(1);
    server.say("general", "alice", "can you change the title?");
    await expect.poll(scores).toBe(1);
    server.setDecisions({ should_respond: 0.86 });
    server.say("general", "alice", "hello?");
    await expect.poll(answers).toBe(2);
    server.say("general", "bob", "could you clarify?", [], initial.id);
    server.say("general", "alice", "yes, can you see it?");
    await expect.poll(scores).toBe(4);
    // The channel queue is serial. Drain preceding work before counting replies.
    server.say("general", "alice", "@samebot back to you");
    await expect.poll(() => server.read("general").at(-1)?.author.bot).toBe(true);
    expect(answers()).toBe(3);
  } finally {
    await stopBot(bot);
    await server.stop();
  }
});
