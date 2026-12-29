import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentOfBranch, agentOfLogin, checksOf } from "../src/core/agentWork";
import { approvePr, discard, markReviewed, openPr, sendBack, undo } from "../src/core/workActions";
import { dropOldBackups, standing } from "../src/core/workDecisions";
import { agentRepo, fakeGh, ghPr } from "./helpers/agentRepo";

describe("whose work it is", () => {
  it("goes by branch name, working-copy folder and GitHub account", () => {
    expect(agentOfBranch("codex/fix")).toBe("Codex");
    expect(agentOfBranch("worktree-x", "/r/.claude/worktrees/x")).toBe("Claude Code");
    expect(agentOfBranch("w", "C:\\r\\.claude\\worktrees\\x")).toBe("Claude Code");
    expect(agentOfBranch("feature/claude")).toBeUndefined();
    expect(agentOfLogin("app/copilot-swe-agent")).toBe("Copilot");
    expect(agentOfLogin("devin-ai-integration[bot]")).toBe("Devin");
    expect(agentOfLogin("dependabot[bot]")).toBeUndefined();
  });
  it("reads checks", () => {
    expect(checksOf([])).toBe("none");
    expect(checksOf([{ conclusion: "SUCCESS", status: "COMPLETED" }, { conclusion: "", status: "IN_PROGRESS" }])).toBe("pending");
    expect(checksOf([{ state: "PENDING" }, { conclusion: "FAILURE", status: "COMPLETED" }])).toBe("fail");
    expect(checksOf([{ conclusion: "SKIPPED", status: "COMPLETED" }, { state: "SUCCESS" }])).toBe("pass");
  });
});

describe("finding branches", () => {
  it("lists agents' branches, riskiest first, and nobody else's", async () => {
    const r = agentRepo();
    r.branch("claude/total", { "src/cart.ts": "export const total = 2;\n" });
    r.branch("codex/ci", { ".github/workflows/ci.yml": "on: push\n" }, "Add CI\n\nRuns on push.");
    r.branch("my-feature", { "src/mine.ts": "1\n" });
    const items = await r.list();
    expect(items.map((i) => [i.agent, i.branch, i.title, i.risk.level])).toEqual([
      ["Codex", "codex/ci", "Add CI", "medium"],
      ["Claude Code", "claude/total", "Fix the cart total", "low"],
    ]);
    expect(items[0]).toMatchObject({ repo: "shop", base: "main", local: true, summary: "Runs on push.", files: [{ path: ".github/workflows/ci.yml", kind: "A" }] });
  });

  it("leaves out merged work (squash merges too), old branches and Lamplighter's own runs", async () => {
    const r = agentRepo();
    r.branch("claude/merged", { "a.txt": "a\n" });
    r.branch("claude/squashed", { "b.txt": "b\n" });
    r.branch("agent/job/1", { "c.txt": "c\n" });
    r.g("merge", "-q", "--no-ff", "-m", "m", "claude/merged");
    r.g("merge", "-q", "--squash", "claude/squashed");
    r.g("commit", "-qm", "squash");
    const run = { id: "1", loop: "job", agent: "claude-code" as const, status: "succeeded" as const, startedAt: "", repoRoot: r.repo, branch: "agent/job/1" };
    expect((await r.list()).map((i) => i.branch)).toEqual(["agent/job/1"]);
    expect(await r.list(undefined, [run])).toEqual([]);
    expect(await r.list(undefined, [], new Date(Date.now() + 15 * 86_400_000))).toEqual([]);
  });

  it("finds a cloud agent's branch that is only on origin, and says when a branch conflicts", async () => {
    const r = agentRepo();
    const head = r.branch("claude/cloud", { "src/cart.ts": "export const total = 3;\n" });
    r.g("push", "-q", "origin", "claude/cloud");
    r.g("update-ref", "refs/remotes/origin/claude/cloud", head);
    r.g("branch", "-D", "claude/cloud");
    r.put({ "src/cart.ts": "export const total = 4;\n" });
    r.g("commit", "-qam", "main moves");
    const [i] = await r.list();
    expect(i).toMatchObject({ branch: "claude/cloud", local: false });
    // origin/main has not moved, so there is no conflict with it yet.
    expect(i!.risk.reasons).toEqual([]);
    r.g("push", "-q", "origin", "main");
    r.g("update-ref", "refs/remotes/origin/main", "main");
    expect((await r.list())[0]!.risk.reasons.map((x) => x.message)).toEqual(["Conflicts with main"]);
    await expect(discard(i!, { log: r.log })).rejects.toThrow(/only on GitHub/);
  });

  it("is not thrown off by the user's diff settings", async () => {
    const r = agentRepo();
    r.g("config", "diff.noprefix", "true");
    r.g("config", "diff.external", "false");
    r.g("config", "color.ui", "always");
    r.branch("claude/é", { "src/é.ts": "1\n" });
    expect((await r.list())[0]!.files).toMatchObject([{ path: "src/é.ts", kind: "A", additions: 1 }]);
  });
});

