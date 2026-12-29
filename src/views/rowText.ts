// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { nextRuns } from "../core/cron";
import type { RunRecord } from "../core/types";

const WEEK_MS = 7 * 24 * 3600 * 1000;

/** The last finished run of a loop and what it spent in the last 7 days (the window the spend cap uses). */
export function loopStats(name: string, runs: RunRecord[], now: Date): { last?: RunRecord; running: boolean; spentWeek: number } {
  const mine = runs.filter((r) => r.loop === name);
  const last = mine.filter((r) => r.status !== "running").sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  const spentWeek = mine.filter((r) => now.getTime() - new Date(r.startedAt).getTime() < WEEK_MS).reduce((s, r) => s + (r.costUsd ?? 0), 0);
  return { last, running: mine.some((r) => r.status === "running"), spentWeek };
}

/** "3m", "2h", "4d": how long ago, short enough for a sidebar row. */
export function ago(iso: string, now: Date): string {
  const s = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** "09:00" today, "Thu 09:00" this week, "Dec 24" further out. */
export function whenShort(d: Date, now: Date): string {
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return time;
  if (d.getTime() - now.getTime() < 6 * 24 * 3600 * 1000) return `${d.toLocaleDateString("en-US", { weekday: "short" })} ${time}`;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

const LAST_MARK: Record<RunRecord["status"], string> = { succeeded: "✓", failed: "✗", held: "⚑", skipped: "–", running: "…" };

export interface RowInput {
  enabled: boolean;
  /** Raw cron or "manual"; undefined when the loop file does not parse. */
  cron?: string;
  /** The first reason the loop can't run, if any. */
  cantRun?: string;
  /** The scheduler is off, so a scheduled loop will not fire on its own. */
  schedulerOff?: boolean;
  /** Held by the scheduler until this time (or until there is room, when the time is not known). */
  waiting?: { until?: string };
  repo?: string;
  name: string;
}

/**
 * One line under a loop's name: why it can't run, or next run · last result · spend this week.
 * Examples: "next 09:00 · ✓ 2h · $0.42/wk", "paused · ✗ 3d", "can't run: not a git repository".
 */
export function loopRowText(row: RowInput, runs: RunRecord[], now: Date): string {
  const parts: string[] = [];
  if (row.repo) parts.push(row.repo);
  if (row.cantRun) {
    const reason = row.cantRun.length > 48 ? `${row.cantRun.slice(0, 47)}…` : row.cantRun;
    return [...parts, `can't run: ${reason}`].join(" · ");
  }
  const s = loopStats(row.name, runs, now);
  if (s.running) parts.push("running");
  else if (!row.enabled) parts.push("paused");
  else if (!row.cron || row.cron === "manual") parts.push("manual");
  else if (row.schedulerOff) parts.push("scheduler off");
  else if (row.waiting) parts.push(row.waiting.until ? `waiting until ${whenShort(new Date(row.waiting.until), now)}` : "waiting for its limit");
  else {
    const next = nextRuns(row.cron, now, 1)[0];
    parts.push(next ? `next ${whenShort(next, now)}` : "no upcoming run");
  }
  if (s.last) parts.push(`${s.last.resolution === "pushed" ? "↑" : LAST_MARK[s.last.status]} ${ago(s.last.finishedAt ?? s.last.startedAt, now)}`);
  if (s.spentWeek > 0) parts.push(`$${s.spentWeek.toFixed(2)}/wk`);
  return parts.join(" · ");
}
