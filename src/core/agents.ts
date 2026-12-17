// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import type { AgentId, CompactionLevel, LoopDefinition } from "./types";

/** How to start one headless run of an agent CLI. Executed with execFile, never through a shell. */
export interface Invocation {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Settings the CLI cannot honour, shown to the user instead of silently ignored. */
  unsupported: string[];
}

/**
 * Compaction mapping per CLI. Sources (checked Dec 2026):
 * - Claude Code: CLAUDE_AUTOCOMPACT_PCT_OVERRIDE (1-100, can only lower the trigger), DISABLE_AUTO_COMPACT=1.
 * - Codex: model_auto_compact_token_limit (can only trigger earlier); no user-facing off switch.
 * Re-check both on every CLI upgrade; the contract tests in test/agents.test.ts pin the current mapping.
 */
function compaction(agent: AgentId, level: CompactionLevel): { env: Record<string, string>; args: string[]; unsupported?: string } {
  if (level === "default") return { env: {}, args: [] };
  switch (agent) {
    case "claude-code":
      if (level === "early") return { env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" }, args: [] };
      if (level === "off") return { env: { DISABLE_AUTO_COMPACT: "1" }, args: [] };
      return { env: {}, args: [], unsupported: "Claude Code cannot compact later than its default" };
    case "codex":
      if (level === "early") return { env: {}, args: ["-c", "model_auto_compact_token_limit=100000"] };
      return { env: {}, args: [], unsupported: `Codex has no setting for compaction "${level}"` };
    default:
      return { env: {}, args: [], unsupported: `${agent} has no compaction setting` };
  }
}

/** Build the prompt every run gets: project instructions first, then the loop's own prompt. */
export function composePrompt(loop: LoopDefinition, instructions: string): string {
  const parts: string[] = [];
  if (instructions.trim()) {
    parts.push(`Project instructions (follow them for this whole task):\n\n${instructions.trim()}`);
  }
  parts.push(
    "You are running unattended in a dedicated git worktree. Do not run git commit, git push or open pull requests; " +
      "Lamplighter handles git after you finish, according to this loop's permissions.",
  );
  parts.push(loop.prompt);
  return parts.join("\n\n---\n\n");
}

/**
 * What the agent may do without a person there to approve it. Sources (checked Dec 2026):
 * - Claude Code: --permission-mode acceptEdits, --allowedTools "Bash(cmd:*)", --disallowedTools, --dangerously-skip-permissions.
 * - Codex: exec --sandbox read-only | workspace-write | --dangerously-bypass-approvals-and-sandbox.
 * - Copilot CLI: --allow-tool 'write', --allow-tool 'shell(cmd)', --allow-all-tools.
 * - Cursor CLI: --force allows every command; it has no per-command list.
 */
function permissionArgs(loop: LoopDefinition): { args: string[]; unsupported?: string } {
  const cmds = loop.allowCommands.map((c) => c.trim()).filter(Boolean);
  switch (loop.agent) {
    case "claude-code": {
      const bash = cmds.map((c) => `Bash(${c}:*)`);
      if (loop.permissions === "full") return { args: ["--dangerously-skip-permissions"] };
      if (loop.permissions === "read-only") {
        return { args: ["--disallowedTools", "Edit,Write,NotebookEdit", ...(bash.length ? ["--allowedTools", bash.join(",")] : [])] };
      }
      return { args: ["--permission-mode", "acceptEdits", ...(bash.length ? ["--allowedTools", bash.join(",")] : [])] };
    }
    case "codex":
      if (loop.permissions === "full") return { args: ["--dangerously-bypass-approvals-and-sandbox"] };
      return { args: ["--sandbox", loop.permissions === "read-only" ? "read-only" : "workspace-write"], unsupported: cmds.length ? "Codex runs commands inside its sandbox; allowCommands is not needed and is ignored" : undefined };
    case "copilot":
      if (loop.permissions === "full") return { args: ["--allow-all-tools"] };
      if (loop.permissions === "read-only") return { args: cmds.flatMap((c) => ["--allow-tool", `shell(${c})`]) };
      return { args: ["--allow-tool", "write", ...cmds.flatMap((c) => ["--allow-tool", `shell(${c})`])] };
    case "cursor":
      if (loop.permissions === "read-only") return { args: [] };
      return { args: ["--force"], unsupported: loop.permissions === "edit" && cmds.length ? "Cursor CLI cannot limit commands to a list; with edit it may run any command" : undefined };
  }
}

export function buildInvocation(loop: LoopDefinition, prompt: string): Invocation {
  const c = compaction(loop.agent, loop.compaction);
  const p = permissionArgs(loop);
  const unsupported = [c.unsupported, p.unsupported].filter((x): x is string => !!x);
  const env: Record<string, string> = { ...c.env };
  const model = loop.model ? [loop.model] : [];

  switch (loop.agent) {
    case "claude-code":
      return {
        command: "claude",
        args: ["-p", prompt, "--output-format", "json", ...p.args, ...(model.length ? ["--model", loop.model] : [])],
        env,
        unsupported,
      };
    case "codex":
      return {
        command: "codex",
        args: ["exec", ...c.args, ...p.args, ...(model.length ? ["--model", loop.model] : []), "--json", prompt],
        env,
        unsupported,
      };
    case "copilot":
      return { command: "copilot", args: ["-p", prompt, ...p.args, ...(model.length ? ["--model", loop.model] : [])], env, unsupported };
    case "cursor":
      return { command: "cursor-agent", args: ["-p", prompt, "--output-format", "json", ...p.args], env, unsupported };
  }
}

export interface AgentOutcome {
  ok: boolean;
  usageLimit: boolean;
  message: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

/**
 * Read `claude -p --output-format json` output. A usage-limit hit exits 1 with is_error: true and
 * api_error "usage_limit_reached" while subtype can still say "success", so never trust subtype alone.
 * A weekly-limit exit may print nothing at all.
 */
export function parseClaudeResult(stdout: string, exitCode: number): AgentOutcome {
  const lastJson = stdout
    .trim()
    .split("\n")
    .reverse()
    .find((l) => l.trim().startsWith("{"));
  if (!lastJson) {
    return { ok: false, usageLimit: false, message: exitCode === 0 ? "the agent printed nothing" : `the agent exited with code ${exitCode} and printed nothing` };
  }
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(lastJson) as Record<string, unknown>;
  } catch {
    return { ok: false, usageLimit: false, message: "output was not JSON" };
  }
  const usage = (r.usage ?? {}) as Record<string, unknown>;
  const isError = r.is_error === true || exitCode !== 0;
  const apiError = typeof r.api_error === "string" ? r.api_error : "";
  const usageLimit = apiError === "usage_limit_reached" || r.status === 429;
  return {
    ok: !isError,
    usageLimit,
    message: usageLimit ? "usage limit reached" : typeof r.result === "string" ? r.result.slice(0, 500) : apiError || (isError ? "failed" : "done"),
    inputTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : undefined,
    outputTokens: typeof usage.output_tokens === "number" ? usage.output_tokens : undefined,
    costUsd: typeof r.total_cost_usd === "number" ? r.total_cost_usd : undefined,
  };
}
