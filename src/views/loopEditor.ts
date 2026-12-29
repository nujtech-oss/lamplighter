// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import * as path from "node:path";
import * as vscode from "vscode";
import { renderBranchName } from "../core/branchName";
import { describeCron, nextRuns } from "../core/cron";
import { parseLoopFile, updateLoopText, type LoopEdit } from "../core/loopFile";
import { loopLocation } from "../core/loopPaths";
import type { PreflightIssue } from "../core/preflight";
import { presetFromCron } from "../core/schedulePresets";
import { BASE_CSS, esc, nonce } from "./html";

export interface LoopEditorHost {
  /** Checks for a loop file, with the scheduler state filled in. */
  check(file: string): Promise<PreflightIssue[]>;
  runNow(file: string): Promise<void>;
  fixAction(file: string, issue: PreflightIssue): Promise<void>;
  duplicate(file: string): Promise<void>;
  remove(file: string): Promise<void>;
  archive(file: string): Promise<void>;
  restore(file: string): Promise<void>;
  /** The form was shown for this file, so a later text view of it is the user's choice. */
  formShown(file: string): void;
  /** The user asked for the text view. */
  textChosen(file: string): void;
  openInstructions(file: string, instructions: string): Promise<void>;
}

/**
 * Opens `.lamplighter/*.loop.md` as a settings form inside the editor. The file stays the source of
 * truth: every change is written back as an edit to the text, keeping comments and key order, so
 * undo, git diff and "Open as text" all keep working.
 */
export class LoopEditorProvider implements vscode.CustomTextEditorProvider {
  static readonly viewType = "lamplighter.loopEditor";

  constructor(private readonly host: LoopEditorHost) {}

  async resolveCustomTextEditor(doc: vscode.TextDocument, panel: vscode.WebviewPanel): Promise<void> {
    panel.webview.options = { enableScripts: true };
    this.host.formShown(doc.uri.fsPath);
    const archived = loopLocation(doc.uri.fsPath) === "archived";
    const n = nonce();
    panel.webview.html = loopEditorPage(panel.webview.cspSource, n);

    let timer: NodeJS.Timeout | undefined;
    const post = async () => {
      const r = parseLoopFile(doc.getText(), path.basename(doc.uri.fsPath, ".loop.md"));
      const issues = doc.isUntitled ? [] : await this.host.check(doc.uri.fsPath).catch((e: Error) => [{ level: "error", message: e.message } as PreflightIssue]);
      let next: string[] = [];
      let describe = "";
      let branchPreview = "";
      if (r.loop) {
        describe = describeCron(r.loop.schedule);
        if (r.loop.schedule !== "manual") next = nextRuns(r.loop.schedule, new Date(), 5).map((d) => d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }));
        try {
          branchPreview = renderBranchName(r.loop.branchTemplate, { loop: r.loop.name, agent: r.loop.agent, id: "a1b2c3d4", now: new Date(), ticket: "ABC-123" });
        } catch (e) {
          branchPreview = `(${(e as Error).message})`;
        }
      }
      void panel.webview.postMessage({
        type: "state",
        file: path.basename(doc.uri.fsPath),
        loop: r.loop,
        preset: r.loop ? presetFromCron(r.loop.schedule) : undefined,
        errors: r.errors,
        issues,
        next,
        describe,
        branchPreview,
        archived,
      });
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void post(), 150);
    };

    const subs = [
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.toString() === doc.uri.toString()) schedule();
      }),
      vscode.workspace.onDidSaveTextDocument((d) => {
        if (d.uri.toString() === doc.uri.toString()) schedule();
      }),
      panel.onDidChangeViewState(() => panel.visible && schedule()),
    ];
    panel.onDidDispose(() => subs.forEach((s) => s.dispose()));

    panel.webview.onDidReceiveMessage(async (m: { type: string; edits?: LoopEdit[]; prompt?: string; name?: string; issue?: PreflightIssue }) => {
      const file = doc.uri.fsPath;
      switch (m.type) {
        case "ready":
          return post();
        case "edit": {
          const text = updateLoopText(doc.getText(), m.edits ?? [], m.prompt);
          if (text === doc.getText()) return;
          const edit = new vscode.WorkspaceEdit();
          edit.replace(doc.uri, new vscode.Range(0, 0, doc.lineCount, 0), text);
          await vscode.workspace.applyEdit(edit);
          await doc.save();
          return;
        }
        case "action":
          switch (m.name) {
            case "runNow":
              if (doc.isDirty) await doc.save();
              return this.host.runNow(file);
            case "openText":
              this.host.textChosen(file);
              return void vscode.commands.executeCommand("vscode.openWith", doc.uri, "default");
            case "archive":
              if (doc.isDirty) await doc.save();
              return this.host.archive(file);
            case "restore":
              if (doc.isDirty) await doc.save();
              return this.host.restore(file);
            case "duplicate":
              return this.host.duplicate(file);
            case "delete":
              return this.host.remove(file);
            case "instructions": {
              const r = parseLoopFile(doc.getText());
              return this.host.openInstructions(file, r.loop?.instructionsFile ?? ".lamplighter/instructions.md");
            }
            case "fix":
              if (m.issue) await this.host.fixAction(file, m.issue);
              return post();
            case "recheck":
              return post();
          }
      }
    });
  }
}

