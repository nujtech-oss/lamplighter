import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { githubRepo, openPullRequest, prText } from "../src/core/pullRequest";
import type { RunRecord } from "../src/core/types";

/** A repo whose origin reads as GitHub, while pushes go to a local bare repo. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "pr-"));
  const repo = join(root, "repo");
  const bare = join(root, "bare.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo }).toString().trim();
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "T");
  g("remote", "add", "origin", "https://github.com/acme/shop.git");
  g("remote", "set-url", "--push", "origin", bare);
  writeFileSync(join(repo, "a"), "a");
  g("add", ".");
  g("commit", "-qm", "a");
  g("branch", "agent/fix/1");
  const rec: RunRecord = { id: "ab12cd34", loop: "fix", agent: "claude-code", startedAt: "2026-12-23T00:00:00Z", status: "succeeded", repoRoot: repo, branch: "agent/fix/1", summary: "## Fixed the **cart** total\n\nDetails.", guardResults: [{ check: "limits", state: "pass" }, { check: "secret", state: "pass" }, { check: "package", state: "off" }] };
  return { rec, bare };
}

describe("open pull request", () => {
  it("pushes, then opens it with gh into the run's base branch", async () => {
    const { rec, bare } = setup();
    let args: string[] = [];
    const r = await openPullRequest(rec, "develop", { gh: async () => "/bin/gh", run: async (_c, a) => ((args = a), { code: 0, stdout: "https://github.com/acme/shop/pull/7\n", stderr: "" }) });
    expect(r).toEqual({ url: "https://github.com/acme/shop/pull/7", how: "created" });
    expect(args.slice(0, 8)).toEqual(["pr", "create", "--head", "agent/fix/1", "--base", "develop", "--title", "fix: Fixed the cart total"]);
    expect(execFileSync("git", ["branch"], { cwd: bare }).toString()).toContain("agent/fix/1");
  });

  it("finds the one that is already there", async () => {
    const { rec } = setup();
    const r = await openPullRequest(rec, "main", { gh: async () => "gh", run: async () => ({ code: 1, stdout: "", stderr: 'a pull request for branch "agent/fix/1" already exists:\nhttps://github.com/acme/shop/pull/3' }) });
    expect(r).toEqual({ url: "https://github.com/acme/shop/pull/3", how: "existing" });
  });

  it("falls back to GitHub's page without gh, or when gh fails", async () => {
    const { rec } = setup();
    const page = "https://github.com/acme/shop/compare/main...agent%2Ffix%2F1?expand=1";
    expect(await openPullRequest(rec, "main", { gh: async () => undefined })).toMatchObject({ url: page, how: "browser" });
    expect(await openPullRequest(rec, "main", { gh: async () => "gh", run: async () => ({ code: 1, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" }) })).toMatchObject({ url: page, how: "browser", note: expect.stringMatching(/gh auth login/) });
  });

  it("says when the push fails, and never makes one from the base branch itself", async () => {
    const { rec } = setup();
    await expect(openPullRequest({ ...rec, branch: "gone" }, "main", { gh: async () => undefined })).rejects.toThrow(/push failed/);
    await expect(openPullRequest({ ...rec, branch: "main" }, "main")).rejects.toThrow(/itself/);
  });

  it("reads GitHub remotes only, and leaves credentials out", () => {
    for (const u of ["https://github.com/a/b.git", "git@github.com:a/b.git", "ssh://git@github.com/a/b", "https://user:pw@github.com/a/b\n"]) expect(githubRepo(u)).toBe("https://github.com/a/b");
    for (const u of ["https://gitlab.com/a/b", "https://evil.example/github.com/a/b", "/tmp/github.com/a/b", ""]) expect(githubRepo(u)).toBeUndefined();
  });

  it("scrubs secrets and lists the checks that ran", () => {
    const { rec } = setup();
    const t = prText({ ...rec, summary: "Used AKIA" + "ABCDEFGHIJKLMNOP" });
    expect(t.title + t.body).not.toContain("ABCDEFGHIJKLMNOP");
    expect(t.body).toContain("- Secret scan: passed");
    expect(t.body).not.toContain("Package check");
  });
});
