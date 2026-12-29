// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { git } from "./git";

export type Verdict = "reviewed" | "pr-opened" | "approved" | "sent-back" | "discarded" | "undone";

/** What a person decided about one piece of an agent's work. */
export interface Decision {
  itemId: string;
  verdict: Verdict;
  at: string;
  /** What was done, in plain words. */
  outcome: string;
  title: string;
  repo: string;
  root: string;
  branch: string;
  /** The commit that was decided on. */
  head: string;
  note?: string;
  /** For a discard: where the commits are kept, and which one it is. */
  backup?: { ref: string; commit: string; worktree?: string };
  pr?: { repo: string; number: number; url: string };
}

/** How long a discarded branch can be brought back. */
export const KEEP_DISCARDED_DAYS = 30;

/** `decisions.jsonl` in the state folder. Lines are only added; the last one per item counts. */
export class DecisionLog {
  constructor(private readonly file: string) {}

  async all(): Promise<Decision[]> {
    const text = await fs.readFile(this.file, "utf8").catch(() => "");
    const out: Decision[] = [];
    for (const line of text.split("\n")) {
      try {
        const d = JSON.parse(line) as Decision;
        if (typeof d?.itemId === "string" && typeof d.verdict === "string") out.push(d);
      } catch {
        /* an empty or cut-off line */
      }
    }
    return out;
  }

  async add(d: Decision): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await fs.appendFile(this.file, `${JSON.stringify(d)}\n`, { mode: 0o600 });
  }
}

/** The last decision per item, newest first, without the ones taken back. */
export function standing(all: Decision[]): Decision[] {
  const last = new Map<string, Decision>();
  for (const d of all) last.set(d.itemId, d);
  return [...last.values()].filter((d) => d.verdict !== "undone").sort((a, b) => b.at.localeCompare(a.at));
}

/**
 * The decision that holds for an item. It holds for the commit it was made on, so new commits bring the item
 * back. A branch's decision carries over to the pull request opened from it.
 */
export function effective(all: Decision[], item: { id: string; branchId: string; head: string }): Decision | undefined {
  const last = standing(all);
  return last.find((d) => (d.itemId === item.id || d.itemId === item.branchId) && d.head === item.head);
}

/** Let go of discarded branches after 30 days, so git can free the space. */
export async function dropOldBackups(log: DecisionLog, now = new Date()): Promise<number> {
  let n = 0;
  for (const d of standing(await log.all())) {
    const days = (now.getTime() - Date.parse(d.at)) / 86_400_000;
    // Past a year it is long gone; do not ask git about it on every clean-up.
    if (d.verdict !== "discarded" || !d.backup || days < KEEP_DISCARDED_DAYS || days > 365) continue;
    const { ref, commit } = d.backup;
    // Only the ref this decision made, and only while it still points at the same commit.
    if (ref.startsWith("refs/lamplighter/discarded/") && (await git(d.root, ["rev-parse", "--verify", "--quiet", ref])).stdout.trim() === commit && (await git(d.root, ["update-ref", "-d", ref, commit])).code === 0) n++;
  }
  return n;
}
