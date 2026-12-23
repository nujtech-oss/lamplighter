// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import type { AgentId, CompactionLevel, LoopDefinition } from "./types";
import { looksLikeUsageLimit, STREAMS_USAGE, usageFrom } from "./usage";

/**
 * CLI versions the adapter contract tests (test/contracts) are pinned to. Cursor's CLI is not on npm and
 * is not pinned; its flags are from its last published reference.
 */
export const TESTED_VERSIONS = { "claude-code": "2.1.352", codex: "0.178.0", copilot: "1.0.128" } as const;

/**
 * Variables that make a CLI bill an API key instead of the signed-in plan (checked Dec 2026).
 * `billing: subscription` removes them all; `notice` is the one that on its own switches the CLI to the key.
 */
export const API_KEY_VARS: Record<AgentId, { remove: string[]; notice?: string }> = {
  "claude-code": { remove: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], notice: "ANTHROPIC_API_KEY" },
  codex: { remove: ["CODEX_API_KEY", "OPENAI_API_KEY"], notice: "CODEX_API_KEY" },
  copilot: { remove: [] },
  cursor: { remove: ["CURSOR_API_KEY"], notice: "CURSOR_API_KEY" },
};

/** How to start one headless run of an agent CLI. Started directly, never through a shell. */
export interface Invocation {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Variables removed from the inherited environment (API keys, on a `billing: subscription` loop). */
  unsetEnv: string[];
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
 * Git and GitHub commands the agent may not run itself: Lamplighter does these, after the checks pass.
 * Claude Code and Copilot CLI enforce them as deny rules, which beat every allow rule, also with full access.
 * Rules match the start of a command, so they stop an agent's normal habits, not a determined workaround
 * (`git -C . push`); the runner also looks for commits and pushes the agent made by itself. Codex and Cursor
 * have no such list and are only told in the prompt.
 */
export const DENIED_GIT = ["git commit", "git push", "git merge", "git rebase", "git reset", "git checkout", "git switch", "git stash", "git branch -D", "git worktree", "gh pr create", "gh pr merge"];

/**
 * What the agent may do without a person there to approve it. Sources (checked Dec 2026):
 * - Claude Code 2.1.352: --permission-mode acceptEdits, --allowedTools "Bash(cmd:*)", --disallowedTools, --dangerously-skip-permissions.
 * - Codex 0.178.0: exec --sandbox read-only | workspace-write | --dangerously-bypass-approvals-and-sandbox.
 * - Copilot CLI 1.0.128: --allow-tool 'write', --allow-tool 'shell(cmd)', --allow-all-tools, --deny-tool (wins over allows).
 * - Cursor CLI: --force allows every command; it has no per-command list.
 */
function permissionArgs(loop: LoopDefinition): { args: string[]; unsupported?: string } {
  const listed = loop.allowCommands.map((c) => c.trim()).filter(Boolean);
  const denies = loop.agent === "claude-code" || loop.agent === "copilot";
  const refused = denies ? listed.filter((c) => DENIED_GIT.some((d) => c === d || c.startsWith(`${d} `))) : [];
  const cmds = listed.filter((c) => !refused.includes(c));
  const note = refused.length ? `allowed command${refused.length === 1 ? "" : "s"} ignored: ${refused.join(", ")}. Lamplighter commits, pushes and opens pull requests itself, after its checks` : undefined;
  switch (loop.agent) {
    case "claude-code": {
      const bash = cmds.map((c) => `Bash(${c}:*)`);
      const deny = DENIED_GIT.map((c) => `Bash(${c}:*)`);
      if (loop.permissions === "full") return { args: ["--dangerously-skip-permissions", "--disallowedTools", deny.join(",")], unsupported: note };
      if (loop.permissions === "read-only") {
        return { args: ["--disallowedTools", ["Edit", "Write", "NotebookEdit", ...deny].join(","), ...(bash.length ? ["--allowedTools", bash.join(",")] : [])], unsupported: note };
      }
      return { args: ["--permission-mode", "acceptEdits", "--disallowedTools", deny.join(","), ...(bash.length ? ["--allowedTools", bash.join(",")] : [])], unsupported: note };
    }
    case "codex":
      if (loop.permissions === "full") return { args: ["--dangerously-bypass-approvals-and-sandbox"] };
      return { args: ["--sandbox", loop.permissions === "read-only" ? "read-only" : "workspace-write"], unsupported: cmds.length ? "Codex runs commands inside its sandbox; allowCommands is not needed and is ignored" : undefined };
    case "copilot": {
      const deny = DENIED_GIT.flatMap((c) => ["--deny-tool", `shell(${c})`]);
      if (loop.permissions === "full") return { args: ["--allow-all-tools", ...deny], unsupported: note };
      if (loop.permissions === "read-only") return { args: [...cmds.flatMap((c) => ["--allow-tool", `shell(${c})`]), "--deny-tool", "write", ...deny], unsupported: note };
      return { args: ["--allow-tool", "write", ...cmds.flatMap((c) => ["--allow-tool", `shell(${c})`]), ...deny], unsupported: note };
    }
    case "cursor":
      if (loop.permissions === "read-only") return { args: [] };
      return { args: ["--force"], unsupported: loop.permissions === "edit" && cmds.length ? "Cursor CLI cannot limit commands to a list; with edit it may run any command" : undefined };
  }
}

export function buildInvocation(loop: LoopDefinition, prompt: string, inherited: NodeJS.ProcessEnv = {}): Invocation {
  const c = compaction(loop.agent, loop.compaction);
  const p = permissionArgs(loop);
  const unsupported = [c.unsupported, p.unsupported].filter((x): x is string => !!x);
  if (loop.budget.maxTokensPerRun > 0 && !STREAMS_USAGE[loop.agent]) {
    unsupported.push(`${loop.agent} does not report tokens while it works, so the token limit cannot stop it part-way; going over it is noted after the run`);
  }
  const keys = API_KEY_VARS[loop.agent];
  if (loop.billing === "auto" && keys.notice && inherited[keys.notice]) {
    unsupported.push(`${keys.notice} is set on this computer, so this run may be billed to that key instead of your plan. Turn on "Use my plan only" (billing: subscription) to ignore it, or set billing: api-key if this is what you want`);
  }
  const env: Record<string, string> = { ...c.env };
  const unsetEnv = loop.billing === "subscription" ? keys.remove : [];
  const model = loop.model ? [loop.model] : [];

  switch (loop.agent) {
    case "claude-code":
      return {
        command: "claude",
        // stream-json (needs --verbose with -p) feeds the live view; its last line is the usual result object.
        args: ["-p", prompt, "--output-format", "stream-json", "--verbose", ...p.args, ...(model.length ? ["--model", loop.model] : [])],
        env,
        unsetEnv,
        unsupported,
      };
    case "codex":
      return {
        command: "codex",
        args: ["exec", ...c.args, ...p.args, ...(model.length ? ["--model", loop.model] : []), "--json", prompt],
        env,
        unsetEnv,
        unsupported,
      };
    case "copilot":
      // --output-format json (JSONL) ends with a result event carrying exitCode and premium-request usage.
      return { command: "copilot", args: ["-p", prompt, "--output-format", "json", ...p.args, ...(model.length ? ["--model", loop.model] : [])], env, unsetEnv, unsupported };
    case "cursor":
      return { command: "cursor-agent", args: ["-p", prompt, "--output-format", "stream-json", ...p.args, ...(model.length ? ["--model", loop.model] : [])], env, unsetEnv, unsupported };
  }
}

export interface AgentOutcome {
  ok: boolean;
  usageLimit: boolean;
  message: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
  /** Copilot bills in premium requests, not tokens. */
  premiumRequests?: number;
}

/**
 * Read `claude -p --output-format stream-json --verbose` output (also plain `json`, which is the last line).
 * Checked against Claude Code 2.1.352: an API failure still ends with a result whose subtype is "success",
 * with is_error: true, terminal_reason "api_error" and api_error_status (HTTP status or null). The
 * assistant event before it carries `error` ("authentication_failed", "rate_limit", ...). Older builds
 * wrote api_error: "usage_limit_reached". A weekly-limit exit may print nothing at all.
 */
export function parseClaudeResult(stdout: string, exitCode: number): AgentOutcome {
  const lines = stdout.trim().split("\n");
  let assistantError = "";
  for (const l of lines) {
    if (!l.includes('"error"')) continue;
    try {
      const e = JSON.parse(l) as Record<string, unknown>;
      if (e.type === "assistant" && typeof e.error === "string") assistantError = e.error;
    } catch {
      /* not JSON */
    }
  }
  const lastJson = [...lines].reverse().find((l) => l.trim().startsWith("{") && l.includes('"result"'));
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
  const status = typeof r.api_error_status === "number" ? r.api_error_status : typeof r.status === "number" ? r.status : 0;
  const resultText = typeof r.result === "string" ? r.result : "";
  const usageLimit = isError && (apiError === "usage_limit_reached" || status === 429 || /rate_limit|usage_limit/.test(assistantError) || looksLikeUsageLimit(`${apiError} ${resultText}`));
  const signedOut = isError && (assistantError === "authentication_failed" || status === 401);
  return {
    ok: !isError,
    usageLimit,
    message: usageLimit
      ? "usage limit reached"
      : signedOut
        ? "Claude Code is not signed in for this account. Run claude once in a terminal to sign in."
        : resultText
          ? resultText.slice(0, isError ? 500 : 4000)
          : apiError || assistantError || (isError ? "failed" : "done"),
    inputTokens: typeof usage.input_tokens === "number" ? usage.input_tokens + (typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0) : undefined,
    outputTokens: typeof usage.output_tokens === "number" ? usage.output_tokens : undefined,
    costUsd: typeof r.total_cost_usd === "number" ? r.total_cost_usd : undefined,
  };
}

/**
 * Read `codex exec --json` output: thread.started, turn.started, item.*, then turn.completed (with
 * usage) or turn.failed / error. Usage is summed over turns. Checked Dec 2026.
 */
export function parseCodexResult(stdout: string, stderr: string, exitCode: number): AgentOutcome {
  const u = usageFrom(stdout);
  let lastMessage = "";
  let failure = "";
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(t) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (e.type === "item.completed") {
      const item = (e.item ?? {}) as Record<string, unknown>;
      if ((item.type ?? item.item_type) === "agent_message" && typeof item.text === "string") lastMessage = item.text;
    } else if (e.type === "turn.failed") {
      const err = (e.error ?? {}) as Record<string, unknown>;
      failure = typeof err.message === "string" ? err.message : "the turn failed";
    } else if (e.type === "error") {
      failure = typeof e.message === "string" ? e.message : "error";
    }
  }
  const ok = exitCode === 0 && !failure;
  const errText = failure || stderr.trim().split("\n").filter(Boolean).at(-1) || "";
  const usageLimit = !ok && looksLikeUsageLimit(`${failure}\n${stderr}`);
  return {
    ok,
    usageLimit,
    message: usageLimit ? "usage limit reached" : ok ? (lastMessage || "done").slice(0, 500) : (errText || `exit ${exitCode}`).slice(0, 500),
    inputTokens: u.inputTokens || undefined,
    outputTokens: u.outputTokens || undefined,
    cachedTokens: u.cachedTokens || undefined,
  };
}

