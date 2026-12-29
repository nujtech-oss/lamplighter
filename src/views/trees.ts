// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import * as vscode from "vscode";
import { SOURCE_LABELS } from "../core/inventory";
import type { PreflightIssue } from "../core/preflight";
import type { WaitingLoop } from "../core/scheduler";
import type { InventoryEntry, RunRecord, SourceKind } from "../core/types";
import { groupRuns, needsReview, type RunGroup } from "./inbox";
import { loopRowText, loopStats } from "./rowText";

type LoopNode = { kind: "group"; source: SourceKind; entries: InventoryEntry[]; archived?: boolean } | { kind: "entry"; entry: InventoryEntry };

export class LoopsTree implements vscode.TreeDataProvider<LoopNode> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private entries: InventoryEntry[] = [];
  private issues = new Map<string, PreflightIssue[]>();
  private runs: RunRecord[] = [];
  private waiting = new Map<string, WaitingLoop>();

  /** Loops the scheduler holds until they fit in a limit, by loop file. */
  setWaiting(waiting: WaitingLoop[]): void {
    this.waiting = new Map(waiting.map((w) => [w.loopFile, w]));
  }

  set(entries: InventoryEntry[], issues?: Map<string, PreflightIssue[]>, runs?: RunRecord[]): void {
    this.entries = entries;
    if (issues) this.issues = issues;
    if (runs) this.runs = runs;
    this.changed.fire();
  }

  /** New run results change the "last run" and spend shown on each row. */
  setRuns(runs: RunRecord[]): void {
    this.runs = runs;
    this.changed.fire();
  }

  getChildren(node?: LoopNode): LoopNode[] {
    if (!node) {
      const groups = new Map<SourceKind, InventoryEntry[]>();
      for (const e of this.entries.filter((x) => !x.archived)) groups.set(e.source, [...(groups.get(e.source) ?? []), e]);
      const out: LoopNode[] = [...groups.entries()].map(([source, entries]) => ({ kind: "group", source, entries }));
      const archived = this.entries.filter((x) => x.archived);
      if (archived.length) out.push({ kind: "group", source: "lamplighter", entries: archived, archived: true });
      return out;
    }
    return node.kind === "group" ? node.entries.map((entry) => ({ kind: "entry", entry })) : [];
  }

  getTreeItem(node: LoopNode): vscode.TreeItem {
    if (node.kind === "group") {
      if (node.archived) {
        const item = new vscode.TreeItem("Archived", vscode.TreeItemCollapsibleState.Collapsed);
        item.description = String(node.entries.length);
        item.iconPath = new vscode.ThemeIcon("archive");
        item.tooltip = "Archived loops never run. Restore one to use it again.";
        item.id = "group:archived";
        item.accessibilityInformation = {
          label: `Archived, ${node.entries.length} loop${node.entries.length === 1 ? "" : "s"}`,
          role: "treeitem",
        };
        return item;
      }
      const item = new vscode.TreeItem(SOURCE_LABELS[node.source], vscode.TreeItemCollapsibleState.Expanded);
      item.description = String(node.entries.length);
      item.id = `group:${node.source}`;
      return item;
    }
    const e = node.entry;
    const item = new vscode.TreeItem(e.name, vscode.TreeItemCollapsibleState.None);
    if (e.archived) {
      item.description = [new Set(this.entries.filter((x) => x.source === "lamplighter").map((x) => x.repo)).size > 1 ? e.repo : "", "archived"].filter(Boolean).join(" · ");
      item.tooltip = new vscode.MarkdownString([`**${e.name}** (archived, does not run)`, e.file].join("\n\n"));
      item.contextValue = "loop.archived";
      item.iconPath = new vscode.ThemeIcon("archive");
      item.resourceUri = vscode.Uri.file(e.file);
      item.command = { command: "lamplighter.openLoop", title: "Open", arguments: [e] };
      return item;
    }
    const issues = this.issues.get(e.file) ?? [];
    const errors = issues.filter((i) => i.level === "error");
    // "Scheduler off" is one state for every loop, shown in the status bar and in each row's text, not as a
    // warning icon on every row.
    const schedulerOff = issues.some((i) => i.action === "turnOnScheduler");
    const warns = issues.filter((i) => i.level === "warn" && i.action !== "turnOnScheduler");
    const manyRepos = new Set(this.entries.filter((x) => x.source === "lamplighter").map((x) => x.repo)).size > 1;
    const now = new Date();
    const waiting = this.waiting.get(e.file);
    item.description = e.managed
      ? loopRowText({ enabled: e.enabled, cron: e.cron, cantRun: errors[0]?.message, schedulerOff, waiting, repo: manyRepos ? e.repo : undefined, name: e.name }, this.runs, now)
      : e.enabled
        ? e.schedule || "schedule kept elsewhere"
        : "paused";
    const stats = e.managed ? loopStats(e.name, this.runs, now) : undefined;
    item.tooltip = new vscode.MarkdownString(
      [
        `**${e.name}**${e.schedule ? ` · ${e.schedule}` : ""}`,
        e.file,
        waiting ? `Waiting: ${waiting.reason}.` : "",
        stats?.last ? `Last run: ${stats.last.resolution ?? stats.last.status}, ${new Date(stats.last.startedAt).toLocaleString()}${stats.last.reason ? `. ${stats.last.reason}` : ""}` : "",
        stats?.spentWeek ? `Spent in the last 7 days: $${stats.spentWeek.toFixed(2)}` : "",
        ...e.warnings.map((w) => `- ${w}`),
        ...issues.filter((i) => i.level !== "info").map((i) => `- ${i.level === "error" ? "$(error)" : "$(warning)"} ${i.message}${i.fix ? ` ${i.fix}` : ""}`),
      ]
        .filter(Boolean)
        .join("\n\n"),
      true,
    );
    // ".blocked" hides the inline Run now button on a loop that can't run.
    item.contextValue = e.managed ? `${e.enabled ? "loop.active" : "loop.paused"}${errors.length ? ".blocked" : ""}` : "external";
    item.iconPath = !e.managed
      ? new vscode.ThemeIcon("link-external")
      : errors.length
        ? new vscode.ThemeIcon("error", new vscode.ThemeColor("errorForeground"))
        : !e.enabled
          ? new vscode.ThemeIcon("debug-pause")
          : warns.length
            ? new vscode.ThemeIcon("warning", new vscode.ThemeColor("editorWarning.foreground"))
            : new vscode.ThemeIcon("clock");
    item.resourceUri = vscode.Uri.file(e.file);
    item.command = { command: "lamplighter.openLoop", title: "Open", arguments: [e] };
    return item;
  }
}

