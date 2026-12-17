import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addWorktree, conflictCheck, listWorktrees, runDiff } from "../src/core/git";
import { scanDiffForSecrets } from "../src/core/guards";

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "repo-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "test@example.com");
  g("config", "user.name", "Test");
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n");
  g("add", ".");
  g("commit", "-qm", "init");
  return dir;
}

describe("git", () => {
  it("creates tracked worktrees and diffs a run, including new files", async () => {
    const root = repo();
    const wt = await addWorktree(root, ".lamplighter/worktrees", "agent/test/1", "main");
    expect((await listWorktrees(root)).map((w) => w.branch)).toContain("agent/test/1");
    const start = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt }).toString().trim();
    writeFileSync(join(wt, "new.ts"), 'const k = "AKIAABCDEFGHIJKLMNOP";\n');
    const diff = await runDiff(wt, start);
    expect(scanDiffForSecrets(diff)[0]?.file).toBe("new.ts");
  });

  it("keeps the in-repo worktrees folder out of git status, once", async () => {
    const root = repo();
    await addWorktree(root, ".lamplighter/worktrees", "agent/test/1", "main");
    await addWorktree(root, ".lamplighter/worktrees", "agent/test/2", "main");
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: root }).toString();
    expect(status).toBe("");
    const exclude = readFileSync(join(root, ".git", "info", "exclude"), "utf8");
    expect(exclude.split("\n").filter((l) => l === "/.lamplighter/worktrees/")).toHaveLength(1);
  });

  it("dry-run merges and names conflicted files without touching the worktree", async () => {
    const root = repo();
    const g = (...a: string[]) => execFileSync("git", a, { cwd: root });
    g("checkout", "-qb", "agent/x");
    writeFileSync(join(root, "a.txt"), "one\nTWO-agent\nthree\n");
    g("commit", "-qam", "agent change");
    g("checkout", "-q", "main");
    writeFileSync(join(root, "a.txt"), "one\nTWO-main\nthree\n");
    g("commit", "-qam", "main change");
    const f = await conflictCheck(root, "agent/x", "main");
    expect(f).toEqual([{ guard: "conflict", severity: "block", file: "a.txt", message: "conflicts with main" }]);

    g("checkout", "-qb", "agent/clean", "main");
    writeFileSync(join(root, "b.txt"), "new\n");
    g("add", ".");
    g("commit", "-qm", "clean");
    g("checkout", "-q", "main");
    expect(await conflictCheck(root, "agent/clean", "main")).toEqual([]);
  });
});
