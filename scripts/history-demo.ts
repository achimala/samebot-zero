import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { startBot, stopBot } from "../src/fakecord/bot";
import { Fakecord } from "../src/fakecord/server";

const dir = process.argv[2] ?? "fakecord-out/history";
const server = new Fakecord();
await server.start();
await server.startDb();
const channel = server.discord.addChannel("archive");
const bob = server.discord.user("bob");
server.discord.createMessage(channel.id, bob, { content: "Orchard picnic confirmed for Saturday at noon." });
for (let i = 1; i <= 120; i++) server.discord.createMessage(channel.id, bob, { content: "Update " + i });
// Keep the preloaded archive out of the replay timeline.
const setup = server.trace.events.filter(e => e.kind !== "message.create");
const start = server.trace.events.length;
const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
server.brain.setScript({
  replies: [{ steps: [
    { tool: "search_history", input: {
      start: day(-1), end: day(1), keywords: ["orchard", "picnic"], author_id: bob.id, before: null,
    } },
    { delay: 1200 },
    { say: "$result" },
  ] }],
});
const child = startBot(server, { brain: "scripted" });
try {
  await server.gateway.ready;
  server.say("archive", "alice", "@samebot Find Bob’s orchard picnic message from yesterday or today. It’s 120 updates back.");
  await server.waitIdle({ quietMs: 1800 });
  const result = server.brain.toolResults.at(-1);
  if (!result || server.unknownRoutes.length || !server.read("archive").some(m => m.author.bot && m.content.includes(result))) {
    throw new Error("Expected a scripted reply quoting the history tool");
  }
  console.log(result);
  await sleep(2500);
  server.trace.record("scenario.end");
  mkdirSync(dir, { recursive: true });
  const events = [...setup, ...server.trace.events.slice(start)];
  writeFileSync(dir + "/trace.jsonl", events.map(e => JSON.stringify(e)).join("\n") + "\n");
} finally {
  await stopBot(child);
  await server.stop();
}
