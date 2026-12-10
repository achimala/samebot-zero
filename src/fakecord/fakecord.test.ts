import { afterEach, describe, expect, it, vi } from "vitest";
import { triggerOf } from "./brain";
import { FakeDiscord, TYPING_MS, imageSize, parseEmoji } from "./discord";
import { Fakecord } from "./server";
import { snowflake, snowflakeTime } from "./snowflake";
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

  it("shows typing for 10s after a request arrives", () => {
    vi.useFakeTimers();
    const { trace, discord } = world();
    discord.startTyping("3", discord.bot);
    expect(discord.isTyping("3", discord.bot.id)).toBe(true);
    vi.advanceTimersByTime(TYPING_MS - 1);
    expect(discord.isTyping("3", discord.bot.id)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(discord.isTyping("3", discord.bot.id)).toBe(false);
    expect(trace.events.filter((event) => event.kind === "typing.stop")[0]?.reason).toBe("expired");
  });

  it("a refresh extends it from when the refresh arrives", () => {
    vi.useFakeTimers();
    const { discord } = world();
    discord.startTyping("3", discord.bot);
    vi.advanceTimersByTime(8000);
    discord.startTyping("3", discord.bot);
    vi.advanceTimersByTime(9000);
    expect(discord.isTyping("3", discord.bot.id)).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(discord.isTyping("3", discord.bot.id)).toBe(false);
  });

  it("a message from the same user clears it, and a later request starts it again", () => {
    vi.useFakeTimers();
    const { trace, discord } = world();
    discord.startTyping("3", discord.bot);
    discord.createMessage("3", discord.bot, { content: "hi" });
    expect(discord.isTyping("3", discord.bot.id)).toBe(false);
    expect(trace.events.find((event) => event.kind === "typing.stop")?.reason).toBe("message");
    // The bug PR #86 fixes: a typing request that lands after the message.
    discord.startTyping("3", discord.bot);
    expect(discord.isTyping("3", discord.bot.id)).toBe(true);
  });

  it("a message from someone else doesn't clear it", () => {
    const { discord } = world();
    discord.startTyping("3", discord.bot);
    discord.createMessage("3", discord.user("alice"), { content: "hi" });
    expect(discord.isTyping("3", discord.bot.id)).toBe(true);
    discord.stopTyping("3", discord.bot.id, "message");
  });
});

describe("messages", () => {
  it("turns @name into a mention the bot can see", () => {
    const { discord } = world();
    const message = discord.createMessage("3", discord.user("alice"), { content: "hey @samebot" });
    expect(message.content).toBe("hey <@1>");
    expect(message.mentions.map((user) => user.id)).toEqual(["1"]);
    expect(discord.forTrace(message).display).toBe("hey @samebot");
  });

  it("ids carry their creation time, as discord.js expects", () => {
    const at = Date.UTC(2026, 11, 10, 1, 2, 3);
    expect(snowflakeTime(snowflake(at))).toBe(at);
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

  it("reads PNG sizes", () => {
    const png = Buffer.alloc(32);
    png.writeUInt32BE(0x89504e47, 0);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    expect(imageSize(png)).toEqual({ width: 640, height: 480 });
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
    const response = await fetch(`${url}/api/v10/channels/1100000000000000003/typing`, { method: "POST" });
    expect(response.status).toBe(204);
    const started = fakecord.trace.events.find((event) => event.kind === "typing.start");
    expect(started?.at).toBeGreaterThanOrEqual(sentAt + 150);
    fakecord.discord.stopTyping("1100000000000000003", fakecord.discord.bot.id, "message");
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
    form.append("files[0]", new Blob([Buffer.from("not really a png")], { type: "image/png" }), "a.png");
    const response = await fetch(`${url}/api/v10/channels/1100000000000000003/messages`, { method: "POST", body: form });
    const message = (await response.json()) as { attachments: Array<{ filename: string; url: string }> };
    expect(message.attachments[0]?.filename).toBe("a.png");
    const file = await fetch(message.attachments[0]?.url ?? "");
    expect(await file.text()).toBe("not really a png");
  });
});