export function loopEditorPage(csp: string, n: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${BASE_CSS}</style></head>
<body><div class="wrap" id="app"><p class="sub">Loading loop…</p></div>
<script nonce="${n}">${SCRIPT}</script></body></html>`;
}

// The form. Plain DOM, no framework, so it loads instantly and works in every VS Code fork.
const SCRIPT = `
const vscode = acquireVsCodeApi();
const $ = (s) => document.querySelector(s);
const esc = ${esc.toString()};
let S = null;
// Advanced settings stay as the person left them, across redraws and reopening the editor.
let advOpen = !!(vscode.getState() || {}).advOpen;
const advSummary = (L) => [ 'branch from ' + L.baseBranch, L.worktree.enabled ? 'separate copy' : 'works in place', 'compaction ' + L.compaction ].join(' · ');
let typing = {};

function send(edits, prompt) { vscode.postMessage({ type: "edit", edits, prompt }); }
function act(name, extra) { vscode.postMessage(Object.assign({ type: "action", name }, extra || {})); }
function set(path, value) { send([{ path, value }]); }

const AGENTS = [["claude-code","Claude Code"],["codex","Codex (early)"],["copilot","GitHub Copilot (early)"],["cursor","Cursor (early)"]];
const DAYS = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];

function sw(id, label, checked, help, disabled) {
  return '<label class="switch"><input type="checkbox" id="'+id+'" '+(checked?'checked':'')+' '+(disabled?'disabled':'')+'><span>'+label+'</span></label>'+(help?'<div class="help">'+help+'</div>':'');
}
function opt(v, l, cur) { return '<option value="'+v+'" '+(v===cur?'selected':'')+'>'+esc(l)+'</option>'; }

function cronFrom(kind, time, days, minute, custom) {
  const [h, m] = (time || "09:00").split(":").map(Number);
  if (kind === "manual") return "manual";
  if (kind === "hourly") return (Number(minute)||0) + " * * * *";
  if (kind === "daily") return m + " " + h + " * * *";
  if (kind === "weekdays") return m + " " + h + " * * 1-5";
  if (kind === "weekly") return m + " " + h + " * * " + (days.length ? days.join(",") : "1");
  return (custom || "").trim() || "manual";
}
function scheduleNow() {
  const kind = $("#sk").value;
  const days = [...document.querySelectorAll(".days input:checked")].map((i) => Number(i.value));
  return cronFrom(kind, $("#st") && $("#st").value, days, $("#sm") && $("#sm").value, $("#sc") && $("#sc").value);
}

