import type { Logger } from "pino";

export const REPO = "achimala/samebot-zero";

export interface PullRequest {
  number: number;
  title: string;
  html_url: string;
  state: "open" | "closed";
  merged: boolean;
  merge_commit_sha: string | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string };
}

export type ChecksState = "passed" | "pending" | "failed" | "none";

export interface ChecksResult {
  state: ChecksState;
  /** One line per check, e.g. "ci: success". */
  lines: string[];
}

/**
 * The few GitHub REST calls shipping a self-fix needs. Plain gateway code
 * (never the LLM) calls these, with samebot's GITHUB_TOKEN.
 */
export class GitHub {
  constructor(
    private readonly token: string,
    private readonly logger: Logger,
    private readonly baseUrl = process.env.GITHUB_API_URL ?? "https://api.github.com",
    private readonly repo = REPO,
  ) {}

  getPull(number: number) {
    return this.request<PullRequest>("GET", `/repos/${this.repo}/pulls/${number}`);
  }

  /** Combines check runs (Actions etc.) and commit statuses for a commit. */
  async checks(sha: string): Promise<ChecksResult> {
    const [runs, status] = await Promise.all([
      this.request<{ check_runs: Array<{ name: string; status: string; conclusion: string | null }> }>(
        "GET",
        `/repos/${this.repo}/commits/${sha}/check-runs?per_page=100`,
      ),
      this.request<{ statuses: Array<{ context: string; state: string }> }>(
        "GET",
        `/repos/${this.repo}/commits/${sha}/status`,
      ),
    ]);
    return combineChecks(runs.check_runs, status.statuses);
  }

  /** Squash-merges a PR, but only if its head is still the commit that was checked. */
  async merge(number: number, sha: string, title: string): Promise<string> {
    const result = await this.request<{ sha: string; merged: boolean; message: string }>(
      "PUT",
      `/repos/${this.repo}/pulls/${number}/merge`,
      { merge_method: "squash", sha, commit_title: `${title} (#${number})` },
    );
    if (!result.merged) {
      throw new Error(result.message || "GitHub didn't merge it");
    }
    return result.sha;
  }

  /** A file's bytes at a ref. */
  async getFile(path: string, ref: string): Promise<Buffer> {
    const response = await this.fetch("GET", `/repos/${this.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`, undefined, "application/vnd.github.raw");
    return Buffer.from(await response.arrayBuffer());
  }

  /** Whether `sha` is in the history of `head` (head is it, or is ahead of it). */
  async contains(head: string, sha: string): Promise<boolean> {
    if (head === sha) {
      return true;
    }
    const compare = await this.request<{ status: string }>("GET", `/repos/${this.repo}/compare/${sha}...${head}`);
    return compare.status === "ahead" || compare.status === "identical";
  }

  async mainSha(): Promise<string> {
    const ref = await this.request<{ object: { sha: string } }>("GET", `/repos/${this.repo}/git/ref/heads/main`);
    return ref.object.sha;
  }

  /**
   * Reverts a commit that is still the tip of main: a commit with its parent's
   * tree, on a branch, as a PR. Returns the PR. If main has moved on, a plain
   * tree revert would also undo the later commits, so this refuses.
   */
  async openRevert(sha: string, label: string): Promise<PullRequest> {
    const main = await this.mainSha();
    if (main !== sha) {
      throw new Error(`main has moved on since ${sha.slice(0, 7)} (it's at ${main.slice(0, 7)}), so it can't be reverted automatically`);
    }
    const commit = await this.request<{ parents: Array<{ sha: string }> }>("GET", `/repos/${this.repo}/git/commits/${sha}`);
    const parent = commit.parents[0]?.sha;
    if (!parent) {
      throw new Error(`${sha.slice(0, 7)} has no parent`);
    }
    const parentCommit = await this.request<{ tree: { sha: string } }>("GET", `/repos/${this.repo}/git/commits/${parent}`);
    const revert = await this.request<{ sha: string }>("POST", `/repos/${this.repo}/git/commits`, {
      message: `Revert ${label}\n\nThis reverts commit ${sha}.`,
      tree: parentCommit.tree.sha,
      parents: [sha],
    });
    const branch = `samebot/revert-${sha.slice(0, 7)}`;
    await this.request("POST", `/repos/${this.repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: revert.sha });
    return this.request<PullRequest>("POST", `/repos/${this.repo}/pulls`, {
      title: `Revert ${label}`,
      head: branch,
      base: "main",
      body: `Reverts ${sha} (${label}), from the Revert button in Discord.`,
    });
  }

  private async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetch(method, path, body);
    return (await response.json()) as T;
  }

  private async fetch(method: string, path: string, body?: unknown, accept = "application/vnd.github+json") {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept,
        "x-github-api-version": "2022-11-28",
        "user-agent": "samebot",
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let message = text.slice(0, 300);
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? message;
      } catch {
        // not JSON
      }
      this.logger.warn({ method, path, status: response.status, message }, "GitHub request failed");
      throw new Error(`GitHub ${method} ${path.split("?")[0]}: ${response.status} ${message}`);
    }
    return response;
  }
}

/** Passed only when something ran and everything that ran finished green. */
export function combineChecks(
  runs: Array<{ name: string; status: string; conclusion: string | null }>,
  statuses: Array<{ context: string; state: string }>,
): ChecksResult {
  const lines: string[] = [];
  let pending = false;
  let failed = false;
  for (const run of runs) {
    if (run.status !== "completed") {
      pending = true;
      lines.push(`${run.name}: ${run.status}`);
      continue;
    }
    lines.push(`${run.name}: ${run.conclusion ?? "?"}`);
    if (!["success", "neutral", "skipped"].includes(run.conclusion ?? "")) {
      failed = true;
    }
  }
  // Statuses are newest first; only the latest per context counts.
  const seen = new Set<string>();
  for (const status of statuses) {
    if (seen.has(status.context)) {
      continue;
    }
    seen.add(status.context);
    lines.push(`${status.context}: ${status.state}`);
    if (status.state === "pending") {
      pending = true;
    } else if (status.state !== "success") {
      failed = true;
    }
  }
  const state: ChecksState = lines.length === 0 ? "none" : failed ? "failed" : pending ? "pending" : "passed";
  return { state, lines };
}
