// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { describeCron, nextRuns } from "./core/cron";
import { AGENT_CLI, resolveCommand } from "./core/agentPath";
import { cleanUp, CLEANUP_MONTHS, planCleanup, type CleanupPlan } from "./core/cleanup";
import { defaultBase, git, gitVersion } from "./core/git";
import { importLoops, saveImported } from "./core/interop";
import { forecast, LimitStore, REPORTS_LIMITS } from "./core/limits";
import { discover, SOURCE_LABELS } from "./core/inventory";
import { DEFAULT_BRANCH_TEMPLATE, parseLoopFile, updateLoopText } from "./core/loopFile";
import { archiveTarget, lamplighterDir, loopLocation, restoreTarget } from "./core/loopPaths";
import { preflight, type PreflightIssue } from "./core/preflight";
import { RunLog } from "./core/runLog";
import { loadRegistry, saveRegistry, SCHEDULER_MARKER } from "./core/scheduler";
import { DecisionLog } from "./core/workDecisions";
import { TEMPLATES } from "./core/templates";
import type { AgentId, InventoryEntry, RunRecord } from "./core/types";
import { Home } from "./views/home";
import { LoopEditorProvider } from "./views/loopEditor";
import { WorkInbox, type WorkNode } from "./views/workInbox";
import { showRun, type RunPanelHost } from "./views/runPanel";
import { needsReview, newlyFinished, runNotice } from "./views/inbox";
import { LoopsTree, runOf, RunsTree, type RunNode } from "./views/trees";

const STATE_DIR = process.env.LAMPLIGHTER_HOME || path.join(os.homedir(), ".lamplighter");
const REGISTRY = path.join(STATE_DIR, "registry.json");

const LOOP_TEMPLATE = (name: string) => `---
version: 1
name: ${name}
description: What this loop does, in one line
schedule: manual               # five-field cron in local time, or "manual" for Run now only
agent: claude-code             # claude-code | codex | copilot | cursor
permissions: edit              # read-only | edit | full
compaction: default            # early | default | late | off
baseBranch: main
branch: "${DEFAULT_BRANCH_TEMPLATE}"
worktree:
  enabled: true
git:
  commit: true
  push: false
  openPr: false
budget:
  maxRunsPerDay: 2
  maxUsdPerWeek: 5
  skipPeakHours: false
guards:
  secretScan: true
  packageCheck: true
  conflictCheck: true
instructions: .lamplighter/instructions.md
enabled: true
---

Describe the task here.
`;

const INSTRUCTIONS_TEMPLATE = `# Project instructions

Every Lamplighter run in this repo reads this file first.

- Keep changes small and focused on the loop's task.
- Run the test suite before finishing and report the result.
- Never add secrets, tokens or credentials to the repo.
`;

type EntryArg = { entry?: InventoryEntry } | InventoryEntry | vscode.Uri | { file: string } | undefined;

function fileOf(arg: EntryArg): string | undefined {
  if (!arg) {
    const active = vscode.window.activeTextEditor?.document.uri ?? activeCustomUri();
    return active?.fsPath.endsWith(".loop.md") ? active.fsPath : undefined;
  }
  if (arg instanceof vscode.Uri) return arg.fsPath;
  if ("entry" in arg && arg.entry) return arg.entry.file;
  if ("file" in arg) return arg.file;
  return undefined;
}

function activeCustomUri(): vscode.Uri | undefined {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const input = tab?.input as { uri?: vscode.Uri } | undefined;
  return input?.uri;
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(
    () => true,
    () => false,
  );
}

