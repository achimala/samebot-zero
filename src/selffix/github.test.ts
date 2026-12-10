import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { Fakecord } from "../fakecord/server";
import { FileFixStore } from "./fix-store";
import { GitHub, REPO, combineChecks, type PullRequest } from "./github";
import { whyNotShippable } from "./ship";

const logger = pino({ level: "silent" });

describe("combineChecks", () => {
  it("passes only when something ran and all of it is green", () => {
    expect(combineChecks([], []).state).toBe("none");
    expect(combineChecks([{ name: "ci", status: "completed", conclusion: "success" }], []).state).toBe("passed");
    expect(combineChecks([{ name: "ci", status: "completed", conclusion: "skipped" }], [{ context: "render", state: "success" }]).state).toBe("passed");
    expect(combineChecks([{ name: "ci", status: "in_progress", conclusion: null }], []).state).toBe("pending");
    expect(combineChecks([{ name: "ci", status: "completed", conclusion: "failure" }], []).state).toBe("failed");
    expect(combineChecks([], [{ context: "x", state: "pending" }]).state).toBe("pending");
  });

  it("counts only the newest status per context", () => {
    const result = combineChecks([], [
      { context: "render", state: "success" },
      { context: "render", state: "failure" },
    ]);
    expect(result).toEqual({ state: "passed", lines: ["render: success"] });
  });
});

describe("GitHub against fakecord's fake GitHub", () => {
  let fakecord: Fakecord | undefined;
  afterEach(async () => {
    await fakecord?.stop();
  });

  async function setup() {
    fakecord = new Fakecord({ github: { pulls: [{ number: 101, title: "Fix typing", branch: "samebot/fix", checks: "pending" }] } });
    await fakecord.start();
    return { github: new GitHub("token", logger, `${fakecord.url}/github`), fake: fakecord.github };
  }

  it("reads a PR and its checks", async () => {
    const { github, fake } = await setup();
    const pull = await github.getPull(101);
    expect(pull).toMatchObject({ number: 101, state: "open", merged: false, base: { ref: "main" }, head: { ref: "samebot/fix" } });
    expect((await github.checks(pull.head.sha)).state).toBe("pending");
    fake.setChecks(101, "success");
    expect(await github.checks(pull.head.sha)).toEqual({ state: "passed", lines: ["ci: success"] });
  });

  it("merges only at the checked head, then main contains the merge", async () => {
    const { github } = await setup();
    const pull = await github.getPull(101);
    await expect(github.merge(101, "0".repeat(40), pull.title)).rejects.toThrow(/409/);
    const before = await github.mainSha();
    const sha = await github.merge(101, pull.head.sha, pull.title);
    expect(await github.mainSha()).toBe(sha);
    expect(await github.contains(sha, before)).toBe(true);
    expect(await github.contains(before, sha)).toBe(false);
    await expect(github.merge(101, pull.head.sha, pull.title)).rejects.toThrow(/405/);
  });

  it("reverts the tip of main as a PR, and refuses once main has moved on", async () => {
    const { github } = await setup();
    const pull = await github.getPull(101);
    const sha = await github.merge(101, pull.head.sha, pull.title);
    const revert = await github.openRevert(sha, "Fix typing (#101)");
    expect(revert).toMatchObject({ title: "Revert Fix typing (#101)", head: { ref: `samebot/revert-${sha.slice(0, 7)}` }, base: { ref: "main" } });
    const revertSha = await github.merge(revert.number, revert.head.sha, revert.title);
    expect(await github.contains(revertSha, sha)).toBe(true);
    await expect(github.openRevert(sha, "again")).rejects.toThrow(/main has moved on/);
  });
});

describe("FileFixStore", () => {
  it("keeps records and lists the merged ones", async () => {
    const store = new FileFixStore(join(mkdtempSync(join(tmpdir(), "fixes-")), "nested", "fixes.json"));
    expect(await store.get(1)).toBeNull();
    const base = { threadId: "t", title: "x", url: "u", updatedAt: "now" };
    await store.put({ ...base, pr: 1, state: "proposed" });
    await store.put({ ...base, pr: 2, state: "merged", mergeSha: "abc" });
    expect((await store.get(1))?.state).toBe("proposed");
    expect((await store.merged()).map((record) => record.pr)).toEqual([2]);
  });
});

describe("whyNotShippable", () => {
  const pull = (head: string, repo: string | null = REPO, base = "main") =>
    ({ base: { ref: base }, head: { ref: head, sha: "x", repo: repo ? { full_name: repo } : null } }) as PullRequest;

  it("lets through only samebot/ branches of this repo into main", () => {
    expect(whyNotShippable(pull("samebot/fix-typing"))).toBeNull();
    expect(whyNotShippable(pull("feature/x"))).toMatch(/not a samebot\/ branch/);
    expect(whyNotShippable(pull("samebot/fix", "someone/fork"))).toMatch(/fork/);
    expect(whyNotShippable(pull("samebot/fix", null))).toMatch(/fork/);
    expect(whyNotShippable(pull("samebot/fix", REPO, "dev"))).toMatch(/targets dev/);
  });
});
