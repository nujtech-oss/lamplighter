// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { parse as parseYaml, parseDocument, stringify as stringifyYaml } from "yaml";
import { validateCron } from "./cron";
import { validateBranchTemplate } from "./branchName";
import type { AgentId, AgentPermissions, Billing, CompactionLevel, LoopDefinition } from "./types";

const AGENTS: readonly AgentId[] = ["claude-code", "codex", "copilot", "cursor"];
const COMPACTION: readonly CompactionLevel[] = ["early", "default", "late", "off"];
const BILLING: readonly Billing[] = ["auto", "subscription", "api-key"];
const PERMISSIONS: readonly AgentPermissions[] = ["read-only", "edit", "full"];

export const DEFAULT_BRANCH_TEMPLATE = "agent/{loop}/{date}-{id}";

export interface ParseResult {
  loop?: LoopDefinition;
  errors: string[];
  warnings: string[];
}

/** Split `---\nyaml\n---\nbody` into its two parts. */
export function splitFrontmatter(text: string): { frontmatter: string; body: string } | undefined {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) return undefined;
  return { frontmatter: match[1] ?? "", body: match[2] ?? "" };
}

type Raw = Record<string, unknown>;

function obj(v: unknown): Raw {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {};
}
function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : fallback;
}
function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}
function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
}
function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}
function fallbackList(v: unknown, agent: AgentId, errors: string[]): AgentId[] {
  if (v === undefined || v === null) return [];
  const list = typeof v === "string" ? [v] : v;
  if (!Array.isArray(list)) {
    errors.push("fallback must be a list of agents");
    return [];
  }
  const out: AgentId[] = [];
  for (const a of list) {
    if (!(AGENTS as readonly unknown[]).includes(a)) errors.push(`fallback: "${String(a)}" is not one of ${AGENTS.join(", ")}`);
    else if (a === agent) errors.push(`fallback must not list ${a}, the loop's own agent`);
    else if (!out.includes(a as AgentId)) out.push(a as AgentId);
  }
  return out;
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T, field: string, errors: string[]): T {
  if (v === undefined) return fallback;
  if (typeof v === "string" && (allowed as readonly string[]).includes(v)) return v as T;
  errors.push(`${field} must be one of ${allowed.join(", ")}`);
  return fallback;
}

/**
 * Parse a Lamplighter loop file. Unknown keys are kept out of the result and reported as warnings,
 * so a typo never silently changes what a loop is allowed to do.
 */