function render() {
  const app = $("#app");
  if (!S) return;
  const focused = document.activeElement && document.activeElement.id;
  if (!S.loop) {
    app.innerHTML = '<header class="top"><div class="title"><h1>'+esc(S.file)+'</h1><div class="sub">This loop file has problems the form cannot show.</div></div>'+
      '<div class="actions"><button class="primary" id="a-text">Open as text</button></div></header>'+
      '<div class="issues">'+S.errors.map((e)=>'<div class="issue error"><div class="msg">'+esc(e)+'</div></div>').join("")+'</div>';
    $("#a-text").onclick = () => act("openText");
    return;
  }
  const L = S.loop, P = S.preset;
  const status = S.archived ? ['off','Archived'] : !L.enabled ? ['off','Paused'] : L.schedule === 'manual' ? ['manual','Manual'] : ['on','Active'];
  const hasErr = S.issues.some((i) => i.level === 'error');
  const issues = S.issues.map((i, k) =>
    '<div class="issue '+i.level+'"><div class="msg"><div>'+esc(i.message)+'</div>'+(i.fix?'<div class="fix">'+esc(i.fix)+'</div>':'')+'</div>'+
    (i.action?'<button data-fix="'+k+'">'+({createInstructions:'Create file',turnOnScheduler:'Turn on scheduler',registerRepo:'Add repo',useBranch:'Use '+esc(i.actionArg||''),moveToRepo:'Move into a repo'}[i.action])+'</button>':'')+'</div>').join('');

  const kind = P.kind;
  const time = P.time || '09:00';
  let when = '<select id="sk">'+opt('manual','Only when I press Run now',kind)+opt('hourly','Every hour',kind)+opt('daily','Every day',kind)+opt('weekdays','Every weekday (Mon–Fri)',kind)+opt('weekly','On chosen days',kind)+opt('custom','Custom (cron)',kind)+'</select>';
  if (kind === 'daily' || kind === 'weekdays' || kind === 'weekly') when += ' <span class="sub">at</span> <input type="time" id="st" value="'+time+'">';
  if (kind === 'hourly') when += ' <span class="sub">at minute</span> <input type="number" id="sm" min="0" max="59" value="'+(P.minute||0)+'">';
  let days = '';
  if (kind === 'weekly') days = '<div class="days full" style="grid-column:2">'+[1,2,3,4,5,6,0].map((d)=>'<label><input type="checkbox" value="'+d+'" '+(P.days.includes(d)?'checked':'')+'>'+DAYS[d]+'</label>').join('')+'</div>';
  const custom = kind === 'custom' ? '<label>Cron expression</label><div><input type="text" id="sc" class="mono" value="'+esc(P.cron)+'" placeholder="*/30 9-17 * * 1-5"><div class="help">Five fields: minute hour day month weekday, in local time.</div></div>' : '';
  const nextList = S.next.length ? '<ul class="next">'+S.next.map((t)=>'<li>'+esc(t)+'</li>').join('')+'</ul>' : '';

  const perm = L.permissions;
  const permHelp = {"read-only":"Reads and reports. Cannot change files.","edit":"Changes files in its own worktree. Runs only the commands listed below.","full":"Runs any command without asking. Use only in a throwaway or sandboxed repo."}[perm];

  app.innerHTML =
  '<header class="top"><div class="title"><h1>'+esc(L.name)+' <span class="pill '+status[0]+'">'+status[1]+'</span></h1>'+
    '<input type="text" id="desc" value="'+esc(L.description)+'" placeholder="What this loop does, in one line"></div>'+
    (S.archived
      ? '<div class="actions"><button class="primary" id="a-restore">Restore</button><button id="a-text">Open as text</button><button class="danger" id="a-del">Delete</button></div></header>'
      : '<div class="actions"><button class="primary" id="a-run" '+(hasErr?'disabled title="Fix the problems below first"':'')+'>▶ Run now</button>'+
        '<button id="a-pause">'+(L.enabled?'Pause':'Resume')+'</button><button id="a-dup">Duplicate</button><button id="a-text">Open as text</button><button id="a-archive" title="Stop it running and move it to Archived. You can restore it later.">Archive</button><button class="danger" id="a-del">Delete</button></div></header>')+
  (issues?'<div class="issues">'+issues+'</div>':'')+

  '<section class="card"><div class="head"><h2>Task</h2><span class="sub">What the agent is asked to do each run</span></div>'+
    '<textarea class="prompt" id="prompt" spellcheck="true">'+esc(L.prompt)+'</textarea>'+
    '<div class="help">Every run also reads the project instructions in <span class="mono">'+esc(L.instructionsFile)+'</span>. <button class="link" id="a-instr">Open instructions</button></div></section>'+

  '<section class="card"><div class="head"><h2>When</h2><span class="sub">'+esc(S.describe)+'</span></div><div class="grid">'+
    '<label>Runs</label><div class="row">'+when+'</div>'+days+custom+
    (nextList?'<label>Next runs</label><div>'+nextList+'</div>':'')+
  '</div></section>'+

  '<section class="card"><div class="head"><h2>Agent</h2><span class="sub">Who does the work, and what it may do alone</span></div><div class="grid">'+
    '<label>Agent</label><div class="row"><select id="agent">'+AGENTS.map(([v,l])=>opt(v,l,L.agent)).join('')+'</select><input type="text" id="model" value="'+esc(L.model)+'" placeholder="Model (optional)" style="width:200px"></div>'+
    (L.agent === 'claude-code' ? '' : '<label></label><div class="help">Early support. This agent does not report its cost to Lamplighter, so the weekly spend limit has no effect. Use the runs-per-day limit.</div>')+
    '<label>At its usage limit</label><div><div class="row">'+AGENTS.filter(([v])=>v!==L.agent).map(([v,l])=>'<label class="tick"><input type="checkbox" class="fb" value="'+v+'" '+(L.fallback.includes(v)?'checked':'')+'> '+l+'</label>').join('')+'</div>'+
      '<div class="help">'+(L.fallback.length?'Hands the run to '+L.fallback.map((a)=>(AGENTS.find(([v])=>v===a)||[a,a])[1]).join(', then ')+', with the same working copy and permissions.':'Tick an agent to take over when this one stops on its usage limit. Otherwise the run fails and waits for the next time.')+'</div></div>'+
    '<label>Permissions</label><div><span class="seg">'+[["read-only","Read only"],["edit","Edit files"],["full","Full access"]].map(([v,l])=>'<label><input type="radio" name="perm" value="'+v+'" '+(perm===v?'checked':'')+'>'+l+'</label>').join('')+'</span><div class="help">'+permHelp+'</div></div>'+
    (perm!=='full'?'<label>Allowed commands</label><div><textarea id="cmds" rows="3" class="mono" placeholder="npm test&#10;npm run lint">'+esc(L.allowCommands.join("\\n"))+'</textarea><div class="help">One per line. The agent may run these (and anything starting with them) without asking.</div></div>':'')+
  '</div></section>'+

  '<section class="card"><div class="head"><h2>Safety and limits</h2><span class="sub">Checked before and after every run, so nothing unsafe is committed or pushed</span></div><div class="grid">'+
    '<label>Checks</label><div style="display:flex;flex-direction:column;gap:8px">'+
      sw('g1','Block leaked secrets and keys',L.guards.secretScan)+
      sw('g2','Block packages that do not exist',L.guards.packageCheck)+
      sw('g3','Check for merge conflicts before pushing',L.guards.conflictCheck)+'</div>'+
    '<label>Runs per day</label><div><input type="number" id="mpd" min="0" value="'+L.budget.maxRunsPerDay+'"></div>'+
    '<label>Spend per week</label><div class="row"><span>$</span><input type="number" id="usd" min="0" step="1" value="'+L.budget.maxUsdPerWeek+'"><span class="sub">0 means no limit</span></div>'+
    '<label>Plan limits</label><div>'+sw('wait','Wait when a scheduled run would not fit in what is left of the plan',L.budget.waitForLimit,'It starts as soon as there is room. Works with Claude Code and Codex, which report their limits. Run now never waits.')+
      (L.budget.waitForLimit?'<div class="row" style="margin-top:8px"><span>Keep</span><input type="number" id="free" min="0" max="90" step="5" value="'+L.budget.keepFree+'"><span>% of each limit free for my own work</span></div>':'')+'</div>'+
    '<label>Tokens per run</label><div><div class="row"><input type="number" id="tok" min="0" step="10000" value="'+L.budget.maxTokensPerRun+'"><span class="sub">0 means no limit</span></div><div class="help">'+(L.agent === 'claude-code' ? 'Stops the agent part-way and keeps its unfinished work for you. Claude Code uses 25,000 to 40,000 before it starts on the task.' : 'This agent reports tokens only at the end, so going over is noted after the run, not stopped.')+'</div></div>'+
    '<label>After a run</label><div style="display:flex;flex-direction:column;gap:8px">'+
      sw('gc','Commit the changes',L.git.commit)+
      sw('gp','Push the branch',L.git.push,'',!L.git.commit)+
      sw('gpr','Open a pull request',L.git.openPr,'Needs the GitHub CLI (gh).',!L.git.push)+'</div>'+
  '</div></section>'+

  '<details class="card advanced" id="adv"'+(advOpen?' open':'')+'><summary><h2>Advanced</h2><span class="sub">'+esc(advSummary(L))+'</span></summary><div class="grid">'+
    '<label>Start from branch</label><div><input type="text" id="base" class="mono" value="'+esc(L.baseBranch)+'" style="width:220px"></div>'+
    '<label>New branch name</label><div><input type="text" id="btpl" class="mono" value="'+esc(L.branchTemplate)+'"><div class="help">Example: <span class="mono">'+esc(S.branchPreview)+'</span>. Placeholders: {loop} {date} {time} {id} {agent} {ticket}</div></div>'+
    '<label></label><div>'+sw('wt','Work in a separate copy (worktree), so my files are never touched',L.worktree.enabled)+'</div>'+
    '<label>Never write to</label><div><input type="text" id="prot" class="mono" value="'+esc(L.git.protectedBranches.join(", "))+'"></div>'+
    '<label>Stop after</label><div class="row"><input type="date" id="end" value="'+esc(L.endDate)+'" style="width:170px"><span class="help">Optional last day.</span></div>'+
    '<label></label><div>'+sw('peak','Skip the provider\\'s busy hours',L.budget.skipPeakHours)+'</div>'+
    '<label></label><div>'+sw('plan','Use my plan only',L.billing==='subscription','Ignores API keys set on this computer, so a run is never billed by the token.')+'</div>'+
    '<label>Context compaction</label><div class="row"><select id="comp">'+[["early","Early (saves tokens)"],["default","Default"],["late","Late"],["off","Off"]].map(([v,l])=>opt(v,l,L.compaction)).join('')+'</select></div>'+
  '</div></details>'+
  '<div class="footer">Saved to <span class="mono">'+esc(S.file)+'</span> as you go · Lamplighter, powered by Nujtech</div>';

  // Wire up.
  const on = (id, fn) => { const el = $("#"+id); if (el) el.onclick = fn; };
  on("a-run", () => act("runNow"));
  on("a-pause", () => set(["enabled"], !L.enabled));
  on("a-dup", () => act("duplicate"));
  on("a-text", () => act("openText"));
  on("a-archive", () => act("archive"));
  on("a-restore", () => act("restore"));
  $("#adv").ontoggle = (e) => { advOpen = e.target.open; vscode.setState(Object.assign({}, vscode.getState() || {}, { advOpen })); };
  on("a-del", () => act("delete"));
  $("#a-instr").onclick = () => act("instructions");
  document.querySelectorAll("[data-fix]").forEach((b) => b.onclick = () => act("fix", { issue: S.issues[Number(b.dataset.fix)] }));

  const text = (id, fn, delay) => { const el = $("#"+id); if (!el) return; let t; el.oninput = () => { typing[id] = true; clearTimeout(t); t = setTimeout(() => { typing[id] = false; fn(el.value); }, delay || 600); }; el.onchange = () => { clearTimeout(t); typing[id] = false; fn(el.value); }; };
  text("desc", (v) => set(["description"], v || undefined));
  text("prompt", (v) => send([], v), 900);
  text("model", (v) => set(["model"], v || undefined));
  text("base", (v) => v.trim() && set(["baseBranch"], v.trim()));
  text("btpl", (v) => v.trim() && set(["branch"], v.trim()));
  text("prot", (v) => set(["git","protectedBranches"], v.split(",").map((s) => s.trim()).filter(Boolean)));
  text("cmds", (v) => { const l = v.split("\\n").map((s) => s.trim()).filter(Boolean); set(["allowCommands"], l.length ? l : undefined); }, 900);
  const num = (id, path) => text(id, (v) => v !== "" && set(path, Math.max(0, Number(v))));
  num("mpd", ["budget","maxRunsPerDay"]); num("usd", ["budget","maxUsdPerWeek"]); num("tok", ["budget","maxTokensPerRun"]);
  $("#plan").onchange = (e) => set(["billing"], e.target.checked ? "subscription" : undefined);
  $("#end").onchange = (e) => set(["endDate"], e.target.value || undefined);
  const sch = () => set(["schedule"], scheduleNow());
  $("#sk").onchange = () => {
    const k = $("#sk").value;
    const t = (S.preset.time || "09:00").split(":").map(Number);
    set(["schedule"], cronFrom(k, (S.preset.time || "09:00"), S.preset.days && S.preset.days.length ? S.preset.days : [1], S.preset.minute || 0, k === "custom" ? (S.loop.schedule === "manual" ? t[1] + " " + t[0] + " * * 1-5" : S.loop.schedule) : ""));
  };
  if ($("#st")) $("#st").onchange = sch;
  if ($("#sm")) $("#sm").onchange = sch;
  if ($("#sc")) text("sc", () => sch(), 900);
  document.querySelectorAll(".days input").forEach((i) => i.onchange = sch);
  // An agent can't take over from itself, so it leaves the list when it becomes the main one.
  const fall = (l) => ({ path: ["fallback"], value: l.length ? l : undefined });
  $("#agent").onchange = (e) => send([{ path: ["agent"], value: e.target.value }, fall(L.fallback.filter((a) => a !== e.target.value))]);
  // New ones go last, so the order already in the file is kept.
  document.querySelectorAll("input.fb").forEach((c) => c.onchange = () => send([fall(c.checked ? L.fallback.concat(c.value) : L.fallback.filter((a) => a !== c.value))]));
  $("#comp").onchange = (e) => set(["compaction"], e.target.value);
  document.querySelectorAll('input[name=perm]').forEach((r) => r.onchange = () => set(["permissions"], r.value));
  const tog = (id, path, extra) => { $("#"+id).onchange = (e) => send([{ path, value: e.target.checked }].concat(extra ? extra(e.target.checked) : [])); };
  tog("wt", ["worktree","enabled"]);
  tog("gc", ["git","commit"], (on) => on ? [] : [{ path: ["git","push"], value: false }, { path: ["git","openPr"], value: false }]);
  tog("gp", ["git","push"], (on) => on ? [] : [{ path: ["git","openPr"], value: false }]);
  tog("gpr", ["git","openPr"]);
  tog("wait", ["budget","waitForLimit"]);
  text("free", (v) => v !== "" && set(["budget","keepFree"], Math.min(90, Math.max(0, Number(v)))));
  tog("peak", ["budget","skipPeakHours"]);
  tog("g1", ["guards","secretScan"]); tog("g2", ["guards","packageCheck"]); tog("g3", ["guards","conflictCheck"]);

  if (focused && $("#"+focused)) { const el = $("#"+focused); el.focus(); if (el.setSelectionRange && typeof el.value === "string" && el.type !== "number" && el.type !== "time" && el.type !== "date") { const n = el.value.length; try { el.setSelectionRange(n, n); } catch (e) {} } }
}

window.addEventListener("message", (e) => {
  if (e.data.type !== "state") return;
  // Don't redraw under someone who is typing; the next state after they pause will.
  if (Object.values(typing).some(Boolean)) { S = e.data; return; }
  S = e.data;
  render();
});
vscode.postMessage({ type: "ready" });
`;
