import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { conflictFollowUp, runLoop, type ExecFn } from "../src/core/runner";
import { RunLog } from "../src/core/runLog";

function setup(loopYaml: string) {
  const root = mkdtempSync(join(tmpdir(), "run-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".lamplighter"), { recursive: true });
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo }).toString().trim();
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "T");
  writeFileSync(join(repo, ".gitignore"), ".lamplighter/worktrees/\n");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(repo, ".lamplighter", "instructions.md"), "Use tabs.\n");
  writeFileSync(join(repo, ".lamplighter", "job.loop.md"), `---\nname: job\nschedule: manual\n${loopYaml}\n---\nDo the job.\n`);
  g("add", ".");
  g("commit", "-qm", "init");
  return { root, repo, g, log: new RunLog(join(root, "runs")), loopFile: join(repo, ".lamplighter", "job.loop.md") };
}

/** A fake agent: writes files into its working directory and prints claude -p style JSON. */
const agent = (files: Record<string, string>, result: object = { type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0.1 }, code = 0): ExecFn & { prompts: string[] } => {
  const prompts: string[] = [];
  const fn = (async (cmd, args, opts) => {
    if (cmd === "gh") return { code: 0, stdout: "https://github.com/acme/repo/pull/7\n", stderr: "", timedOut: false };
    prompts.push(args[1] ?? "");
    for (const [f, c] of Object.entries(files)) writeFileSync(join(opts.cwd, f), c);
    return { code, stdout: JSON.stringify(result), stderr: "", timedOut: false };
  }) as ExecFn & { prompts: string[] };
  fn.prompts = prompts;
  return fn;
};

describe("runLoop", () => {
  it("runs in a new worktree, follows the instructions file and commits locally", async () => {
    const s = setup("");
    const exec = agent({ "b.txt": "hello\n" });
    const rec = await runLoop({ repoRoot: s.repo, loopFile: s.loopFile, log: s.log, exec, packageExists: async () => true });
    expect(rec).toMatchObject({ status: "succeeded", reason: expect.stringMatching(/^committed to agent\/.+ on this computer; nothing was pushed$/), filesChanged: 1, costUsd: 0.1 });
    expect(rec.branch).toMatch(/^agent\/job\/\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/);
    expect(exec.prompts[0]).toMatch(/Use tabs\./);
    expect(s.g("log", "-1", "--format=%s", rec.branch!)).toMatch(/chore\(lamplighter\): job run/);
    expect(s.g("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(rec.instructionsHash).toHaveLength(64);
    expect(rec.guardResults).toEqual([
      { check: "limits", state: "pass" },
      { check: "secret", state: "pass" },
      { check: "package", state: "pass" },
      { check: "conflict", state: "pass" },
    ]);
  });

  it("leaves no branch or worktree behind when the agent changed nothing", async () => {
    const s = setup("");
    const rec = await runLoop({ repoRoot: s.repo, loopFile: s.loopFile, log: s.log, exec: agent({}) });
    expect(rec).toMatchObject({ status: "succeeded", filesChanged: 0, summary: "ok" });
    expect(rec.branch).toBeUndefined();
    expect(rec.worktree).toBeUndefined();
    expect(s.g("branch", "--list", "agent/*")).toBe("");
    expect(s.g("worktree", "list").split("\n")).toHaveLength(1);
  });

  it("works in place without touching the checked-out branch when worktrees are off", async () => {
    const s = setup("worktree: { enabled: false }");
    const rec = await runLoop({ repoRoot: s.repo, loopFile: s.loopFile, log: s.log, exec: agent({}) });
    expect(rec).toMatchObject({ status: "succeeded", filesChanged: 0, branch: "main" });
    expect(s.g("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });

  it("holds a run whose diff contains a secret and commits nothing", async () => {
    const s = setup("");
    const rec = await runLoop({ repoRoot: s.repo, loopFile: s.loopFile, log: s.log, exec: agent({ "k.ts": 'const k = "AKIAABCDEFGHIJKLMNOP";\n' }), packageExists: async () => true });
    expect(rec.status).toBe("held");
    expect(s.g("log", "-1", "--format=%s", rec.branch!)).toBe("init");
    // The secret blocks before the commit, so the conflict check never runs.
    expect(rec.guardResults?.map((r) => r.state)).toEqual(["pass", "block", "pass", "not-reached"]);
  });

  it("holds a run that would conflict, and builds a fix-up prompt", async () => {
    const s = setup("guards: { conflictCheckAgainst: [other] }");
    s.g("checkout", "-qb", "other");
    writeFileSync(join(s.repo, "a.txt"), "one\nOTHER\nthree\n");
    s.g("commit", "-qam", "other");
    s.g("checkout", "-q", "main");
    const rec = await runLoop({ repoRoot: s.repo, loopFile: s.loopFile, log: s.log, exec: agent({ "a.txt": "one\nAGENT\nthree\n" }), packageExists: async () => true });
    expect(rec.status).toBe("held");
    expect(rec.guardFindings?.some((f) => f.guard === "conflict" && f.file === "a.txt")).toBe(true);
    expect(conflictFollowUp(rec)).toMatch(/a\.txt/);
  });

  it("reports a usage-limit hit as a failure", async () => {
    const s = setup("");
    const rec = await runLoop({ repoRoot: s.repo, loopFile: s.loopFile, log: s.log, exec: agent({}, { type: "result", subtype: "success", is_error: true, api_error: "usage_limit_reached" }, 1) });
    expect(rec).toMatchObject({ status: "failed", reason: "usage limit reached" });
  });

  it("skips when the daily limit is used up, without creating a worktree", async () => {
    const s = setup("budget: { maxRunsPerDay: 1 }");
    await runLoop({ repoRoot: s.repo, loopFile: s.loopFile, log: s.log, exec: agent({}) });
    const second = await runLoop({ repoRoot: s.repo, loopFile: s.loopFile, log: s.log, exec: agent({}) });
    expect(second.status).toBe("skipped");
    expect(second.worktree).toBeUndefined();
    expect(second.guardResults?.[0]).toEqual({ check: "limits", state: "block" });
  });

  it("pushes and opens a PR only when the loop allows it", async () => {
    const s = setup("git: { push: true, openPr: true }");
    const bare = join(s.root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    s.g("remote", "add", "origin", bare);
    s.g("push", "-q", "origin", "main");
    const rec = await runLoop({ repoRoot: s.repo, loopFile: s.loopFile, log: s.log, exec: agent({ "c.txt": "x\n" }), packageExists: async () => true });
    expect(rec.status).toBe("succeeded");
    expect(rec.reason).toMatch(/PR opened: https:\/\/github.com\/acme\/repo\/pull\/7/);
    expect(execFileSync("git", ["branch", "--list", rec.branch!], { cwd: bare }).toString()).toMatch(/agent\/job/);
  });

  it("never commits when the branch is protected", async () => {
    const s = setup("worktree: { enabled: false }");
    const rec = await runLoop({ repoRoot: s.repo, loopFile: s.loopFile, log: s.log, exec: agent({ "d.txt": "x\n" }), packageExists: async () => true });
    expect(rec.reason).toMatch(/uncommitted: branch "main" is protected/);
    expect(existsSync(join(s.repo, "d.txt"))).toBe(true);
    expect(s.g("log", "-1", "--format=%s")).toBe("init");
  });
});
