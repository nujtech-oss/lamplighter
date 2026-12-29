// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import type { WorkItem } from "../core/agentWork";
import type { Risk } from "../core/risk";
import { KEEP_DISCARDED_DAYS } from "../core/workDecisions";
import { BASE_CSS, esc } from "./html";

const LEVEL = { high: ["failed", "Look closely"], medium: ["held", "Check"], low: ["manual", "Minor"] } as const;

export function riskPill(risk: Risk): string {
  const [cls, text] = risk.reasons.length ? LEVEL[risk.level] : ["manual", "No flags"];
  return `<span class="pill ${cls}">${text}</span>`;
}

export function riskList(risk: Risk): string {
  if (!risk.reasons.length) return `<div class="help">Nothing stood out: no workflow, dependency, sign-in or migration changes, no tests removed, and no secrets found. That says where to look, not that the change is right.</div>`;
  return `<div class="issues" style="margin-top:0">${risk.reasons.map((r) => `<div class="issue ${r.points >= 40 ? "error" : "warn"}"><div class="msg">${esc(r.message)}</div></div>`).join("")}</div>`;
}

export function lineCount(i: Pick<WorkItem, "files">): string {
  const sum = (k: "additions" | "deletions") => i.files.reduce((n, f) => n + f[k], 0).toLocaleString("en-US");
  return `+${sum("additions")} −${sum("deletions")}`;
}

const CHECKS = { pass: "Checks pass", fail: "Checks fail", pending: "Checks are running", none: "No checks" } as const;

/** One piece of an agent's work: why to look closely, what changed, and what to do with it. */
export function workPageHtml(csp: string, n: string, i: WorkItem, s: { github: boolean }): string {
  const d = i.decision;
  const pr = i.pr;
  const canOpenPr = !d && !pr && s.github && !i.leaks;
  const canApprove = !d && !!pr && !i.leaks;
  const button = (id: string, text: string, cls = "") => `<button ${cls ? `class="${cls}" ` : ""}data-do="${id}">${text}</button>`;
  const rows = i.files
    .slice(0, 300)
    .map((f) => `<tr><td class="st st-${esc(f.kind)}">${esc(f.kind)}</td><td class="mono">${esc(f.path)}</td><td class="sub" style="white-space:nowrap;text-align:right">${f.binary ? "binary" : `+${f.additions} −${f.deletions}`}</td><td class="act">${f.binary ? "" : `<button data-diff="${esc(f.path)}">Diff</button>`}</td></tr>`)
    .join("");
  const buttons = [
    canOpenPr ? button("pr", "Open pull request", "primary") : "",
    canApprove ? button("approve", "Approve on GitHub", "primary") : "",
    pr ? button("view", "View on GitHub") : "",
    d ? "" : button("reviewed", "Mark reviewed", canOpenPr || canApprove ? "" : "primary"),
    i.worktree ? button("open", "Open working copy") : "",
    !d && (pr || i.local) ? button("discard", "Discard", "danger") : "",
  ].filter(Boolean);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${n}';">
<style>${BASE_CSS}</style></head><body><div class="wrap">
<header class="top"><div class="title"><h1>${esc(i.title)}</h1>
<div class="sub">${riskPill(i.risk)} ${esc([i.agent, i.repo, pr ? `#${pr.number}${pr.draft ? " (draft)" : ""}` : i.local ? "branch" : "branch on GitHub", `changed ${new Date(i.updatedAt).toLocaleString()}`].join(" · "))}</div></div>
<div class="actions">${button("refresh", "↻ Refresh")}</div></header>
${d ? `<div class="issues"><div class="issue info"><div class="msg"><div>${esc(d.outcome)}.</div>${d.note ? `<div class="fix">${esc(d.note)}</div>` : ""}</div>${button("undo", "Undo")}</div></div>` : ""}

<section class="card"><div class="head"><h2>Where to look</h2>${pr ? `<span class="sub">${CHECKS[pr.checks]}</span>` : ""}</div>${riskList(i.risk)}
${i.leaks && !d ? `<div class="help" style="margin-top:10px">Lamplighter does not push or approve work that looks like it holds a secret.${pr || !i.local ? " It is on GitHub already, so if the key is real, replace it." : ""}</div>` : ""}</section>

${i.summary ? `<section class="card"><div class="head"><h2>${pr ? "What the pull request says" : "What the commits say"}</h2></div><div class="summary">${esc(i.summary)}</div></section>` : ""}

<section class="card"><div class="head"><h2>Changes</h2><span class="sub">${i.files.length} file${i.files.length === 1 ? "" : "s"} · ${lineCount(i)}</span></div>
<table class="files">${rows}</table>${i.files.length > 300 ? `<div class="help">And ${i.files.length - 300} more files.</div>` : ""}
<div class="row" style="margin-top:14px">${buttons.join("\n")}</div>
${!d && (pr || i.local) ? `<div class="help" style="margin-top:8px">Discard ${[pr ? "closes the pull request" : "", i.local ? `removes the local branch${i.worktree ? " and its working copy" : ""}, kept for ${KEEP_DISCARDED_DAYS} days so you can undo it` : ""].filter(Boolean).join(" and ")}.</div>` : ""}</section>

${d ? "" : `<section class="card"><div class="head"><h2><label for="note">Send it back</label></h2></div>
<textarea id="note" rows="3" placeholder="What should change?"></textarea>
<div class="row" style="margin-top:10px"><button data-do="back">${pr ? "Request changes on GitHub" : "Copy a prompt for the agent"}</button></div>
<div class="help">${pr ? "Your note is posted on the pull request, under your name. Some agents only answer when it names them, for example @copilot or @claude." : "The prompt holds your note, the branch and the points above. Paste it into the agent that made this, or any other."}</div></section>`}

<section class="card"><div class="head"><h2>Details</h2></div><div class="kv">
<div>Branch</div><div class="mono">${esc(i.branch)}</div>
<div>Goes into</div><div class="mono">${esc(i.base)}</div>
<div>Commit</div><div class="mono">${esc(i.head.slice(0, 10))}</div>
<div>Repo</div><div class="mono">${esc(i.root)}</div>
${i.worktree ? `<div>Working copy</div><div class="mono">${esc(i.worktree)}</div>` : ""}
${pr ? `<div>Opened by</div><div>${esc(pr.author)}</div>` : ""}
</div></section>
<div class="footer">Lamplighter, powered by Nujtech</div>
</div>
<script nonce="${n}">
const vscode = acquireVsCodeApi();
const note = document.getElementById("note");
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-do], [data-diff]");
  if (!b) return;
  if (b.dataset.diff !== undefined) return vscode.postMessage({ type: "diff", file: b.dataset.diff });
  vscode.postMessage({ type: b.dataset.do, note: note ? note.value : "" });
});
window.addEventListener("message", (e) => { if (e.data.type === "busy") for (const b of document.querySelectorAll("[data-do]")) b.disabled = e.data.on; });
</script></body></html>`;
}