export function activate(context: vscode.ExtensionContext): void {
  const loops = new LoopsTree();
  const runs = new RunsTree();
  const cli = path.join(context.extensionPath, "out", "cli.js");
  const nodeEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1", LAMPLIGHTER_HOME: STATE_DIR };
  const runLog = () => new RunLog(path.join(STATE_DIR, "runs"));
  const cfg = () => vscode.workspace.getConfiguration("lamplighter");
  const issuesByFile = new Map<string, PreflightIssue[]>();
  let entries: InventoryEntry[] = [];
  const running = new Set<string>();

  // Archived runs: hidden from Recent Runs, still in the run log on disk.
  const HIDDEN_RUNS_KEY = "lamplighter.archivedRuns";
  const hiddenRuns = new Set<string>(context.globalState.get<string[]>(HIDDEN_RUNS_KEY, []));
  let showArchivedRuns = false;
  // Failed runs leave "Needs review" once opened.
  const SEEN_RUNS_KEY = "lamplighter.seenRuns";
  const seenRuns = new Set<string>(context.globalState.get<string[]>(SEEN_RUNS_KEY, []));
  const markSeen = async (id: string) => {
    if (seenRuns.has(id)) return;
    seenRuns.add(id);
    await context.globalState.update(SEEN_RUNS_KEY, [...seenRuns].slice(-5000));
  };
  const saveHiddenRuns = async () => {
    // Newest ids last; keep the list bounded.
    await context.globalState.update(HIDDEN_RUNS_KEY, [...hiddenRuns].slice(-5000));
  };

  const callCli = (args: string[], cwd?: string) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
      execFile(process.execPath, [cli, ...args], { env: nodeEnv, cwd, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
        resolve({ code: err ? 1 : 0, stdout: String(stdout), stderr: String(stderr) }),
      ),
    );

  const schedulerOn = () => exists(path.join(STATE_DIR, SCHEDULER_MARKER));
  const isRegistered = async (repo: string) => (await loadRegistry(REGISTRY)).repos.includes(repo);
  const register = async (repo: string) => {
    const reg = await loadRegistry(REGISTRY);
    if (!reg.repos.includes(repo)) {
      reg.repos.push(repo);
      await saveRegistry(REGISTRY, reg);
    }
  };

  const check = async (file: string): Promise<PreflightIssue[]> => {
    const top = await git(path.dirname(file), ["rev-parse", "--show-toplevel"]);
    const repo = top.code === 0 ? top.stdout.trim() : undefined;
    const r = await preflight(file, { schedulerOn: await schedulerOn(), registered: repo ? await isRegistered(repo) : undefined });
    issuesByFile.set(file, r.issues);
    return r.issues;
  };

  const lens = new LoopLens(check, (f) => issuesByFile.get(f));

  // Recent runs is an inbox: its "Needs review" count is the badge on the Lamplighter icon.
  const runsView = vscode.window.createTreeView("lamplighter.runs", { treeDataProvider: runs });
  context.subscriptions.push(runsView);
  const setRuns = (recent: RunRecord[]) => {
    runs.set(recent, hiddenRuns, showArchivedRuns, seenRuns);
    const n = runs.reviewCount();
    runsView.badge = n ? { value: n, tooltip: `${n} run${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} review` } : undefined;
    void announce(recent);
  };

  // ---------- notifications ----------
  // Scheduled runs finish in the background CLI, so the run log is the only signal. Runs that finished
  // since the last announcement are announced once; on the first activation ever there is no backlog.
  const ANNOUNCED_KEY = "lamplighter.announcedUpTo";
  let announcedUpTo = context.globalState.get<string>(ANNOUNCED_KEY) ?? new Date().toISOString();
  const announced = new Set<string>();
  let announcing = false;
  const announce = async (recent: RunRecord[]) => {
    if (announcing) return;
    announcing = true;
    try {
      // Another window may have announced these already (global state is shared between windows).
      const shared = context.globalState.get<string>(ANNOUNCED_KEY);
      if (shared && shared > announcedUpTo) announcedUpTo = shared;
      const fresh = newlyFinished(recent, announcedUpTo, announced, running);
      if (!fresh.length) return;
      for (const r of fresh) announced.add(r.id);
      announcedUpTo = fresh[fresh.length - 1]!.finishedAt!;
      await context.globalState.update(ANNOUNCED_KEY, announcedUpTo);
      const mode = cfg().get<"needsReview" | "all" | "off">("notifications", "needsReview");
      if (mode === "off") return;
      const worth = fresh.filter((r) => !hiddenRuns.has(r.id) && (mode === "all" || needsReview(r, hiddenRuns, seenRuns)));
      if (!worth.length) return;
      if (worth.length === 1) {
        const r = worth[0]!;
        const show = r.status === "failed" ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
        void show(`Lamplighter: ${runNotice(r)}`, "View run", "Notification settings").then(async (pick) => {
          if (pick === "View run") await vscode.commands.executeCommand("lamplighter.openRun", r);
          if (pick === "Notification settings") await vscode.commands.executeCommand("workbench.action.openSettings", "lamplighter.notifications");
        });
        return;
      }
      const failed = worth.filter((r) => r.status === "failed").length;
      const text = `Lamplighter: ${worth.length} loop runs ${mode === "all" ? "finished" : "need review"}${failed ? ` (${failed} failed)` : ""}: ${[...new Set(worth.map((r) => r.loop))].join(", ")}.`;
      void vscode.window.showInformationMessage(text, "Show runs", "Notification settings").then(async (pick) => {
        if (pick === "Show runs") await vscode.commands.executeCommand("lamplighter.runs.focus");
        if (pick === "Notification settings") await vscode.commands.executeCommand("workbench.action.openSettings", "lamplighter.notifications");
      });
    } finally {
      announcing = false;
    }
  };

  // ---------- other agents' work ----------
  const work: WorkInbox = new WorkInbox(
    {
      roots: async () => [...new Set((await Promise.all((vscode.workspace.workspaceFolders ?? []).map((f) => findRepos(f.uri.fsPath)))).flat())],
      runs: () => runLog().recent(CLEANUP_MONTHS),
      mode: () => cfg().get<"all" | "local" | "off">("agentWork", "all"),
      shown: () => home.visible,
      changed: () => void home.refresh(),
    },
    new DecisionLog(path.join(STATE_DIR, "decisions.jsonl")),
  );
  context.subscriptions.push(work);

  // ---------- home ----------
  // Planning a clean-up asks git about every working copy, so Home reuses the answer for a while.
  let plan: { at: number; value: CleanupPlan } | undefined;
  const cleanupPlan = async (fresh = false): Promise<CleanupPlan> => {
    if (fresh || !plan || Date.now() - plan.at > 120_000) plan = { at: Date.now(), value: await planCleanup(await runLog().recent(CLEANUP_MONTHS)) };
    return plan.value;
  };
  // Limits are asked for only while Home is on screen, and at most every ten minutes.
  const limitStore = new LimitStore(path.join(STATE_DIR, "limits.jsonl"));
  let limitsAsked = 0;
  const askLimits = async () => {
    if (Date.now() - limitsAsked < 600_000) return;
    limitsAsked = Date.now();
    const used = new Set<AgentId>();
    for (const e of entries.filter((x) => x.managed && !x.archived)) {
      const loop = parseLoopFile(await fs.readFile(e.file, "utf8").catch(() => ""), path.basename(e.file, ".loop.md")).loop;
      for (const a of loop && loop.billing !== "api-key" ? [loop.agent, ...loop.fallback] : []) if (REPORTS_LIMITS[a]) used.add(a);
    }
    await limitStore.fresh([...used], 600_000);
    await home.refresh();
  };
  const home: Home = new Home({
    data: async () => {
      void askLimits().catch(() => undefined);
      void work.poll();
      const now = new Date();
      const waiting = Object.values((await loadRegistry(REGISTRY)).waiting ?? {});
      const recent = (await runLog().recent()).filter((r) => !hiddenRuns.has(r.id));
      const loopsNow = await Promise.all(
        entries
          .filter((e) => e.managed && !e.archived)
          .map(async (e) => {
            const loop = parseLoopFile(await fs.readFile(e.file, "utf8").catch(() => ""), path.basename(e.file, ".loop.md")).loop;
            return {
              name: e.name,
              file: e.file,
              repo: e.repo,
              agent: loop?.agent ?? "",
              enabled: e.enabled,
              schedule: e.schedule,
              next: loop && loop.schedule !== "manual" ? nextRuns(loop.schedule, now, 1)[0] : undefined,
              maxUsdPerWeek: loop?.budget.maxUsdPerWeek ?? 0,
              waiting: waiting.find((w) => w.loopFile === e.file),
              problem: issuesByFile.get(e.file)?.find((i) => i.level === "error")?.message ?? (loop ? undefined : "The loop file has errors."),
            };
          }),
      );
      const many = new Set(loopsNow.map((l) => l.repo)).size > 1;
      const p = await cleanupPlan();
      return {
        schedulerOn: await schedulerOn(),
        loops: loopsNow.map((l) => ({ ...l, repo: many ? l.repo : undefined })),
        review: recent.filter((r) => needsReview(r, hiddenRuns, seenRuns)),
        work: work.waiting(),
        runs: recent,
        limits: forecast(await limitStore.all(), now.getTime()),
        copies: p.copies,
        removable: p.items.length,
        now,
      };
    },
    act: async (name, arg) => {
      switch (name) {
        case "openLoop":
        case "runNow":
          if (arg && entries.some((e) => e.managed && e.file === arg)) await vscode.commands.executeCommand(`lamplighter.${name}`, { file: arg });
          return;
        case "openWork":
          if (arg) await work.open(arg);
          return;
        case "openRun": {
          const rec = arg ? await latestRun(arg) : undefined;
          if (rec) await vscode.commands.executeCommand("lamplighter.openRun", rec);
          return;
        }
        case "newLoop":
        case "importLoop":
        case "checkSetup":
        case "schedulerOn":
        case "schedulerOff":
        case "cleanUp":
          await vscode.commands.executeCommand(`lamplighter.${name}`);
      }
    },
  });
  context.subscriptions.push(home);

  // ---------- status bar ----------
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "lamplighter.schedulerMenu";
  context.subscriptions.push(status);
  const updateStatus = async () => {
    const scheduled = entries.filter((e) => e.managed && e.enabled && e.cron && e.cron !== "manual");
    if (!entries.some((e) => e.managed)) return status.hide();
    const on = await schedulerOn();
    if (!on && scheduled.length) {
      status.text = "$(debug-pause) Lamplighter: scheduler off";
      status.tooltip = `${scheduled.length} scheduled loop${scheduled.length === 1 ? "" : "s"} will not run until the scheduler is on. Click to turn it on.`;
      status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    } else {
      status.backgroundColor = undefined;
      const soonest = scheduled
        .map((e) => ({ e, at: nextRuns(e.cron!, new Date(), 1)[0] }))
        .filter((x) => x.at)
        .sort((a, b) => a.at!.getTime() - b.at!.getTime())[0];
      const busy = running.size ? ` · running ${[...running].join(", ")}` : "";
      status.text = soonest ? `$(clock) ${soonest.e.name} ${soonest.at!.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}${busy}` : `$(clock) Lamplighter${busy}`;
      status.tooltip = soonest ? `Next loop: ${soonest.e.name}, ${soonest.at!.toLocaleString()}. Scheduler ${on ? "on" : "off"}.` : `Scheduler ${on ? "on" : "off"}. No scheduled loops.`;
    }
    status.show();
  };

  // ---------- refresh ----------
  const refresh = async () => {
    const workspaces = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    entries = await discover({
      workspaces,
      loopRoots: (await Promise.all(workspaces.map((w) => findRepos(w)))).flat(),
      home: os.homedir(),
      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
      scanClaudeDesktop: cfg().get<boolean>("scanClaudeDesktop", true),
      scanClaudeCode: cfg().get<boolean>("scanClaudeCode", true),
      scanVSCodeAutomations: cfg().get<boolean>("scanVSCodeAutomations", true),
    });
    for (const e of entries) {
      if (!e.managed || e.archived) continue;
      const text = await fs.readFile(e.file, "utf8").catch(() => "");
      e.cron = parseLoopFile(text, path.basename(e.file, ".loop.md")).loop?.schedule;
      await check(e.file).catch(() => undefined);
    }
    await runLog().closeStale(new Date());
    const recent = await runLog().recent();
    loops.setWaiting(Object.values((await loadRegistry(REGISTRY)).waiting ?? {}));
    loops.set(entries, issuesByFile, recent);
    lens.refresh();
    setRuns(recent);
    await updateStatus();
    await home.refresh();
  };
  const refreshRuns = async () => {
    const recent = await runLog().recent();
    loops.setWaiting(Object.values((await loadRegistry(REGISTRY)).waiting ?? {}));
    loops.setRuns(recent);
    setRuns(recent);
    await updateStatus();
    await home.refresh();
  };

  // ---------- actions ----------
  const latestRun = async (id: string) => (await runLog().recent()).find((r) => r.id === id);

  /** Stop a run that is going. The process doing the run sees the request within a second and records the end. */
  const stopRun = async (rec: RunRecord, ask = true) => {
    if (ask) {
      const ok = await vscode.window.showWarningMessage(`Stop ${rec.loop}?`, { modal: true, detail: "What the agent changed so far is kept in its working copy, not committed, for you to look at." }, "Stop");
      if (ok !== "Stop") return;
    }
    await runLog().closeStale(new Date());
    const now = await latestRun(rec.id);
    if (now?.status === "running") await runLog().requestStop(rec.id);
    else if (ask) void vscode.window.showInformationMessage(`${rec.loop} has already ended.`);
    await refreshRuns();
  };

  const runNow = async (file: string, extra: string[] = []) => {
    const issues = await check(file);
    const blocking = issues.filter((i) => i.level === "error");
    if (blocking.length) {
      const open = await vscode.window.showErrorMessage(`Can't run yet: ${blocking[0]!.message}`, "Show details");
      if (open) await vscode.commands.executeCommand("vscode.openWith", vscode.Uri.file(file), LoopEditorProvider.viewType);
      return;
    }
    const top = await git(path.dirname(file), ["rev-parse", "--show-toplevel"]);
    const repo = top.stdout.trim();
    const name = path.basename(file, ".loop.md");
    const startedMs = Date.now();
    running.add(name);
    await updateStatus();
    await refreshRuns();
    const mine = async () => (await runLog().recent()).find((r) => r.loop === name && r.repoRoot === repo && Date.parse(r.startedAt) >= startedMs - 2000);
    // The live page opens once, as soon as the agent has its working copy.
    let opened = !cfg().get<boolean>("openLiveView", true);
    let cancelled = false;
    const poll = setInterval(async () => {
      await refreshRuns();
      const rec = opened && !cancelled ? undefined : await mine();
      if (rec?.status !== "running") return;
      if (cancelled) return void (await runLog().requestStop(rec.id));
      if (opened) return;
      opened = true;
      await showRun(rec, runHost, { preserveFocus: true });
    }, 1500);
    try {
      const r = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Lamplighter: ${name} is running. You can keep working.`, cancellable: true },
        (_p, token) => {
          token.onCancellationRequested(() => (cancelled = true));
          return callCli(["run", file, "--repo", repo, ...extra], repo);
        },
      );
      const first = r.stdout.split("\n")[0] || r.stderr.trim().replace(/^lamp: /, "") || "done";
      const id = /^\S+ ([0-9a-f]{8}):/.exec(first)?.[1];
      const rec = id ? await latestRun(id) : undefined;
      const text = rec?.stopped === "user" ? `${name} stopped.` : rec ? `${name}: ${rec.status}${rec.reason ? `. ${rec.reason}` : ""}` : first;
      const pick = await (rec?.status === "failed" ? vscode.window.showWarningMessage(text, "View run") : vscode.window.showInformationMessage(text, "View run"));
      if (pick && rec) await vscode.commands.executeCommand("lamplighter.openRun", rec);
    } finally {
      clearInterval(poll);
      for (const r of await runLog().recent()) if (r.loop === name && Date.parse(r.startedAt) >= startedMs - 2000) announced.add(r.id);
      running.delete(name);
      await refresh();
    }
  };

  const runHost: RunPanelHost = {
    log: runLog(),
    latest: latestRun,
    stop: (rec) => stopRun(rec),
    ended: async (rec) => {
      await markSeen(rec.id);
      await refreshRuns();
    },
    runAgain: async (rec: RunRecord) => {
      const file = entries.find((e) => e.managed && !e.archived && e.name === rec.loop)?.file;
      if (file) await runNow(file);
      else void vscode.window.showWarningMessage(`Loop ${rec.loop} is not in this workspace.`);
    },
    fixConflicts: async (rec: RunRecord) => {
      const file = entries.find((e) => e.managed && !e.archived && e.name === rec.loop)?.file;
      if (!file || !rec.repoRoot) return;
      running.add(rec.loop);
      const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Lamplighter: fixing conflicts for ${rec.loop}` }, () => callCli(["fix", rec.id], rec.repoRoot));
      running.delete(rec.loop);
      void vscode.window.showInformationMessage(r.stdout.split("\n")[0] || r.stderr.trim());
      await refresh();
    },
    baseBranch: async (rec) => {
      if (rec.baseBranch) return rec.baseBranch;
      // Runs from before 0.3.0 did not record it.
      const text = rec.repoRoot ? await fs.readFile(path.join(rec.repoRoot, ".lamplighter", `${rec.loop}.loop.md`), "utf8").catch(() => "") : "";
      return parseLoopFile(text, rec.loop).loop?.baseBranch ?? "main";
    },
    resolve: async (rec, resolution, more = {}) => {
      const latest = (await latestRun(rec.id)) ?? rec;
      await runLog().append({ ...latest, ...more, resolution });
      plan = undefined;
      await refreshRuns();
    },
  };

  const setEnabled = async (file: string, enabled: boolean) => {
    const uri = vscode.Uri.file(file);
    const doc = await vscode.workspace.openTextDocument(uri);
    const text = updateLoopText(doc.getText(), [{ path: ["enabled"], value: enabled }]);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(0, 0, doc.lineCount, 0), text);
    await vscode.workspace.applyEdit(edit);
    await doc.save();
    await refresh();
  };

  const duplicate = async (file: string) => {
    const base = path.basename(file, ".loop.md");
    const name = await vscode.window.showInputBox({
      prompt: "Name for the copy",
      value: `${base}-copy`,
      validateInput: async (v) =>
        !/^[a-z0-9][a-z0-9-]{0,62}$/.test(v) ? "Use lowercase letters, digits and dashes" : (await exists(path.join(path.dirname(file), `${v}.loop.md`))) ? "A loop with that name already exists" : undefined,
    });
    if (!name) return;
    const text = updateLoopText(await fs.readFile(file, "utf8"), [
      { path: ["name"], value: name },
      { path: ["enabled"], value: false },
    ]);
    const target = path.join(path.dirname(file), `${name}.loop.md`);
    await fs.writeFile(target, text);
    await refresh();
    await vscode.commands.executeCommand("vscode.openWith", vscode.Uri.file(target), LoopEditorProvider.viewType);
    void vscode.window.showInformationMessage(`Created ${name}, paused so it doesn't run twice. Resume it when it's ready.`);
  };

  const remove = async (file: string) => {
    const name = path.basename(file, ".loop.md");
    const ok = await vscode.window.showWarningMessage(
      `Delete loop "${name}"?`,
      { modal: true, detail: "The loop file moves to the trash, so it stops running. Past runs and their branches are kept." },
      "Delete",
    );
    if (ok !== "Delete") return;
    for (const tab of vscode.window.tabGroups.all.flatMap((g) => g.tabs)) {
      const input = tab.input as { uri?: vscode.Uri } | undefined;
      if (input?.uri?.fsPath === file) await vscode.window.tabGroups.close(tab);
    }
    await vscode.workspace.fs.delete(vscode.Uri.file(file), { useTrash: true });
    await refresh();
  };

  /**
   * Move a loop file. Tabs on it are saved and closed first (a form editor does not follow its file), and the
   * loop reopens from its new place when it was open.
   */
  const moveLoop = async (from: string, to: string): Promise<boolean> => {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === from);
    if (doc?.isDirty) await doc.save();
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => (t.input as { uri?: vscode.Uri } | undefined)?.uri?.fsPath === from);
    if (tabs.length) await vscode.window.tabGroups.close(tabs);
    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(to)));
      await vscode.workspace.fs.rename(vscode.Uri.file(from), vscode.Uri.file(to), { overwrite: false });
    } catch {
      return false;
    }
    if (tabs.length) {
      formShown.add(to);
      await vscode.commands.executeCommand("vscode.openWith", vscode.Uri.file(to), LoopEditorProvider.viewType);
    }
    return true;
  };

  const archive = async (file: string) => {
    if (loopLocation(file) !== "active") return;
    const name = path.basename(file, ".loop.md");
    const target = await archiveTarget(file, exists);
    if (!(await moveLoop(file, target))) return void vscode.window.showErrorMessage(`Lamplighter: could not archive ${name}.`);
    await refresh();
    const pick = await vscode.window.showInformationMessage(`Archived ${name}. It no longer runs; find it under Archived in the Loops view.`, "Undo");
    if (pick === "Undo") await restore(target, { quiet: true });
  };

  const restore = async (file: string, opts: { quiet?: boolean } = {}) => {
    if (loopLocation(file) !== "archived") return;
    const target = restoreTarget(file);
    const name = path.basename(target, ".loop.md");
    if (await exists(target)) {
      return void vscode.window.showWarningMessage(`A loop named ${name} already exists. Rename or delete it first, then restore this one.`);
    }
    if (!(await moveLoop(file, target))) return void vscode.window.showErrorMessage(`Lamplighter: could not restore ${name}.`);
    if (opts.quiet) return void (await refresh());
    // Restored paused, like a duplicate, so it doesn't start firing before you have looked at it.
    await setEnabled(target, false);
    void vscode.window.showInformationMessage(`Restored ${name}, paused. Resume it when it's ready.`, "Resume").then(async (p) => {
      if (p === "Resume") await setEnabled(target, true);
    });
  };

  const setShowArchivedRuns = async (on: boolean) => {
    showArchivedRuns = on;
    await vscode.commands.executeCommand("setContext", "lamplighter.showArchivedRuns", on);
    await refreshRuns();
  };

  const toggleScheduler = async (on: boolean) => {
    if (on) {
      for (const e of entries.filter((x) => x.managed)) {
        const top = await git(path.dirname(e.file), ["rev-parse", "--show-toplevel"]);
        if (top.code === 0) await register(top.stdout.trim());
      }
    }
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: on ? "Turning on the Lamplighter scheduler" : "Turning off the Lamplighter scheduler" }, () =>
      callCli([on ? "install" : "uninstall"]),
    );
    if (r.code !== 0) void vscode.window.showErrorMessage(`Lamplighter: ${r.stderr.trim().replace(/^lamp: /, "")}`);
    else void vscode.window.showInformationMessage(on ? "Scheduler on. Loops run on time even when this window is closed, as long as the computer is awake." : "Scheduler off. Loops run only when you press Run now.");
    await refresh();
  };

  const fixAction = async (file: string, issue: PreflightIssue) => {
    const top = await git(path.dirname(file), ["rev-parse", "--show-toplevel"]);
    const repo = top.code === 0 ? top.stdout.trim() : path.dirname(path.dirname(file));
    switch (issue.action) {
      case "createInstructions": {
        const loop = parseLoopFile(await fs.readFile(file, "utf8")).loop;
        const p = path.join(repo, loop?.instructionsFile ?? ".lamplighter/instructions.md");
        await fs.mkdir(path.dirname(p), { recursive: true });
        if (!(await exists(p))) await fs.writeFile(p, INSTRUCTIONS_TEMPLATE);
        await vscode.window.showTextDocument(vscode.Uri.file(p), { viewColumn: vscode.ViewColumn.Beside });
        break;
      }
      case "turnOnScheduler":
        await toggleScheduler(true);
        break;
      case "registerRepo":
        await register(repo);
        break;
      case "useBranch":
        if (issue.actionArg) await fs.writeFile(file, updateLoopText(await fs.readFile(file, "utf8"), [{ path: ["baseBranch"], value: issue.actionArg }]));
        break;
      case "moveToRepo":
        return moveToRepo(file);
    }
    await refresh();
  };

  /** A loop outside any git repo (e.g. in a folder of projects): move it into the project it should work on. */
  const moveToRepo = async (file: string) => {
    const folder = path.dirname(lamplighterDir(file));
    const repos = await findRepos(folder);
    if (!repos.length) {
      return void vscode.window.showWarningMessage(`No git repositories were found in ${folder}. Run git init there, or move the loop file into a project's .lamplighter folder yourself.`);
    }
    const pick = await vscode.window.showQuickPick(
      repos.map((r) => ({ label: path.basename(r), description: r, r })),
      { title: `Move ${path.basename(file)} into which project?`, placeHolder: "The loop will work on this repository" },
    );
    if (!pick) return;
    const target = path.join(pick.r, ".lamplighter", path.basename(file));
    if (await exists(target)) return void vscode.window.showWarningMessage(`${pick.label} already has a loop named ${path.basename(file, ".loop.md")}. Rename one of them first.`);
    if (!(await moveLoop(file, target))) return void vscode.window.showErrorMessage("Lamplighter: could not move the loop.");
    await register(pick.r);
    await refresh();
    void vscode.window.showInformationMessage(`Moved ${path.basename(file, ".loop.md")} into ${pick.label}.`);
  };

  /** Git repos to offer when the open folder is not one itself (e.g. ~/repos holding many projects). */
  const findRepos = async (folder: string): Promise<string[]> => {
    if (await exists(path.join(folder, ".git"))) return [folder];
    const out: string[] = [];
    const walk = async (dir: string, depth: number) => {
      if (depth > 2 || out.length > 200) return;
      const items = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const d of items) {
        if (!d.isDirectory() || d.name.startsWith(".") || d.name === "node_modules") continue;
        const p = path.join(dir, d.name);
        if (await exists(path.join(p, ".git"))) out.push(p);
        else await walk(p, depth + 1);
      }
    };
    await walk(folder, 1);
    return out.sort();
  };

  /** Which project a new or imported loop is for. Asks only when there is more than one. */
  const pickRepo = async (title: string): Promise<string | undefined> => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) return void vscode.window.showWarningMessage("Open a project folder first (File > Open Folder).");
    const repos = (await Promise.all(folders.map((f) => findRepos(f.uri.fsPath)))).flat();
    if (!repos.length) {
      return void vscode.window.showWarningMessage("Lamplighter loops live inside a git repository, and none was found in this workspace. Open a project folder, or run git init in this one.");
    }
    if (repos.length === 1) return repos[0];
    return (await vscode.window.showQuickPick(repos.map((r) => ({ label: path.basename(r), description: r, r })), { title }))?.r;
  };

  /** Copy a task from another scheduler into a paused loop. The other tool's file is left as it is. */
  const importLoop = async (from?: InventoryEntry) => {
    let source = from && !from.managed ? { file: from.file, taskIndex: from.taskIndex, label: SOURCE_LABELS[from.source] } : undefined;
    if (!source) {
      const found = entries.filter((e) => !e.managed && !e.warnings.includes("unrecognised file format"));
      type Item = vscode.QuickPickItem & { e?: InventoryEntry; browse?: boolean };
      const items: Item[] = found.map((e) => ({ label: e.name, description: [SOURCE_LABELS[e.source], e.schedule].filter(Boolean).join(" · "), detail: e.file, e }));
      items.push({ label: "$(folder-opened) Choose a file…", detail: "A VS Code *.automation.md, a Claude Desktop SKILL.md, or a scheduler's .json file", browse: true });
      const pick = await vscode.window.showQuickPick(items, { title: "Import an existing schedule", placeHolder: found.length ? "Tasks found on this computer" : "No scheduled tasks were found; choose a file", matchOnDescription: true });
      if (!pick) return;
      if (pick.e) source = { file: pick.e.file, taskIndex: pick.e.taskIndex, label: SOURCE_LABELS[pick.e.source] };
      else {
        const uri = (await vscode.window.showOpenDialog({ title: "Import a schedule", canSelectMany: false, openLabel: "Import", filters: { "Scheduled tasks": ["md", "json"] } }))?.[0];
        if (!uri) return;
        source = { file: uri.fsPath, taskIndex: undefined, label: path.basename(uri.fsPath) };
      }
    }
    let made: Awaited<ReturnType<typeof saveImported>>;
    let repo: string | undefined;
    try {
      const ready = importLoops(source.file, await fs.readFile(source.file, "utf8"), { taskIndex: source.taskIndex });
      repo = await pickRepo("Which project should the imported loop work on?");
      if (!repo) return;
      made = await saveImported(repo, ready);
    } catch (e) {
      return void vscode.window.showErrorMessage(`Could not import ${path.basename(source.file)}: ${(e as Error).message}`);
    }
    await register(repo);
    await refresh();
    await vscode.commands.executeCommand("vscode.openWith", vscode.Uri.file(made[0]!.file), LoopEditorProvider.viewType);
    const notes = [...new Set(made.flatMap((m) => m.warnings))];
    const what = made.length === 1 ? made[0]!.name : `${made.length} loops`;
    void vscode.window.showInformationMessage(`Imported ${what}, paused. Turn off the original in ${source.label} before you resume, or both will run.${notes.length ? ` Note: ${notes.join("; ")}.` : ""}`);
  };

  const cleanUpCopies = async () => {
    const p = await cleanupPlan(true);
    if (!p.items.length) return void vscode.window.showInformationMessage(p.copies ? "Nothing to clean up: every working copy is recent, or holds work that is not committed." : "There are no working copies to clean up.");
    const line = (i: (typeof p.items)[number]) => `${i.run.loop}, ${new Date(i.run.startedAt).toLocaleDateString()}: ${i.reason === "merged" ? "merged, its branch goes too" : "old, its branch is kept"}`;
    const detail = [...p.items.slice(0, 12).map(line), ...(p.items.length > 12 ? [`and ${p.items.length - 12} more`] : [])].join("\n");
    const ok = await vscode.window.showWarningMessage(`Remove ${p.items.length} working cop${p.items.length === 1 ? "y" : "ies"}?`, { modal: true, detail }, "Clean up");
    if (ok !== "Clean up") return;
    const problems: string[] = [];
    for (const item of p.items) {
      const why = await cleanUp(item, runLog());
      if (why) problems.push(`${item.run.loop}: ${why}`);
    }
    plan = undefined;
    await refreshRuns();
    if (problems.length) void vscode.window.showWarningMessage(`Kept ${problems.length}: ${problems[0]}`);
    else void vscode.window.showInformationMessage(`Removed ${p.items.length} working cop${p.items.length === 1 ? "y" : "ies"}.`);
  };

  const newLoop = async () => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) return void vscode.window.showWarningMessage("Open a project folder first (File > Open Folder).");
    const tpl = await vscode.window.showQuickPick(
      TEMPLATES.map((t) => ({ label: t.label, detail: t.detail, t })),
      { title: "New Lamplighter loop", placeHolder: "Start from a ready-made loop" },
    );
    if (!tpl) return;
    const repo = await pickRepo("Which project should this loop work on?");
    if (!repo) return;
    const name = await vscode.window.showInputBox({
      title: "Loop name",
      prompt: "Lowercase letters, digits and dashes",
      value: tpl.t.id === "blank" ? "" : tpl.t.id,
      validateInput: async (v) =>
        !/^[a-z0-9][a-z0-9-]{0,62}$/.test(v) ? "Use lowercase letters, digits and dashes" : (await exists(path.join(repo, ".lamplighter", `${v}.loop.md`))) ? "A loop with that name already exists" : undefined,
    });
    if (!name) return;
    const base = await defaultBase(repo);
    const text = updateLoopText(
      LOOP_TEMPLATE(name),
      [
        { path: ["description"], value: tpl.t.detail },
        { path: ["schedule"], value: tpl.t.schedule },
        { path: ["permissions"], value: tpl.t.permissions },
        { path: ["allowCommands"], value: tpl.t.allowCommands.length ? tpl.t.allowCommands : undefined },
        { path: ["baseBranch"], value: base },
      ],
      tpl.t.prompt,
    );
    const dir = path.join(repo, ".lamplighter");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${name}.loop.md`);
    await fs.writeFile(file, text);
    const instr = path.join(dir, "instructions.md");
    if (!(await exists(instr))) await fs.writeFile(instr, INSTRUCTIONS_TEMPLATE);
    await register(repo);
    await refresh();
    await vscode.commands.executeCommand("vscode.openWith", vscode.Uri.file(file), LoopEditorProvider.viewType);
  };

  // ---------- form by default ----------
  // The form is the default editor for *.loop.md, but VS Code reuses a text tab that is already open and
  // restores tabs as they were, so a loop file can still come up as text (from the Explorer, a breadcrumb,
  // search or another tool). The first time a loop file opens as text in a session, swap it for the form.
  // Once the form has been shown for a file, or text was chosen on purpose, text opens stay text.
  const openLoopsIn = () => cfg().get<"form" | "text">("openLoopsIn", "form");
  const formShown = new Set<string>();
  const swapToForm = async (ed: vscode.TextEditor | undefined) => {
    if (!ed || openLoopsIn() !== "form") return;
    const uri = ed.document.uri;
    if (uri.scheme !== "file" || loopLocation(uri.fsPath) === "other" || formShown.has(uri.fsPath) || ed.document.isDirty) return;
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    // Only a plain text tab for this file: never a diff, a merge editor or a peek.
    if (!(tab?.input instanceof vscode.TabInputText) || tab.input.uri.toString() !== uri.toString()) return;
    formShown.add(uri.fsPath);
    await vscode.commands.executeCommand("vscode.openWith", uri, LoopEditorProvider.viewType, { viewColumn: tab.group.viewColumn, preview: tab.isPreview });
    await vscode.window.tabGroups.close(tab).then(undefined, () => undefined);
  };
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor((ed) => void swapToForm(ed)));
  void swapToForm(vscode.window.activeTextEditor);

  // ---------- registration ----------
  const editor = new LoopEditorProvider({
    check,
    runNow: (f) => runNow(f),
    fixAction,
    duplicate,
    remove,
    archive,
    restore: (f) => restore(f),
    formShown: (f) => formShown.add(f),
    textChosen: (f) => formShown.add(f),
    openInstructions: async (file, rel) => {
      const top = await git(path.dirname(file), ["rev-parse", "--show-toplevel"]);
      const p = path.isAbsolute(rel) ? rel : path.join(top.code === 0 ? top.stdout.trim() : path.dirname(path.dirname(file)), rel);
      if (!(await exists(p))) {
        await fs.mkdir(path.dirname(p), { recursive: true });
        await fs.writeFile(p, INSTRUCTIONS_TEMPLATE);
      }
      await vscode.window.showTextDocument(vscode.Uri.file(p), { viewColumn: vscode.ViewColumn.Beside });
    },
  });

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("lamplighter.loops", loops),
    vscode.window.registerCustomEditorProvider(LoopEditorProvider.viewType, editor, { webviewOptions: { retainContextWhenHidden: true } }),
  );

  const watcher = vscode.workspace.createFileSystemWatcher("**/{.lamplighter/*.loop.md,.lamplighter/archive/*.loop.md,.lamplighter/instructions.md,*.automation.md,.claude/*.json}");
  watcher.onDidChange(() => void refresh());
  watcher.onDidCreate(() => void refresh());
  watcher.onDidDelete(() => void refresh());
  context.subscriptions.push(watcher);
  // Scheduled runs happen in another process; pick up their results.
  const timer = setInterval(() => {
    void refreshRuns();
    void work.poll();
  }, 20_000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });

  const cmd = (id: string, fn: (...args: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  cmd("lamplighter.refresh", () => refresh());
  cmd("lamplighter.newLoop", () => newLoop());
  cmd("lamplighter.home", () => home.show());
  cmd("lamplighter.importLoop", (arg?: { entry?: InventoryEntry }) => importLoop(arg?.entry));
  cmd("lamplighter.openWork", (id?: string) => (typeof id === "string" ? work.open(id) : undefined));
  cmd("lamplighter.refreshWork", () => work.poll(true));
  cmd("lamplighter.undoWork", (node?: WorkNode) => (node?.kind === "decision" ? work.undo(node.decision) : undefined));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("lamplighter.agentWork") && void work.poll(true)));
  cmd("lamplighter.cleanUp", () => cleanUpCopies());
  cmd("lamplighter.openLoop", async (arg: EntryArg) => {
    const file = fileOf(arg);
    if (!file) return;
    const form = loopLocation(file) !== "other" && openLoopsIn() === "form";
    if (!form) formShown.add(file);
    await vscode.commands.executeCommand("vscode.openWith", vscode.Uri.file(file), form ? LoopEditorProvider.viewType : "default");
  });
  cmd("lamplighter.openAsText", async (arg: EntryArg) => {
    const file = fileOf(arg);
    if (!file) return;
    formShown.add(file);
    await vscode.commands.executeCommand("vscode.openWith", vscode.Uri.file(file), "default");
  });
  cmd("lamplighter.openWalkthrough", () =>
    vscode.commands.executeCommand("workbench.action.openWalkthrough", `${context.extension.id}#start`, false),
  );
  cmd("lamplighter.checkSetup", async () => {
    type Item = vscode.QuickPickItem & { run?: () => Promise<unknown> };
    const items: Item[] = [{ label: "Agents", kind: vscode.QuickPickItemKind.Separator }];
    let agents = 0;
    for (const cli of Object.values(AGENT_CLI)) {
      const where = await resolveCommand(cli.command);
      if (where) agents++;
      items.push(
        where
          ? { label: `$(pass-filled) ${cli.label}`, description: where, detail: `Found. Run ${cli.command} once yourself if you have not signed in yet.` }
          : {
              label: `$(circle-large-outline) ${cli.label}`,
              description: "not installed",
              detail: `Optional. To use it: ${cli.install}. Pick to copy the install command.`,
              run: async () => {
                await vscode.env.clipboard.writeText(cli.install.split(",")[0]!.trim());
                void vscode.window.showInformationMessage(`Copied: ${cli.install.split(",")[0]!.trim()}`);
              },
            },
      );
    }
    items.push({ label: "Tools", kind: vscode.QuickPickItemKind.Separator });
    const gv = await gitVersion();
    const gitOk = !!gv && (gv[0] > 2 || (gv[0] === 2 && gv[1] >= 38));
    items.push(
      gitOk
        ? { label: "$(pass-filled) git", description: `${gv![0]}.${gv![1]}`, detail: "Found, new enough for the conflict check (2.38 or later)." }
        : { label: "$(warning) git", description: gv ? `${gv[0]}.${gv[1]}` : "not found", detail: "Lamplighter needs git; the conflict check needs 2.38 or later. Install or update git." },
    );
    const gh = await resolveCommand("gh");
    items.push(
      gh
        ? { label: "$(pass-filled) GitHub CLI (gh)", description: gh, detail: "Found. Needed only for loops that open pull requests." }
        : { label: "$(circle-large-outline) GitHub CLI (gh)", description: "not installed", detail: "Optional: only loops that open pull requests need it. https://cli.github.com" },
    );
    items.push({ label: "Scheduler", kind: vscode.QuickPickItemKind.Separator });
    const on = await schedulerOn();
    items.push(
      on
        ? { label: "$(pass-filled) Scheduler on", detail: "Loops run on time, even with this window closed, while the computer is awake." }
        : { label: "$(circle-large-outline) Scheduler off", detail: "Loops run only when you press Run now. Pick to turn it on.", run: () => toggleScheduler(true) },
    );
    const pick = await vscode.window.showQuickPick(items, {
      title: agents ? `Lamplighter setup: ${agents} of ${Object.keys(AGENT_CLI).length} agents found` : "Lamplighter setup: no agent CLI found yet",
      placeHolder: agents ? "Everything with a check mark is ready. Pick an item to fix it." : "Install at least one agent CLI to run loops. Pick one to copy its install command.",
      matchOnDetail: true,
    });
    if (pick?.run) await pick.run();
  });
  cmd("lamplighter.openForm", async (arg: EntryArg) => {
    const file = fileOf(arg);
    if (!file) return;
    formShown.add(file);
    await vscode.commands.executeCommand("vscode.openWith", vscode.Uri.file(file), LoopEditorProvider.viewType);
  });
  cmd("lamplighter.archive", async (arg: EntryArg) => {
    const file = fileOf(arg);
    if (file) await archive(file);
  });
  cmd("lamplighter.restore", async (arg: EntryArg) => {
    const file = fileOf(arg);
    if (file) await restore(file);
  });
  cmd("lamplighter.archiveRun", async (arg: RunNode | RunRecord) => {
    const rec = runOf(arg);
    if (!rec || rec.status === "running") return;
    hiddenRuns.add(rec.id);
    await saveHiddenRuns();
    await refreshRuns();
  });
  cmd("lamplighter.unarchiveRun", async (arg: RunNode | RunRecord) => {
    const rec = runOf(arg);
    if (!rec) return;
    hiddenRuns.delete(rec.id);
    await saveHiddenRuns();
    await refreshRuns();
  });
  cmd("lamplighter.archiveFinishedRuns", async () => {
    // Running runs and runs that still need review stay: one is still going, the others are waiting for you.
    const done = (await runLog().recent()).filter(
      (r) => r.status !== "running" && !hiddenRuns.has(r.id) && !needsReview(r, hiddenRuns, seenRuns),
    );
    if (!done.length) return void vscode.window.showInformationMessage("No finished runs to archive. Runs that need review stay.");
    for (const r of done) hiddenRuns.add(r.id);
    await saveHiddenRuns();
    await refreshRuns();
    const pick = await vscode.window.showInformationMessage(`Archived ${done.length} finished run${done.length === 1 ? "" : "s"}. Their records stay in the run log.`, "Undo");
    if (pick === "Undo") {
      for (const r of done) hiddenRuns.delete(r.id);
      await saveHiddenRuns();
      await refreshRuns();
    }
  });
  cmd("lamplighter.showArchivedRuns", () => setShowArchivedRuns(true));
  cmd("lamplighter.hideArchivedRuns", () => setShowArchivedRuns(false));
  cmd("lamplighter.runNow", async (arg: EntryArg) => {
    const file = fileOf(arg);
    if (file) await runNow(file);
  });
  cmd("lamplighter.pause", async (arg: EntryArg) => {
    const file = fileOf(arg);
    if (file) await setEnabled(file, false);
  });
  cmd("lamplighter.resume", async (arg: EntryArg) => {
    const file = fileOf(arg);
    if (file) await setEnabled(file, true);
  });
  cmd("lamplighter.duplicate", async (arg: EntryArg) => {
    const file = fileOf(arg);
    if (file) await duplicate(file);
  });
  cmd("lamplighter.delete", async (arg: EntryArg) => {
    const file = fileOf(arg);
    if (file) await remove(file);
  });
  cmd("lamplighter.openRun", async (arg: RunNode | RunRecord) => {
    const rec = runOf(arg);
    if (!rec) return;
    await showRun((await latestRun(rec.id)) ?? rec, runHost);
  });
  cmd("lamplighter.stopRun", async (arg: RunNode | RunRecord) => {
    const rec = runOf(arg);
    if (rec) await stopRun(rec);
  });
  cmd("lamplighter.schedulerOn", () => toggleScheduler(true));
  cmd("lamplighter.schedulerOff", () => toggleScheduler(false));
  cmd("lamplighter.schedulerMenu", async () => {
    const on = await schedulerOn();
    const pick = await vscode.window.showQuickPick(
      [
        on ? { label: "$(debug-pause) Turn scheduler off", id: "off", detail: "Loops run only when you press Run now." } : { label: "$(play) Turn scheduler on", id: "on", detail: "Checks every minute for due loops, even with the editor closed." },
        { label: "$(home) Open Home", id: "home", detail: "What needs review, what runs next and what it cost." },
        { label: "$(add) New loop", id: "new" },
        { label: "$(list-unordered) Show loops and runs", id: "show" },
      ],
      { title: `Lamplighter scheduler is ${on ? "on" : "off"}` },
    );
    if (pick?.id === "on") await toggleScheduler(true);
    if (pick?.id === "off") await toggleScheduler(false);
    if (pick?.id === "home") await home.show();
    if (pick?.id === "new") await newLoop();
    if (pick?.id === "show") await vscode.commands.executeCommand("workbench.view.extension.lamplighter");
  });
  cmd("lamplighter.showNextRuns", async (arg: EntryArg) => {
    const file = fileOf(arg);
    if (!file) return;
    const r = parseLoopFile(await fs.readFile(file, "utf8"), path.basename(file, ".loop.md"));
    if (!r.loop) return void vscode.window.showErrorMessage(`Loop file has errors: ${r.errors.join("; ")}`);
    if (r.loop.schedule === "manual") return void vscode.window.showInformationMessage(`${r.loop.name} runs only when you start it.`);
    const times = nextRuns(r.loop.schedule, new Date(), 5).map((d) => d.toLocaleString());
    void vscode.window.showInformationMessage(`${r.loop.name} (${describeCron(r.loop.schedule)}): ${times.join(", ")}`);
  });

  context.subscriptions.push(vscode.languages.registerCodeLensProvider({ pattern: "**/.lamplighter/{*.loop.md,archive/*.loop.md}" }, lens));

  // Keep the scheduler's copy of the CLI current after the extension updates.
  void (async () => {
    if (!(await schedulerOn())) return;
    const target = path.join(STATE_DIR, "bin", "lamp.js");
    const [a, b] = await Promise.all([fs.readFile(cli).catch(() => undefined), fs.readFile(target).catch(() => undefined)]);
    if (a && (!b || !a.equals(b))) await fs.copyFile(cli, target).catch(() => undefined);
  })();

  void refresh();
}

