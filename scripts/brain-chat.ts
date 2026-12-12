import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { snowflake } from "../src/fakecord/snowflake";
import { withBrain } from "./local-brain";

const { values, positionals } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  allowPositionals: true,
  options: {
    channel: { type: "string", default: "test" },
    as: { type: "string", default: "anshu" },
    offline: { type: "boolean", default: false },
  },
});

await withBrain(values.channel, values.offline, async ({ ask, fresh, db }) => {
  let channel = fresh();
  const input = positionals.length ? undefined : createInterface({ input: process.stdin, output: process.stdout });
  if (input) console.log("Commands: /ctx <message>, /new, /quit");
  const prompt = () => { if (process.stdin.isTTY) input?.prompt(); };
  try {
    prompt();
    for await (const raw of input ?? positionals) {
      const line = raw.trim();
      if (line === "/quit") break;
      if (line === "/new") {
        channel = fresh();
        console.log("New conversation.");
      } else if (line.startsWith("/ctx ")) {
        await db.query("insert into samebot.chat(id,channel,author,body) values($1,$2,$3,$4)", [
          snowflake(), channel, values.as, line.slice(5),
        ]);
      } else if (line) {
        const { reply, context } = await ask(channel, values.as, line);
        if (values.offline) console.log("Scripted input blocks:", context.length);
        console.log("samebot:", reply || "(silent)");
      }
      prompt();
    }
  } finally {
    input?.close();
  }
});
