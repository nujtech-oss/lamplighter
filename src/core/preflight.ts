// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { AGENT_CLI, resolveCommand } from "./agentPath";
import { git, gitVersion } from "./git";
import { parseLoopFile } from "./loopFile";
import { loopLocation } from "./loopPaths";
import { PLACEHOLDER_DESCRIPTION, PLACEHOLDER_PROMPT } from "./templates";
import type { LoopDefinition } from "./types";
import { fmtTokens, SMALL_TOKEN_CAP } from "./usage";

export type IssueLevel = "error" | "warn" | "info";

/** Something that stops a loop from running, or will surprise its owner, with the fix in plain words. */
export interface PreflightIssue {
  level: IssueLevel;
  message: string;
  fix?: string;
  /** A one-click fix the editor can offer. */
  action?: "createInstructions" | "turnOnScheduler" | "registerRepo" | "useBranch" | "moveToRepo";
  /** Extra data for the action, such as the branch name to switch to. */
  actionArg?: string;
}

export interface PreflightResult {
  loop?: LoopDefinition;
  repoRoot?: string;
  agentPath?: string;
  issues: PreflightIssue[];
}

export interface PreflightOptions {
  /** Is the repo in the scheduler's list? Unknown when undefined. */
  registered?: boolean;
  /** Is the OS scheduler job installed? Unknown when undefined. */
  schedulerOn?: boolean;
  resolve?: typeof resolveCommand;
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(
    () => true,
    () => false,
  );
}

/** Everything that can be checked before a run, fast enough to call each time a loop is opened. */
export async function preflight(loopFile: string, opts: PreflightOptions = {}): Promise<PreflightResult> {
  const issues: PreflightIssue[] = [];
  const text = await fs.readFile(loopFile, "utf8");
  const parsed = parseLoopFile(text, path.basename(loopFile, ".loop.md"));
  for (const e of parsed.errors) issues.push({ level: "error", message: e });
  for (const w of parsed.warnings) issues.push({ level: "warn", message: w });
  const loop = parsed.loop;
  // Template text left in place: the agent would be asked to "describe the task".
  if (loop && PLACEHOLDER_PROMPT.test(loop.prompt)) {
    issues.push({ level: "error", message: "The task is still the template text, so the agent has nothing real to do.", fix: "Write what the agent should do each run in the Task box (or under the frontmatter)." });
  }
  if (loop && loop.description.trim() === PLACEHOLDER_DESCRIPTION) {
    issues.push({ level: "warn", message: "The description is still the template text.", fix: "Say in one line what this loop does; it is what you see in the Loops view and in run notifications." });
  }
  if (loopLocation(loopFile) === "archived") {
    issues.push({ level: "error", message: "This loop is archived, so it does not run.", fix: "Restore it first: Restore in the Loops view, or in the loop editor." });
    return { loop, issues };
  }

  const dir = path.dirname(loopFile);
  const top = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) {
    issues.push({
      level: "error",
      message: `${path.dirname(dir)} is not a git repository, so there is nothing for the agent to work on.`,
      fix: "Keep loops inside a project repo, in its .lamplighter folder. Move this file there, or run git init in this folder.",
      action: "moveToRepo",
    });
    return { loop, issues };
  }
  const repoRoot = top.stdout.trim();
  if (!loop) return { repoRoot, issues };

  // Base branch, locally or on the remote.
  const remote = (await git(repoRoot, ["remote"])).stdout.split("\n").filter(Boolean);
  const hasOrigin = remote.includes("origin");
  const hasBase =
    (await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${loop.baseBranch}`])).code === 0 ||
    (hasOrigin && (await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${loop.baseBranch}`])).code === 0);
  if (!hasBase) {
    const current = (await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    issues.push({
      level: "error",
      message: `Base branch "${loop.baseBranch}" does not exist in this repo.`,
      fix: current && current !== "HEAD" ? `Use "${current}", the branch you're on.` : "Set the base branch to your main branch.",
      action: current && current !== "HEAD" ? "useBranch" : undefined,
      actionArg: current,
    });
  }
  if (!hasOrigin) {
    issues.push(
      loop.git.push
        ? { level: "error", message: "This loop pushes, but the repo has no remote called origin.", fix: "Add a remote (git remote add origin <url>) or turn off Push." }
        : { level: "info", message: "No remote: results stay on this machine, which is fine for trying things out." },
    );
  }

  if (loop.agent === "claude-code" && loop.budget.maxTokensPerRun > 0 && loop.budget.maxTokensPerRun < SMALL_TOKEN_CAP) {
    issues.push({ level: "warn", message: `A limit of ${fmtTokens(loop.budget.maxTokensPerRun)} tokens will probably stop Claude Code before it gets anything done: it uses 25,000 to 40,000 just to start.`, fix: "Use 100,000 or more, or 0 for no limit." });
  }

  // The agent CLI itself.
  const cli = AGENT_CLI[loop.agent];
  const agentPath = await (opts.resolve ?? resolveCommand)(cli.command);
  if (!agentPath) {
    issues.push({ level: "error", message: `${cli.label} (${cli.command}) was not found on this computer.`, fix: `Install it: ${cli.install}. If it is installed somewhere unusual, set LAMPLIGHTER_${cli.command.toUpperCase().replace(/-/g, "_")}_PATH to its full path.` });
  }
  for (const fb of loop.fallback) {
    const other = AGENT_CLI[fb];
    if (!(await (opts.resolve ?? resolveCommand)(other.command))) {
      issues.push({ level: "warn", message: `${other.label} (${other.command}) was not found, so it can't take over when the main agent reaches its limit.`, fix: `Install it: ${other.install}. Or untick it under Agent.` });
    }
  }
  if (loop.git.openPr && !(await (opts.resolve ?? resolveCommand)("gh"))) {
    issues.push({ level: "error", message: "This loop opens pull requests, which needs the GitHub CLI (gh).", fix: "Install it (brew install gh) and run gh auth login, or turn off Open PR." });
  }
  if (loop.guards.conflictCheck) {
    const v = await gitVersion();
    if (v && (v[0] < 2 || (v[0] === 2 && v[1] < 38))) {
      issues.push({ level: "warn", message: `git ${v.join(".")} is too old for the conflict check (needs 2.38).`, fix: "Update git, or turn off the conflict check." });
    }
  }

  // Instructions every run reads.
  if (loop.instructionsFile) {
    const p = path.isAbsolute(loop.instructionsFile) ? loop.instructionsFile : path.join(repoRoot, loop.instructionsFile);
    if (!(await exists(p))) {
      issues.push({ level: "warn", message: `Project instructions file ${loop.instructionsFile} is missing.`, fix: "Create it with the rules every run must follow.", action: "createInstructions" });
    }
  }

  // Will it actually fire on schedule?
  if (loop.enabled && loop.schedule !== "manual") {
    if (opts.schedulerOn === false) {
      issues.push({ level: "warn", message: "The scheduler is off, so this loop only runs when you press Run now.", fix: "Turn on the scheduler.", action: "turnOnScheduler" });
    } else if (opts.registered === false) {
      issues.push({ level: "warn", message: "This repo is not in the scheduler's list yet, so the schedule will not fire.", fix: "Add it to the scheduler.", action: "registerRepo" });
    }
  }
  if (!loop.enabled) issues.push({ level: "info", message: "Paused: the schedule will not fire until you resume it." });

  return { loop, repoRoot, agentPath, issues };
}
