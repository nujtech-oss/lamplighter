import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanUp, planCleanup } from "../src/core/cleanup";
import { runLoop, type ExecFn } from "../src/core/runner";
import { RunLog } from "../src/core/runLog";

async function setup(extra = "") {
  const root = mkdtempSync(join(tmpdir(), "clean-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".lamplighter"), { recursive: true });
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "T");
  const loopFile = join(repo, ".lamplighter", "job.loop.md");
  writeFileSync(join(repo, ".lamplighter", "instructions.md"), "x\n");
  writeFileSync(loopFile, `---\nname: job\nschedule: manual\n${extra}\n---\nDo it.\n`);
  g("add", ".");
  g("commit", "-qm", "init");
  const log = new RunLog(join(root, "runs"));
  const exec: ExecFn = async (_c, _a, o) => {
    writeFileSync(join(o.cwd, "n.txt"), "hi\n");
    return { code: 0, stdout: JSON.stringify({ type: "result", is_error: false, result: "ok" }), stderr: "", timedOut: false };
  };
  const rec = await runLoop({ repoRoot: repo, loopFile, log, exec, env: {}, packageExists: async () => true });
  expect(rec.status).toBe("succeeded");
  return { repo, g, log, rec, loopFile };
}
const days = (n: number) => new Date(Date.now() + n * 86_400_000);

describe("clean-up", () => {
  it("removes copy and branch once merged, and settles the run", async () => {
    const s = await setup();
    expect(await planCleanup([s.rec])).toEqual({ copies: 1, items: [] });
    s.g("merge", "-q", "--ff-only", s.rec.branch!);
    const plan = await planCleanup([s.rec]);
    expect(plan.items).toMatchObject([{ reason: "merged" }]);
    expect(await cleanUp(plan.items[0]!, s.log)).toBeUndefined();
    expect(existsSync(s.rec.worktree!)).toBe(false);
    expect(s.g("branch", "--list", s.rec.branch!)).toBe("");
    expect((await s.log.recent())[0]).toMatchObject({ id: s.rec.id, status: "succeeded", resolution: "merged", cleanedUp: "merged" });
    expect((await planCleanup(await s.log.recent())).copies).toBe(0);
  });

  it("sees a squash merge, even after main moved on", async () => {
    const s = await setup();
    s.g("merge", "-q", "--squash", s.rec.branch!);
    s.g("commit", "-qm", "squashed");
    writeFileSync(join(s.repo, "later.txt"), "x\n");
    s.g("add", ".");
    s.g("commit", "-qm", "later");
    expect((await planCleanup([s.rec])).items).toMatchObject([{ reason: "merged" }]);
  });

  it("does not take a merge that was undone for a merge", async () => {
    const s = await setup();
    s.g("merge", "-q", "--squash", s.rec.branch!);
    s.g("commit", "-qm", "squashed");
    s.g("revert", "--no-edit", "HEAD");
    expect((await planCleanup([s.rec])).items).toEqual([]);
  });

  it("removes an old copy but keeps its branch", async () => {
    const s = await setup();
    expect((await planCleanup([s.rec], days(13))).items).toEqual([]);
    const plan = await planCleanup([s.rec], days(15));
    expect(plan.items).toMatchObject([{ reason: "old" }]);
    await cleanUp(plan.items[0]!, s.log);
    expect(existsSync(s.rec.worktree!)).toBe(false);
    expect(s.g("branch", "--list", s.rec.branch!)).not.toBe("");
    expect((await s.log.recent())[0]!.resolution).toBeUndefined();
  });

  it("follows the loop's settings and leaves everything alone when the loop can't be read", async () => {
    const s = await setup("worktree: { cleanupAfterDays: 0, cleanupOnMerge: false }");
    s.g("merge", "-q", "--ff-only", s.rec.branch!);
    expect((await planCleanup([s.rec], days(400))).items).toEqual([]);
    writeFileSync(s.loopFile, "---\nname: job\nagent: nope\n---\nx\n");
    expect((await planCleanup([s.rec], days(400))).items).toEqual([]);
  });

  it("never touches uncommitted work, a copy on another branch, or a folder that is not a run's", async () => {
    const s = await setup();
    s.g("merge", "-q", "--ff-only", s.rec.branch!);
    const plan = await planCleanup([s.rec], days(99));
    writeFileSync(join(s.rec.worktree!, "wip.txt"), "unsaved\n");
    expect((await planCleanup([s.rec], days(99))).items).toEqual([]);
    // Work that turned up after planning: git refuses, and nothing is lost.
    expect(await cleanUp(plan.items[0]!, s.log)).toMatch(/modified or untracked/);
    expect(existsSync(join(s.rec.worktree!, "wip.txt"))).toBe(true);
    execFileSync("git", ["clean", "-fdq"], { cwd: s.rec.worktree! });
    execFileSync("git", ["switch", "-qc", "mine"], { cwd: s.rec.worktree! });
    expect(await planCleanup([s.rec], days(99))).toEqual({ copies: 0, items: [] });
    expect((await planCleanup([{ ...s.rec, worktree: s.repo, branch: "main" }], days(99))).copies).toBe(0);
  });
});