const STATUS_ICON: Record<RunRecord["status"], string> = {
  running: "sync~spin",
  succeeded: "pass",
  failed: "error",
  skipped: "debug-step-over",
  held: "shield",
};

/** A day or "Needs review" heading, or one run. */
export type RunNode = { kind: "group"; group: RunGroup } | { kind: "run"; run: RunRecord };

/** The run a command got: from a tree row (RunNode) or passed directly (RunRecord). */
export function runOf(arg: RunNode | RunRecord | undefined): RunRecord | undefined {
  if (!arg) return undefined;
  if ("kind" in arg) return arg.kind === "run" ? arg.run : undefined;
  return arg;
}

export class RunsTree implements vscode.TreeDataProvider<RunNode> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private runs: RunRecord[] = [];
  private hidden = new Set<string>();
  private seen = new Set<string>();
  private showHidden = false;
  private groups: RunGroup[] = [];

  /** Runs to list; `hidden` are archived (left out unless showHidden), `seen` are failed runs already opened. */
  set(runs: RunRecord[], hidden?: Set<string>, showHidden?: boolean, seen?: Set<string>): void {
    if (hidden) this.hidden = hidden;
    if (seen) this.seen = seen;
    if (showHidden !== undefined) this.showHidden = showHidden;
    this.runs = runs;
    this.groups = groupRuns(this.runs, this.hidden, this.seen, this.showHidden, new Date());
    this.changed.fire();
  }

  /** How many runs need review: the activity-bar badge. */
  reviewCount(): number {
    return this.groups.find((g) => g.review)?.runs.length ?? 0;
  }

  getChildren(node?: RunNode): RunNode[] {
    if (!node) return this.groups.map((group) => ({ kind: "group", group }));
    return node.kind === "group" ? node.group.runs.map((run) => ({ kind: "run", run })) : [];
  }

  getTreeItem(node: RunNode): vscode.TreeItem {
    if (node.kind === "group") {
      const g = node.group;
      const item = new vscode.TreeItem(g.label, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `runs:${g.label}`;
      item.description = String(g.runs.length);
      item.contextValue = "runGroup";
      item.accessibilityInformation = { label: `${g.label}, ${g.runs.length} run${g.runs.length === 1 ? "" : "s"}` };
      if (g.review) {
        item.iconPath = new vscode.ThemeIcon("inbox", new vscode.ThemeColor("notificationsInfoIcon.foreground"));
        item.tooltip = "Runs waiting for you: held by a check, changes to look at, or a failure you have not opened. Push, mark reviewed, discard or archive them to clear this.";
      }
      return item;
    }
    const r = node.run;
    const item = new vscode.TreeItem(`${r.loop}`, vscode.TreeItemCollapsibleState.None);
    item.id = `run:${r.id}`;
    const time = new Date(r.startedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    const cost = r.costUsd !== undefined ? ` · $${r.costUsd.toFixed(2)}` : "";
    const archived = this.hidden.has(r.id);
    const review = needsReview(r, this.hidden, this.seen);
    const what = r.resolution ?? (r.status === "succeeded" && (r.filesChanged ?? 0) > 0 ? `${r.filesChanged} file${r.filesChanged === 1 ? "" : "s"} to review` : r.stopped ? "stopped" : r.status);
    // Review rows carry the day, since they are not under a day heading.
    const when = review ? new Date(r.startedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : time;
    item.description = `${what} · ${when}${cost}${archived ? " · archived" : ""}`;
    item.command = { command: "lamplighter.openRun", title: "Open run", arguments: [r] };
    item.contextValue = archived ? "run.archived" : r.status === "running" ? "run.running" : "run";
    item.iconPath = new vscode.ThemeIcon(r.stopped ? "debug-stop" : STATUS_ICON[r.status], review ? new vscode.ThemeColor(r.status === "failed" && !r.stopped ? "errorForeground" : "editorWarning.foreground") : undefined);
    const lines = [
      `**${r.loop}** (${r.agent}) ${r.status}${r.resolution ? `, ${r.resolution}` : ""}`,
      new Date(r.startedAt).toLocaleString(),
      r.reason ?? "",
      r.branch ? `Branch: \`${r.branch}\`` : "",
      r.filesChanged !== undefined ? `Files changed: ${r.filesChanged}` : "",
      ...(r.guardFindings ?? []).map((f) => `- ${f.severity === "block" ? "Blocked" : "Warning"} (${f.guard}): ${f.message}${f.file ? ` in ${f.file}` : ""}`),
    ];
    item.tooltip = new vscode.MarkdownString(lines.filter(Boolean).join("\n\n"));
    return item;
  }
}
