// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { windowLabel } from "../core/limits";
import { git } from "../core/git";
import { AGENT_CLI } from "../core/agentPath";
import type { LiveStep } from "../core/liveLog";
import { parseDiff } from "../core/diff";
import { assess, type Risk } from "../core/risk";
import { githubRemote, openPullRequest } from "../core/pullRequest";
import type { RunLog } from "../core/runLog";
import type { RunRecord } from "../core/types";
import { checksHtml } from "./checks";
import { BASE_CSS, esc, nonce } from "./html";
import { liveHtml, liveUpdate } from "./live";
import { riskList } from "./workPage";

export interface RunPanelHost {
  runAgain(rec: RunRecord): Promise<void>;
  fixConflicts(rec: RunRecord): Promise<void>;
  /** Record what the person decided about this run's result. */
  resolve(rec: RunRecord, resolution: NonNullable<RunRecord["resolution"]>, more?: Partial<RunRecord>): Promise<void>;
  /** The branch this run's work goes to. */
  baseBranch(rec: RunRecord): Promise<string>;
  /** Ask first, then stop a run that is going. */
  stop(rec: RunRecord): Promise<void>;
  /** The page showed how this run ended. */
  ended(rec: RunRecord): Promise<void>;
  latest(id: string): Promise<RunRecord | undefined>;
  log: RunLog;
}

interface FileChange {
  status: string;
  file: string;
}

const panels = new Map<string, vscode.WebviewPanel>();
const handlers = new Map<string, vscode.Disposable>();
const followers = new Map<string, NodeJS.Timeout>();

function unfollow(id: string): void {
  clearInterval(followers.get(id));
  followers.delete(id);
}

/** Files a run changed: committed on its branch, plus anything left uncommitted in its worktree. */
async function changes(rec: RunRecord): Promise<FileChange[]> {
  if (!rec.startCommit) return [];
  const where = rec.worktree && (await exists(rec.worktree)) ? rec.worktree : rec.repoRoot;
  if (!where) return [];
  const args = where === rec.worktree ? ["diff", "--name-status", "--no-renames", rec.startCommit] : rec.branch ? ["diff", "--name-status", "--no-renames", rec.startCommit, rec.branch] : undefined;
  if (!args) return [];
  if (where === rec.worktree) await git(where, ["add", "--intent-to-add", "--all"]);
  const r = await git(where, args);
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [st = "M", ...rest] = l.split("\t");
      return { status: st.slice(0, 1), file: rest.join("\t") };
    });
}

/** What to look at first in a run's changes. The checks have their own card, so secrets and conflicts are left out. */
async function runRisk(rec: RunRecord): Promise<Risk | undefined> {
  const inCopy = !!rec.worktree && (await exists(rec.worktree));
  const where = inCopy ? rec.worktree : rec.repoRoot;
  if (!where || !rec.startCommit || (!inCopy && !rec.branch)) return undefined;
  const r = await git(where, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--find-renames", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/", rec.startCommit, ...(inCopy ? [] : [rec.branch!])]);
  return r.code === 0 ? assess(parseDiff(r.stdout)) : undefined;
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(
    () => true,
    () => false,
  );
}

/** Side-by-side diff of one file: where the run started vs what the agent left. */
async function openDiff(rec: RunRecord, file: string): Promise<void> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lamplighter-"));
  const before = path.join(tmp, `before-${path.basename(file)}`);
  const old = rec.repoRoot && rec.startCommit ? await git(rec.repoRoot, ["show", `${rec.startCommit}:${file}`]) : undefined;
  await fs.writeFile(before, old && old.code === 0 ? old.stdout : "");
  let after: vscode.Uri;
  if (rec.worktree && (await exists(path.join(rec.worktree, file)))) after = vscode.Uri.file(path.join(rec.worktree, file));
  else {
    const p = path.join(tmp, `after-${path.basename(file)}`);
    const now = rec.repoRoot && rec.branch ? await git(rec.repoRoot, ["show", `${rec.branch}:${file}`]) : undefined;
    await fs.writeFile(p, now && now.code === 0 ? now.stdout : "");
    after = vscode.Uri.file(p);
  }
  await vscode.commands.executeCommand("vscode.diff", vscode.Uri.file(before), after, `${file} (${rec.loop} run ${rec.id})`);
}

