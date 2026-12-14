import { createServer, type AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";

it("links only the Discord sender and reserves Claude credits for one confirmed run at a time", async () => {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as AddressInfo).port;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  const origin = "http://127.0.0.1:" + port;
  const server = new Fakecord();
  await server.start();
  await server.startDb();
  const launch = () =>
    startBot(server, {
      brain: "scripted",
      env: {
        CODING_ORIGIN: origin,
        PORT: String(port),
        DISCORD_CLIENT_SECRET: "fixture",
        CODING_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      },
    });
  let child = launch();
  const until = (f: () => boolean) => expect.poll(f, { timeout: 8000 }).toBe(true);
  const says = (ch: string, t: string) => server.read(ch).some((m) => m.author.bot && m.content.includes(t));
  const form = async (name: string, identity = name, connect?: string) => {
    const event = connect
      ? server.click("general", name, "button:" + connect, connect)
      : server.slash("general", name, "coding");
    const reply = () => server.read("general").find((m) => m.interaction_metadata?.id === event.id);
    await until(() => !!reply()?.content);
    expect(reply()?.ephemeral_to).toBe(server.discord.user(name).id);
    const link = reply()!.content.match(/http:[^>]+/)![0];
    const begin = await fetch(link, { redirect: "manual" });
    expect(begin.status).toBe(303);
    expect((await fetch(link, { redirect: "manual" })).status).toBe(400);
    const cookie = begin.headers.get("set-cookie")!.split(";")[0]!;
    const url = new URL(begin.headers.get("location")!);
    expect(url.searchParams.get("scope")).toBe("identify");
    const callback = origin + "/callback?state=" + url.searchParams.get("state") + "&code=" + identity;
    expect((await fetch(callback)).status).toBe(400);
    const page = await fetch(callback, { headers: { cookie } });
    expect(page.status).toBe(name === identity ? 200 : 400);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("strict-origin");
    expect((await fetch(callback, { headers: { cookie } })).status).toBe(400);
    const html = await page.text();
    const csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
    const save = async (key: string, action = "save", month = "1.20", job = "0.90") =>
      fetch(origin + "/account", {
        method: "POST",
        headers: { cookie, origin },
        body: new URLSearchParams({ csrf, key, action, job, month }),
      });
    return { save, html };
  };
  const ask = async (ch: string, user: string, text: string) => {
    server.brain.setScript({
      replies: [
        {
          steps: [
            // @ts-expect-error Deliberately forge an actor outside the model contract.
            { tool: "start_fix", input: { task: text, issue: null, actor: server.discord.user("anshu").id } },
            { say: "$result" },
          ],
        },
      ],
    });
    const msg = server.say(ch, user, "Samebot " + text);
    const button = "coding:run:" + msg.id;
    return {
      connect: "coding:connect:" + msg.id,
      ready: () => until(() => server.read(ch).some((m) => JSON.stringify(m.components).includes(button))),
      click: (who = user) => server.click(ch, who, "button:" + button, button),
    };
  };
  try {
    await server.gateway.ready;
    await form("alice", "bob");
    expect((await (await form("alice")).save("sk-ant-api03-invalid")).status).toBe(400);
    const alice = await form("alice");
    expect((await alice.save("sk-ant-api03-fixture-alice")).status).toBe(200);
    expect((await alice.save("sk-ant-api03-fixture-bob")).status).toBe(400);
    expect((await (await form("bob")).save("sk-ant-api03-fixture-bob")).status).toBe(200);
    server.claudeBusy = true;
    const replaced = await ask("general", "alice", "old account");
    await replaced.ready();
    expect((await (await form("alice")).save("sk-ant-api03-fixture-alice")).status).toBe(200);
    replaced.click();
    await until(() => says("general", "Only the original requester"));
    const first = await ask("general", "alice", "change the caption");
    await first.ready();
    const wrong = first.click("bob");
    await until(() =>
      server
        .read("general")
        .some((m) => m.interaction_metadata?.id === wrong.id && m.content.includes("Only the original requester")),
    );
    expect(server.claudeRuns).toHaveLength(0);
    first.click();
    first.click();
    await until(() => server.claudeRuns.length === 1);
    expect(server.claudeRuns[0]).toMatchObject({ cap: "90", user: "alice", task: "change the caption" });
    const thread = "fix: change the caption";
    await until(() => says(thread, "started the coding session"));
    await ask(thread, "anshu", "change that again");
    await until(() => says(thread, "already running here"));
    expect(server.claudeRuns).toHaveLength(1);
    const another = await ask("general", "alice", "try another");
    await another.ready();
    another.click();
    await until(() => says("general", "Monthly Claude budget"));
    const last = server.gateway.identifiedAt;
    await stopBot(child);
    child = launch();
    await until(() => server.gateway.identifiedAt !== last);
    server.claudeBusy = false;
    await until(() => says(thread, "/pull/101"));
    expect(server.read(thread).flatMap((m) => m.attachments.map((a) => a.filename))).toEqual([
      "before.mp4",
      "after.mp4",
    ]);
    expect((await form("alice")).html).toContain("$0.22 spent");
    const initial = server.github.pulls.get(101)!.headSha;
    await ask(thread, "bob", "change their code");
    await until(() => says(thread, "Only the requester"));
    const second = await ask(thread, "alice", "revise the caption");
    await second.ready();
    second.click();
    await until(() => server.github.pulls.get(101)?.headSha !== initial);
    expect(server.github.pulls.size).toBe(1);
    server.click(thread, "alice", "button:selffix:merge:101", "selffix:merge:101");
    await until(() => says(thread, "only the owner can ship"));
    const stale = await ask("general", "bob", "new edit");
    await stale.ready();
    expect((await (await form("bob")).save("", "disconnect")).status).toBe(200);
    stale.click();
    const own = await ask("general", "bob", "another caption");
    await until(() => says("general", "Connect Claude"));
    server.click("general", "alice", "button:" + own.connect, own.connect);
    await until(() => says("general", "Only the requester can use"));
    await form("bob", "alice", own.connect);
    const setup = await form("bob", "bob", own.connect);
    const otherTab = await form("bob", "bob", own.connect);
    expect(setup.html).toContain("<details>");
    expect(setup.html).toContain('value="5.00"');
    for (const [key, status, reason] of [
      ["", 400, "No saved key"],
      ["fixture-denied", 400, "denied access"],
      ["fixture-throttled", 429, "rate limiting"],
      ["fixture-malformed", 502, "unexpected Managed Agents"],
    ] as const) {
      const response = await setup.save(key);
      expect(response.status).toBe(status);
      const page = await response.text();
      expect(page).toContain(reason);
      expect(page).not.toContain("private upstream details");
      if (key) expect(page).not.toContain(key);
    }
    const rejected = await setup.save("sk-ant-api03-invalid");
    expect(rejected.status).toBe(400);
    const retry = await rejected.text();
    expect(retry).toContain("Claude rejected");
    expect(retry).not.toContain("sk-ant-api03-invalid");
    expect(retry).toContain(setup.html.match(/name="csrf" value="[^"]+"/)![0]);
    expect(retry).toContain('value="0.90"');
    expect((await setup.save("fixture-bob", "save", "90.00", "5.00")).status).toBe(200);
    expect((await otherTab.save("sk-ant-api03-fixture-alice")).status).toBe(400);
    await own.ready();
    expect(server.claudeRuns).toHaveLength(2);
    const lowered = await form("alice");
    expect(lowered.html).toContain("$0.44 spent");
    expect((await lowered.save("", "save", "0.90")).status).toBe(200);
    own.click();
    await until(() => says("fix: another caption", "/pull/102"));
    expect(server.claudeRuns.map((r) => r.user)).toEqual(["alice", "alice", "bob"]);
    expect(server.trace.events.filter((e) => ["agent", "render"].includes(e.kind))).toHaveLength(0);
    expect(JSON.stringify(server.trace.events)).not.toContain("sk-ant-");
    const review = server.github.pulls.get(101)!;
    server.github.setChecks(101, "success");
    const control = "selffix:merge:101:" + review.headSha;
    server.click(thread, "anshu", "button:" + control, control);
    await until(() => review.merged);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await server.stop();
  }
}, 45000);
