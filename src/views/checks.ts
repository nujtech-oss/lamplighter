// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import type { GuardCheckId, GuardState, RunRecord } from "../core/types";
import { esc } from "./html";

const CHECK_LABEL: Record<GuardCheckId, [string, string]> = {
  limits: ["Limits", "Runs per day, weekly spend and busy hours"],
  secret: ["Secret scan", "No keys or tokens in the changes"],
  package: ["Package check", "Every new dependency exists on its registry"],
  conflict: ["Conflict check", "Merges cleanly with the base branch"],
};

const STATE_PILL: Record<GuardState, [string, string]> = {
  pass: ["on", "Passed"],
  warn: ["held", "Warning"],
  block: ["failed", "Blocked"],
  off: ["off", "Off"],
  nothing: ["manual", "No changes"],
  "not-reached": ["manual", "Not reached"],
};

/** Every check the run went through, passes included. Empty for runs logged before checks were recorded. */
export function checksHtml(rec: RunRecord): string {
  const results = rec.guardResults ?? [];
  if (!results.some((r) => r.state !== "not-reached")) return "";
  const cells = results
    .map((r) => {
      const [label, what] = CHECK_LABEL[r.check];
      const [cls, text] = STATE_PILL[r.state];
      return `<div class="check" data-check="${r.check}" data-state="${r.state}"><div class="name">${esc(label)} <span class="pill ${cls}">${esc(text)}</span></div><div class="what">${esc(what)}</div></div>`;
    })
    .join("");
  return `<section class="card"><div class="head"><h2>Safety checks</h2><span class="sub">Run on every change before anything is committed or pushed</span></div><div class="checks">${cells}</div></section>`;
}
