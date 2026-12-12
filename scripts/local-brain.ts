import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";
import { realKeys, startBot, stopBot } from "../src/fakecord/bot";
import { Fakecord } from "../src/fakecord/server";

// No scenario, recording or production connection. Each new channel has its own
// history, notes and computer even when its display name matches a previous one.
interface LocalBrain {
  db: Client;
  fresh: () => string;
  ask: (channel: string, asker: string, text: string) => Promise<{ reply: string; context: string[] }>;
}

export async function withBrain(channel: string, offline: boolean, run: (brain: LocalBrain) => Promise<void>) {
  if (!offline && !realKeys(".").openai) throw new Error("Set OPENAI_API_KEY or use --offline for a scripted check.");
  console.error(
    offline
      ? "Scripted Fakecord check. No external requests or model grading."
      : "Real OpenAI requests, including supplied context and grading data. Use synthetic inputs. API charges apply.",
  );
  const server = new Fakecord({ brainScript: { replies: [{ steps: [{ say: "scripted reply" }] }] } });
  let context: string[] = [];
  // Retain only the last scripted model input for local assertions, never a trace.
  server.trace.record = (kind, data) => {
    if (offline && kind === "brain.request" && Array.isArray(data?.context)) context = data.context;
    return { kind, t: 0, at: Date.now() };
  };
  await server.start();
  let child: ReturnType<typeof startBot> | undefined;
  let db: Client | undefined;
  try {
    await server.startDb();
    const local = new Client({ connectionString: server.db!.url });
    db = local;
    await local.connect();
    const bot = startBot(server, { brain: offline ? "scripted" : "real" });
    child = bot;
    await Promise.race([
      server.gateway.ready,
      new Promise((_, reject) => bot.once("exit", () => reject(new Error("Worker exited before connecting.")))),
      sleep(20000, null, { ref: false }).then(() => { throw new Error("Worker startup timed out."); }),
    ]);
    await run({
      db: local,
      fresh: () => server.discord.addChannel(channel.replace(/^#/, "")).id,
      async ask(id, asker, text) {
        if (server.discord.user(asker).bot || (asker + text).includes("sk-ant-")) throw new Error("Invalid sender or message.");
        context = [];
        const messages = server.discord.channelMessages(id);
        const start = messages.length;
        const msg = server.say(id, asker, "@samebot " + text);
        const deadline = Date.now() + 15 * 60000;
        while (Date.now() < deadline && bot.exitCode === null && !bot.signalCode) {
          const { rows } = await local.query("select state from samebot.events where id=$1", [msg.id]);
          if (rows[0]?.state === "failed") throw new Error("Samebot could not complete this turn.");
          if (rows[0]?.state === "done") {
            const reply = messages.slice(start).filter((m) => m.author.bot)
              .flatMap((m) => [m.content, ...m.attachments.map((a) => "[" + a.filename + "]")])
              .filter(Boolean).join("\n");
            return { reply, context };
          }
          await sleep(100);
        }
        throw new Error("Worker stopped or turn timed out.");
      },
    });
  } finally {
    if (child && !child.signalCode) await stopBot(child);
    await db?.end();
    await server.stop();
  }
}