/**
 * Cursor CLI stream-json ends with {"type":"result","subtype":"success","is_error":false,"result":"..."}.
 * Usage is read when present. Copilot CLI prints plain text. Both use the exit code and stderr.
 */
export function parseGenericResult(agent: AgentId, stdout: string, stderr: string, exitCode: number): AgentOutcome {
  if (agent === "cursor") {
    const last = stdout.trim().split("\n").reverse().find((l) => l.trim().startsWith("{") && l.includes('"result"'));
    if (last) {
      try {
        const r = JSON.parse(last) as Record<string, unknown>;
        if (r.type === "result") {
          const u = usageFrom(last);
          const ok = exitCode === 0 && r.is_error !== true;
          const text = typeof r.result === "string" ? r.result : "";
          const usageLimit = !ok && looksLikeUsageLimit(`${text}\n${stderr}`);
          return { ok, usageLimit, message: usageLimit ? "usage limit reached" : (text || (ok ? "done" : stderr.trim() || `exit ${exitCode}`)).slice(0, 500), inputTokens: u.inputTokens || undefined, outputTokens: u.outputTokens || undefined };
        }
      } catch {
        /* fall through */
      }
    }
  }
  if (agent === "copilot") {
    // Copilot CLI 1.0.128 JSONL: {"type":"result","exitCode":N,"usage":{"premiumRequests":N,"codeChanges":{...}}}
    const last = stdout.trim().split("\n").reverse().find((l) => l.includes('"type":"result"'));
    let premiumRequests: number | undefined;
    let evCode = exitCode;
    if (last) {
      try {
        const r = JSON.parse(last) as Record<string, unknown>;
        const u = (r.usage ?? {}) as Record<string, unknown>;
        if (typeof u.premiumRequests === "number") premiumRequests = u.premiumRequests;
        if (typeof r.exitCode === "number") evCode = r.exitCode;
      } catch {
        /* plain text output */
      }
    }
    const ok = exitCode === 0 && evCode === 0;
    const usageLimit = !ok && looksLikeUsageLimit(stderr);
    const errLine = stderr.trim().split("\n").find((l) => l.trim()) ?? "";
    const text = lastText(stdout);
    return { ok, usageLimit, premiumRequests, message: usageLimit ? "usage limit reached" : ok ? (text || "done").slice(0, 500) : (errLine || `exit ${exitCode}`).slice(0, 500) };
  }
  const ok = exitCode === 0;
  const usageLimit = !ok && looksLikeUsageLimit(`${stderr}\n${stdout.slice(-2000)}`);
  const tail = stdout.trim().split("\n").slice(-5).join("\n");
  return { ok, usageLimit, message: usageLimit ? "usage limit reached" : ok ? (tail || "done").slice(0, 500) : (stderr.trim() || `exit ${exitCode}`).slice(0, 500) };
}

