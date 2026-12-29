// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { nextRuns } from "./cron";
import { expectedUse, forecast, roomFor, watchesLimits, type LimitReading } from "./limits";
import { parseLoopFile } from "./loopFile";
import type { AgentId, RunRecord } from "./types";

/**
 * One OS job per machine runs `lamp tick` every minute. The tick reads every registered repo's loops and
 * fires the ones that are due. This avoids translating cron into launchd, systemd and Task Scheduler
 * syntax, and gives every platform the same catch-up rule.
 */

export interface Registry {
  version: 1;
  repos: string[];
  /** Last time the tick looked at each loop, keyed `<repo>::<loop>`, ISO time. */
  lastChecked: Record<string, string>;
  /** Last time old working copies were cleaned up, ISO time. */
  lastCleanup?: string;
  /** Scheduled runs held until they fit in the plan's limits, keyed like `lastChecked`. */
  waiting?: Record<string, WaitingLoop>;
}

export interface WaitingLoop {
  repo: string;
  loopFile: string;
  name: string;
  /** The scheduled time the held run stands for, ISO time. */
  scheduledFor: string;
  /** Why it waits, as shown to the person. */
  reason: string;
  /** When the limit in the way resets, if known. */
  until?: string;
  /** When to look again. */
  checkAt: string;
}

export const MAX_CATCH_UP_MS = 7 * 24 * 3600 * 1000;

export async function loadRegistry(file: string): Promise<Registry> {
  try {
    const r = JSON.parse(await fs.readFile(file, "utf8")) as Partial<Registry>;
    return { version: 1, repos: Array.isArray(r.repos) ? r.repos : [], lastChecked: r.lastChecked ?? {}, ...(r.waiting && typeof r.waiting === "object" ? { waiting: r.waiting } : {}), ...(typeof r.lastCleanup === "string" ? { lastCleanup: r.lastCleanup } : {}) };
  } catch {
    return { version: 1, repos: [], lastChecked: {} };
  }
}

export async function saveRegistry(file: string, reg: Registry): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(reg, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, file);
}

export interface DueLoop {
  repo: string;
  loopFile: string;
  name: string;
  /** The scheduled time this fire stands for. */
  scheduledFor: Date;
  /** True when the machine was off or asleep at the scheduled time. */
  catchUp: boolean;
}

/**
 * Which loops are due between each loop's last check and `now`. Several missed fires collapse into one,
 * for the most recent missed time, and nothing older than 7 days is caught up (same rule as Claude Desktop).
 * A loop seen for the first time is not fired retroactively.
 */
export async function dueLoops(reg: Registry, now: Date): Promise<DueLoop[]> {
  const due: DueLoop[] = [];
  for (const repo of reg.repos) {
    const dir = path.join(repo, ".lamplighter");
    let files: string[] = [];
    try {
      files = (await fs.readdir(dir)).filter((f) => f.endsWith(".loop.md"));
    } catch {
      continue;
    }
    for (const f of files) {
      const loopFile = path.join(dir, f);
      const parsed = parseLoopFile(await fs.readFile(loopFile, "utf8"), f.replace(/\.loop\.md$/, ""));
      const loop = parsed.loop;
      const key = `${repo}::${loop?.name ?? f}`;
      const last = reg.lastChecked[key];
      reg.lastChecked[key] = now.toISOString();
      if (!loop || !loop.enabled || loop.schedule === "manual" || !last) continue;
      const from = new Date(Math.max(new Date(last).getTime(), now.getTime() - MAX_CATCH_UP_MS));
      const fires = nextRuns(loop.schedule, new Date(from.getTime() - 1000), 10_000).filter((d) => d > from && d <= now);
      const latest = fires.at(-1);
      if (latest) {
        due.push({ repo, loopFile, name: loop.name, scheduledFor: latest, catchUp: now.getTime() - latest.getTime() > 2 * 60 * 1000 });
      }
    }
  }
  return due;
}

/** Limits can free up early (the person stops working, or changes plan), so a held run is looked at this often. */
const RECHECK_MS = 15 * 60 * 1000;

export interface LimitGate {
  runs: RunRecord[];
  /** Readings for these agents, no older than a few minutes. Only called when a loop needs them. */
  readings: (agents: AgentId[]) => Promise<LimitReading[]>;
  env?: NodeJS.ProcessEnv;
}

export interface GatedLoop extends DueLoop {
  /** Agents to pass over, because the run does not fit in their limit but does in the next one's. */
  skip: AgentId[];
  reason?: string;
}

/**
 * Sort due and waiting loops into those that start now and those that wait for room in the plan's limits.
 * A held run is dropped when its loop is paused, archived, edited to manual or has run since, when a newer
 * scheduled time takes its place, and after 7 days.
 */
