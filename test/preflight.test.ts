import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCommand } from "../src/core/agentPath";
import { preflight } from "../src/core/preflight";

const LOOP = (extra = "") => `---\nname: t\nschedule: "0 9 * * 1-5"\n${extra}\n---\nDo it.\n`;
const found = async (c: string) => `/usr/bin/${c}`;
const missing = async () => undefined;

function repo(branch = "main"): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ll-pf-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  g("init", "-q", "-b", branch);
  g("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(path.join(dir, ".lamplighter"));
  return dir;
}

describe("preflight", () => {
  it("warns when a token limit is too small for Claude Code to get going", async () => {
    const f = path.join(repo(), ".lamplighter", "t.loop.md");
    const caps = async (y: string) => (writeFileSync(f, LOOP(y)), (await preflight(f, { resolve: found })).issues.filter((i) => /tokens/.test(i.message)));
    expect(await caps("budget: { maxTokensPerRun: 20000 }")).toHaveLength(1);
    expect(await caps("budget: { maxTokensPerRun: 200000 }")).toHaveLength(0);
    expect(await caps("agent: codex\nbudget: { maxTokensPerRun: 20000 }")).toHaveLength(0);
  });

  it("explains a loop that is not inside a git repo", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ll-norepo-"));
    mkdirSync(path.join(dir, ".lamplighter"));
    const f = path.join(dir, ".lamplighter", "t.loop.md");
    writeFileSync(f, LOOP());
    const r = await preflight(f, { resolve: found });
    expect(r.issues[0]).toMatchObject({ level: "error", message: expect.stringMatching(/not a git repository/), action: "moveToRepo" });
  });

  it("flags a loop still holding the template text", async () => {
    const dir = repo();
    const f = path.join(dir, ".lamplighter", "t.loop.md");
    writeFileSync(f, `---\nname: t\ndescription: What this loop does, in one line\nschedule: manual\n---\nDescribe the task here. For example: review yesterday's commits.\n`);
    const r = await preflight(f, { resolve: found });
    expect(r.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: "error", message: expect.stringMatching(/task is still the template/) }),
        expect.objectContaining({ level: "warn", message: expect.stringMatching(/description is still the template/) }),
      ]),
    );
  });

  it("refuses an archived loop before anything else", async () => {
    const dir = repo();
    mkdirSync(path.join(dir, ".lamplighter", "archive"));
    const f = path.join(dir, ".lamplighter", "archive", "t.loop.md");
    writeFileSync(f, LOOP());
    const r = await preflight(f, { resolve: found });
    expect(r.issues).toEqual([expect.objectContaining({ level: "error", message: expect.stringMatching(/archived/) })]);
  });

  it("names a missing agent CLI with how to install it", async () => {
    const dir = repo();
    const f = path.join(dir, ".lamplighter", "t.loop.md");
    writeFileSync(f, LOOP());
    const r = await preflight(f, { resolve: missing });
    expect(r.issues.find((i) => i.level === "error")?.fix).toMatch(/npm install -g @anthropic-ai\/claude-code/);
  });

  it("offers the current branch when the base branch does not exist", async () => {
    const dir = repo("master");
    const f = path.join(dir, ".lamplighter", "t.loop.md");
    writeFileSync(f, LOOP());
    const r = await preflight(f, { resolve: found, schedulerOn: false });
    expect(r.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "useBranch", actionArg: "master" }),
        expect.objectContaining({ action: "turnOnScheduler" }),
        expect.objectContaining({ action: "createInstructions" }),
      ]),
    );
  });
});

describe("resolveCommand", () => {
  it("finds Claude's local install even when PATH does not include it", async () => {
    const files = new Set(["/home/u/.claude/local/claude"]);
    const p = await resolveCommand("claude", { env: { PATH: "/usr/bin" }, home: "/home/u", platform: "linux", isFile: async (f) => files.has(f), listDir: async () => [] });
    expect(p).toBe("/home/u/.claude/local/claude");
  });
  it("honours an explicit override", async () => {
    const p = await resolveCommand("cursor-agent", { env: { LAMPLIGHTER_CURSOR_AGENT_PATH: "/x/ca" }, home: "/h", platform: "linux", isFile: async (f) => f === "/x/ca", listDir: async () => [] });
    expect(p).toBe("/x/ca");
  });
});
