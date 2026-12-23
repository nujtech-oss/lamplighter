// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { git, listWorktrees, type Worktree } from "./git";
import { parseLoopFile } from "./loopFile";
import { ARCHIVE_DIR } from "./loopPaths";
import type { RunLog } from "./runLog";
import type { LoopDefinition, RunRecord } from "./types";

const DAY_MS = 86_400_000;

export interface CleanupItem {
  run: RunRecord;
  worktree: string;
  reason: "merged" | "old";
  /** Where the branch was when this was planned. A merged branch is deleted only if it is still there. */
  tip: string;
}

export interface CleanupPlan {
  /** Working copies Lamplighter made that are on disk, whether or not they can go. */
  copies: number;
  items: CleanupItem[];
}

/** The loop's settings: undefined when its file is gone, null when it can't be read (then nothing is touched). */
async function loopOf(root: string, name: string): Promise<LoopDefinition | undefined | null> {
  const dir = path.join(root, ".lamplighter");
  for (const file of [path.join(dir, `${name}.loop.md`), path.join(dir, ARCHIVE_DIR, `${name}.loop.md`)]) {
    const text = await fs.readFile(file, "utf8").catch(() => undefined);
    if (text !== undefined) return parseLoopFile(text, name).loop ?? null;
  }
  return undefined;
}

/**
 * Is everything on `branch` already in `target`? True for a merge or rebase, and for a squash merge, where the
 * commits differ: merging the branch again would then change nothing (git 2.38+; older git sees merges only).
 */
async function contained(root: string, branch: string, target: string): Promise<boolean> {
  const tree = await git(root, ["rev-parse", "--verify", "--quiet", `${target}^{tree}`]);
  if (tree.code !== 0) return false;
  if ((await git(root, ["merge-base", "--is-ancestor", branch, target])).code === 0) return true;
  const merged = await git(root, ["merge-tree", "--write-tree", "--no-messages", target, branch]);
  return merged.code === 0 && merged.stdout.trim() === tree.stdout.trim();
}

/**
 * Working copies that can go: the branch is merged into its base (`cleanupOnMerge`), or the run finished more
 * than `cleanupAfterDays` ago. Only copies that git lists, that sit on the run's own branch and that hold no
 * uncommitted work are ever considered, so held and stopped runs stay until a person decides.
 */
export async function planCleanup(runs: RunRecord[], now = new Date()): Promise<CleanupPlan> {
  const plan: CleanupPlan = { copies: 0, items: [] };
  const seen = new Set<string>();
  const repos = new Map<string, Worktree[]>();
  for (const r of runs) {
    const root = r.repoRoot;
    if (!root || !r.worktree || !r.branch || seen.has(r.worktree)) continue;
    seen.add(r.worktree);
    const real = await fs.realpath(r.worktree).catch(() => undefined);
    if (!real || real === (await fs.realpath(root).catch(() => root))) continue;
    if (!repos.has(root)) repos.set(root, await listWorktrees(root).catch(() => []));
    let ours = false;
    for (const w of repos.get(root)!) if (w.branch === r.branch && (await fs.realpath(w.path).catch(() => "")) === real) ours = true;
    if (!ours) continue;
    plan.copies++;
    if (r.status === "running") continue;

    const loop = await loopOf(root, r.loop);
    if (loop === null) continue;
    const status = await git(r.worktree, ["status", "--porcelain"]);
    if (status.code !== 0 || status.stdout.trim()) continue;
    const tip = (await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${r.branch}`])).stdout.trim();
    if (!tip) continue;

    if ((loop?.worktree.cleanupOnMerge ?? true) && r.startCommit && tip !== r.startCommit) {
      const base = r.baseBranch ?? loop?.baseBranch ?? "main";
      if ((await contained(root, tip, `refs/remotes/origin/${base}`)) || (await contained(root, tip, `refs/heads/${base}`))) {
        plan.items.push({ run: r, worktree: r.worktree, reason: "merged", tip });
        continue;
      }
    }
    const days = loop?.worktree.cleanupAfterDays ?? 14;
    if (days > 0 && now.getTime() - new Date(r.finishedAt ?? r.startedAt).getTime() > days * DAY_MS) {
      plan.items.push({ run: r, worktree: r.worktree, reason: "old", tip });
    }
  }
  return plan;
}

/**
 * Remove one working copy. Never forced, so git itself refuses when work turned up in it since it was planned.
 * A merged run's branch goes too; an old run keeps its branch, so its result can still be looked at and pushed.
 * Returns why it could not be removed, if so.
 */
export async function cleanUp(item: CleanupItem, log: RunLog): Promise<string | undefined> {
  const root = item.run.repoRoot!;
  const branch = item.run.branch!;
  const r = await git(root, ["worktree", "remove", item.worktree]);
  if (r.code !== 0) return r.stderr.trim() || "git could not remove it";
  if (item.reason === "merged") {
    const tip = (await git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).stdout.trim();
    if (tip === item.tip) await git(root, ["branch", "-D", branch]);
  }
  const latest = (await log.recent(CLEANUP_MONTHS)).find((x) => x.id === item.run.id) ?? item.run;
  await log.append({ ...latest, cleanedUp: item.reason, ...(item.reason === "merged" ? { resolution: latest.resolution ?? "merged" } : {}) });
  return undefined;
}

/** How far back clean-up looks for runs. Longer than the lists in the editor, for loops that keep copies for months. */
export const CLEANUP_MONTHS = 13;
