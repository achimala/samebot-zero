import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";

/** Recordings live on this branch, which is never merged, so main stays small. */
export const RECORDINGS_BRANCH = "recordings";

/** Logs can hold anything the bot printed, so they stay local. */
const SKIP = /(^|\/)bot[^/]*\.log$/;

export interface PublishResult {
  commit: string;
  /** Markdown to paste into the PR: each recording's clip and links. */
  markdown: string;
}

/**
 * Commits recording folders to the recordings branch under pr-<n>/<folder>/
 * and pushes it, without touching the working tree or the current branch.
 */
export function publishRecordings(pr: number, dirs: string[], cwd = process.cwd()): PublishResult {
  const git = (args: string[], options: { input?: Buffer | string; env?: NodeJS.ProcessEnv } = {}) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.input !== undefined && { input: options.input }),
    }).trim();

  const repo = githubRepo(git(["remote", "get-url", "origin"]));
  const files = dirs.flatMap((dir) => {
    if (!statSync(dir).isDirectory()) {
      throw new Error(`${dir} isn't a folder`);
    }
    return walk(dir)
      .filter((file) => !SKIP.test(file))
      .map((file) => ({ file, path: `pr-${pr}/${basename(dir)}/${relative(dir, file)}` }));
  });
  if (files.length === 0) {
    throw new Error("nothing to publish");
  }

  // Up to three tries, in case someone else pushes recordings at the same time.
  for (let attempt = 1; ; attempt++) {
    const parent = remoteHead(git);
    const index = join(git(["rev-parse", "--git-dir"]), `fakecord-publish-${process.pid}.index`);
    const env = { GIT_INDEX_FILE: index };
    try {
      if (parent) {
        git(["read-tree", parent], { env });
      } else {
        git(["read-tree", "--empty"], { env });
      }
      for (const { file, path } of files) {
        const blob = git(["hash-object", "-w", "--stdin"], { input: readFileSync(file) });
        git(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { env });
      }
      const tree = git(["write-tree"], { env });
      const commit = git([
        "commit-tree",
        tree,
        ...(parent ? ["-p", parent] : []),
        "-m",
        `Recordings for #${pr}: ${dirs.map((dir) => basename(dir)).join(", ")}`,
      ]);
      git(["push", "origin", `${commit}:refs/heads/${RECORDINGS_BRANCH}`]);
      return { commit, markdown: markdownFor(repo, commit, pr, dirs) };
    } catch (error) {
      if (attempt >= 3) {
        throw error;
      }
    } finally {
      rmSync(index, { force: true });
      try {
        git(["update-ref", "-d", "refs/fakecord-publish-tmp"]);
      } catch {
        // There was no recordings branch to fetch.
      }
    }
  }
}

function remoteHead(git: (args: string[]) => string): string | null {
  try {
    git(["fetch", "--quiet", "origin", `+refs/heads/${RECORDINGS_BRANCH}:refs/fakecord-publish-tmp`]);
    return git(["rev-parse", "refs/fakecord-publish-tmp"]);
  } catch {
    // The branch doesn't exist yet: the first publish creates it.
    return null;
  }
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

function githubRepo(remote: string): string {
  const match = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?\/?$/.exec(remote);
  if (!match?.[1]) {
    throw new Error(`origin isn't a GitHub repo: ${remote}`);
  }
  return match[1];
}

/**
 * Pinned to the commit so a PR's links never change. Side by side when there
 * are two folders (before and after).
 */
function markdownFor(repo: string, commit: string, pr: number, dirs: string[]): string {
  const url = (dir: string, file: string) =>
    `https://github.com/${repo}/blob/${commit}/pr-${pr}/${basename(dir)}/${file}`;
  const has = (dir: string, file: string) => existsSync(join(dir, file));
  const clip = (dir: string) =>
    has(dir, "replay.gif") ? `![${basename(dir)}](${url(dir, "replay.gif")}?raw=true)` : "(no clip)";
  const links = (dir: string) =>
    [
      has(dir, "replay.mp4") && `[mp4](${url(dir, "replay.mp4")}?raw=true)`,
      has(dir, "replay.html") && `[replay](${url(dir, "replay.html")}) (download and open)`,
      has(dir, "summary.txt") && `[numbers](${url(dir, "summary.txt")})`,
      has(dir, "scenario.json") && `[scenario](${url(dir, "scenario.json")})`,
    ]
      .filter(Boolean)
      .join(" · ");
  const headline = (dir: string) => {
    const summary = join(dir, "summary.txt");
    if (!existsSync(summary)) {
      return "";
    }
    const lines = readFileSync(summary, "utf8").split("\n");
    return lines.find((line) => /^max typing|^typing visible/.test(line)) ?? lines[0] ?? "";
  };

  if (dirs.length === 2) {
    const [a, b] = dirs as [string, string];
    return [
      `| ${basename(a)} | ${basename(b)} |`,
      "| --- | --- |",
      `| ${clip(a)} | ${clip(b)} |`,
      `| ${headline(a)} | ${headline(b)} |`,
      `| ${links(a)} | ${links(b)} |`,
    ].join("\n");
  }
  return dirs
    .map((dir) => [`**${basename(dir)}**${headline(dir) ? `: ${headline(dir)}` : ""}`, clip(dir), links(dir)].join("\n\n"))
    .join("\n\n");
}