/** The last thing the agent said, from JSONL events with a text-like field, or the last plain lines. */
function lastText(stdout: string): string {
  let text = "";
  const plain: string[] = [];
  for (const l of stdout.split("\n")) {
    const t = l.trim();
    if (!t) continue;
    if (!t.startsWith("{")) {
      plain.push(t);
      continue;
    }
    try {
      const e = JSON.parse(t) as Record<string, unknown>;
      const data = (e.data ?? e) as Record<string, unknown>;
      for (const k of ["content", "text", "message"]) if (typeof data[k] === "string" && (data[k] as string).trim()) text = data[k] as string;
    } catch {
      /* skip */
    }
  }
  return text || plain.slice(-5).join("\n");
}

/** One parser per CLI. Claude also gets a stderr check, since a weekly limit can print nothing to stdout. */
export function parseOutcome(agent: AgentId, stdout: string, stderr: string, exitCode: number): AgentOutcome {
  // Windows programs end lines with \r\n; the \r must not end up in messages.
  stdout = stdout.replace(/\r\n/g, "\n");
  stderr = stderr.replace(/\r\n/g, "\n");
  if (agent === "claude-code") {
    const o = parseClaudeResult(stdout, exitCode);
    const err = stderr.trim().split("\n").filter(Boolean).at(-1);
    const usageLimit = o.usageLimit || (!o.ok && looksLikeUsageLimit(stderr));
    const u = usageFrom(stdout);
    const withUsage = { ...o, usageLimit, cachedTokens: u.cachedTokens || undefined, message: usageLimit ? "usage limit reached" : o.message };
    return !o.ok && !usageLimit && /printed nothing/.test(o.message) && err ? { ...withUsage, message: `the agent stopped with an error (exit ${exitCode}): ${err.slice(0, 300)}` } : withUsage;
  }
  if (agent === "codex") return parseCodexResult(stdout, stderr, exitCode);
  return parseGenericResult(agent, stdout, stderr, exitCode);
}