/** Open a run's page, or bring it to the front. */
export async function showRun(rec: RunRecord, host: RunPanelHost, opts: { preserveFocus?: boolean } = {}): Promise<void> {
  let panel = panels.get(rec.id);
  if (panel) {
    panel.reveal(undefined, opts.preserveFocus);
  } else {
    panel = vscode.window.createWebviewPanel("lamplighter.run", `Run: ${rec.loop}`, { viewColumn: vscode.ViewColumn.Active, preserveFocus: opts.preserveFocus }, { enableScripts: true });
    panels.set(rec.id, panel);
    panel.onDidDispose(() => {
      panels.delete(rec.id);
      handlers.get(rec.id)?.dispose();
      handlers.delete(rec.id);
      unfollow(rec.id);
    });
  }
  await render(panel, rec, host);
}

/** Send new steps to a running run's page, and redraw it once the run ends. Never takes the focus. */
function follow(p: vscode.WebviewPanel, rec: RunRecord, host: RunPanelHost): void {
  let shown = -1;
  let busy = false;
  const tick = async (force = false) => {
    if (busy) return;
    busy = true;
    try {
      const now = await host.latest(rec.id);
      if (now && now.status !== "running") {
        unfollow(rec.id);
        if (panels.get(rec.id) !== p) return;
        await render(p, now, host);
        return;
      }
      if (!p.visible && !force) return;
      const steps = await host.log.steps(rec.id);
      if (steps.length === shown && !force) return;
      shown = steps.length;
      void p.webview.postMessage(liveUpdate(steps));
    } finally {
      busy = false;
    }
  };
  followers.set(rec.id, setInterval(() => void tick(), 1000));
}

