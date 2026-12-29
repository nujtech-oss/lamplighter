// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { AGENT_CLI } from "../core/agentPath";
import type { WorkItem } from "../core/agentWork";
import { windowLabel, type LimitForecast } from "../core/limits";
import type { RunRecord } from "../core/types";
import { runNotice } from "./inbox";
import { esc } from "./html";
import { lineCount, riskPill } from "./workPage";
import { ago, loopStats, whenShort } from "./rowText";

export interface HomeLoop {
  name: string;
  file: string;
  repo?: string;
  agent: string;
  enabled: boolean;
  /** "Daily at 02:00", "Manual". */
  schedule: string;
  next?: Date;
  maxUsdPerWeek: number;
  /** Why it can't run, if it can't. */
  problem?: string;
  /** Held until it fits in a limit. */
  waiting?: { reason: string; until?: string };
}

export interface HomeData {
  schedulerOn: boolean;
  loops: HomeLoop[];
  /** Runs waiting for a decision, newest first. */
  review: RunRecord[];
  /** Branches and pull requests other agents left to review, riskiest first. */
  work: WorkItem[];
  /** Every recent run that is not archived, newest first. */
  runs: RunRecord[];
  /** Where the plans' limits stand; empty when no agent has said. */
  limits: LimitForecast[];
  copies: number;
  removable: number;
  now: Date;
}

export interface DayCount {
  date: Date;
  finished: number;
  /** Held by a check, or stopped by a person or a token limit. */
  held: number;
  failed: number;
}

const DAY_MS = 86_400_000;
export const CHART_DAYS = 14;

/** Runs per calendar day by how they ended, oldest day first. Skipped runs did nothing, so they are left out. */
export function runsPerDay(runs: RunRecord[], now: Date, days = CHART_DAYS): DayCount[] {
  const out: DayCount[] = [];
  for (let i = days - 1; i >= 0; i--) out.push({ date: new Date(now.getFullYear(), now.getMonth(), now.getDate() - i), finished: 0, held: 0, failed: 0 });
  for (const r of runs) {
    if (r.status === "running" || r.status === "skipped") continue;
    const d = new Date(r.startedAt);
    const day = out.find((x) => x.date.getFullYear() === d.getFullYear() && x.date.getMonth() === d.getMonth() && x.date.getDate() === d.getDate());
    if (!day) continue;
    if (r.status === "held" || r.stopped) day.held++;
    else if (r.status === "failed") day.failed++;
    else day.finished++;
  }
  return out;
}

const money = (n: number) => `$${n.toFixed(2)}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

const SERIES = [
  ["failed", "Failed"],
  ["held", "Held or stopped"],
  ["finished", "Finished"],
] as const;

function chart(runs: RunRecord[], now: Date): string {
  const days = runsPerDay(runs, now);
  const total = (d: DayCount) => d.finished + d.held + d.failed;
  const max = Math.max(4, ...days.map(total));
  const sum = (k: "finished" | "held" | "failed") => days.reduce((a, d) => a + d[k], 0);
  const label = (d: Date) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const bars = days
    .map((d) => {
      const parts = SERIES.filter(([k]) => d[k]).map(([k, name]) => `${d[k]} ${name.toLowerCase()}`);
      const text = `${label(d.date)}: ${parts.length ? parts.join(", ") : "no runs"}`;
      const segs = SERIES.filter(([k]) => d[k]).map(([k]) => `<i class="${k}" style="height:${((d[k] / max) * 100).toFixed(1)}%"></i>`).join("");
      return `<div class="day" title="${esc(text)}">${segs}</div>`;
    })
    .join("");
  const legend = [...SERIES].reverse().map(([k, name]) => `<span class="key"><i class="${k}"></i>${name} <b>${sum(k)}</b></span>`).join("");
  const spoken = days.filter(total).map((d) => `${label(d.date)}: ${total(d)}`).join(", ") || "no runs";
  return `<section class="card"><div class="head"><h2>Last ${CHART_DAYS} days</h2><span class="legend">${legend}</span></div>
