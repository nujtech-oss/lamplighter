// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import type { AgentId, GuardCheckId, GuardFinding, GuardResult, GuardState, LoopDefinition, RunRecord } from "./types";
import { isProtected } from "./branchName";
import { parseDiff, type AddedLine } from "./diff";

// ---------- Budget and timing (before a run) ----------

/**
 * Provider peak windows, in the provider's own time zone. Anthropic reduces 5-hour session limits
 * on weekdays 5-11 AM Pacific (announced March 2026). Others publish none yet.
 * Keep this table in one place so a change is a one-line edit.
 */
export const PEAK_WINDOWS: Partial<Record<AgentId, { tz: string; weekdays: number[]; startHour: number; endHour: number }>> = {
  "claude-code": { tz: "America/Los_Angeles", weekdays: [1, 2, 3, 4, 5], startHour: 5, endHour: 11 },
};

function partsIn(tz: string, d: Date): { weekday: number; hour: number } {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric", hourCycle: "h23" });
  const parts = fmt.formatToParts(d);
  const wd = parts.find((p) => p.type === "weekday")?.value ?? "Sun";
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  return { weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wd), hour };
}

export function inPeakWindow(agent: AgentId, at: Date): boolean {
  const w = PEAK_WINDOWS[agent];
  if (!w) return false;
  const { weekday, hour } = partsIn(w.tz, at);
  return w.weekdays.includes(weekday) && hour >= w.startHour && hour < w.endHour;
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Checks that decide whether a scheduled fire should start at all. */
export function preRunChecks(loop: LoopDefinition, history: RunRecord[], now: Date): GuardFinding[] {
  const findings: GuardFinding[] = [];
  const mine = history.filter((r) => r.loop === loop.name);

  if (!loop.enabled) findings.push({ guard: "budget", severity: "block", message: "loop is paused" });

  if (loop.endDate) {
    const [y, m, d] = loop.endDate.split("-").map(Number) as [number, number, number];
    if (now > new Date(y, m - 1, d, 23, 59, 59)) {
      findings.push({ guard: "budget", severity: "block", message: `loop ended on ${loop.endDate}` });
    }
  }

  const today = mine.filter((r) => r.status !== "skipped" && sameLocalDay(new Date(r.startedAt), now)).length;
  if (loop.budget.maxRunsPerDay > 0 && today >= loop.budget.maxRunsPerDay) {
    findings.push({ guard: "budget", severity: "block", message: `already ran ${today} times today (limit ${loop.budget.maxRunsPerDay})` });
  }

  if (loop.budget.maxUsdPerWeek > 0) {
    const weekAgo = now.getTime() - 7 * 24 * 3600 * 1000;
    const spent = mine.filter((r) => new Date(r.startedAt).getTime() >= weekAgo).reduce((s, r) => s + (r.costUsd ?? 0), 0);
    if (spent >= loop.budget.maxUsdPerWeek) {
      findings.push({ guard: "budget", severity: "block", message: `spent $${spent.toFixed(2)} in 7 days (cap $${loop.budget.maxUsdPerWeek})` });
    }
  }

  if (loop.budget.skipPeakHours && inPeakWindow(loop.agent, now)) {
    findings.push({ guard: "peak-hours", severity: "block", message: "inside the provider's peak-hours window" });
  }

  if (mine.some((r) => r.status === "running")) {
    findings.push({ guard: "budget", severity: "block", message: "the previous run is still going" });
  }
  return findings;
}

// ---------- Secret scan (after a run, on the diff) ----------

interface SecretRule {
  id: string;
  re: RegExp;
}

/** High-confidence patterns only: a false alarm on every run teaches people to ignore the guard. */
export const SECRET_RULES: SecretRule[] = [
  { id: "aws-access-key", re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: "github-token", re: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/ },
  { id: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { id: "openai-key", re: /\bsk-(proj-)?[A-Za-z0-9_-]{32,}\b/ },
  { id: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: "stripe-live-key", re: /\b(sk|rk)_live_[A-Za-z0-9]{20,}\b/ },
  { id: "private-key-block", re: /-----BEGIN (RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY( BLOCK)?-----/ },
  { id: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { id: "gitlab-token", re: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { id: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { id: "pypi-token", re: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/ },
  { id: "huggingface-token", re: /\bhf_[A-Za-z0-9]{34,}\b/ },
  { id: "google-oauth-secret", re: /\bGOCSPX-[A-Za-z0-9_-]{28}/ },
  { id: "sendgrid-key", re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/ },
  { id: "slack-webhook", re: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}/ },
  { id: "discord-webhook", re: /https:\/\/(ptb\.|canary\.)?discord(app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{50,}/ },
];

/** Characters used to hide instructions in rules files (the "rules file backdoor" attack). */
export const HIDDEN_UNICODE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿\u{E0000}-\u{E007F}]/u;
const RULES_FILES = /(^|\/)(CLAUDE\.md|AGENTS\.md|\.cursorrules|\.cursor\/rules\/.*|\.github\/copilot-instructions\.md|\.lamplighter\/instructions\.md)$/;

/** Added lines from a unified diff (`git diff --unified=0` or default). */
export function addedLines(diff: string): AddedLine[] {
  return parseDiff(diff).added;
}

/** Redact all but the first 4 characters of a match so findings can be logged safely. */
export function redact(s: string): string {
  return s.length <= 8 ? "****" : `${s.slice(0, 4)}${"*".repeat(Math.min(12, s.length - 4))}`;
}

export function scanDiffForSecrets(diff: string): GuardFinding[] {
  const findings: GuardFinding[] = [];
  for (const l of addedLines(diff)) {
    for (const rule of SECRET_RULES) {
      const m = rule.re.exec(l.text);
      if (m) {
        findings.push({ guard: "secret", severity: "block", file: l.file, line: l.line, message: `${rule.id}: ${redact(m[0])}` });
      }
    }
    if (RULES_FILES.test(l.file) && HIDDEN_UNICODE.test(l.text)) {
      findings.push({ guard: "secret", severity: "block", file: l.file, line: l.line, message: "hidden Unicode characters in an AI rules file" });
    }
  }
  return findings;
}

// ---------- New dependencies (after a run) ----------

export interface NewDependency {
  ecosystem: "npm" | "pypi";
  name: string;
  file: string;
}

/** Dependencies added in package.json or requirements*.txt by the diff. */
export function newDependencies(diff: string): NewDependency[] {
  const deps: NewDependency[] = [];
  for (const l of addedLines(diff)) {
    if (/(^|\/)package\.json$/.test(l.file)) {
      const m = /^\s*"(@?[a-z0-9][a-z0-9._~/-]*)"\s*:\s*"[~^<>=*0-9a-z.:/+-]/i.exec(l.text);
      if (m && !["name", "version", "main", "types", "module", "license", "description"].includes(m[1] ?? "")) {
        deps.push({ ecosystem: "npm", name: m[1]!, file: l.file });
      }
    } else if (/(^|\/)requirements[^/]*\.txt$/.test(l.file)) {
      const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(l.text);
      if (m && !l.text.trim().startsWith("#") && !l.text.trim().startsWith("-")) deps.push({ ecosystem: "pypi", name: m[1]!, file: l.file });
    }
  }
  return deps;
}

export type ExistsFn = (dep: NewDependency) => Promise<boolean>;

/** Default registry lookup. Network errors count as "unknown", which warns instead of blocking. */
export const registryExists: ExistsFn = async (dep) => {
  const url =
    dep.ecosystem === "npm"
      ? `https://registry.npmjs.org/${dep.name.replace("/", "%2F")}`
      : `https://pypi.org/pypi/${encodeURIComponent(dep.name)}/json`;
  const res = await fetch(url, { method: "GET", headers: { accept: "application/json" } });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`registry answered ${res.status}`);
  return true;
};

export async function checkPackages(diff: string, exists: ExistsFn = registryExists): Promise<GuardFinding[]> {
  const findings: GuardFinding[] = [];
  for (const dep of newDependencies(diff)) {
    try {
      if (!(await exists(dep))) {
        findings.push({ guard: "package", severity: "block", file: dep.file, message: `${dep.ecosystem} package "${dep.name}" does not exist on its registry` });
      }
    } catch (e) {
      findings.push({ guard: "package", severity: "warn", file: dep.file, message: `could not check ${dep.name}: ${(e as Error).message}` });
    }
  }
  return findings;
}

// ---------- Git permissions (before Lamplighter commits or pushes) ----------

export type GitAction = "commit" | "push" | "openPr";

export function gitActionAllowed(loop: LoopDefinition, action: GitAction, branch: string): GuardFinding | undefined {
  if (isProtected(branch, loop.git.protectedBranches)) {
    return { guard: "git-permission", severity: "block", message: `branch "${branch}" is protected for this loop` };
  }
  if (!loop.git[action]) {
    return { guard: "git-permission", severity: "block", message: `this loop is not allowed to ${action === "openPr" ? "open a PR" : action}` };
  }
  return undefined;
}

export function blocks(findings: GuardFinding[]): boolean {
  return findings.some((f) => f.severity === "block");
}

const CHECK_GUARDS: Record<GuardCheckId, GuardFinding["guard"][]> = {
  limits: ["budget", "peak-hours"],
  secret: ["secret"],
  package: ["package"],
  conflict: ["conflict"],
};

/**
 * How each check ended, for the run page. `reached` holds the checks the run got to; `noChanges` means the
 * agent changed nothing, so the output checks had nothing to look at. Limits are judged on the pre-run
 * findings only: other notes the runner files under "budget" (a missing instructions file) are not limits.
 */
export function summarizeGuards(
  loop: Pick<LoopDefinition, "guards">,
  reached: ReadonlySet<GuardCheckId>,
  noChanges: boolean,
  findings: GuardFinding[],
  preRun: GuardFinding[],
): GuardResult[] {
  const worst = (fs: GuardFinding[]): GuardState => (fs.some((f) => f.severity === "block") ? "block" : fs.length ? "warn" : "pass");
  const enabled: Record<GuardCheckId, boolean> = {
    limits: true,
    secret: loop.guards.secretScan,
    package: loop.guards.packageCheck,
    conflict: loop.guards.conflictCheck,
  };
  return (Object.keys(CHECK_GUARDS) as GuardCheckId[]).map((check) => {
    if (!enabled[check]) return { check, state: "off" };
    if (check === "limits") return { check, state: reached.has("limits") ? worst(preRun.filter((f) => CHECK_GUARDS.limits.includes(f.guard))) : "not-reached" };
    if (noChanges) return { check, state: "nothing" };
    if (!reached.has(check)) return { check, state: "not-reached" };
    return { check, state: worst(findings.filter((f) => CHECK_GUARDS[check].includes(f.guard))) };
  });
}
