// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import type { AddedLine, DiffFile } from "./diff";
import type { GuardFinding } from "./types";

export interface RiskReason {
  id: string;
  points: number;
  message: string;
}

export interface Risk {
  score: number;
  level: "high" | "medium" | "low";
  /** Heaviest first. */
  reasons: RiskReason[];
}

export interface RiskInput {
  files: DiffFile[];
  added: AddedLine[];
  /** What the secret scan found in the added lines, already redacted. */
  secrets?: GuardFinding[];
  conflicts?: boolean;
  base?: string;
  checks?: "pass" | "fail" | "pending" | "none";
}

const PATHS: { id: string; points: number; re: RegExp; message: string }[] = [
  { id: "ci", points: 25, re: /(^|\/)(\.github\/(workflows|actions)\/|\.gitlab-ci\.yml$|\.circleci\/|Jenkinsfile$|azure-pipelines\.yml$|\.buildkite\/)/, message: "Changes CI or release workflows" },
  { id: "agent-rules", points: 25, re: /(^|\/)(CLAUDE\.md$|AGENTS\.md$|GEMINI\.md$|\.cursorrules$|\.windsurfrules$|\.clinerules|\.mcp\.json$|\.cursor\/|\.claude\/|\.codex\/|\.lamplighter\/|\.github\/copilot-instructions\.md$|\.github\/instructions\/)/i, message: "Changes what agents are told or allowed to do" },
  { id: "deps", points: 15, re: /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|Cargo\.(toml|lock)|go\.(mod|sum)|Gemfile(\.lock)?|composer\.(json|lock)|pom\.xml|build\.gradle(\.kts)?)$/, message: "Changes dependencies" },
  { id: "migration", points: 15, re: /(^|\/)(migrations?\/|db\/migrate\/|schema\.prisma$|[^/]*\.sql$)/i, message: "Changes a database migration or schema" },
  { id: "infra", points: 10, re: /(^|\/)(Dockerfile[^/]*$|docker-compose[^/]*\.ya?ml$|[^/]*\.tf$|charts\/|k8s\/|kubernetes\/|helm\/|\.env[^/]*$)/i, message: "Changes infrastructure or environment files" },
];

const TEST = /(^|\/)(tests?|__tests__|specs?|e2e)\/|\.(test|spec)\.[a-z]+$|_test\.(go|py|rb)$|(^|\/)test_[^/]*\.py$/i;
const DOC = /\.(md|mdx|txt|rst|adoc)$|(^|\/)docs?\//i;
const SKIPPED = /\b(it|test|describe)\.(skip|only)\(|@pytest\.mark\.skip|@unittest\.skip|\bt\.Skip(f|Now)?\(|#\[ignore|\bx(it|test|describe)\(|@Disabled\b/;
const SENSITIVE = new Set("auth authn authz authentication authorization login signin signup password passwords secret secrets credential credentials token tokens crypto permission permissions acl oauth session sessions jwt rbac".split(" "));

/** Whole words of a path, so "author.ts" and "tokenizer.ts" do not count as auth code. */
function sensitive(path: string): boolean {
  return path
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((w) => SENSITIVE.has(w));
}

/** At most two names, so a reason stays one line. */
function names(files: DiffFile[]): string {
  const xs = files.map((f) => f.path);
  return xs.length <= 2 ? xs.join(", ") : `${xs.slice(0, 2).join(", ")} and ${xs.length - 2} more`;
}

/**
 * What in a change deserves a careful look. Plain points, each with a reason the reader can check in the diff.
 * It orders the list; it never decides, and a low score does not mean the change is right.
 */
export function assess(i: RiskInput): Risk {
  const reasons: RiskReason[] = [];
  const add = (id: string, points: number, message: string) => reasons.push({ id, points, message });

  const s = i.secrets?.[0];
  if (s) add("secret", 60, `Adds what looks like a secret: ${s.message} in ${s.file}${s.line ? `:${s.line}` : ""}${i.secrets!.length > 1 ? `, and ${i.secrets!.length - 1} more` : ""}`);
  for (const r of PATHS) {
    const hit = i.files.filter((f) => r.re.test(f.path));
    if (hit.length) add(r.id, r.points, `${r.message}: ${names(hit)}`);
  }
  const code = i.files.filter((f) => !TEST.test(f.path) && !DOC.test(f.path));
  const auth = code.filter((f) => sensitive(f.path));
  if (auth.length) add("auth", 15, `Touches sign-in, secrets or permissions code: ${names(auth)}`);

  const tests = i.files.filter((f) => TEST.test(f.path));
  const gone = tests.filter((f) => f.kind === "D");
  const net = tests.reduce((n, f) => n + f.additions - f.deletions, 0);
  if (gone.length) add("tests-deleted", 20, `Deletes tests: ${names(gone)}`);
  else if (net < -10) add("tests-shrunk", 15, `Removes ${-net} more lines of tests than it adds`);
  const skipped = i.added.find((l) => TEST.test(l.file) && SKIPPED.test(l.text));
  if (skipped) add("tests-skipped", 20, `Skips tests in ${skipped.file}:${skipped.line}`);

  const lines = i.files.reduce((n, f) => n + f.additions + f.deletions, 0);
  if (lines > 500) add("size", lines > 1500 ? 25 : 15, `${lines > 1500 ? "Very large" : "Large"} change: ${lines.toLocaleString("en-US")} lines in ${i.files.length} file${i.files.length === 1 ? "" : "s"}`);
  else if (i.files.length > 30) add("size", 10, `Touches ${i.files.length} files`);
  const deleted = i.files.filter((f) => f.kind === "D" && !TEST.test(f.path));
  if (deleted.length >= 5) add("deletes", 10, `Deletes ${deleted.length} files`);
  const binary = i.files.filter((f) => f.binary);
  if (binary.length) add("binary", 5, `Binary files you can't read in a diff: ${names(binary)}`);

  if (i.conflicts) add("conflict", 15, `Conflicts with ${i.base ?? "the base branch"}`);
  if (i.checks === "fail") add("checks", 20, "Checks on GitHub are failing");

  reasons.sort((a, b) => b.points - a.points);
  const score = reasons.reduce((n, r) => n + r.points, 0);
  return { score, level: score >= 50 ? "high" : score >= 20 ? "medium" : "low", reasons };
}
