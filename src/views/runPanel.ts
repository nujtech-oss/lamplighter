// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { git } from "../core/git";
import type { RunRecord } from "../core/types";
import { checksHtml } from "./checks";
import { BASE_CSS, esc, nonce } from "./html";

export interface RunPanelHost {
  runAgain(rec: RunRecord): Promise<void>;
  fixConflicts(rec: RunRecord): Promise<void>;
  /** Record what the person decided about this run's result. */
  resolve(rec: RunRecord, resolution: NonNullable<RunRecord["resolution"]>): Promise<void>;
}

interface FileChange {
  status: string;
  file: string;
}

const panels = new Map<string, vscode.WebviewPanel>();
const handlers = new Map<string, vscode.Disposable>();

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

export async function showRun(rec: RunRecord, host: RunPanelHost): Promise<void> {
  let panel = panels.get(rec.id);
  if (panel) {
    panel.reveal();
  } else {
    panel = vscode.window.createWebviewPanel("lamplighter.run", `Run: ${rec.loop}`, vscode.ViewColumn.Active, { enableScripts: true });
    panels.set(rec.id, panel);
    panel.onDidDispose(() => {
      panels.delete(rec.id);
      handlers.get(rec.id)?.dispose();
      handlers.delete(rec.id);
    });
  }
  const p = panel;
  const files = await changes(rec);
  const branchExists = rec.repoRoot && rec.branch ? (await git(rec.repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${rec.branch}`])).code === 0 : false;
  const wtExists = rec.worktree ? await exists(rec.worktree) : false;
  const hasRemote = rec.repoRoot ? (await git(rec.repoRoot, ["remote", "get-url", "origin"])).code === 0 : false;
  const pushed = rec.repoRoot && rec.branch && hasRemote ? (await git(rec.repoRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${rec.branch}`])).code === 0 : false;
  const n = nonce();
  p.webview.html = runPageHtml(p.webview.cspSource, n, rec, files, { branchExists, wtExists, hasRemote, pushed });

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
        case "fix":
          return host.fixConflicts(rec);
        case "push": {
          if (!root || !rec.branch) return;
          const cwd = wtExists && rec.worktree ? rec.worktree : root;
          const r = await git(cwd, ["push", "--set-upstream", "origin", rec.branch]);
          if (r.code !== 0) return void vscode.window.showErrorMessage(`Push failed: ${r.stderr.trim()}`);
          await host.resolve(rec, "pushed");
          const pr = await prUrl(root, rec.branch);
          void vscode.window.showInformationMessage(`Pushed ${rec.branch}.`, ...(pr ? ["Open pull request"] : [])).then((c) => {
            if (c && pr) void vscode.env.openExternal(vscode.Uri.parse(pr));
          });
          return showRun({ ...rec, resolution: "pushed" }, host);
        }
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

/** "Create pull request" page for a pushed branch, for GitHub remotes (https or ssh). */
async function prUrl(root: string, branch: string): Promise<string | undefined> {
  const url = (await git(root, ["remote", "get-url", "origin"])).stdout.trim();
  const m = /github\.com[:/]([^/]+)\/(.+?)(\.git)?$/.exec(url);
  return m ? `https://github.com/${m[1]}/${m[2]}/pull/new/${encodeURIComponent(branch)}` : undefined;
}