async function render(p: vscode.WebviewPanel, rec: RunRecord, host: RunPanelHost): Promise<void> {
  unfollow(rec.id);
  const live = rec.status === "running";
  const steps = await host.log.steps(rec.id);
  // Listing changes touches the working copy's git index, so not while the agent is using it.
  const files = live ? [] : await changes(rec);
  const branchExists = rec.repoRoot && rec.branch ? (await git(rec.repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${rec.branch}`])).code === 0 : false;
  const wtExists = rec.worktree ? await exists(rec.worktree) : false;
  const hasRemote = rec.repoRoot ? (await git(rec.repoRoot, ["remote", "get-url", "origin"])).code === 0 : false;
  const pushed = rec.repoRoot && rec.branch && hasRemote ? (await git(rec.repoRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${rec.branch}`])).code === 0 : false;
  const github = rec.repoRoot && hasRemote ? !!(await githubRemote(rec.repoRoot)) : false;
  const n = nonce();
  // A stopped or held run's work is not committed yet, so its branch has nothing to push.
  const tip = branchExists ? (await git(rec.repoRoot!, ["rev-parse", `refs/heads/${rec.branch}`])).stdout.trim() : "";
  const hasCommits = !!tip && tip !== rec.startCommit;
  if (panels.get(rec.id) !== p) return; // closed meanwhile
  p.webview.html = runPageHtml(p.webview.cspSource, n, rec, files, { branchExists, wtExists, hasRemote, pushed, hasCommits, github, risk: files.length ? await runRisk(rec) : undefined }, steps);
  if (live) follow(p, rec, host);
  else await host.ended(rec);

  handlers.get(rec.id)?.dispose();
  handlers.set(rec.id, p.webview.onDidReceiveMessage(async (m: { type: string; file?: string }) => {
    const root = rec.repoRoot;
    try {
      switch (m.type) {
        case "diff":
          if (m.file) await openDiff(rec, m.file);
          return;
        case "openFolder":
          if (rec.worktree) await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(rec.worktree), { forceNewWindow: true });
          return;
        case "again":
          return host.runAgain(rec);
        case "stop":
          return host.stop(rec);
        case "fix":
          return host.fixConflicts(rec);
        case "push": {
          if (!root || !rec.branch) return;
          const cwd = wtExists && rec.worktree ? rec.worktree : root;
          const r = await git(cwd, ["push", "--set-upstream", "origin", rec.branch]);
          if (r.code !== 0) return void vscode.window.showErrorMessage(`Push failed: ${r.stderr.trim()}`);
          await host.resolve(rec, "pushed");
          void vscode.window.showInformationMessage(`Pushed ${rec.branch}.`);
          return showRun({ ...rec, resolution: "pushed" }, host);
        }
        case "pr": {
          const base = await host.baseBranch(rec);
          const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Opening a pull request for ${rec.loop}` }, () => openPullRequest(rec, base));
          // From the browser page the person still has to press Create, so only a real pull request is recorded.
          const more = r.how === "browser" ? {} : { prUrl: r.url };
          await host.resolve(rec, "pushed", more);
          if (r.how === "browser") {
            await vscode.env.openExternal(vscode.Uri.parse(r.url, true));
            void vscode.window.showInformationMessage(`Pushed ${rec.branch}. Finish the pull request in your browser.${r.note ? ` ${r.note}` : ""}`);
          } else {
            void vscode.window.showInformationMessage(r.how === "created" ? `Pull request opened for ${rec.loop}.` : `This branch already has a pull request.`, "View on GitHub").then((c) => {
              if (c) void vscode.env.openExternal(vscode.Uri.parse(r.url, true));
            });
          }
          return showRun({ ...rec, resolution: "pushed", ...more }, host);
        }
        case "viewPr":
          if (rec.prUrl?.startsWith("https://")) await vscode.env.openExternal(vscode.Uri.parse(rec.prUrl, true));
          return;
        case "keep":
          await host.resolve(rec, "reviewed");
          return showRun({ ...rec, resolution: "reviewed" }, host);
        case "discard": {
          const ok = await vscode.window.showWarningMessage(
            `Discard this run's changes? The branch ${rec.branch ?? ""} and its working copy are deleted. This cannot be undone.`,
            { modal: true },
            "Discard",
          );
          if (ok !== "Discard" || !root) return;
          if (rec.worktree && wtExists && rec.worktree !== root) await git(root, ["worktree", "remove", "--force", rec.worktree]);
          if (rec.branch && branchExists) await git(root, ["branch", "-D", rec.branch]);
          await host.resolve(rec, "discarded");
          return showRun({ ...rec, resolution: "discarded" }, host);
        }
      }
    } catch (e) {
      void vscode.window.showErrorMessage(`Lamplighter: ${(e as Error).message}`);
    }
  }));
}