export function parseLoopFile(text: string, fallbackName = ""): ParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const parts = splitFrontmatter(text);
  if (!parts) return { errors: ["missing YAML frontmatter between --- lines"], warnings };

  let raw: Raw;
  try {
    raw = obj(parseYaml(parts.frontmatter));
  } catch (e) {
    return { errors: [`frontmatter is not valid YAML: ${(e as Error).message}`], warnings };
  }

  const known = new Set([
    "version", "name", "description", "schedule", "endDate", "agent", "model", "fallback", "permissions", "allowCommands", "billing", "compaction",
    "baseBranch", "branch", "worktree", "git", "budget", "guards", "instructions", "enabled",
  ]);
  for (const key of Object.keys(raw)) if (!known.has(key)) warnings.push(`unknown key "${key}" ignored`);

  const version = raw.version ?? 1;
  if (version !== 1) errors.push(`version ${String(version)} is not supported; this build reads version 1`);

  const name = str(raw.name, fallbackName).trim();
  if (!name) errors.push("name is required");
  else if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) errors.push("name must be lowercase letters, digits and dashes");

  const schedule = str(raw.schedule, "manual").trim();
  if (schedule !== "manual") {
    const cronError = validateCron(schedule);
    if (cronError) errors.push(`schedule: ${cronError}`);
  }

  const endDate = str(raw.endDate, "");
  if (endDate && !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) errors.push("endDate must be YYYY-MM-DD");

  const wt = obj(raw.worktree);
  const git = obj(raw.git);
  const budget = obj(raw.budget);
  const guards = obj(raw.guards);

  const branchTemplate = str(raw.branch, DEFAULT_BRANCH_TEMPLATE);
  const branchError = validateBranchTemplate(branchTemplate);
  if (branchError) errors.push(`branch: ${branchError}`);

  const agent = oneOf(raw.agent, AGENTS, "claude-code", "agent", errors);
  const loop: LoopDefinition = {
    formatVersion: 1,
    name,
    description: str(raw.description, ""),
    schedule,
    endDate,
    agent,
    model: str(raw.model, ""),
    fallback: fallbackList(raw.fallback, agent, errors),
    permissions: oneOf(raw.permissions, PERMISSIONS, "edit", "permissions", errors),
    allowCommands: strList(raw.allowCommands),
    billing: oneOf(raw.billing, BILLING, "auto", "billing", errors),
    compaction: oneOf(raw.compaction, COMPACTION, "default", "compaction", errors),
    baseBranch: str(raw.baseBranch, "main"),
    branchTemplate,
    worktree: {
      enabled: bool(wt.enabled, true),
      baseDir: str(wt.baseDir, ".lamplighter/worktrees"),
      cleanupAfterDays: num(wt.cleanupAfterDays, 14),
      cleanupOnMerge: bool(wt.cleanupOnMerge, true),
    },
    git: {
      // Safe by default: a loop may commit inside its worktree, nothing leaves the machine.
      commit: bool(git.commit, true),
      push: bool(git.push, false),
      openPr: bool(git.openPr, false),
      protectedBranches: strList(git.protectedBranches).length ? strList(git.protectedBranches) : ["main", "master", "release/*"],
    },
    budget: {
      maxRunsPerDay: num(budget.maxRunsPerDay, 24),
      maxUsdPerWeek: num(budget.maxUsdPerWeek, 0),
      maxTokensPerRun: num(budget.maxTokensPerRun, 0),
      skipPeakHours: bool(budget.skipPeakHours, false),
      waitForLimit: bool(budget.waitForLimit, true),
      keepFree: num(budget.keepFree, 0),
    },
    guards: {
      secretScan: bool(guards.secretScan, true),
      packageCheck: bool(guards.packageCheck, true),
      conflictCheck: bool(guards.conflictCheck, true),
      conflictCheckAgainst: strList(guards.conflictCheckAgainst),
    },
    instructionsFile: str(raw.instructions, ".lamplighter/instructions.md"),
    enabled: bool(raw.enabled, true),
    prompt: parts.body.trim(),
  };

  if (loop.budget.keepFree > 90) errors.push("budget.keepFree must be 90 or less, or no run would ever fit");
  if (loop.git.openPr && !loop.git.push) errors.push("git.openPr needs git.push: true");
  if (loop.git.push && !loop.git.commit) errors.push("git.push needs git.commit: true");
  if (!loop.prompt) errors.push("the prompt (the text under the frontmatter) is empty");
  if (loop.git.push && !loop.guards.secretScan) warnings.push("pushing without a secret scan is risky");
  if (loop.permissions === "full" && loop.git.push) warnings.push("full permissions with push: the agent can run any command and its work leaves the machine");

  return errors.length ? { errors, warnings } : { loop, errors, warnings };
}

/** Write a loop back out. Only non-default sections are kept short; everything is explicit for review. */
export function serializeLoop(loop: LoopDefinition): string {
  const fm: Raw = {
    version: 1,
    name: loop.name,
    description: loop.description || undefined,
    schedule: loop.schedule,
    endDate: loop.endDate || undefined,
    agent: loop.agent,
    model: loop.model || undefined,
    fallback: loop.fallback.length ? loop.fallback : undefined,
    permissions: loop.permissions,
    allowCommands: loop.allowCommands.length ? loop.allowCommands : undefined,
    billing: loop.billing,
    compaction: loop.compaction,
    baseBranch: loop.baseBranch,
    branch: loop.branchTemplate,
    worktree: loop.worktree,
    git: loop.git,
    budget: loop.budget,
    guards: loop.guards,
    instructions: loop.instructionsFile,
    enabled: loop.enabled,
  };
  for (const k of Object.keys(fm)) if (fm[k] === undefined) delete fm[k];
  return `---\n${stringifyYaml(fm).trimEnd()}\n---\n\n${loop.prompt.trim()}\n`;
}

/** A change to one field of a loop file, by its path in the frontmatter (e.g. ["git", "push"]). */
export interface LoopEdit {
  path: string[];
  /** undefined removes the key. */
  value: unknown;
}

/**
 * Apply edits to a loop file's text while keeping everything else as written: comments, key order,
 * and the prompt. The loop editor and the sidebar's Pause and Resume use this, so a hand-edited file
 * survives a trip through the form.
 */
export function updateLoopText(text: string, edits: LoopEdit[], prompt?: string): string {
  const parts = splitFrontmatter(text) ?? { frontmatter: "version: 1", body: text };
  const doc = parseDocument(parts.frontmatter);
  for (const e of edits) {
    if (e.value === undefined) doc.deleteIn(e.path);
    else doc.setIn(e.path, e.value);
  }
  const body = prompt === undefined ? parts.body : `\n${prompt.trim()}\n`;
  return `---\n${doc.toString().trimEnd()}\n---\n${body.startsWith("\n") ? body : `\n${body}`}`;
}