function duration(rec: RunRecord): string {
  if (!rec.finishedAt) return "still running";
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

export function runPageHtml(csp: string, n: string, rec: RunRecord, files: FileChange[], s: { branchExists: boolean; wtExists: boolean; hasRemote: boolean; pushed: boolean }): string {
  const pill = rec.status === "succeeded" ? "on" : rec.status === "failed" ? "failed" : rec.status === "held" ? "held" : "manual";
  const conflicts = (rec.guardFindings ?? []).some((f) => f.guard === "conflict" && f.severity === "block");
  const done = rec.resolution;
  const canAct = !done && (s.branchExists || s.wtExists) && files.length > 0;
  const findings = (rec.guardFindings ?? [])
    .map((f) => `<div class="issue ${f.severity === "block" ? "error" : "warn"}"><div class="msg"><div>${esc(f.message)}</div>${f.file ? `<div class="fix mono">${esc(f.file)}${f.line ? `:${f.line}` : ""}</div>` : ""}</div></div>`)
    .join("");
  const fileRows = files
    .map((f) => `<tr><td class="st st-${esc(f.status)}">${esc(f.status)}</td><td class="mono">${esc(f.file)}</td><td class="act"><button data-diff="${esc(f.file)}">Diff</button></td></tr>`)
    .join("");
  const next =
    rec.status === "failed"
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
<header class="top"><div class="title"><h1>${esc(rec.loop)} <span class="pill ${pill}">${esc(HEADLINE[rec.status])}</span>${done ? ` <span class="pill manual">${esc(done)}</span>` : ""}</h1>
<div class="sub">${esc(new Date(rec.startedAt).toLocaleString())} · ${esc(duration(rec))}${rec.costUsd !== undefined ? ` · $${rec.costUsd.toFixed(2)}` : ""} · ${esc(rec.agent)}</div></div>
<div class="actions"><button id="again">↻ Run again</button></div></header>

<section class="card"><div class="head"><h2>${rec.status === "failed" || rec.status === "skipped" ? "Why" : "What happened"}</h2></div>
<div class="summary">${esc(rec.reason ?? "")}</div>
${rec.summary && rec.summary !== rec.reason ? `<h2 style="margin-top:14px">Agent's summary</h2><div class="summary">${esc(rec.summary)}</div>` : ""}
<div class="help" style="margin-top:10px">${esc(next)}</div>
${findings ? `<div class="issues">${findings}</div>` : ""}
${rec.errorOutput ? `<details style="margin-top:12px"><summary>Agent error output</summary><pre class="out">${esc(rec.errorOutput)}</pre></details>` : ""}
</section>

${checksHtml(rec)}

${
  files.length
    ? `<section class="card"><div class="head"><h2>Changes</h2><span class="sub">${files.length} file${files.length === 1 ? "" : "s"}</span></div>
<table class="files">${fileRows}</table>
<div class="row" style="margin-top:14px">
${canAct ? `<button class="primary" id="keep">Mark reviewed</button>` : ""}
${canAct && s.hasRemote && !s.pushed && s.branchExists ? `<button id="push">Push branch</button>` : ""}
${conflicts && !done ? `<button id="fix">Let the agent fix the conflicts</button>` : ""}
${s.wtExists ? `<button id="open">Open working copy</button>` : ""}
${canAct ? `<button class="danger" id="discard">Discard</button>` : ""}
</div></section>`
    : ""
}

<section class="card"><div class="head"><h2>Details</h2></div><div class="kv">
<div>Run id</div><div class="mono">${esc(rec.id)}</div>
${rec.branch ? `<div>Branch</div><div class="mono">${esc(rec.branch)}${s.branchExists ? "" : " (deleted)"}</div>` : ""}
${rec.worktree ? `<div>Working copy</div><div class="mono">${esc(rec.worktree)}${s.wtExists ? "" : " (removed)"}</div>` : ""}
${rec.startCommit ? `<div>Started from</div><div class="mono">${esc(rec.startCommit.slice(0, 10))}</div>` : ""}
${rec.inputTokens !== undefined ? `<div>Tokens</div><div>${rec.inputTokens.toLocaleString()} in · ${(rec.outputTokens ?? 0).toLocaleString()} out</div>` : ""}
${rec.exitCode !== undefined ? `<div>Exit code</div><div>${rec.exitCode}</div>` : ""}
</div></section>
<div class="footer">Lamplighter, powered by Nujtech</div>
</div>
<script nonce="${n}">
const vscode = acquireVsCodeApi();
const on = (id, msg) => { const el = document.getElementById(id); if (el) el.onclick = () => vscode.postMessage(msg); };
on("again", { type: "again" }); on("keep", { type: "keep" }); on("push", { type: "push" }); on("fix", { type: "fix" });
on("open", { type: "openFolder" }); on("discard", { type: "discard" });
document.querySelectorAll("[data-diff]").forEach((b) => b.onclick = () => vscode.postMessage({ type: "diff", file: b.dataset.diff }));
</script></body></html>`;
}
