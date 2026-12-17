import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Trace } from "./trace";

export type FakeChecks = "success" | "failure" | "pending" | "none";

/** A PR in the scenario's fake GitHub. */
export interface FakePull {
  number: number;
  title: string;
  /** Head branch, e.g. samebot/fix-typing. */
  branch: string;
  checks?: FakeChecks;
  /** Files in the PR's branch: repo path → local file (relative to the scenario). */
  files?: Record<string, string>;
}

export interface FakeGitHubOptions {
  pulls?: FakePull[];
  /** Return the parent on the first PR read after a branch update. */
  lagPullHead?: boolean;
  /** Files on the recordings branch: repo path (pr-<n>/...) → local file (relative to the scenario). */
  recordings?: Record<string, string>;
}

interface PullState {
  number: number;
  title: string;
  body: string;
  branch: string;
  headSha: string;
  checks: FakeChecks;
  files: Record<string, string>;
  state: "open" | "closed";
  merged: boolean;
  mergeSha: string | null;
}

interface Commit {
  sha: string;
  parents: string[];
  tree: string;
  message: string;
}

const REPO = "achimala/samebot-zero";

/**
 * Just enough of GitHub's REST API for shipping self-fixes: PRs, checks,
 * squash merges, file contents, compare, and the git data calls a revert
 * uses. main is a chain of fake commits; merging a PR adds one.
 */
export class FakeGitHub {
  readonly pulls = new Map<number, PullState>();
  private readonly commits = new Map<string, Commit>();
  private readonly refs = new Map<string, string>();
  private counter = 0;
  private readonly staleHeads = new Map<number, string>();
  private readonly recordings: Record<string, string>;

  constructor(
    private readonly options: FakeGitHubOptions,
    private readonly trace: Trace,
  ) {
    this.recordings = options.recordings ?? {};
    const root = this.commit([], "tree-root", "initial");
    this.refs.set("main", root);
    for (const pull of options.pulls ?? []) {
      const headSha = this.sha(`head-${pull.number}`);
      this.pulls.set(pull.number, {
        number: pull.number,
        title: pull.title,
        body: "",
        branch: pull.branch,
        headSha,
        checks: pull.checks ?? "success",
        files: pull.files ?? {},
        state: "open",
        merged: false,
        mergeSha: null,
      });
      this.refs.set(pull.branch, headSha);
    }
  }

  get main() {
    return this.refs.get("main") ?? "";
  }

  setChecks(number: number, checks: FakeChecks) {
    const pull = this.pulls.get(number);
    if (pull) {
      pull.checks = checks;
      this.trace.record("github.checks", { pr: number, checks });
    }
  }

