import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { Fakecord } from "../src/fakecord/server";
import { RenderLogs, formatLog } from "./render-logs";

const logger = pino({ level: "silent" });

describe("formatLog", () => {
  it("turns samebot's pino JSON into one readable line", () => {
    const line = formatLog({
      timestamp: "2026-12-09T10:00:00Z",
      message: JSON.stringify({
        level: 50,
        time: 1,
        pid: 2,
        hostname: "x",
        msg: "Failed to send message",
        channelId: "3",
        err: { message: "Missing Access", stack: "Error: Missing Access\n    at send (/app/src/discord/messenger.ts:40:5)" },
      }),
    });
    expect(line).toBe(
      '2026-12-09T10:00:00Z ERROR Failed to send message {"channelId":"3"} — Missing Access (at send (/app/src/discord/messenger.ts:40:5))',
    );
  });

  it("keeps lines that aren't JSON", () => {
    expect(formatLog({ timestamp: "t", message: "==> Build successful", labels: [{ name: "level", value: "info" }] })).toBe(
      "t INFO ==> Build successful",
    );
  });
});

describe("RenderLogs", () => {
  let fakecord: Fakecord | undefined;
  afterEach(async () => {
    await fakecord?.stop();
  });

  it("says so when there's no key, without calling Render", async () => {
    expect(await new RenderLogs(undefined, logger).read({})).toContain("RENDER_API_KEY isn't set");
  });

  it("reads logs oldest first, filtered by level", async () => {
    fakecord = new Fakecord({
      renderLogs: [
        { minutesAgo: 9, level: 30, msg: "hello" },
        { minutesAgo: 5, level: 50, msg: "boom", err: "bad thing" },
        { minutesAgo: 1, level: 40, msg: "careful" },
      ],
    });
    const url = await fakecord.start();
    const logs = new RenderLogs("key", logger, `${url}/render/v1`);
    const warn = await logs.read({ level: "warn", minutes: 30 });
    expect(warn).toMatch(/2 log lines/);
    expect(warn.indexOf("ERROR boom — bad thing")).toBeLessThan(warn.indexOf("WARN careful"));
    expect(warn).not.toContain("hello");
    expect(await logs.read({ query: "careful" })).toMatch(/1 log lines[\s\S]*careful/);
    expect(await logs.read({ kind: "events" })).toContain("deploy_ended");
  });
});