describe("pull requests", () => {
  it("lists agents' own and yours from an agent branch, not a teammate's", async () => {
    const r = agentRepo();
    const { gh, calls } = fakeGh([
      ghPr({}),
      ghPr({ number: 8, author: { login: "octo" }, headRefName: "claude/mine", mergeable: "CONFLICTING" }),
      ghPr({ number: 9, author: { login: "teammate" }, headRefName: "claude/theirs" }),
      ghPr({ number: 10, author: { login: "octo" }, headRefName: "by-hand" }),
    ]);
    const items = await r.list(gh);
    expect(items.map((i) => [i.pr!.number, i.agent])).toEqual([[8, "Claude Code"], [7, "Copilot"]]);
    expect(items[1]).toMatchObject({ summary: "Adds coupons.", files: [{ path: "src/coupon.ts", kind: "A" }], pr: { repo: "acme/shop" } });
    await r.list(gh);
    expect(calls.filter((c) => c[1] === "diff")).toHaveLength(2); // not asked again for the same commit
  });

  it("shows a branch and its pull request once, and carries the decision over", async () => {
    const r = agentRepo();
    const head = r.branch("claude/x", { "a.ts": "1\n" });
    const [i] = await r.list();
    await markReviewed(i!, { log: r.log });
    const { gh } = fakeGh([ghPr({ author: { login: "octo" }, headRefName: "claude/x", headRefOid: head })]);
    const items = await r.list(gh);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ local: true, pr: { number: 7 }, decision: { verdict: "reviewed" } });
  });

  it("goes on without GitHub when gh is signed out or a repo can't be read", async () => {
    const r = agentRepo();
    const o = { roots: [r.repo], runs: [], decisions: [] };
    const repos = await r.scanner.local(o);
    expect((await r.scanner.pullRequests(repos, o, fakeGh([], { "api user": { code: 1 } }).gh)).note).toMatch(/not signed in/);
    expect(await r.scanner.pullRequests(repos, o, fakeGh([], { "pr list": { code: 1, stderr: "HTTP 404" } }).gh)).toEqual({ items: [], note: "Pull requests could not be read for shop." });
  });
});

