import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";

it("uses cached aliases, three photos per subject, and invalidates the index on upload", async () => {
  const server = new Fakecord();
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  for (let i = 1; i <= 4; i++) server.references.set("reference-images/bird/" + i + ".png", png);
  server.references.set("reference-images/bird/aliases.json", Buffer.from('["red wing"]'));
  server.references.set("reference-images/ant/aliases.json", Buffer.from("[]"));
  await server.start();
  await server.startDb();
  const child = startBot(server, { brain: "scripted" });
  const until = (f: () => boolean) => expect.poll(f, { timeout: 10000 }).toBe(true);
  const events = (kind: string) => server.trace.events.filter((e) => e.kind === kind);
  const draw = async (prompt: string, channel = "general") => {
    const before = events("gemini").length;
    server.slash(channel, "alice", "img", { prompt });
    await until(() => events("gemini").length > before);
    return events("gemini").at(-1);
  };
  try {
    await server.gateway.ready;
    expect(await draw("A red wing and ant")).toMatchObject({
      references: 3,
      prompt: expect.stringContaining("Images 1-3: likeness reference for bird"),
    });
    expect(await draw("bird")).toMatchObject({ references: 3 });
    expect(events("storage").filter((e) => String(e.key).endsWith("/aliases.json"))).toHaveLength(2);
    const file = server.say("general", "alice", "photo", [{ name: "image.png", contentType: "image/png", data: png }]);
    const upload = (name: string) =>
      server.slash("general", "alice", "rememberimage", { name, image: file.attachments[0]!.id });
    upload("Red Wing");
    await until(() => server.read("general").some((m) => m.content.includes('**bird** (matched from "Red Wing")')));
    upload("Office Cat");
    await until(() => server.read("general").some((m) => m.content.includes("Created new entity **office-cat**")));
    expect(await draw("the office cat")).toMatchObject({ references: 1 });
    expect(await draw("red wing", "private")).toMatchObject({ references: 0 });
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 30000);

it("converts a plain GIF, keeps MP4, and reports provider failures without posting media", async () => {
  const server = new Fakecord();
  await server.start();
  await server.startDb();
  const child = startBot(server, { brain: "scripted" });
  const until = (f: () => boolean) => expect.poll(f, { timeout: 15000 }).toBe(true);
  const messages = () => server.read("general").filter((m) => m.author.bot);
  const files = () => messages().flatMap((m) => m.attachments);
  const generation = () => server.trace.events.filter((e) => e.kind === "gemini").at(-1)!;
  try {
    await server.gateway.ready;
    server.slash("general", "alice", "gif", { prompt: "owl waving", frames: "4", fps: "4", loop_delay: "2" });
    await until(() => files().length === 1);
    expect(files()[0]).toMatchObject({
      filename: "samebot-gif.gif",
      content_type: "image/gif",
      description: "owl waving",
    });
    expect(generation().format).toEqual({ type: "video", aspect_ratio: "16:9", duration: "3s", resolution: "360p" });
    expect(generation().prompt).toContain("loops cleanly");
    const gif = Buffer.from(await (await fetch(files()[0]!.url)).arrayBuffer());
    expect(gif.subarray(0, 3).toString()).toBe("GIF");
    server.slash("general", "alice", "video", { prompt: "owl flying", aspect_ratio: "9:16" });
    await until(() => files().length === 2);
    expect(files()[1]).toMatchObject({
      filename: "samebot-video.mp4",
      content_type: "video/mp4",
      description: "owl flying",
    });
    const { prompt, format } = generation();
    expect(format).toEqual({ type: "video", aspect_ratio: "9:16" });
    expect(prompt).toContain("owl flying");
    expect(prompt).toMatch(/no scene cuts/i);
    expect(prompt).toMatch(/no dialogue/i);
    expect(prompt).toMatch(/no sound effects/i);
    expect(prompt).not.toContain("GIF");
    const mp4 = Buffer.from(await (await fetch(files()[1]!.url)).arrayBuffer());
    expect(mp4.subarray(4, 8).toString()).toBe("ftyp");
    server.geminiFailure = true;
    server.slash("general", "alice", "img", { prompt: "owl resting" });
    await until(() => messages().some((m) => m.content.includes("couldn't draw that, sorry")));
    expect(server.trace.events.some((e) => e.msg === "media generation failed" && e.level === 40)).toBe(true);
    expect(files()).toHaveLength(2);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 45000);