<div class="chart" role="img" aria-label="Runs per day. ${esc(spoken)}">${bars}</div>
<div class="axis"><span>${esc(label(days[0]!.date))}</span><span>Today</span></div></section>`;
}

/** "resets Thu 19:20 · about 61% by then", or when it runs out if that comes first. */
function limitText(f: LimitForecast, now: Date): string {
  if (!f.resetsAt) return f.usedPct ? "" : "nothing used yet";
  const resets = `resets ${whenShort(new Date(f.resetsAt), now)}`;
  if (f.usedPct >= 100) return `${resets}, scheduled runs wait until then`;
  if (f.runsOutAt) return `at this pace full ${whenShort(new Date(f.runsOutAt), now)}, ${resets}`;
  return f.usedPct ? `${resets} · about ${Math.round(f.projectedPct)}% by then` : resets;
}

function limitsCard(d: HomeData): string {
  // A limit for one model that nobody has touched is noise.
  const shown = d.limits.filter((f) => !f.window.includes("-") || f.usedPct > 0);
  if (!shown.length) return "";
  const rows = shown.map((f) => {
    const cls = f.usedPct >= 100 ? "over" : f.runsOutAt ? "soon" : "";
    const name = `${AGENT_CLI[f.agent].label}, ${windowLabel(f.window)}`;
    return `<li><div class="grow"><div><b>${esc(name)}</b></div><div class="sub">${esc(limitText(f, d.now))}</div></div>
<div class="spend"><div class="meter" role="img" aria-label="${esc(name)}: ${Math.round(f.usedPct)}% used"><i class="${cls}" style="width:${Math.min(100, f.usedPct).toFixed(0)}%"></i></div><span class="sub">${Math.round(f.usedPct)}% used</span></div></li>`;
  });
  const oldest = Math.min(...shown.map((f) => f.readAt));
  return `<section class="card"><div class="head"><h2>Plan limits</h2><span class="sub">${d.now.getTime() - oldest < 60 * 60_000 ? "As your agents report them" : `Last reported ${esc(ago(new Date(oldest).toISOString(), d.now))} ago`}</span></div><ul class="list">${rows.join("")}</ul></section>`;
}

function loopRow(l: HomeLoop, d: HomeData): string {
  const s = loopStats(l.name, d.runs, d.now);
  const [cls, state] = l.problem ? ["failed", "Can't run"] : s.running ? ["manual", "Running"] : !l.enabled ? ["off", "Paused"] : !l.next ? ["manual", "Manual"] : !d.schedulerOn ? ["off", "Scheduler off"] : l.waiting ? ["manual", "Waiting"] : ["on", "Active"];
  const facts = [
    l.repo,
    l.schedule,
    l.enabled && l.next && d.schedulerOn ? `next ${whenShort(l.next, d.now)}` : "",
    s.last ? `last ${s.last.resolution ?? (s.last.stopped ? "stopped" : s.last.status)} ${ago(s.last.finishedAt ?? s.last.startedAt, d.now)}` : "not run yet",
  ].filter(Boolean);
  const pct = l.maxUsdPerWeek > 0 ? Math.min(100, (s.spentWeek / l.maxUsdPerWeek) * 100) : 0;
  const spend =
    l.maxUsdPerWeek > 0 && l.agent === "claude-code"
      ? `<div class="spend"><div class="meter"><i class="${pct >= 100 ? "over" : ""}" style="width:${pct.toFixed(0)}%"></i></div><span class="sub">${money(s.spentWeek)} of ${money(l.maxUsdPerWeek)} this week</span></div>`
      : s.spentWeek > 0
        ? `<div class="spend"><span class="sub">${money(s.spentWeek)} this week, no limit</span></div>`
        : `<div class="spend"></div>`;
  return `<li><div class="grow"><div><button class="link name" data-act="openLoop" data-arg="${esc(l.file)}">${esc(l.name)}</button> <span class="pill ${cls}">${esc(state)}</span></div>