function duration(rec: RunRecord): string {
  if (!rec.finishedAt) return "";
  const s = Math.round((new Date(rec.finishedAt).getTime() - new Date(rec.startedAt).getTime()) / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

const HEADLINE: Record<RunRecord["status"], string> = {
  running: "Running",
  succeeded: "Finished",
  failed: "Failed",
  skipped: "Skipped",
  held: "Held for review",
};

export function runPageHtml(csp: string, n: string, rec: RunRecord, files: FileChange[], s: { branchExists: boolean; wtExists: boolean; hasRemote: boolean; pushed: boolean; hasCommits: boolean; github?: boolean; risk?: Risk }, steps: LiveStep[] = []): string {
  const running = rec.status === "running";
  const pill = rec.status === "succeeded" ? "on" : rec.stopped ? "off" : rec.status === "failed" ? "failed" : rec.status === "held" ? "held" : "manual";
  const conflicts = (rec.guardFindings ?? []).some((f) => f.guard === "conflict" && f.severity === "block");
  const done = rec.resolution;
  const canAct = !done && (s.branchExists || s.wtExists) && files.length > 0;
  // Offered for finished work, also after a plain push, until there is one. Never for work a check stopped.
  const blocked = (rec.guardFindings ?? []).some((f) => f.severity === "block");
  const canPr = !!s.github && s.hasCommits && !blocked && !rec.prUrl && files.length > 0 && rec.status === "succeeded" && (!done || done === "reviewed" || done === "pushed");
  const findings = (rec.guardFindings ?? [])
    .map((f) => `<div class="issue ${f.severity === "block" ? "error" : "warn"}"><div class="msg"><div>${esc(f.message)}</div>${f.file ? `<div class="fix mono">${esc(f.file)}${f.line ? `:${f.line}` : ""}</div>` : ""}</div></div>`)
    .join("");
  const fileRows = files
    .map((f) => `<tr><td class="st st-${esc(f.status)}">${esc(f.status)}</td><td class="mono">${esc(f.file)}</td><td class="act"><button data-diff="${esc(f.file)}">Diff</button></td></tr>`)
    .join("");
  const next =
    running
      ? "The agent works in its own copy of the repo, so you can keep working. You can close this page; the run goes on."
      : rec.stopped
      ? files.length
        ? `What the agent changed so far is kept in its working copy, not checked and not committed.${rec.stopped === "token-cap" ? " Raise the token limit under Safety and limits, or make the task smaller, before running it again." : ""}`
        : rec.stopped === "token-cap" ? "Raise the token limit under Safety and limits, or make the task smaller, then run it again." : "The agent had not changed any files."
      : rec.status === "failed"
      ? "Fix the cause above, then run it again."
      : rec.status === "held"
        ? conflicts
          ? "The work is committed on its own branch but would conflict. Let the agent fix it, or look at the diff yourself."
          : "A safety check stopped the changes from being committed. Look at the diff before deciding."
        : files.length
          ? "Look at the changes, then keep, push or discard them."
          : "The agent made no changes.";
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${n}';">
<style>${BASE_CSS}</style></head><body><div class="wrap">
<header class="top"><div class="title"><h1>${esc(rec.loop)} <span class="pill ${pill}">${rec.stopped ? "Stopped" : esc(HEADLINE[rec.status])}</span>${done ? ` <span class="pill manual">${esc(done)}</span>` : ""}</h1>
<div class="sub">${running ? "Started " : ""}${esc(new Date(rec.startedAt).toLocaleString())}${running ? "" : ` · ${esc(duration(rec))}`}${rec.costUsd !== undefined ? ` · $${rec.costUsd.toFixed(2)}` : ""} · ${esc(rec.agent)}</div></div>
<div class="actions">${running ? `<button class="danger" id="stop">■ Stop</button>` : `<button id="again">↻ Run again</button>`}</div></header>
${running ? liveHtml(rec, steps) : ""}

<section class="card"><div class="head"><h2>${running ? "While it runs" : rec.status === "failed" || rec.status === "skipped" ? "Why" : "What happened"}</h2></div>
${rec.reason ? `<div class="summary">${esc(rec.reason)}</div>` : ""}
${rec.summary && rec.summary !== rec.reason ? `<h2 style="margin-top:14px">Agent's summary</h2><div class="summary">${esc(rec.summary)}</div>` : ""}
<div class="help" style="margin-top:10px">${esc(next)}</div>
${findings ? `<div class="issues">${findings}</div>` : ""}
${rec.errorOutput ? `<details style="margin-top:12px"><summary>Agent error output</summary><pre class="out">${esc(rec.errorOutput)}</pre></details>` : ""}
</section>

${checksHtml(rec)}
${s.risk?.reasons.length ? `<section class="card"><div class="head"><h2>Where to look</h2></div>${riskList(s.risk)}</section>` : ""}

${
  files.length
    ? `<section class="card"><div class="head"><h2>Changes</h2><span class="sub">${files.length} file${files.length === 1 ? "" : "s"}</span></div>
<table class="files">${fileRows}</table>
<div class="row" style="margin-top:14px">
${canPr ? `<button class="primary" id="pr">Open pull request</button>` : ""}
${rec.prUrl ? `<button class="primary" id="viewPr">View pull request</button>` : ""}
${canAct ? `<button ${canPr || rec.prUrl ? "" : 'class="primary" '}id="keep">Mark reviewed</button>` : ""}
${canAct && s.hasRemote && !s.pushed && s.hasCommits ? `<button id="push">Push branch</button>` : ""}
${conflicts && !done ? `<button id="fix">Let the agent fix the conflicts</button>` : ""}
${s.wtExists ? `<button id="open">Open working copy</button>` : ""}
${canAct ? `<button class="danger" id="discard">Discard</button>` : ""}
</div></section>`
    : ""
}

${running ? "" : liveHtml(rec, steps)}

<section class="card"><div class="head"><h2>Details</h2></div><div class="kv">
<div>Run id</div><div class="mono">${esc(rec.id)}</div>
${rec.branch ? `<div>Branch</div><div class="mono">${esc(rec.branch)}${s.branchExists ? "" : rec.cleanedUp === "merged" ? " (merged, then deleted)" : " (deleted)"}</div>` : ""}
${rec.worktree ? `<div>Working copy</div><div class="mono">${esc(rec.worktree)}${s.wtExists ? "" : rec.cleanedUp ? " (cleaned up)" : " (removed)"}</div>` : ""}
${rec.fallbackFrom?.length ? `<div>Agents</div><div>${esc([...rec.fallbackFrom, rec.agent].map((a) => AGENT_CLI[a].label).join(", then "))}</div>` : ""}
${rec.startCommit ? `<div>Started from</div><div class="mono">${esc(rec.startCommit.slice(0, 10))}</div>` : ""}
${rec.inputTokens !== undefined ? `<div>Tokens</div><div>${rec.inputTokens.toLocaleString()} in · ${(rec.outputTokens ?? 0).toLocaleString()} out${rec.cachedTokens ? ` · ${rec.cachedTokens.toLocaleString()} read from cache` : ""}${rec.stopped ? " (estimate)" : ""}</div>` : ""}
${rec.limitUse ? `<div>Plan limits</div><div>${esc(Object.entries(rec.limitUse).map(([w, p]) => `${p}% of the ${windowLabel(w)}`).join(" · "))} went during this run</div>` : ""}
${rec.premiumRequests !== undefined ? `<div>Premium requests</div><div>${rec.premiumRequests}</div>` : ""}
${rec.exitCode !== undefined ? `<div>Exit code</div><div>${rec.exitCode}</div>` : ""}
</div></section>
<div class="footer">Lamplighter, powered by Nujtech</div>
</div>
<script nonce="${n}">
const vscode = acquireVsCodeApi();
const on = (id, msg) => { const el = document.getElementById(id); if (el) el.onclick = () => vscode.postMessage(msg); };
on("again", { type: "again" }); on("keep", { type: "keep" }); on("pr", { type: "pr" }); on("viewPr", { type: "viewPr" }); on("push", { type: "push" }); on("fix", { type: "fix" });
on("open", { type: "openFolder" }); on("discard", { type: "discard" }); on("stop", { type: "stop" });
const list = document.getElementById("live");
if (list) list.scrollTop = list.scrollHeight;
window.addEventListener("message", (e) => {
  if (e.data.type !== "live" || !list) return;
  // Follow the newest step, unless the reader has scrolled up.
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  list.innerHTML = e.data.html;
  document.getElementById("live-count").textContent = e.data.count;
  if (atEnd) list.scrollTop = list.scrollHeight;
});
document.querySelectorAll("[data-diff]").forEach((b) => b.onclick = () => vscode.postMessage({ type: "diff", file: b.dataset.diff }));
</script></body></html>`;
}
