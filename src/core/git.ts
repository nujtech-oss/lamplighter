// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { GuardFinding } from "./types";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run git without a shell, so branch names and paths are never interpreted. */
export function git(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const exit = (err as { code?: unknown } | null)?.code;
      const code = !err ? 0 : typeof exit === "number" ? exit : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function ok(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout.trim();
}

export async function repoRoot(cwd: string): Promise<string> {
  return ok(cwd, ["rev-parse", "--show-toplevel"]);
}

/** The branch a new loop should start from: main when there is one, else the branch you are on. */
export async function defaultBase(root: string): Promise<string> {
  if ((await git(root, ["rev-parse", "--verify", "--quiet", "refs/heads/main"])).code === 0) return "main";
  const current = (await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();
  return current || "main";
}

export interface Worktree {
  path: string;
  branch: string;
  head: string;
}

/** `git worktree list --porcelain`, so the sidebar can show every worktree with its branch. */
export async function listWorktrees(root: string): Promise<Worktree[]> {
  const out = await ok(root, ["worktree", "list", "--porcelain"]);
  const list: Worktree[] = [];
  let cur: Partial<Worktree> = {};
  for (const line of out.split("\n").concat("")) {
    if (line.startsWith("worktree ")) cur.path = line.slice(9);
    else if (line.startsWith("HEAD ")) cur.head = line.slice(5);
    else if (line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (line === "" && cur.path) {
      list.push({ path: cur.path, branch: cur.branch ?? "(detached)", head: cur.head ?? "" });
      cur = {};
    }
  }
  return list;
}

/** Create a fresh worktree on a new branch from the base branch. */
export async function addWorktree(root: string, baseDir: string, branch: string, base: string): Promise<string> {
  const dir = path.isAbsolute(baseDir) ? baseDir : path.join(root, baseDir);
  const wtPath = path.join(dir, branch.replace(/\//g, "__"));
  const rel = path.relative(root, dir);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) await excludeLocally(root, rel);
  await ok(root, ["worktree", "add", "-b", branch, wtPath, base]);
  return wtPath;
}

/**
 * Keep a folder inside the repo out of `git status` (and the editor's Source Control view) by listing it in
 * the repo's own `.git/info/exclude`, which is never committed. Used for the run worktrees folder.
 */
export async function excludeLocally(root: string, relDir: string): Promise<void> {
  const file = (await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])).stdout.trim();
  if (!file) return;
  const line = `/${relDir.split(path.sep).join("/").replace(/\/+$/, "")}/`;
  const current = await fs.readFile(file, "utf8").catch(() => "");
  if (current.split(/\r?\n/).includes(line)) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, `${current && !current.endsWith("\n") ? "\n" : ""}# Lamplighter run worktrees\n${line}\n`);
}

export async function removeWorktree(root: string, wtPath: string): Promise<void> {
  await ok(root, ["worktree", "remove", "--force", wtPath]);
}

/**
 * Bring another branch's changes into this worktree without committing: files that clash keep their conflict
 * markers. False when git could not do it (nothing is left half-merged then).
 */
export async function applyBranch(wtPath: string, branch: string): Promise<boolean> {
  const r = await git(wtPath, ["merge", "--squash", "--no-commit", branch]);
  if (r.code !== 0 && r.code !== 1) return false;
  // Clears the index only, including its "unmerged" entries; the files stay as merged.
  await git(wtPath, ["reset", "--quiet"]);
  return (await git(wtPath, ["status", "--porcelain"])).stdout.trim() !== "";
}

/** Diff of everything the run changed relative to where it started, including untracked files. */
export async function runDiff(wtPath: string, startCommit: string): Promise<string> {
  await ok(wtPath, ["add", "--intent-to-add", "--all"]);
  return ok(wtPath, ["diff", startCommit, "--unified=0", "--no-color"]);
}

/**
 * Before a run: has the base branch moved on the remote since our local copy?
 * A stale base is the most common cause of a conflicting agent PR.
 */
export async function baseMoved(root: string, base: string, remote = "origin"): Promise<GuardFinding | undefined> {
  const fetch = await git(root, ["fetch", "--quiet", remote, base]);
  if (fetch.code !== 0) return { guard: "conflict", severity: "warn", message: `could not fetch ${remote}/${base}: ${fetch.stderr.trim()}` };
  const local = await git(root, ["rev-parse", base]);
  const upstream = await git(root, ["rev-parse", `${remote}/${base}`]);
  if (local.code !== 0 || upstream.code !== 0 || local.stdout.trim() === upstream.stdout.trim()) return undefined;
  const localIsOlder = (await git(root, ["merge-base", "--is-ancestor", base, `${remote}/${base}`])).code === 0;
  const localIsNewer = (await git(root, ["merge-base", "--is-ancestor", `${remote}/${base}`, base])).code === 0;
  if (localIsOlder) return { guard: "conflict", severity: "warn", message: `local ${base} is behind ${remote}/${base}; the run starts from ${remote}/${base}` };
  if (localIsNewer) {
    return { guard: "conflict", severity: "warn", message: `local ${base} has commits not pushed to ${remote}; the run starts from ${remote}/${base} without them. Push ${base} first if the agent needs them` };
  }
  return { guard: "conflict", severity: "warn", message: `local ${base} and ${remote}/${base} have diverged; the run starts from ${remote}/${base}` };
}

/** Files changed between two commits, as "M path" / "A path" / "D path" lines. */
export async function changedFiles(cwd: string, from: string, to: string): Promise<{ status: string; file: string }[]> {
  const r = await git(cwd, ["diff", "--name-status", "--no-renames", from, to]);
  if (r.code !== 0) return [];
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [status = "M", ...rest] = l.split("\t");
      return { status: status.slice(0, 1), file: rest.join("\t") };
    });
}

/** `git --version` as [major, minor], or undefined when git is missing. */
export async function gitVersion(): Promise<[number, number] | undefined> {
  const r = await git(process.cwd(), ["--version"]);
  const m = /(\d+)\.(\d+)/.exec(r.stdout);
  return r.code === 0 && m ? [Number(m[1]), Number(m[2])] : undefined;
}

/**
 * Dry-run merge of `branch` into `target` without touching any worktree (git 2.38+ merge-tree).
 * Exit code 1 means conflicts; the conflicted paths are listed after the tree id.
 */
export async function conflictCheck(root: string, branch: string, target: string): Promise<GuardFinding[]> {
  const r = await git(root, ["merge-tree", "--write-tree", "--name-only", "--no-messages", target, branch]);
  if (r.code === 0) return [];
  if (r.code !== 1) {
    return [{ guard: "conflict", severity: "warn", message: `could not dry-run merge into ${target}: ${r.stderr.trim()}` }];
  }
  const files = r.stdout.split("\n").slice(1).map((s) => s.trim()).filter(Boolean);
  return files.map((file) => ({ guard: "conflict" as const, severity: "block" as const, file, message: `conflicts with ${target}` }));
}
