// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { buildInvocation, composePrompt, parseClaudeResult, type AgentOutcome } from "./agents";
import { renderBranchName } from "./branchName";
import { resolveCommand, widenedPath } from "./agentPath";
import { addWorktree, baseMoved, conflictCheck, git, removeWorktree, runDiff } from "./git";
import { blocks, checkPackages, gitActionAllowed, preRunChecks, registryExists, scanDiffForSecrets, summarizeGuards, type ExistsFn } from "./guards";
import { parseLoopFile } from "./loopFile";
import { preflight } from "./preflight";
import { newRunId, scrubText, sha256, type RunLog } from "./runLog";
import type { GuardCheckId, GuardFinding, LoopDefinition, RunRecord } from "./types";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type ExecFn = (command: string, args: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number }) => Promise<ExecResult>;

/** Real process runner: no shell, inherited environment plus the loop's variables. */
export const execAgent: ExecFn = (command, args, opts) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { cwd: opts.cwd, env: { ...process.env, PATH: widenedPath(), ...opts.env }, timeout: opts.timeoutMs, maxBuffer: 64 * 1024 * 1024, killSignal: "SIGTERM" },
      (err, stdout, stderr) => {
        const e = err as (Error & { code?: unknown; killed?: boolean; signal?: string }) | null;
        resolve({
          code: !e ? 0 : typeof e.code === "number" ? e.code : 127,
          stdout: String(stdout),
          stderr: String(stderr || (e && e.code === "ENOENT" ? `${command}: command not found` : e && typeof e.code === "string" ? `${command}: ${e.code}` : "")),
          timedOut: !!e?.killed && e.signal === "SIGTERM",
        });
      },
    );
  });