/** In the text view: the schedule, the next run, and a way back to the form. */
class LoopLens implements vscode.CodeLensProvider {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;

  /** `check` runs the same checks as Run now, so the text view shows why a loop can't run. */
  constructor(
    private readonly check: (file: string) => Promise<PreflightIssue[]>,
    private readonly cached: (file: string) => PreflightIssue[] | undefined,
  ) {}

  refresh(): void {
    this.changed.fire();
  }

  async provideCodeLenses(doc: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    const range = new vscode.Range(0, 0, 0, 0);
    const file = doc.uri.fsPath;
    const form = new vscode.CodeLens(range, { title: "$(settings-gear) Open in loop editor", command: "vscode.openWith", arguments: [doc.uri, LoopEditorProvider.viewType] });
    if (loopLocation(file) === "archived") {
      return [form, new vscode.CodeLens(range, { title: "$(archive) Archived, does not run · Restore", command: "lamplighter.restore", arguments: [{ file }] })];
    }
    const r = parseLoopFile(doc.getText(), path.basename(file, ".loop.md"));
    if (!r.loop) return [form, new vscode.CodeLens(range, { title: `$(error) ${r.errors[0] ?? "invalid loop file"}`, command: "" })];
    const next = r.loop.schedule === "manual" ? "manual only" : `next ${nextRuns(r.loop.schedule, new Date(), 1)[0]?.toLocaleString() ?? "never"}`;
    const schedule = new vscode.CodeLens(range, { title: `$(clock) ${describeCron(r.loop.schedule)} · ${next}`, command: "lamplighter.showNextRuns", arguments: [{ file }] });
    // Checks read the saved file; an unsaved edit is checked once it is saved.
    const issues = doc.isUntitled ? [] : (this.cached(file) ?? (await this.check(file).catch(() => [])));
    const errors = issues.filter((i) => i.level === "error");
    if (errors.length) {
      const more = errors.length > 1 ? ` (+${errors.length - 1} more)` : "";
      return [form, schedule, new vscode.CodeLens(range, { title: `$(error) Can't run: ${errors[0]!.message}${more}`, tooltip: errors[0]!.fix, command: "vscode.openWith", arguments: [doc.uri, LoopEditorProvider.viewType] })];
    }
    return [form, schedule, new vscode.CodeLens(range, { title: "$(play) Run now", command: "lamplighter.runNow", arguments: [{ file }] })];
  }
}

export function deactivate(): void {}