describe("deciding", () => {
  it("opens a pull request, and new commits bring the work back", async () => {
    const r = agentRepo();
    r.branch("claude/x", { "a.ts": "1\n" }, "Fix it\n\nBecause.");
    const [i] = await r.list();
    let args: string[] = [];
    const { pr } = await openPr(i!, { log: r.log }, { gh: async () => "gh", run: async (_c, a) => ((args = a), { code: 0, stdout: "https://github.com/acme/shop/pull/9\n", stderr: "" }) });
    expect(pr.how).toBe("created");
    expect(args.slice(2, 8)).toEqual(["--head", "claude/x", "--base", "main", "--title", "Fix it"]);
    expect(execFileSync("git", ["branch"], { cwd: r.bare }).toString()).toContain("claude/x");
    expect((await r.list())[0]!.decision?.verdict).toBe("pr-opened");
    r.g("switch", "-q", "claude/x");
    r.g("commit", "-q", "--allow-empty", "-m", "more");
    r.g("switch", "-q", "main");
    expect((await r.list())[0]!.decision).toBeUndefined();
    await expect(openPr(i!, { log: r.log })).rejects.toThrow(/new commits/);
  });

  it("never pushes work that holds a secret", async () => {
    const r = agentRepo();
    r.branch("claude/x", { "a.ts": `const k = "AKIA${"ABCDEFGHIJKLMNOP"}";\n` });
    const [i] = await r.list();
    expect(i).toMatchObject({ leaks: true, risk: { level: "high" } });
    expect(JSON.stringify(i)).not.toContain(`AKIA${"ABCDEFGHIJKLMNOP"}`);
    await expect(openPr(i!, { log: r.log })).rejects.toThrow(/secret/);
    expect(execFileSync("git", ["branch"], { cwd: r.bare }).toString()).not.toContain("claude/x");
  });

  it("discards a branch with its working copy, and brings both back", async () => {
    const r = agentRepo();
    const wt = join(r.repo, ".claude/worktrees/x");
    r.g("worktree", "add", "-q", "-b", "worktree-x", wt);
    r.put({ "a.ts": "1\n" }, wt);
    execFileSync("git", ["add", "."], { cwd: wt });
    execFileSync("git", ["commit", "-qm", "work"], { cwd: wt });
    const [i] = await r.list();
    expect(i!.agent).toBe("Claude Code");
    expect(i!.worktree!.replace(/\\/g, "/")).toMatch(/\.claude\/worktrees\/x$/);
    r.put({ "b.ts": "not committed\n" }, wt);
    await expect(discard(i!, { log: r.log })).rejects.toThrow(/not committed/);
    execFileSync("git", ["clean", "-fdq"], { cwd: wt });

    const d = await discard(i!, { log: r.log });
    expect(d.outcome).toBe("Removed the local branch");
    expect(existsSync(wt)).toBe(false);
    expect(await r.list()).toEqual([]);
    expect(await undo(d, { log: r.log })).toMatch(/branch is back; so is its working copy/);
    expect(existsSync(join(wt, "a.ts"))).toBe(true);
    expect((await r.list())[0]).toMatchObject({ head: i!.head, decision: undefined });
    expect(standing(await r.log.all())).toEqual([]);
    expect(r.g("for-each-ref", "refs/lamplighter")).toBe("");
  });

  it("does not discard the branch you are on, and keeps a discarded one for 30 days", async () => {
    const r = agentRepo();
    r.branch("claude/x", { "a.ts": "1\n" });
    const [i] = await r.list();
    r.g("switch", "-q", "claude/x");
    await expect(discard(i!, { log: r.log })).rejects.toThrow(/checked out/);
    r.g("switch", "-q", "main");
    await discard(i!, { log: r.log });
    expect(await dropOldBackups(r.log, new Date(Date.now() + 29 * 86_400_000))).toBe(0);
    expect(await dropOldBackups(r.log, new Date(Date.now() + 31 * 86_400_000))).toBe(1);
    expect(r.g("for-each-ref", "refs/lamplighter")).toBe("");
  });

  it("approves, sends back, closes and reopens on GitHub", async () => {
    const r = agentRepo();
    const { gh, calls } = fakeGh([ghPr({ isDraft: true })]);
    const [i] = await r.list(gh);
    const c = { log: r.log, gh };
    expect((await approvePr(i!, c)).outcome).toBe("Approved #7 on GitHub");
    expect((await sendBack(i!, " Add a test ", c)).decision.outcome).toBe("Requested changes on #7");
    const d = await discard(i!, c);
    expect(d.outcome).toBe("Closed #7");
    expect(await undo(d, c)).toMatch(/#7 is open again/);
    const acts = calls.filter((x) => x[0] === "pr" && !["list", "diff", "view"].includes(x[1]!));
    expect(acts.map((x) => x[1])).toEqual(["ready", "review", "review", "close", "reopen"]);
    expect(acts[2]).toEqual(["pr", "review", "7", "-R", "acme/shop", "--request-changes", "--body", "Add a test"]);
    expect(acts[3]).not.toContain("--delete-branch");
  });

  it("copes with your own pull request, and refuses one that moved", async () => {
    const r = agentRepo();
    const own = { code: 1, stderr: "failed to create review: GraphQL: Can not approve your own pull request (addPullRequestReview)" };
    const f = fakeGh([ghPr({})], { "pr review": own });
    const [i] = await r.list(f.gh);
    expect((await approvePr(i!, { log: r.log, gh: f.gh })).verdict).toBe("reviewed");
    expect((await sendBack(i!, "x", { log: r.log, gh: f.gh })).decision.outcome).toBe("Commented on #7");
    await expect(approvePr({ ...i!, head: "b".repeat(40) }, { log: r.log, gh: f.gh })).rejects.toThrow(/new commits/);
  });

  it("gives a branch's agent a prompt with the note", async () => {
    const r = agentRepo();
    r.branch("codex/x", { "package.json": "{}\n" });
    const [i] = await r.list();
    await expect(sendBack(i!, "  ", { log: r.log })).rejects.toThrow(/Say what/);
    const { prompt } = await sendBack(i!, "Use the date library we have", { log: r.log });
    expect(prompt).toContain('branch "codex/x"');
    expect(prompt).toContain("Use the date library we have");
    expect(prompt).toContain("- Changes dependencies: package.json");
  });
});
