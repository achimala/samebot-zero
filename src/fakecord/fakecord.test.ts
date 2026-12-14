import { afterEach, describe, expect, it, vi } from "vitest";
import { triggerOf } from "./brain";
import { type FakeAttachment, FakeDiscord, parseEmoji } from "./discord";
import { DEFAULT_IDS, Fakecord } from "./server";
import { snowflakeTime } from "./snowflake";
import { Trace } from "./trace";

function world() {
  const trace = new Trace();
  const discord = new FakeDiscord(
    { botId: "1", guildId: "2", mainChannelId: "3", baseUrl: "http://fakecord" },
    trace,
  );
  return { trace, discord };
}

describe("typing", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("expires typing ten seconds after the last refresh", () => {
    vi.useFakeTimers();
    const { trace, discord } = world();
    discord.startTyping("3", discord.bot);
    vi.advanceTimersByTime(8000);
    discord.startTyping("3", discord.bot);
    vi.advanceTimersByTime(9999);
    expect(discord.isTyping("3", discord.bot.id)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(discord.isTyping("3", discord.bot.id)).toBe(false);
    expect(trace.events.find((event) => event.kind === "typing.stop")?.reason).toBe("expired");
  });

  it("a message from the same user clears it, and a later request starts it again", () => {
    vi.useFakeTimers();
    const { trace, discord } = world();
    discord.startTyping("3", discord.bot);
    discord.createMessage("3", discord.user("alice"), { content: "hi" });
    expect(discord.isTyping("3", discord.bot.id)).toBe(true);
    discord.createMessage("3", discord.bot, { content: "hi" });
    expect(discord.isTyping("3", discord.bot.id)).toBe(false);
    expect(trace.events.find((event) => event.kind === "typing.stop")?.reason).toBe("message");
    // The bug PR #86 fixes: a typing request that lands after the message.
    discord.startTyping("3", discord.bot);
    expect(discord.isTyping("3", discord.bot.id)).toBe(true);
  });
});

describe("messages", () => {
  it("turns @name into a mention the bot can see", () => {
    const { discord } = world();
    const message = discord.createMessage("3", discord.user("alice"), { content: "hey @samebot" });
    expect(snowflakeTime(message.id)).toBe(Date.parse(message.timestamp));
    expect(message.content).toBe("hey <@1>");
    expect(message.mentions.map((user) => user.id)).toEqual(["1"]);
    expect(discord.forTrace(message).display).toBe("hey @samebot");
  });
});

describe("helpers", () => {
  it("finds the message the brain was called for", () => {
    const text = "#general, messages since you last looked:\n[msg 11] [2m ago] bob: hi\n[msg 12] [just now] alice: what's 2+2\n→ reply to this";
    expect(triggerOf(text)).toEqual({ id: "12", content: "what's 2+2" });
  });

  it("parses custom and unicode emoji", () => {
    expect(parseEmoji("samebot:123")).toEqual({ id: "123", name: "samebot" });
    expect(parseEmoji(encodeURIComponent("👋"))).toEqual({ id: null, name: "👋" });
  });
});

describe("server", () => {
  let fakecord: Fakecord | undefined;
  afterEach(async () => {
    await fakecord?.stop();
    fakecord = undefined;
  });

  it("applies injected latency before a typing request takes effect", async () => {
    fakecord = new Fakecord({ latency: { typing: 150 } });
    const url = await fakecord.start();
    const sentAt = Date.now();
    const response = await fetch(`${url}/api/v10/channels/${DEFAULT_IDS.mainChannelId}/typing`, { method: "POST" });
    expect(response.status).toBe(204);
    const started = fakecord.trace.events.find((event) => event.kind === "typing.start");
    expect(started?.at).toBeGreaterThanOrEqual(sentAt + 150);
    fakecord.discord.stopTyping(DEFAULT_IDS.mainChannelId, fakecord.discord.bot.id, "message");
  });

  it("answers unknown routes with a 404 and remembers them", async () => {
    fakecord = new Fakecord();
    const url = await fakecord.start();
    const response = await fetch(`${url}/api/v10/guilds/1/bans`);
    expect(response.status).toBe(404);
    expect(fakecord.unknownRoutes).toEqual(["GET /guilds/1/bans"]);
  });

  it("stores multipart uploads as attachments", async () => {
    fakecord = new Fakecord();
    const url = await fakecord.start();
    const form = new FormData();
    form.append("payload_json", JSON.stringify({ content: "pic", attachments: [{ id: 0, filename: "a.png" }] }));
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    form.append("files[0]", new Blob([png], { type: "image/png" }), "a.png");
    const response = await fetch(`${url}/api/v10/channels/${DEFAULT_IDS.mainChannelId}/messages`, { method: "POST", body: form });
    const message: { attachments: FakeAttachment[] } = await response.json();
    expect(message.attachments).toMatchObject([{ filename: "a.png", width: 1, height: 1 }]);
    const file = await fetch(message.attachments[0]!.url);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(png);
  });
});