  /** Answers /github/<path>; null when the route isn't one this fakes. */
  handle(
    method: string,
    path: string,
    query: URLSearchParams,
    body: Buffer,
  ): { status: number; body: unknown; raw?: Buffer } | null {
    const prefix = `/repos/${REPO}`;
    if (!path.startsWith(prefix)) {
      return null;
    }
    const route = path.slice(prefix.length);
    const input = body.length ? (JSON.parse(body.toString("utf8")) as Record<string, unknown>) : {};
    let match: RegExpMatchArray | null;

    if (method === "GET" && route.startsWith("/tarball/"))
      return { status: 200, body: null, raw: Buffer.from("fixture") };
    if (method === "POST" && route === "/git/trees") return { status: 201, body: { sha: this.sha("tree") } };
    if (method === "POST" && route === "/issues")
      return { status: 201, body: { html_url: "https://github.com/achimala/samebot-zero/issues/42" } };
    if (method === "GET" && route === "/issues/42") return { status: 200, body: { title: "bug", body: "fix please" } };
    if (method === "GET" && (match = route.match(/^\/pulls\/(\d+)$/))) {
      const pull = this.pulls.get(Number(match[1]));
      if (!pull) return notFound();
      const headSha = this.staleHeads.get(pull.number) ?? pull.headSha;
      this.staleHeads.delete(pull.number);
      return { status: 200, body: this.publicPull({ ...pull, headSha }) };
    }
    if (method === "POST" && route === "/pulls") {
      const head = String(input.head);
      const sha = this.refs.get(head);
      if (!sha) {
        return { status: 422, body: { message: `no branch ${head}` } };
      }
      const number = Math.max(100, ...this.pulls.keys()) + 1;
      const pull: PullState = {
        number,
        title: String(input.title),
        body: String(input.body ?? ""),
        branch: head,
        headSha: sha,
        checks: "none",
        files: {},
        state: "open",
        merged: false,
        mergeSha: null,
      };
      this.pulls.set(number, pull);
      this.trace.record("github.pull", { action: "opened", pr: number, title: pull.title, branch: head });
      return { status: 201, body: this.publicPull(pull) };
    }
    if (method === "PUT" && (match = route.match(/^\/pulls\/(\d+)\/merge$/))) {
      const pull = this.pulls.get(Number(match[1]));
      if (!pull) {
        return notFound();
      }
      if (pull.merged || pull.state !== "open") {
        return { status: 405, body: { message: "Pull Request is not mergeable" } };
      }
      if (input.sha && input.sha !== pull.headSha) {
        return { status: 409, body: { message: "Head branch was modified. Review and try the merge again." } };
      }
      const tree = this.commits.get(pull.headSha)?.tree ?? `tree-${pull.number}`;
      const sha = this.commit([this.main], tree, String(input.commit_title ?? pull.title));
      this.refs.set("main", sha);
      pull.merged = true;
      pull.state = "closed";
      pull.mergeSha = sha;
      this.trace.record("github.pull", { action: "merged", pr: pull.number, sha, method: input.merge_method });
      return { status: 200, body: { sha, merged: true, message: "Pull Request successfully merged" } };
    }
    if (method === "GET" && (match = route.match(/^\/commits\/([^/]+)\/check-runs$/))) {
      const pull = this.pullForSha(match[1] ?? "");
      const checks = pull?.checks ?? "none";
      const runs =
        checks === "none"
          ? []
          : [
              {
                name: "ci",
                status: checks === "pending" ? "in_progress" : "completed",
                conclusion: checks === "pending" ? null : checks,
              },
            ];
      return { status: 200, body: { total_count: runs.length, check_runs: runs } };
    }
    if (method === "GET" && route.match(/^\/commits\/[^/]+\/status$/)) {
      return { status: 200, body: { state: "pending", statuses: [] } };
    }
    if (method === "GET" && (match = route.match(/^\/contents\/(.+)$/))) {
      const ref = query.get("ref") ?? "main";
      const path = decodeURIComponent(match[1] ?? "");
      const pull = this.pullForSha(ref) ?? [...this.pulls.values()].find((candidate) => candidate.branch === ref);
      const file = ref === "recordings" ? this.recordings[path] : pull?.files[path];
      if (!file) {
        return notFound();
      }
      return { status: 200, body: null, raw: readFileSync(file) };
    }
    if (method === "GET" && (match = route.match(/^\/compare\/([^.]+)\.\.\.(.+)$/))) {
      const [base, head] = [match[1] ?? "", match[2] ?? ""];
      const status = base === head ? "identical" : this.ancestors(head).has(base) ? "ahead" : "diverged";
      return { status: 200, body: { status } };
    }
    if (method === "GET" && (match = route.match(/^\/git\/ref\/heads\/(.+)$/))) {
      const sha = this.refs.get(match[1] ?? "");
      return sha
        ? { status: 200, body: { ref: `refs/heads/${match[1]}`, object: { sha, type: "commit" } } }
        : notFound();
    }
    if (method === "GET" && (match = route.match(/^\/git\/commits\/([^/]+)$/))) {
      const commit = this.commits.get(match[1] ?? "");
      return commit
        ? {
            status: 200,
            body: {
              sha: commit.sha,
              message: commit.message,
              tree: { sha: commit.tree },
              parents: commit.parents.map((sha) => ({ sha })),
            },
          }
        : notFound();
    }
    if (method === "POST" && route === "/git/commits") {
      const sha = this.commit((input.parents as string[]) ?? [], String(input.tree), String(input.message));
      return { status: 201, body: { sha } };
    }
    if (method === "PATCH" && (match = route.match(/^\/git\/refs\/heads\/(.+)$/))) {
      const branch = match[1]!;
      const pull = [...this.pulls.values()].find((p) => p.branch === branch);
      const sha = String(input.sha);
      if (!pull || input.force !== false || this.commits.get(sha)?.parents[0] !== pull.headSha) {
        return { status: 422, body: { message: "Not a fast-forward" } };
      }
      this.refs.set(branch, sha);
      if (this.options.lagPullHead) this.staleHeads.set(pull.number, pull.headSha);
      pull.headSha = sha;
      pull.checks = "none";
      this.trace.record("github.pull", { action: "updated", pr: pull.number, sha });
      return { status: 200, body: { object: { sha } } };
    }
    if (method === "PATCH" && (match = route.match(/^\/pulls\/(\d+)$/))) {
      const pull = this.pulls.get(Number(match[1]));
      if (!pull) return notFound();
      if (typeof input.title === "string") pull.title = input.title;
      if (typeof input.body === "string") pull.body = input.body;
      return { status: 200, body: this.publicPull(pull) };
    }
    if (method === "POST" && route === "/git/refs") {
      const name = String(input.ref).replace(/^refs\/heads\//, "");
      if (this.refs.has(name)) {
        return { status: 422, body: { message: "Reference already exists" } };
      }
      this.refs.set(name, String(input.sha));
      return { status: 201, body: { ref: input.ref, object: { sha: input.sha } } };
    }
    return null;
  }

  private publicPull(pull: PullState) {
    return {
      number: pull.number,
      title: pull.title,
      body: pull.body,
      html_url: `https://github.com/${REPO}/pull/${pull.number}`,
      state: pull.state,
      merged: pull.merged,
      merge_commit_sha: pull.mergeSha,
      head: { ref: pull.branch, sha: pull.headSha, repo: { full_name: REPO } },
      base: { ref: "main" },
    };
  }

  private pullForSha(sha: string) {
    return [...this.pulls.values()].find((pull) => pull.headSha === sha);
  }

  private ancestors(sha: string) {
    const seen = new Set<string>();
    const stack = [sha];
    while (stack.length) {
      const next = stack.pop() ?? "";
      for (const parent of this.commits.get(next)?.parents ?? []) {
        if (!seen.has(parent)) {
          seen.add(parent);
          stack.push(parent);
        }
      }
    }
    return seen;
  }

  private commit(parents: string[], tree: string, message: string) {
    const sha = this.sha(`${message}:${parents.join(",")}`);
    this.commits.set(sha, { sha, parents, tree, message });
    return sha;
  }

  private sha(seed: string) {
    this.counter += 1;
    return createHash("sha1").update(`${this.counter}:${seed}`).digest("hex");
  }
}

function notFound() {
  return { status: 404, body: { message: "Not Found" } };
}