export async function gateByLimits(due: DueLoop[], waiting: Record<string, WaitingLoop>, now: Date, gate: LimitGate): Promise<{ start: GatedLoop[]; waiting: Record<string, WaitingLoop> }> {
  const start: GatedLoop[] = [];
  const still: Record<string, WaitingLoop> = {};
  const reserved: Record<string, number> = {};
  const key = (d: { repo: string; name: string }) => `${d.repo}::${d.name}`;
  const held = Object.entries(waiting)
    .filter(([k]) => !due.some((d) => key(d) === k))
    .map(([, w]): DueLoop & { was: WaitingLoop } => ({ repo: w.repo, loopFile: w.loopFile, name: w.name, scheduledFor: new Date(w.scheduledFor), catchUp: true, was: w }));
  // Those that have waited go first.
  for (const d of [...held.sort((a, b) => a.scheduledFor.getTime() - b.scheduledFor.getTime()), ...due] as (DueLoop & { was?: WaitingLoop })[]) {
    const text = await fs.readFile(d.loopFile, "utf8").catch(() => "");
    const loop = parseLoopFile(text, path.basename(d.loopFile, ".loop.md")).loop;
    if (d.was) {
      const ranSince = gate.runs.some((r) => r.loop === d.name && r.status !== "skipped" && (!r.repoRoot || r.repoRoot === d.repo) && new Date(r.startedAt) > d.scheduledFor);
      if (!loop || !loop.enabled || loop.schedule === "manual" || ranSince || now.getTime() - d.scheduledFor.getTime() > MAX_CATCH_UP_MS) continue;
      if (new Date(d.was.checkAt) > now) {
        still[key(d)] = d.was;
        continue;
      }
    }
    const { was: _was, ...plain } = d;
    if (!loop || !watchesLimits(loop, gate.env)) {
      start.push({ ...plain, skip: [] });
      continue;
    }
    const limits = forecast(await gate.readings([loop.agent, ...loop.fallback]), now.getTime());
    const v = roomFor(loop, limits, gate.runs, reserved);
    if (v.agent) {
      // Its use will not show in the readings for a while, so the next loop in this minute has to count it.
      for (const f of limits) if (f.agent === v.agent) reserved[`${f.agent} ${f.window}`] = (reserved[`${f.agent} ${f.window}`] ?? 0) + expectedUse(loop, v.agent, f.window, gate.runs);
      start.push({ ...plain, skip: v.skip, reason: v.reason });
    } else {
      const again = Math.min(now.getTime() + RECHECK_MS, v.until ? v.until + 60_000 : Infinity);
      still[key(d)] = { repo: d.repo, loopFile: d.loopFile, name: d.name, scheduledFor: d.scheduledFor.toISOString(), reason: v.reason ?? "", ...(v.until ? { until: new Date(v.until).toISOString() } : {}), checkAt: new Date(again).toISOString() };
    }
  }
  return { start, waiting: still };
}

// ---------- OS job definitions ----------

export const JOB_LABEL = "com.nujtech.lamplighter";

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** macOS: a user LaunchAgent that runs the tick every 60 seconds. */
export function launchdPlist(node: string, cli: string, logDir: string, env: Record<string, string> = {}): string {
  const envXml = Object.keys(env).length
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n${Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n")}\n  </dict>\n`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${JOB_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(cli)}</string>
    <string>tick</string>
  </array>
${envXml}  <key>StartInterval</key><integer>60</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${xml(path.join(logDir, "tick.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(logDir, "tick.log"))}</string>
</dict>
</plist>
`;
}

function systemdQuote(s: string): string {
  return /[\s"'\\]/.test(s) ? `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : s;
}

/** Linux: a systemd user service plus a timer that fires every minute; Persistent catches up after sleep. */
export function systemdUnits(node: string, cli: string, env: Record<string, string> = {}): { service: string; timer: string } {
  const envLines = Object.entries(env).map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}\n`).join("");
  return {
    service: `[Unit]
Description=Lamplighter tick (runs due AI agent loops)

[Service]
Type=oneshot
${envLines}ExecStart=${systemdQuote(node)} ${systemdQuote(cli)} tick
`,
    timer: `[Unit]
Description=Run Lamplighter every minute

[Timer]
OnCalendar=*-*-* *:*:00
Persistent=true
AccuracySec=10s

[Install]
WantedBy=timers.target
`,
  };
}

/** Windows: arguments for `schtasks /Create`, run every minute as the current user. */
export function schtasksArgs(node: string, cli: string): string[] {
  return ["/Create", "/F", "/SC", "MINUTE", "/MO", "1", "/TN", "Nujtech Lamplighter", "/TR", `"${node}" "${cli}" tick`];
}

/** Windows: a small .cmd wrapper, so the task can set environment variables before starting Node. */
export function windowsTickCmd(node: string, cli: string, env: Record<string, string> = {}): string {
  const sets = Object.entries(env).map(([k, v]) => `set "${k}=${v}"`).join("\r\n");
  return `@echo off\r\n${sets}${sets ? "\r\n" : ""}"${node}" "${cli}" tick\r\n`;
}

/** Marker the installer writes, so the editor can tell whether the scheduler is on without asking the OS. */
export const SCHEDULER_MARKER = "scheduler.json";
