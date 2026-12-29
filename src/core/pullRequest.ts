// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { resolveCommand, widenedPath } from "./agentPath";
import { git } from "./git";
import { scrubText } from "./runLog";
import type { GuardCheckId, RunRecord } from "./types";

export interface PrResult {
  /** The pull request, or GitHub's page for making one when `created` is false and `existing` is false. */
  url: string;
  how: "created" | "existing" | "browser";
  /** Why the GitHub CLI did not make it. */
  note?: string;
}

export interface PrDeps {
  gh?: () => Promise<string | undefined>;
  run?: (cmd: string, args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>;
}

const CHECKS: Record<GuardCheckId, string> = { limits: "Limits", secret: "Secret scan", package: "Package check", conflict: "Conflict check" };

/** `https://github.com/owner/repo` for a github.com remote, over https or ssh. */
export function githubRepo(remoteUrl: string): string | undefined {
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(remoteUrl.trim());
  return m ? `https://github.com/${m[1]}/${m[2]}` : undefined;
}

export async function githubRemote(root: string): Promise<string | undefined> {
  return githubRepo((await git(root, ["remote", "get-url", "origin"])).stdout);
}

/** Title and body from the run: what the agent said it did, and how each check ended. */
export function prText(rec: RunRecord): { title: string; body: string } {
  const summary = scrubText(rec.summary ?? "").trim();
  const first = (summary.split("\n").find((l) => l.trim()) ?? "").replace(/^[#>*\-\s]+/, "").replace(/[*_`]/g, "").trim();
  const line = first.length > 80 ? `${first.slice(0, 79).trimEnd()}…` : first;
  const checks = (rec.guardResults ?? []).filter((g) => g.check !== "limits" && g.state !== "off" && g.state !== "not-reached").map((g) => `- ${CHECKS[g.check]}: ${g.state === "pass" ? "passed" : g.state === "warn" ? "passed with a warning" : g.state}`);
  return {
    title: `${rec.loop}: ${line || "agent run"}`,
    body: [summary, checks.length ? `**Checks before pushing**\n\n${checks.join("\n")}` : "", `Made by ${rec.agent} in the Lamplighter loop \`${rec.loop}\`, run ${rec.id}.`].filter(Boolean).join("\n\n").slice(0, 60_000),
  };
}

export function runCommand(cmd: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) =>
    execFile(cmd, args, { cwd, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PATH: widenedPath(), GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } }, (err, stdout, stderr) =>
      resolve({ code: err ? 1 : 0, stdout: String(stdout), stderr: String(stderr) || (err ? err.message : "") }),
    ),
  );
}

export interface PrRequest {
  root: string;
  branch: string;
  base: string;
  title: string;
  body: string;
  /** Where to run git and gh: the branch's working copy, if it has one. */
  cwd?: string;
  /** The branch is only on GitHub, so there is nothing to push. */
  pushed?: boolean;
}

/**
 * Push a branch and open a pull request for it. Uses the GitHub CLI; when it is missing, signed out or refuses,
 * returns GitHub's own "open a pull request" page to finish in the browser.
 */
export async function pushAndOpen(p: PrRequest, deps: PrDeps = {}): Promise<PrResult> {
  const { root, branch, base } = p;
  const repo = await githubRemote(root);
  if (!repo) throw new Error("this repo's origin is not on github.com");
  const cwd = p.cwd && (await fs.stat(p.cwd).then(() => true, () => false)) ? p.cwd : root;
  if (!p.pushed) {
    const push = await git(cwd, ["push", "--set-upstream", "origin", branch]);
    if (push.code !== 0) throw new Error(`push failed: ${push.stderr.trim()}`);
  }

  const page = `${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}?expand=1`;
  const gh = await (deps.gh ?? (() => resolveCommand("gh")))();
  if (!gh) return { url: page, how: "browser", note: "The GitHub CLI (gh) is not installed." };
  const r = await (deps.run ?? runCommand)(gh, ["pr", "create", "--head", branch, "--base", base, "--title", p.title, "--body", p.body], cwd);
  const url = /https:\/\/\S+\/pull\/\d+/.exec(`${r.stdout}\n${r.stderr}`)?.[0];
  if (r.code === 0 && url) return { url, how: "created" };
  if (url && /already exists/i.test(r.stderr)) return { url, how: "existing" };
  return { url: page, how: "browser", note: `gh: ${scrubText(r.stderr.trim().split("\n")[0] || "could not create the pull request")}` };
}

/** Push the run's branch and open a pull request into the branch the run started from. */
export async function openPullRequest(rec: RunRecord, baseBranch: string, deps: PrDeps = {}): Promise<PrResult> {
  const { repoRoot: root, branch } = rec;
  if (!root || !branch) throw new Error("this run has no branch");
  if (branch === baseBranch) throw new Error(`the run worked on ${baseBranch} itself, so there is nothing to open a pull request from`);
  return pushAndOpen({ root, branch, base: baseBranch, cwd: rec.worktree, ...prText(rec) }, deps);
}
