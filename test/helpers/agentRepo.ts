import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mergeWork, WorkScanner, type Gh, type WorkItem } from "../../src/core/agentWork";
import type { RunRecord } from "../../src/core/types";
import { DecisionLog } from "../../src/core/workDecisions";

/** A repo with a GitHub-looking origin (pushes go to a local bare repo) and helpers to act as an agent in it. */
export function agentRepo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "work-")));
  const repo = join(dir, "shop");
  const bare = join(dir, "bare.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "T");
  g("config", "core.autocrlf", "false");
  const put = (files: Record<string, string>, at = repo) => {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(at, f)), { recursive: true });
      writeFileSync(join(at, f), text);
    }
  };
  put({ "src/cart.ts": "export const total = 1;\n", "test/cart.test.ts": Array.from({ length: 20 }, (_, i) => `it("t${i}");\n`).join("") });
  g("add", ".");
  g("commit", "-qm", "init");
  g("remote", "add", "origin", "https://github.com/acme/shop.git");
  g("remote", "set-url", "--push", "origin", bare);
  g("push", "-q", "origin", "main");
  /** Commit files on a new branch and go back to main. */
  const branch = (name: string, files: Record<string, string>, message = "Fix the cart total") => {
    g("switch", "-qc", name, "main");
    put(files);
    g("add", ".");
    g("commit", "-qm", message);
    const head = g("rev-parse", "HEAD");
    g("switch", "-q", "main");
    return head;
  };
  const log = new DecisionLog(join(dir, "decisions.jsonl"));
  const scanner = new WorkScanner();
  const list = async (gh?: Gh, runs: RunRecord[] = [], now = new Date()): Promise<WorkItem[]> => {
    const o = { roots: [repo], runs, decisions: await log.all(), now };
    const repos = await scanner.local(o);
    return mergeWork(repos, gh ? (await scanner.pullRequests(repos, o, gh)).items : [], o.decisions);
  };
  return { dir, repo, bare, g, put, branch, log, scanner, list };
}

export const ghPr = (o: object) => ({ number: 7, title: "Add coupons", url: "https://github.com/acme/shop/pull/7", isDraft: false, author: { login: "app/copilot-swe-agent" }, headRefName: "copilot/coupons", baseRefName: "main", headRefOid: "a".repeat(40), updatedAt: new Date().toISOString(), isCrossRepository: false, mergeable: "MERGEABLE", files: [], body: "Adds coupons.<!-- hidden -->", statusCheckRollup: [], ...o });

/** A stand-in for the GitHub CLI that answers from a list and remembers what it was asked. */
export function fakeGh(prs: object[], answers: Record<string, { code: number; stdout?: string; stderr?: string }> = {}, diff = "diff --git a/src/coupon.ts b/src/coupon.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/coupon.ts\n@@ -0,0 +1 @@\n+export const coupon = 1;\n") {
  const calls: string[][] = [];
  const find = (n: string) => prs.find((p) => (p as { number: number }).number === Number(n)) as { headRefOid: string };
  const gh: Gh = async (args) => {
    calls.push(args);
    const k = args.slice(0, 2).join(" ");
    const a = answers[k];
    if (a) return { stdout: "", stderr: "", ...a };
    const stdout = k === "api user" ? "octo\n" : k === "pr list" ? JSON.stringify(prs) : k === "pr diff" ? diff : k === "pr view" ? (args.includes("--jq") ? `${find(args[2]!).headRefOid}\n` : JSON.stringify(find(args[2]!))) : "";
    return { code: 0, stdout, stderr: "" };
  };
  return { gh, calls };
}
