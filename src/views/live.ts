// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import type { LiveStep } from "../core/liveLog";
import type { RunRecord } from "../core/types";
import { esc } from "./html";

/** The page shows the last steps only, so a long run stays light. */
export const MAX_STEPS = 300;

const MARK: Record<LiveStep["kind"], string> = { say: "“", do: "▸", blocked: "⊘", done: "✓", error: "✕", raw: "" };

function rows(steps: LiveStep[]): string {
  return steps
    .slice(-MAX_STEPS)
    .map((s) => `<li class="${s.kind in MARK ? s.kind : "raw"}"><span class="mark" aria-hidden="true">${MARK[s.kind] ?? ""}</span><span>${esc(s.text)}</span></li>`)
    .join("");
}

export function stepCount(n: number): string {
  return n === 0 ? "Waiting for the agent to start" : `${n} step${n === 1 ? "" : "s"} so far`;
}

/** What the script on a running run's page needs for one update. */
export function liveUpdate(steps: LiveStep[]): { type: "live"; html: string; count: string } {
  return { type: "live", html: rows(steps), count: stepCount(steps.length) };
}

/** The agent's steps: open and updating while the run goes, folded away once it has ended. */
export function liveHtml(rec: RunRecord, steps: LiveStep[]): string {
  if (rec.status === "running") {
    return `<section class="card"><div class="head"><h2>Live</h2><span class="sub" id="live-count">${stepCount(steps.length)}</span></div><ol class="live" id="live" role="log" aria-label="What the agent is doing" tabindex="0">${rows(steps)}</ol></section>`;
  }
  if (!steps.length) return "";
  const shown = steps.length > MAX_STEPS ? `the last ${MAX_STEPS} of ${steps.length} steps` : `${steps.length} step${steps.length === 1 ? "" : "s"}`;
  return `<details class="card" id="steps"><summary><h2>What the agent did</h2><span class="sub">${shown}</span></summary><ol class="live">${rows(steps)}</ol></details>`;
}