<div class="sub">${esc(facts.join(" · "))}</div>${l.problem ? `<div class="problem">${esc(l.problem)}</div>` : l.waiting && l.enabled && d.schedulerOn ? `<div class="sub">${esc(`Waiting: ${l.waiting.reason}.${l.waiting.until ? ` Starts ${whenShort(new Date(l.waiting.until), d.now)}, or sooner if there is room.` : ""}`)}</div>` : ""}</div>${spend}
${l.problem ? `<button data-act="openLoop" data-arg="${esc(l.file)}">Fix</button>` : `<button data-act="runNow" data-arg="${esc(l.file)}" ${s.running ? "disabled" : ""}>Run now</button>`}</li>`;
}

function runRow(r: RunRecord, now: Date, button: string, primary = false): string {
  const text = r.summary && r.status === "succeeded" ? r.summary.split("\n").find((x) => x.trim()) ?? "" : r.status === "running" ? "running now" : runNotice(r).slice(r.loop.length + 1);
  const files = r.filesChanged ? ` · ${plural(r.filesChanged, "file")}` : "";
  return `<li><div class="grow"><div><b>${esc(r.loop)}</b> <span class="sub">${r.status === "running" ? "" : `${esc(ago(r.finishedAt ?? r.startedAt, now))}${esc(files)}`}${r.costUsd !== undefined ? ` · ${money(r.costUsd)}` : ""}</span></div><div class="sub">${esc(short(text.replace(/[*_`#]/g, "").trim(), 140))}</div></div>
<button ${primary ? 'class="primary" ' : ""}data-act="openRun" data-arg="${esc(r.id)}">${button}</button></li>`;
}

function workCard(d: HomeData): string {
  if (!d.work.length) return "";
  const many = new Set(d.work.map((i) => i.root)).size > 1;
  const row = (i: WorkItem) => `<li><div class="grow"><div><b>${esc(short(i.title, 90))}</b> ${riskPill(i.risk)}</div>
<div class="sub">${esc([i.agent, many ? i.repo : "", i.pr ? `#${i.pr.number}` : i.branch, lineCount(i), ago(i.updatedAt, d.now)].filter(Boolean).join(" · "))}</div>${i.risk.reasons[0] ? `<div class="sub">${esc(short(i.risk.reasons[0].message, 140))}</div>` : ""}</div>
<button data-act="openWork" data-arg="${esc(i.id)}">Review</button></li>`;
  return `<section class="card"><div class="head"><h2>Other agents' work</h2><span class="sub">${plural(d.work.length, "branch or pull request", "branches and pull requests")} to review</span></div><ul class="list">${d.work.slice(0, 5).map(row).join("")}</ul>${d.work.length > 5 ? `<div class="help">And ${d.work.length - 5} more under Agent work in the sidebar.</div>` : ""}</section>`;
}

/** Everything inside the page. The shell stays; this part is replaced when something changed. */
export function homeBody(d: HomeData): string {
  const header = `<header class="top"><div class="title"><h1>Lamplighter</h1>
<div class="sub">${d.schedulerOn ? "The scheduler is on: loops run on time, even with the editor closed, while the computer is awake." : "The scheduler is off: loops run only when you press Run now."}</div></div>
<div class="actions"><button class="primary" data-act="newLoop">New loop</button><button data-act="importLoop">Import</button>${d.loops.length ? `<button data-act="${d.schedulerOn ? "schedulerOff" : "schedulerOn"}">Turn scheduler ${d.schedulerOn ? "off" : "on"}</button>` : ""}</div></header>`;
  const footer = `<div class="footer">Lamplighter, powered by Nujtech</div>`;
  if (!d.loops.length && !d.runs.length) {
    return `${header}<section class="card welcome"><h2>Let an agent do the routine work</h2>
<p>A loop is a task an AI agent does on a schedule, such as fixing failing tests every night. It works in its own copy of your repo, every change is checked, and nothing is pushed unless you say so.</p>
<div class="row"><button class="primary" data-act="newLoop">Create your first loop</button><button data-act="importLoop">Import an existing schedule</button><button data-act="checkSetup">Check setup</button></div></section>${workCard(d)}${footer}`;
  }
  const week = d.runs.filter((r) => d.now.getTime() - new Date(r.startedAt).getTime() < 7 * DAY_MS).reduce((a, r) => a + (r.costUsd ?? 0), 0);
  const running = d.runs.filter((r) => r.status === "running").length;
  const today = runsPerDay(d.runs, d.now, 1)[0]!;
  const soon = d.schedulerOn ? d.loops.filter((l) => l.enabled && l.next && !l.problem).sort((a, b) => a.next!.getTime() - b.next!.getTime())[0] : undefined;
  const tile = (n: string, l: string) => `<div class="stat"><div class="n">${esc(n)}</div><div class="sub">${esc(l)}</div></div>`;
  const loops = [...d.loops].sort((a, b) => Number(!!b.problem) - Number(!!a.problem) || Number(!!b.waiting) - Number(!!a.waiting) || (a.enabled && a.next ? a.next.getTime() : Infinity) - (b.enabled && b.next ? b.next.getTime() : Infinity) || a.name.localeCompare(b.name));
  const recent = d.runs.filter((r) => !d.review.includes(r)).slice(0, 6);
  return `${header}
<div class="stats">
${tile(String(d.review.length), d.review.length === 1 ? "run needs review" : "runs need review")}
${tile(String(today.finished + today.held + today.failed + running), `${today.finished + today.held + today.failed + running === 1 ? "run" : "runs"} today${running ? `, ${running} going now` : ""}`)}
${tile(soon ? whenShort(soon.next!, d.now) : "None", soon ? `next: ${soon.name}` : "scheduled next")}
${tile(money(week), "spent in 7 days, as agents report it")}
</div>
${d.review.length ? `<section class="card"><div class="head"><h2>Needs review</h2></div><ul class="list">${d.review.slice(0, 5).map((r) => runRow(r, d.now, "Review", true)).join("")}</ul>${d.review.length > 5 ? `<div class="help">And ${d.review.length - 5} more under Recent runs in the sidebar.</div>` : ""}</section>` : ""}
${workCard(d)}
${limitsCard(d)}
${chart(d.runs, d.now)}
<section class="card"><div class="head"><h2>Loops</h2><span class="sub">${plural(d.loops.length, "loop")} in this window</span></div>
${loops.length ? `<ul class="list">${loops.map((l) => loopRow(l, d)).join("")}</ul>` : `<div class="help">No loops in the folder you have open.</div>`}</section>
${recent.length ? `<section class="card"><div class="head"><h2>Recent runs</h2></div><ul class="list">${recent.map((r) => runRow(r, d.now, "Open")).join("")}</ul></section>` : ""}
${d.copies ? `<section class="card"><div class="row"><div class="grow"><h2>Working copies</h2><div class="sub">${plural(d.copies, "copy", "copies")} on disk. ${d.removable ? `${d.removable} can go: merged, or older than the loop keeps them.` : "Merged and old ones are removed while the scheduler is on."}</div></div>${d.removable ? `<button data-act="cleanUp">Clean up ${d.removable}</button>` : ""}</div></section>` : ""}
${footer}`;
}

export const HOME_CSS = `
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-top: 18px; }
.stat { border: 1px solid var(--vscode-panel-border, var(--vscode-widget-border, #8884)); border-radius: 6px; padding: 12px 14px; background: var(--vscode-sideBar-background, transparent); }
.stat .n { font-size: 1.7em; font-weight: 600; line-height: 1.25; }
.grow { line-height: 1.55; flex: 1; min-width: 0; }
ul.list { list-style: none; margin: 0; padding: 0; }
ul.list li { display: flex; align-items: center; gap: 14px; padding: 9px 0; border-top: 1px solid var(--vscode-panel-border, #8883); }
ul.list li:first-child { border-top: none; padding-top: 0; }
ul.list li:last-child { padding-bottom: 0; }
button.name { font-weight: 600; white-space: normal; text-align: left; }
button.name:hover { background: none; text-decoration: underline; }
.problem { color: var(--vscode-errorForeground); margin-top: 2px; }
.spend { width: 170px; flex: none; }
.meter { height: 6px; border-radius: 3px; background: var(--vscode-input-background, #8883); overflow: hidden; margin-bottom: 4px; }
.meter i { display: block; height: 100%; border-radius: 3px; background: var(--vscode-progressBar-background, #08c); }
.meter i.soon { background: var(--vscode-editorWarning-foreground, #c80); }
.meter i.over { background: var(--vscode-errorForeground); }
.legend { display: flex; gap: 14px; flex-wrap: wrap; }
.key { color: var(--vscode-descriptionForeground); display: inline-flex; align-items: center; gap: 6px; }
.key b { color: var(--vscode-foreground); font-weight: 600; }
.key i { width: 9px; height: 9px; border-radius: 2px; }
.chart { display: flex; align-items: stretch; gap: 6px; height: 88px; border-bottom: 1px solid var(--vscode-panel-border, #8884); }
.day { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; gap: 2px; }
.day:hover { background: var(--vscode-list-hoverBackground); }
.day i { display: block; width: 100%; max-width: 24px; min-height: 3px; }
.day i:first-child { border-radius: 4px 4px 0 0; }
i.finished { background: var(--vscode-testing-iconPassed, #3a3); }
i.held { background: var(--vscode-editorWarning-foreground, #c80); }
i.failed { background: var(--vscode-errorForeground, #d33); }
.axis { display: flex; justify-content: space-between; color: var(--vscode-descriptionForeground); font-size: .9em; margin-top: 4px; }
.welcome p { max-width: 62ch; line-height: 1.5; color: var(--vscode-descriptionForeground); }
@media (max-width: 620px) { .spend { display: none; } }
`;
