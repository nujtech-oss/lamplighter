// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

/**
 * Branch name templates. Placeholders:
 *   {loop}  loop name            {date}  YYYY-MM-DD (local)
 *   {time}  HHMM (local)         {id}    short run id
 *   {agent} agent id             {ticket} ticket id passed to the run, if any
 */

const PLACEHOLDERS = new Set(["loop", "date", "time", "id", "agent", "ticket"]);

export interface BranchContext {
  loop: string;
  agent: string;
  id: string;
  now: Date;
  ticket?: string;
}

export function validateBranchTemplate(template: string): string | undefined {
  if (!template.trim()) return "template is empty";
  for (const m of template.matchAll(/\{([^}]*)\}/g)) {
    if (!PLACEHOLDERS.has(m[1] ?? "")) return `unknown placeholder {${m[1]}}`;
  }
  if (!/\{id\}|\{time\}/.test(template)) return "include {id} or {time} so two runs on one day get different branches";
  const sample = renderBranchName(template, { loop: "loop", agent: "codex", id: "a1b2c3", now: new Date(2026, 0, 1), ticket: "T-1" });
  return validateBranchName(sample);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Turn free text into a safe ref segment. */
export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 48);
}

export function renderBranchName(template: string, ctx: BranchContext): string {
  const d = ctx.now;
  const values: Record<string, string> = {
    loop: slug(ctx.loop),
    agent: slug(ctx.agent),
    id: slug(ctx.id),
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}${pad(d.getMinutes())}`,
    ticket: slug(ctx.ticket ?? "no-ticket"),
  };
  return template.replace(/\{([a-z]+)\}/g, (_, k: string) => values[k] ?? "");
}

/** Subset of `git check-ref-format` rules that matter for generated names. */
export function validateBranchName(name: string): string | undefined {
  if (!name) return "branch name is empty";
  if (name.length > 200) return "branch name is longer than 200 characters";
  if (/[\s~^:?*[\\\x00-\x1f\x7f]/.test(name)) return `"${name}" has a character git does not allow`;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return `"${name}" has "..", "@{" or "//"`;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock")) {
    return `"${name}" starts or ends with a character git does not allow`;
  }
  if (name.split("/").some((seg) => seg.startsWith("."))) return `"${name}" has a segment starting with "."`;
  return undefined;
}

/** Glob match for protected branch patterns: `*` matches within one segment, `**` across segments. */
export function matchesBranchPattern(branch: string, pattern: string): boolean {
  const re = pattern
    .split("**")
    .map((part) => part.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*"))
    .join(".*");
  return new RegExp(`^${re}$`).test(branch);
}

export function isProtected(branch: string, patterns: string[]): boolean {
  return patterns.some((p) => matchesBranchPattern(branch, p));
}
