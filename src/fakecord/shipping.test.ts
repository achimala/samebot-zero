import { Client } from "pg";
import { expect, it } from "vitest";
import { startBot, stopBot } from "./bot";
import { Fakecord } from "./server";

// Port of self-fix GitHub + FixStore checks. Exercise the Rust worker and the real
// persistence/restart path, including the distinction between a merge and a deploy.
it("ships the reviewed revision, announces only included deploys once and opens a safe revert", async () => {
  const server = new Fakecord({
    diagram: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
    github: { pulls: [{ number: 9, title: "another change", branch: "feature/later" }] },
  });
  await server.start();
  await server.startDb();
  const db = new Client({ connectionString: server.db!.url });
  await db.connect();
  const before = server.github.main;
  const launch = (sha: string) => startBot(server, { brain: "scripted", env: { RENDER_GIT_COMMIT: sha } });
  let child = launch(before);
  const thread = "fix: example";
  const until = (f: () => boolean | Promise<boolean>) => expect.poll(f, { interval: 75, timeout: 12000 }).toBe(true);
  const posts = (text: string) => server.read(thread, 100).filter((m) => m.author.bot && m.content.includes(text));
  const waitFor = (text: string) => until(() => posts(text).length > 0);
  const click = (id: string, user = "anshu") => server.click(thread, user, "button:" + id, id);
  const restart = async (sha: string) => {
    const last = server.gateway.identifiedAt;
    await stopBot(child);
    child = launch(sha);
    await until(() => server.gateway.identifiedAt !== last);
  };
  const github = server.url + "/github/repos/achimala/samebot-zero/";
  const get = async (path: string): Promise<unknown> => (await fetch(github + path)).json();
  const merge = async (number: number, sha: string) =>
    (await fetch(github + "pulls/" + number + "/merge", { method: "PUT", body: JSON.stringify({ sha }) })).status;
  const jobs = async () =>
    (
      await db.query(
        "select pr,status,review_message,deployed_message from samebot.jobs where pr is not null order by pr",
      )
    ).rows;
  try {
    await server.gateway.ready;
    expect(await jobs()).toEqual([]);
    server.brain.setScript({
      replies: [{ steps: [{ tool: "start_fix", input: { task: "example", issue: null } }, { say: "$result" }] }],
    });
    server.say("general", "anshu", "Samebot fix the example");
    await waitFor("/pull/101");
    const review = posts("/pull/101")[0]!;
    expect(review.content).toContain(
      "**sample fix** · [#101](<https://github.com/achimala/samebot-zero/pull/101>)\ntested",
    );
    expect(JSON.stringify(review.components)).toContain("selffix:merge:101");
    expect(posts("**Diagram**")[0]?.attachments[0]).toMatchObject({
      filename: "diagram.png",
      content_type: "image/png",
    });
    expect(review.content).toContain("[Diagram]");
    const pull = server.github.pulls.get(101)!;
    expect(await get("pulls/101")).toMatchObject({
      number: 101,
      state: "open",
      merged: false,
      base: { ref: "main" },
      head: { ref: pull.branch, sha: pull.headSha },
    });
    // Discord receives the controls before the worker can save the returned message ID.
    await expect.poll(jobs, { timeout: 12000 }).toMatchObject([
      { pr: 101, status: "review", review_message: review.id },
    ]);
    // An in-flight PR created before message tracking still works after upgrade.
    await db.query("update samebot.jobs set review_message=null where pr=101");
    click("selffix:merge:101");
    await waitFor("no checks have run");
    server.github.setChecks(101, "pending");
    click("selffix:merge:101");
    await waitFor("ci: in_progress");
    expect(server.github.main).toBe(before);
    server.github.setChecks(101, "success");
    expect(await merge(101, "0".repeat(40))).toBe(409);
    click("selffix:merge:101");
    await waitFor("merged #101");
    const merged = server.github.main;
    expect(merged).toBe(pull.mergeSha);
    expect(review.components).toMatchObject([{ components: [{ disabled: true }, { disabled: true }] }]);
    expect((await jobs())[0]?.review_message).toBe(review.id);
    expect(await merge(101, pull.headSha)).toBe(405);
    expect(await get("compare/" + before + "..." + merged)).toEqual({ status: "ahead" });
    expect(await jobs()).toMatchObject([{ pr: 101, status: "merged", deployed_message: null }]);

    await restart(before);
    await until(() =>
      server.trace.events.some(
        (e) => e.kind === "github" && String(e.path).endsWith("/compare/" + merged + "..." + before),
      ),
    );
    expect(posts("back on")).toHaveLength(0);
    await restart(merged);
    await waitFor("back on `" + merged.slice(0, 7) + "` with #101.");
    const announcement = posts("back on")[0]!;
    expect(JSON.stringify(announcement.components)).toContain("selffix:revert:101");
    await until(async () => (await jobs())[0]?.deployed_message === announcement.id);
    await restart(merged);
    click("selffix:revert:101", "eve");
    await waitFor("only the owner can ship");
    expect(server.github.pulls.has(102)).toBe(false);
    click("selffix:revert:101");
    await waitFor("/pull/102");
    const revert = server.github.pulls.get(102)!;
    expect(revert).toMatchObject({
      title: "Revert sample fix (#101)",
      branch: "samebot/revert-" + merged.slice(0, 7),
      merged: false,
    });
    expect(await get("git/commits/" + revert.headSha)).toMatchObject({
      parents: [{ sha: merged }],
      tree: { sha: "tree-root" },
    });
    expect(server.github.main).toBe(merged);
    await expect.poll(() => announcement.components, { timeout: 12000 }).toMatchObject([
      { components: [{ disabled: true }] },
    ]);
    expect(await jobs()).toMatchObject([
      { pr: 101, status: "merged" },
      { pr: 102, status: "review" },
    ]);
    server.github.setChecks(102, "success");
    click("selffix:merge:102");
    await waitFor("merged #102");
    const reverted = server.github.main;
    expect(await get("compare/" + merged + "..." + reverted)).toEqual({ status: "ahead" });
    click("selffix:revert:101");
    await waitFor("main has moved on");
    expect(posts("main has moved on")[0]?.content).toContain("samebot open a PR to revert #101 (" + merged + ")");
    expect(await merge(9, server.github.pulls.get(9)!.headSha)).toBe(200);
    await restart(server.github.main);
    await waitFor("with #102.");
    expect(posts("back on")).toHaveLength(2);
    expect(server.unknownRoutes).toEqual([]);
  } finally {
    await stopBot(child);
    await db.end();
    await server.stop();
  }
}, 45000);
