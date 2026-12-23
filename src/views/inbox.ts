// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import type { RunRecord } from "../core/types";

/**
 * A run needs you when it has not been decided (pushed, marked reviewed or discarded) or archived, and it is
 * either held by a check, finished with changes to look at, or failed and not yet opened.
 */
export function needsReview(r: RunRecord, archived: ReadonlySet<string>, seen: ReadonlySet<string>): boolean {
  if (archived.has(r.id) || r.resolution) return false;
  if (r.status === "held") return true;
  // Stopped part-way: what matters is whether unfinished work was kept, not whether the page was opened.
  if (r.stopped) return !!r.worktree;
  if (r.status === "succeeded") return (r.filesChanged ?? 0) > 0;
  if (r.status === "failed") return !seen.has(r.id);
  return false;
}

export interface RunGroup {
  label: string;
  /** The "Needs review" group at the top. */
  review: boolean;
  runs: RunRecord[];
}

function dayLabel(d: Date, now: Date): string {
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(now) - start(d)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

/**
 * Recent runs as an inbox: "Needs review" first, then the rest by day, newest first. Archived runs are left
 * out unless `showArchived`. At most `limit` runs are listed in the day groups.
 */
export function groupRuns(runs: RunRecord[], archived: ReadonlySet<string>, seen: ReadonlySet<string>, showArchived: boolean, now: Date, limit = 50): RunGroup[] {
  const sorted = [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const review = sorted.filter((r) => needsReview(r, archived, seen));
  const rest = sorted.filter((r) => !review.includes(r) && (showArchived || !archived.has(r.id))).slice(0, limit);
  const groups: RunGroup[] = review.length ? [{ label: "Needs review", review: true, runs: review }] : [];
  for (const r of rest) {
    const label = dayLabel(new Date(r.startedAt), now);
    const g = groups.find((x) => !x.review && x.label === label);
    if (g) g.runs.push(r);
    else groups.push({ label, review: false, runs: [r] });
  }
  return groups;
}

/** One line for a notification about a finished run. */
export function runNotice(r: RunRecord): string {
  const why = r.reason ? `: ${r.reason}` : "";
  if (r.status === "held") return `${r.loop} is held for review${why}`;
  if (r.stopped) return `${r.loop} was stopped${why}`;
  if (r.status === "failed") return `${r.loop} failed${why}`;
  if (r.status === "succeeded" && (r.filesChanged ?? 0) > 0) return `${r.loop} finished with ${r.filesChanged} changed file${r.filesChanged === 1 ? "" : "s"} to review.`;
  if (r.status === "skipped") return `${r.loop} was skipped${why}`;
  return `${r.loop} finished${why}`;
}

/**
 * Runs that finished after `since` and have not been announced yet, oldest first. Runs started from this
 * window (`ownLoops`) are left out: Run now already reports them.
 */
export function newlyFinished(runs: RunRecord[], since: string, announced: ReadonlySet<string>, ownLoops: ReadonlySet<string>): RunRecord[] {
  return runs
    .filter((r) => r.status !== "running" && r.finishedAt && r.finishedAt > since && !announced.has(r.id) && !ownLoops.has(r.loop))
    .sort((a, b) => (a.finishedAt ?? "").localeCompare(b.finishedAt ?? ""));
}
