// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { describeCron } from "./cron";
import { parseLoopFile, splitFrontmatter } from "./loopFile";
import { ARCHIVE_DIR } from "./loopPaths";
import type { InventoryEntry, SourceKind } from "./types";

export interface InventoryOptions {
  /** Workspace folders to scan. */
  workspaces: string[];
  /**
   * More folders whose `.lamplighter` loops to list: the git repos inside a workspace folder that is not one
   * itself (e.g. ~/repos holding many projects), where New loop puts them.
   */
  loopRoots?: string[];
  /** User home, injectable for tests. */
  home: string;
  /** CLAUDE_CONFIG_DIR, when set. */
  claudeConfigDir?: string;
  scanClaudeDesktop: boolean;
  scanClaudeCode: boolean;
  scanVSCodeAutomations: boolean;
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

/** Lamplighter's own loops: `.lamplighter/*.loop.md`, then the archived ones in `.lamplighter/archive/`. */
async function lamplighterLoops(ws: string): Promise<InventoryEntry[]> {
  const repo = path.basename(ws);
  return [...(await loopsIn(path.join(ws, ".lamplighter"), false, repo)), ...(await loopsIn(path.join(ws, ".lamplighter", ARCHIVE_DIR), true, repo))];
}

async function loopsIn(dir: string, archived: boolean, repo: string): Promise<InventoryEntry[]> {
  const out: InventoryEntry[] = [];
  for (const f of (await listDir(dir)).filter((n) => n.endsWith(".loop.md")).sort()) {
    const file = path.join(dir, f);
    const text = (await readText(file)) ?? "";
    const r = parseLoopFile(text, f.replace(/\.loop\.md$/, ""));
    out.push({
      source: "lamplighter",
      name: r.loop?.name ?? f.replace(/\.loop\.md$/, ""),
      schedule: r.loop ? describeCron(r.loop.schedule) : "",
      file,
      managed: true,
      enabled: archived ? false : (r.loop?.enabled ?? false),
      warnings: [...r.errors, ...r.warnings],
      repo,
      ...(archived ? { archived: true } : {}),
    });
  }
  return out;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "out", "dist", "build", ".lamplighter"]);

/** Exported VS Code automations (`*.automation.md`), up to 4 folders deep. */
async function vscodeAutomations(ws: string, depth = 0): Promise<InventoryEntry[]> {
  if (depth > 4) return [];
  const out: InventoryEntry[] = [];
  let entries: import("node:fs").Dirent[] = [];
  try {
    entries = await fs.readdir(ws, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(ws, e.name);
    if (e.isDirectory() && !SKIP_DIRS.has(e.name)) out.push(...(await vscodeAutomations(p, depth + 1)));
    else if (e.isFile() && e.name.endsWith(".automation.md")) {
      const parts = splitFrontmatter((await readText(p)) ?? "");
      let fm: Record<string, unknown> = {};
      try {
        fm = (parts ? (parseYaml(parts.frontmatter) as Record<string, unknown>) : {}) ?? {};
      } catch {
        /* reported below */
      }
      const schedule = typeof fm.schedule === "string" ? fm.schedule : typeof fm.cron === "string" ? fm.cron : "";
      out.push({
        source: "vscode-automation",
        name: typeof fm.name === "string" ? fm.name : e.name.replace(/\.automation\.md$/, ""),
        schedule: schedule ? describeCron(schedule) : "",
        file: p,
        managed: false,
        enabled: true,
        warnings: parts ? [] : ["could not read frontmatter"],
      });
    }
  }
  return out;
}

/**
 * Claude Desktop local tasks: `<config>/scheduled-tasks/<name>/SKILL.md`. Desktop keeps the schedule
 * and enabled state outside this file, so Lamplighter can show and edit the prompt but not the timing.
 */
async function claudeDesktopTasks(configDir: string): Promise<InventoryEntry[]> {
  const dir = path.join(configDir, "scheduled-tasks");
  const out: InventoryEntry[] = [];
  for (const name of (await listDir(dir)).sort()) {
    const file = path.join(dir, name, "SKILL.md");
    const text = await readText(file);
    if (text === undefined) continue;
    out.push({
      source: "claude-desktop",
      name,
      schedule: "",
      file,
      managed: false,
      enabled: true,
      warnings: ["schedule is kept inside Claude Desktop; edit timing there"],
    });
  }
  return out;
}

/** Tolerant reader for JSON task lists whose exact shape is not documented. */
function tasksFromJson(text: string): Array<Record<string, unknown>> {
  try {
    const data = JSON.parse(text) as unknown;
    const list = Array.isArray(data) ? data : Array.isArray((data as { tasks?: unknown }).tasks) ? (data as { tasks: unknown[] }).tasks : [];
    return list.filter((t): t is Record<string, unknown> => !!t && typeof t === "object");
  } catch {
    return [];
  }
}

async function jsonTasks(file: string, source: SourceKind): Promise<InventoryEntry[]> {
  const text = await readText(file);
  if (text === undefined) return [];
  const tasks = tasksFromJson(text);
  if (!tasks.length && text.trim()) {
    return [{ source, name: path.basename(file), schedule: "", file, managed: false, enabled: false, warnings: ["unrecognised file format"] }];
  }
  return tasks.map((t, i) => {
    const cron = [t.cron, t.schedule, t.cronExpression].find((v): v is string => typeof v === "string") ?? "";
    const label = [t.name, t.id, t.prompt].find((v): v is string => typeof v === "string") ?? `task ${i + 1}`;
    return {
      source,
      name: label.length > 60 ? `${label.slice(0, 57)}...` : label,
      schedule: cron ? describeCron(cron) : "",
      file,
      managed: false,
      enabled: t.enabled !== false,
      warnings: [],
    };
  });
}

export async function discover(opts: InventoryOptions): Promise<InventoryEntry[]> {
  const claudeDir = opts.claudeConfigDir || path.join(opts.home, ".claude");
  const all: InventoryEntry[] = [];
  const roots = [...new Set([...opts.workspaces, ...(opts.loopRoots ?? [])].map((p) => path.resolve(p)))];
  for (const root of roots) all.push(...(await lamplighterLoops(root)));
  for (const ws of opts.workspaces) {
    if (opts.scanVSCodeAutomations) all.push(...(await vscodeAutomations(ws)));
    if (opts.scanClaudeCode) {
      all.push(...(await jsonTasks(path.join(ws, ".claude", "scheduled_tasks.json"), "claude-code-session")));
      all.push(...(await jsonTasks(path.join(ws, ".claude", "schedules.json"), "claude-code-scheduler")));
    }
  }
  if (opts.scanClaudeCode) all.push(...(await jsonTasks(path.join(claudeDir, "schedules.json"), "claude-code-scheduler")));
  if (opts.scanClaudeDesktop) all.push(...(await claudeDesktopTasks(claudeDir)));
  return all;
}

export const SOURCE_LABELS: Record<SourceKind, string> = {
  lamplighter: "Lamplighter",
  "vscode-automation": "VS Code automations",
  "claude-desktop": "Claude Desktop",
  "claude-code-session": "Claude Code sessions",
  "claude-code-scheduler": "claude-code-scheduler",
};