export interface RunOptions {
  repoRoot: string;
  loopFile: string;
  log: RunLog;
  now?: Date;
  exec?: ExecFn;
  packageExists?: ExistsFn;
  /** Remote used for fetch, push and the conflict check. */
  remote?: string;
  /** Hard stop for one agent run. Default 60 minutes. */
  timeoutMs?: number;
  /** Ticket id for the `{ticket}` branch placeholder. */
  ticket?: string;
  /** Extra text for a follow-up run, such as the files that conflicted last time. */
  followUp?: string;
  /** Finds the agent CLI. Defaults to a PATH-and-known-folders search; tests pass their own. */
  resolveCommand?: (command: string) => Promise<string | undefined>;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function hasRef(root: string, ref: string): Promise<boolean> {
  return (await git(root, ["rev-parse", "--verify", "--quiet", ref])).code === 0;
}

function outcomeFor(loop: LoopDefinition, r: ExecResult): AgentOutcome {
  if (r.timedOut) return { ok: false, usageLimit: false, message: "timed out" };
  if (loop.agent === "claude-code") {
    const o = parseClaudeResult(r.stdout, r.code);
    const err = r.stderr.trim().split("\n").filter(Boolean).at(-1);
    return !o.ok && /printed nothing/.test(o.message) && err ? { ...o, message: `the agent stopped with an error (exit ${r.code}): ${err.slice(0, 300)}` } : o;
  }
  return { ok: r.code === 0, usageLimit: false, message: r.code === 0 ? "done" : (r.stderr.trim() || `exit ${r.code}`).slice(0, 500) };
}

/** Remove a run's worktree and branch. False when either is still there, so the record keeps pointing at it. */
async function removeEmptyCopy(root: string, wtPath: string, branch: string): Promise<boolean> {
  try {
    await removeWorktree(root, wtPath);
  } catch {
    return false;
  }
  return (await git(root, ["branch", "-D", branch])).code === 0;
}

/**
 * One run of one loop, end to end. Every exit path appends a final record, so the log never shows a
 * run stuck in "running" unless the process itself died.
 */
export async function runLoop(opts: RunOptions): Promise<RunRecord> {
  const now = opts.now ?? new Date();
  const exec = opts.exec ?? execAgent;
  const remote = opts.remote ?? "origin";
  const text = await fs.readFile(opts.loopFile, "utf8");
  const parsed = parseLoopFile(text, path.basename(opts.loopFile, ".loop.md"));
  const id = newRunId();

  if (!parsed.loop) {
    const rec: RunRecord = { id, loop: path.basename(opts.loopFile, ".loop.md"), agent: "claude-code", startedAt: now.toISOString(), finishedAt: now.toISOString(), status: "failed", reason: `invalid loop file: ${parsed.errors.join("; ")}` };
    await opts.log.append(rec);
    return rec;
  }
  const loop = parsed.loop;
  const base: RunRecord = { id, loop: loop.name, agent: loop.agent, startedAt: now.toISOString(), status: "running" };
  // What the run page shows for every check, passes included.
  const reached = new Set<GuardCheckId>();
  let noChanges = false;
  let pre: GuardFinding[] = [];
  const finish = async (over: Partial<RunRecord>): Promise<RunRecord> => {
    const guardResults = summarizeGuards(loop, reached, noChanges, over.guardFindings ?? [], pre);
    const rec: RunRecord = { ...base, finishedAt: new Date().toISOString(), guardResults, ...over };
    await opts.log.append(rec);
    return rec;
  };

  // 0. Can it run at all? Fail fast with the fix in plain words.
  const resolver = opts.resolveCommand ?? (opts.exec ? async (c: string) => c : (c: string) => resolveCommand(c));
  const pf = await preflight(opts.loopFile, { resolve: resolver });
  const blocking = pf.issues.filter((i) => i.level === "error");
  if (blocking.length) {
    return finish({ repoRoot: opts.repoRoot, status: "failed", reason: blocking.map((i) => (i.fix ? `${i.message} ${i.fix}` : i.message)).join(" ") });
  }

  // 1. Should this fire start at all?
  pre = preRunChecks(loop, await opts.log.recent(), now);
  reached.add("limits");
  if (blocks(pre)) return finish({ status: "skipped", reason: pre.map((f) => f.message).join("; "), guardFindings: pre });
  await opts.log.append(base);

  const findings: GuardFinding[] = [...pre];

  // 2. Start from the freshest base we can see.
  const hasRemote = (await git(opts.repoRoot, ["remote", "get-url", remote])).code === 0;
  let startRef = loop.baseBranch;
  if (hasRemote) {
    const moved = await baseMoved(opts.repoRoot, loop.baseBranch, remote);
    if (moved) findings.push(moved);
    if (await hasRef(opts.repoRoot, `${remote}/${loop.baseBranch}`)) startRef = `${remote}/${loop.baseBranch}`;
  }
  if (!(await hasRef(opts.repoRoot, startRef))) return finish({ status: "failed", reason: `base branch ${startRef} not found`, guardFindings: findings });

  // 3. Worktree and branch.
  let cwd = opts.repoRoot;
  let branch = (await git(opts.repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  if (loop.worktree.enabled) {
    branch = renderBranchName(loop.branchTemplate, { loop: loop.name, agent: loop.agent, id, now, ticket: opts.ticket });
    try {
      cwd = await addWorktree(opts.repoRoot, loop.worktree.baseDir, branch, startRef);
    } catch (e) {
      return finish({ status: "failed", reason: (e as Error).message, guardFindings: findings });
    }
  }
  const startCommit = (await git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
  base.repoRoot = opts.repoRoot;
  base.startCommit = startCommit;
  base.branch = branch;
  base.worktree = cwd;

  // 4. Prompt with project instructions.
  const instrPath = path.isAbsolute(loop.instructionsFile) ? loop.instructionsFile : path.join(cwd, loop.instructionsFile);
  const instructions = (await exists(instrPath)) ? await fs.readFile(instrPath, "utf8") : "";
  if (!instructions && loop.instructionsFile) findings.push({ guard: "budget", severity: "warn", message: `instructions file ${loop.instructionsFile} not found` });
  const prompt = composePrompt(loop, instructions) + (opts.followUp ? `\n\n---\n\n${opts.followUp}` : "");
  const inv = buildInvocation(loop, prompt);
  for (const u of inv.unsupported) findings.push({ guard: "budget", severity: "warn", message: u });

  // 5. Run the agent.
  const command = (await resolver(inv.command)) ?? inv.command;
  const result = await exec(command, inv.args, { cwd, env: inv.env, timeoutMs: opts.timeoutMs ?? 60 * 60 * 1000 });
  const outcome = outcomeFor(loop, result);
  const usage = { inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens, costUsd: outcome.costUsd };
  const errorOutput = result.stderr.trim() ? scrubText(result.stderr.trim().split("\n").slice(-20).join("\n")).slice(0, 4000) : undefined;
  const common = { branch, worktree: cwd, exitCode: result.code, instructionsHash: instructions ? sha256(instructions) : undefined, summary: outcome.ok ? scrubText(outcome.message).slice(0, 4000) : undefined, ...usage };
  if (!outcome.ok) {
    // A failed run that changed nothing leaves no branch or worktree behind.
    if (loop.worktree.enabled && cwd !== opts.repoRoot && !(await runDiff(cwd, startCommit).catch(() => "x")).trim()) {
      const gone = (await removeEmptyCopy(opts.repoRoot, cwd, branch)) ? { branch: undefined, worktree: undefined } : {};
      return finish({ ...common, ...gone, status: "failed", reason: outcome.message, errorOutput, guardFindings: findings });
    }
    return finish({ ...common, status: "failed", reason: outcome.message, errorOutput, guardFindings: findings });
  }

  // 6. Guard the output.
  const diff = await runDiff(cwd, startCommit);
  const filesChanged = new Set(diff.split("\n").filter((l) => l.startsWith("+++ b/")).map((l) => l.slice(6))).size;
  if (!diff.trim()) {
    noChanges = true;
    // Nothing to review, so nothing is left behind: a nightly loop would otherwise add an empty branch every day.
    const gone = loop.worktree.enabled && cwd !== opts.repoRoot && (await removeEmptyCopy(opts.repoRoot, cwd, branch)) ? { branch: undefined, worktree: undefined } : {};
    return finish({ ...common, ...gone, filesChanged: 0, status: "succeeded", reason: "the agent finished and changed no files", guardFindings: findings });
  }
  if (loop.guards.secretScan) {
    findings.push(...scanDiffForSecrets(diff));
    reached.add("secret");
  }
  if (loop.guards.packageCheck) {
    findings.push(...(await checkPackages(diff, opts.packageExists ?? registryExists)));
    reached.add("package");
  }
  if (blocks(findings)) {
    // Keep the work for a human to look at; nothing is committed or pushed.
    return finish({ ...common, filesChanged, status: "held", reason: "a guard blocked the changes; nothing was committed", guardFindings: findings });
  }

  // 7. Git, by Lamplighter, only as far as the loop allows.
  const commitBlock = gitActionAllowed(loop, "commit", branch);
  if (commitBlock) return finish({ ...common, filesChanged, status: "succeeded", reason: `changes left uncommitted: ${commitBlock.message}`, guardFindings: findings });
  await git(cwd, ["add", "--all"]);
  // The repo's own commit hooks run as usual; Lamplighter never bypasses them.
  const commit = await git(cwd, ["commit", "-m", `chore(lamplighter): ${loop.name} run ${id}`]);
  if (commit.code !== 0) return finish({ ...common, filesChanged, status: "failed", reason: `commit failed: ${commit.stderr.trim()}`, guardFindings: findings });

  if (loop.guards.conflictCheck) {
    for (const target of [startRef, ...loop.guards.conflictCheckAgainst]) {
      if (await hasRef(opts.repoRoot, target)) findings.push(...(await conflictCheck(opts.repoRoot, branch, target)));
    }
    reached.add("conflict");
    if (blocks(findings)) {
      return finish({ ...common, filesChanged, status: "held", reason: `committed to ${branch} on this computer, not pushed: it would conflict with the base branch`, guardFindings: findings });
    }
  }

  if (!hasRemote || gitActionAllowed(loop, "push", branch)) {
    return finish({ ...common, filesChanged, status: "succeeded", reason: `committed to ${branch} on this computer; nothing was pushed`, guardFindings: findings });
  }
  const push = await git(cwd, ["push", "--set-upstream", remote, branch]);
  if (push.code !== 0) return finish({ ...common, filesChanged, status: "failed", reason: `push failed: ${push.stderr.trim()}`, guardFindings: findings });

  if (!gitActionAllowed(loop, "openPr", branch)) {
    const pr = await exec("gh", ["pr", "create", "--head", branch, "--base", loop.baseBranch, "--title", `${loop.name}: agent run ${id}`, "--body", `Opened by Lamplighter loop \`${loop.name}\`.\n\n${outcome.message}`], { cwd, env: {}, timeoutMs: 120_000 });
    if (pr.code !== 0) findings.push({ guard: "git-permission", severity: "warn", message: `pushed, but could not open a PR: ${(pr.stderr || pr.stdout).trim().slice(0, 200)}` });
    else return finish({ ...common, filesChanged, status: "succeeded", reason: `PR opened: ${pr.stdout.trim()}`, guardFindings: findings });
  }
  return finish({ ...common, filesChanged, status: "succeeded", reason: "pushed", guardFindings: findings });
}

/** Text for a "fix conflict" follow-up run, built from a held run's findings. */
export function conflictFollowUp(rec: RunRecord): string | undefined {
  const files = (rec.guardFindings ?? []).filter((f) => f.guard === "conflict" && f.severity === "block" && f.file).map((f) => `- ${f.file} (${f.message})`);
  if (!files.length) return undefined;
  return `Follow-up: the previous run on branch ${rec.branch ?? "(unknown)"} would conflict when merged. Rebase your work onto the latest base branch and resolve these files, keeping both sides' intent:\n${[...new Set(files)].join("\n")}`;
}
