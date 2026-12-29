// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

/** Agent CLIs Lamplighter can drive. */
export type AgentId = "claude-code" | "codex" | "copilot" | "cursor";

export type CompactionLevel = "early" | "default" | "late" | "off";

/**
 * auto: whatever the agent CLI picks, with a note on the run when an API key is set. subscription: API keys are
 * removed from the agent's environment. api-key: paying by key is intended, so there is no note.
 */
export type Billing = "auto" | "subscription" | "api-key";

/** What the agent may do on its own during an unattended run. */
export type AgentPermissions = "read-only" | "edit" | "full";

export interface GitPermissions {
  commit: boolean;
  push: boolean;
  openPr: boolean;
  /** Branch names or globs the loop may never write to. */
  protectedBranches: string[];
}

export interface WorktreeSettings {
  enabled: boolean;
  /** Folder that holds this loop's worktrees, relative to the repo root unless absolute. */
  baseDir: string;
  /** Remove a worktree this many days after its last run. 0 keeps it. */
  cleanupAfterDays: number;
  /** Remove the worktree once its branch is merged. */
  cleanupOnMerge: boolean;
}

export interface Budget {
  maxRunsPerDay: number;
  /** Stop the loop once the week's spend passes this many US dollars. 0 means no cap. */
  maxUsdPerWeek: number;
  /** Stop a single run past this many tokens. 0 means no cap. */
  maxTokensPerRun: number;
  /** Skip runs during the provider's published peak window. */
  skipPeakHours: boolean;
  /** Hold a scheduled run that would not fit in what is left of the plan's limits, until it does. */
  waitForLimit: boolean;
  /** Percent of each plan limit scheduled runs leave for the person's own work. */
  keepFree: number;
}

export interface Guards {
  secretScan: boolean;
  packageCheck: boolean;
  /** Dry-run merge against the base branch before pushing. */
  conflictCheck: boolean;
  /** Extra branches to dry-run merge against (v0.2: open PR branches). */
  conflictCheckAgainst: string[];
}

/** A parsed `.lamplighter/<name>.loop.md` file. */
export interface LoopDefinition {
  formatVersion: 1;
  name: string;
  description: string;
  /** Five-field cron expression in local time, or "manual". */
  schedule: string;
  /** Last day the loop may run, ISO date. Empty means no end. */
  endDate: string;
  agent: AgentId;
  model: string;
  /** Agents that take over, in this order, when the one before stops on its usage limit. */
  fallback: AgentId[];
  /** read-only: look only. edit: change files, plus the commands in allowCommands. full: anything, no prompts. */
  permissions: AgentPermissions;
  /** Shell commands the agent may run without asking, matched by prefix (e.g. "npm test"). */
  allowCommands: string[];
  billing: Billing;
  compaction: CompactionLevel;
  baseBranch: string;
  branchTemplate: string;
  worktree: WorktreeSettings;
  git: GitPermissions;
  budget: Budget;
  guards: Guards;
  /** Project instructions file every run must follow, relative to the repo root. */
  instructionsFile: string;
  enabled: boolean;
  /** The prompt: the Markdown body under the frontmatter. */
  prompt: string;
}

/** Where an inventory entry came from. */
export type SourceKind =
  | "lamplighter"
  | "vscode-automation"
  | "claude-desktop"
  | "claude-code-session"
  | "claude-code-scheduler";

export interface InventoryEntry {
  source: SourceKind;
  name: string;
  /** Human-readable schedule, or "" when the source does not store one. */
  schedule: string;
  /** File that defines the entry. */
  file: string;
  /** Lamplighter can run and edit it directly. */
  managed: boolean;
  enabled: boolean;
  /** Problems found while reading the entry. */
  warnings: string[];
  /** Raw cron for Lamplighter loops, filled in by the editor for "next run" math. */
  cron?: string;
  /** Folder name of the repo (or workspace folder) a Lamplighter loop belongs to. */
  repo?: string;
  /** Position in a file that holds several tasks, so one of them can be imported. */
  taskIndex?: number;
  /** An archived Lamplighter loop, in `.lamplighter/archive/`. It never runs. */
  archived?: boolean;
}

export type RunStatus = "running" | "succeeded" | "failed" | "skipped" | "held";

export interface RunRecord {
  id: string;
  loop: string;
  agent: AgentId;
  startedAt: string;
  finishedAt?: string;
  status: RunStatus;
  /** Why a run was skipped, failed or held. */
  reason?: string;
  exitCode?: number;
  branch?: string;
  worktree?: string;
  filesChanged?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Tokens read from the prompt cache. Not counted against the token cap. */
  cachedTokens?: number;
  costUsd?: number;
  /** Percent of each plan limit that went during the run, by window ("5h", "7d"). */
  limitUse?: Record<string, number>;
  /** Copilot bills in premium requests, not tokens. */
  premiumRequests?: number;
  /** The run was ended early, by the person or by the loop's token cap. */
  stopped?: "user" | "token-cap";
  /** The Lamplighter process doing the run, so a run cut off by a restart can be told from a live one. */
  runnerPid?: number;
  /** Repo the run belongs to, so the editor can show its diff and act on its branch. */
  repoRoot?: string;
  /** Commit the run started from. */
  startCommit?: string;
  /** The agent's own closing summary, trimmed. */
  summary?: string;
  /** Last lines the agent printed to stderr, secrets scrubbed, for failed runs. */
  errorOutput?: string;
  /** What the person decided about the result in the run panel. */
  resolution?: "reviewed" | "pushed" | "discarded" | "merged";
  /** Branch the run started from and its pull request goes to. */
  baseBranch?: string;
  /** The pull request opened for this run. */
  prUrl?: string;
  /** Agents that stopped on their usage limit before `agent` took over. */
  fallbackFrom?: AgentId[];
  /** Why the working copy was removed on its own: its branch was merged, or the run was old. */
  cleanedUp?: "merged" | "old";
  /** SHA-256 of the instructions file the run used. */
  instructionsHash?: string;
  guardFindings?: GuardFinding[];
  /** Every check and how it ended, passes included, so the run page can show all of them. */
  guardResults?: GuardResult[];
}

/** The checks a run page lists: limits before the run, then secret, package and conflict checks on its output. */
export type GuardCheckId = "limits" | "secret" | "package" | "conflict";

/**
 * pass, warn or block: the check ran. off: the loop turns it off. nothing: the agent changed no files, so
 * there was nothing to check. not-reached: the run ended before this check.
 */
export type GuardState = "pass" | "warn" | "block" | "off" | "nothing" | "not-reached";

export interface GuardResult {
  check: GuardCheckId;
  state: GuardState;
}

export interface GuardFinding {
  guard: "secret" | "package" | "conflict" | "budget" | "peak-hours" | "git-permission";
  severity: "block" | "warn";
  message: string;
  file?: string;
  line?: number;
}
