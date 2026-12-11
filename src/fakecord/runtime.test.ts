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
    server.say("general", "eve", "@samebot file a report");
    await until(() => says("general", "/issues/42"));
    expect(
      server.trace.events.filter(
        (e) => e.kind === "github" && e.method === "POST" && String(e.path).endsWith("/issues"),
      ),
    ).toHaveLength(1);
    expect(server.trace.events.some((e) => e.kind === "brain.request" && e.http)).toBe(true);
  });

  it("uploads a reference from a slash command and includes it in a matching image request", async () => {
    const data = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const m = server.say("general", "alice", "photos", [{ name: "bird.png", contentType: "image/png", data }]);
    server.slash("general", "alice", "rememberimage", { name: "bird", image: m.attachments[0]!.id });
    await until(() => says("general", "remembered bird"));
    server.slash("general", "alice", "img", { prompt: "a tiny bird" });
    await until(() => server.read("general").some((m) => m.attachments.some((a) => a.filename === "samebot.jpg")));
    expect(server.trace.events.find((e) => e.kind === "gemini")?.references).toBe(1);
  });

  it("captions only private Edit form submissions, never an already visible chat request", async () => {
    const images = () => server.read("general").filter((m) => m.attachments.some((a) => a.filename === "samebot.jpg"));
    const start = images().length;
    server.slash("general", "alice", "img", { prompt: "a sunset" });
    await until(() => images().length === start + 1);
    server.click("general", "alice", images().at(-1)!.id, "image:edit");
    await until(() => server.trace.events.some((e) => e.kind === "interaction.modal"));
    server.editImage("general", "alice", "Make the sky blue");
    await until(() => images().length === start + 2);
    server.brain.setScript({
      replies: [{ steps: [{ tool: "generate_media", input: { kind: "img", prompt: "add stars" } }, { say: "done" }] }],
    });
    server.say("general", "alice", "Samebot, add three stars", [], images().at(-1)!.id);
    await until(() => images().length === start + 3);
    expect(images().slice(start).map((m) => m.content)).toEqual(["", "Make the sky blue", ""]);
    expect(server.trace.events.filter((e) => e.kind === "gemini").at(-1)?.references).toBe(1);
  });

  it("allows only the owner to start and merge a reviewed fix with passing checks", async () => {
    server.say("general", "eve", "@samebot fix: example");
    await until(() => says("general", "only the owner"));
    expect(server.trace.events.some((e) => e.kind === "agent")).toBe(false);
    server.say("general", "anshu", "@samebot fix: example");
    const thread = "fix: example";
    await until(() => says(thread, "/pull/101"));
    const pull = server.github.pulls.get(101)!;
    const merge = (user: string) => server.click(thread, user, "button:selffix:merge:101", "selffix:merge:101");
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
});
