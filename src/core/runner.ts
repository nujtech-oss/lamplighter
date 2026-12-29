// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { buildInvocation, composePrompt, parseOutcome, type AgentOutcome } from "./agents";
import { renderBranchName } from "./branchName";
import { AGENT_CLI, resolveCommand, widenedPath } from "./agentPath";
import { addWorktree, applyBranch, baseMoved, conflictCheck, git, removeWorktree, runDiff } from "./git";
import { addedLines, blocks, checkPackages, gitActionAllowed, preRunChecks, registryExists, scanDiffForSecrets, summarizeGuards, type ExistsFn } from "./guards";
import { limitUse, readLimits, watchesLimits, type LimitReading, type LimitStore, type ReadLimits } from "./limits";
import { LineBuffer, parseLive, type LiveStep } from "./liveLog";
import { parseLoopFile } from "./loopFile";
import { preflight } from "./preflight";
import { newRunId, scrubText, sha256, type RunLog } from "./runLog";
import type { AgentId, GuardCheckId, GuardFinding, LoopDefinition, RunRecord } from "./types";
import { fmtTokens, UsageMeter } from "./usage";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  /** Inherited variables to leave out. */
  unsetEnv?: string[];
  /** Output as it arrives, whole characters only. */
  onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
  /** Aborting ends the process and everything it started. */
  signal?: AbortSignal;
}

export type ExecFn = (command: string, args: string[], opts: ExecOptions) => Promise<ExecResult>;

/** End a process and the commands it started, so a stopped agent does not leave its test run behind. */
function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => undefined);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

const MAX_OUTPUT = 64 * 1024 * 1024;

/** Real process runner: no shell, inherited environment plus the loop's variables. */
export const execAgent: ExecFn = (command, args, opts) =>
  new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: widenedPath() };
    // Windows variable names ignore case.
    const unset = new Set((opts.unsetEnv ?? []).map((k) => k.toUpperCase()));
    for (const k of Object.keys(env)) if (unset.has(k.toUpperCase())) delete env[k];
    Object.assign(env, opts.env);

    const text = { stdout: "", stderr: "" };
    let timedOut = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const done = (r: ExecResult) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      opts.signal?.removeEventListener("abort", stop);
      resolve(r);
    };
    let child: ChildProcess;
    const stop = () => {
      killTree(child, "SIGTERM");
      timers.push(setTimeout(() => killTree(child, "SIGKILL"), 10_000));
    };
    try {
      // Its own process group (not on Windows), so stopping it also stops what it started.
      child = spawn(command, args, { cwd: opts.cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
    } catch (e) {
      return resolve({ code: 127, stdout: "", stderr: `${command}: ${(e as Error).message}`, timedOut: false });
    }
    timers.push(
      setTimeout(() => {
        timedOut = true;
        stop();
      }, opts.timeoutMs),
    );
    if (opts.signal?.aborted) stop();
    else opts.signal?.addEventListener("abort", stop, { once: true });

    const read = (stream: "stdout" | "stderr") => {
      const decoder = new StringDecoder("utf8");
      child[stream]?.on("data", (b: Buffer) => {
        const c = decoder.write(b);
        if (text[stream].length < MAX_OUTPUT) text[stream] += c;
        opts.onOutput?.(c, stream);
      });
    };
    read("stdout");
    read("stderr");
    child.on("error", (e: NodeJS.ErrnoException) => done({ code: 127, ...text, stderr: e.code === "ENOENT" ? `${command}: command not found` : `${command}: ${e.message}`, timedOut: false }));
    child.on("close", (code) => done({ code: code ?? 143, ...text, timedOut }));
    // A background process the agent left running can hold the pipes open after the agent itself has exited.
    child.on("exit", (code) => timers.push(setTimeout(() => done({ code: code ?? 143, ...text, timedOut }), 5_000)));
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
  /** The held run whose conflicts this run should resolve. */
  fixOf?: RunRecord;
  /** Finds the agent CLI. Defaults to a PATH-and-known-folders search; tests pass their own. */
  resolveCommand?: (command: string) => Promise<string | undefined>;
  /** Environment the agent will inherit, to spot API keys. */
  env?: NodeJS.ProcessEnv;
  /** Aborting stops the run the way the Stop button does (Ctrl+C in `lamp run`). */
  signal?: AbortSignal;
  /** Where readings of the plan's limits are kept. Without it they are not read. */
  limits?: LimitStore;
  readLimits?: ReadLimits;
  /** Agents to pass over because the run would not fit in their limit, and why. Set by the scheduler. */
  skipAgents?: AgentId[];
  skipReason?: string;
  /** Each step the agent takes, as it happens. */
  onStep?: (step: LiveStep) => void;
  /** How often to look for a stop request. */
  stopPollMs?: number;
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

function outcomeFor(agent: AgentId, r: ExecResult): AgentOutcome {
  if (r.timedOut) return { ok: false, usageLimit: false, message: "timed out" };
  return parseOutcome(agent, r.stdout, r.stderr, r.code);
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

/** Where each branch of the remote was last seen, by ref name. */
async function remoteTips(cwd: string, remote: string): Promise<Map<string, string>> {
  const r = await git(cwd, ["for-each-ref", "--format=%(objectname) %(refname)", `refs/remotes/${remote}/`]);
  return new Map(r.stdout.split("\n").filter(Boolean).map((l) => [l.slice(l.indexOf(" ") + 1).trim(), l.slice(0, l.indexOf(" "))]));
}

/**
 * Git work the agent did itself, which Lamplighter should have been first to check. Commits stay on the run's
 * branch and are still scanned, so they are noted; a push has already left the computer, so it holds the run.
 * A push counts whatever branch it went to. Git records a push and a fetch differently in the ref's log, so a
 * colleague's work that was only fetched during the run is not mistaken for one.
 */
async function agentGitFindings(cwd: string, startCommit: string, branch: string, remote: string, before: Map<string, string>): Promise<GuardFinding[]> {
  const out: GuardFinding[] = [];
  const count = async (...not: string[]) => Number((await git(cwd, ["rev-list", "--count", "HEAD", ...not.map((c) => `^${c}`)])).stdout.trim());
  const n = await count(startCommit);
  if (n > 0) out.push({ guard: "git-permission", severity: "warn", message: `the agent made ${n} commit${n === 1 ? "" : "s"} itself; the changes were checked all the same` });
  const own = `refs/remotes/${remote}/${branch}`;
  for (const [ref, tip] of await remoteTips(cwd, remote)) {
    if (before.get(ref) === tip) continue;
    const pushed = /update by push/.test((await git(cwd, ["reflog", "show", "-1", "--format=%gs", ref])).stdout);
    // On another branch, only this run's own commits count: someone may be pushing from the same repo meanwhile.
    if (ref === own ? pushed || !before.has(ref) : pushed && n > 0 && (await count(startCommit, tip)) < n) {
      out.push({ guard: "git-permission", severity: "block", message: `the agent pushed to ${ref.slice(`refs/remotes/${remote}/`.length)} itself, before any safety check` });
    }
  }
  return out;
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
  const lineUp = [loop.agent, ...loop.fallback].filter((a) => !opts.skipAgents?.includes(a));
  if (!lineUp.length) lineUp.push(loop.agent);
  const base: RunRecord = { id, loop: loop.name, agent: lineUp[0]!, startedAt: now.toISOString(), status: "running", runnerPid: process.pid };
  // What the run page shows for every check, passes included.
  const reached = new Set<GuardCheckId>();
  let noChanges = false;
  let pre: GuardFinding[] = [];
  const finish = async (over: Partial<RunRecord>): Promise<RunRecord> => {
    const guardResults = summarizeGuards(loop, reached, noChanges, over.guardFindings ?? [], pre);
    const rec: RunRecord = { ...base, finishedAt: new Date().toISOString(), guardResults, ...over };
    await opts.log.append(rec);
    await opts.log.clearStop(id);
    return rec;
  };

  // 0. Can it run at all? Fail fast with the fix in plain words.
  const resolver = opts.resolveCommand ?? (opts.exec ? async (c: string) => c : (c: string) => resolveCommand(c));
  const pf = await preflight(opts.loopFile, { resolve: resolver });
  const blocking = pf.issues.filter((i) => i.level === "error");
  if (blocking.length) {
    return finish({ repoRoot: opts.repoRoot, status: "failed", reason: blocking.map((i) => (i.fix ? `${i.message} ${i.fix}` : i.message)).join(" ") });
  }

  // 1. Should this fire start at all? A run cut off by a restart must not count as "still going".
  await opts.log.closeStale(now);
  await opts.log.pruneSteps(now);
  pre = preRunChecks(loop, await opts.log.recent(), now);
  reached.add("limits");
  if (blocks(pre)) return finish({ status: "skipped", reason: pre.map((f) => f.message).join("; "), guardFindings: pre });
  await opts.log.append(base);

  const findings: GuardFinding[] = [...pre];
  if (lineUp[0] !== loop.agent) findings.push({ guard: "budget", severity: "warn", message: `${opts.skipReason ?? `${AGENT_CLI[loop.agent].label} is near its limit`}, so ${AGENT_CLI[lineUp[0]!].label} did this run` });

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
    branch = renderBranchName(loop.branchTemplate, { loop: loop.name, agent: lineUp[0]!, id, now, ticket: opts.ticket });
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
  base.baseBranch = loop.baseBranch;
  // Logged again now that the branch is known, so a run that is cut off can still be found and cleaned up.
  await opts.log.append(base);
  const tipsBefore = await remoteTips(cwd, remote);

  // 4. Prompt with project instructions.
  const instrPath = path.isAbsolute(loop.instructionsFile) ? loop.instructionsFile : path.join(cwd, loop.instructionsFile);
  const instructions = (await exists(instrPath)) ? await fs.readFile(instrPath, "utf8") : "";
  if (!instructions && loop.instructionsFile) findings.push({ guard: "budget", severity: "warn", message: `instructions file ${loop.instructionsFile} not found` });
  let prompt = composePrompt(loop, instructions);
  if (opts.fixOf) {
    // The agent may not merge or rebase, so the earlier work is brought over here, conflict markers included.
    const from = opts.fixOf.branch;
    const applied = loop.worktree.enabled && !!from && (await hasRef(cwd, `refs/heads/${from}`)) && (await applyBranch(cwd, from));
    if (!applied) findings.push({ guard: "conflict", severity: "warn", message: `could not bring over the earlier changes${from ? ` from ${from}` : ""}; the agent starts from the base branch` });
    prompt += `\n\n---\n\n${conflictFollowUp(opts.fixOf, applied) ?? ""}`;
  }

  // 5. Run the agent, showing its steps as they happen. It ends early on a stop request or at the token cap.
  // When it stops on its usage limit, the loop's fallback agents continue in the same working copy.
  const cap = loop.budget.maxTokensPerRun;
  const abort = new AbortController();
  let meter = new UsageMeter();
  let usedBefore = 0;
  let stopped: RunRecord["stopped"];
  let atStop = 0;
  const stop = (why: NonNullable<RunRecord["stopped"]>) => {
    if (stopped) return;
    stopped = why;
    atStop = usedBefore + meter.counted;
    abort.abort();
  };
  let writing: Promise<void> = Promise.resolve();
  const showSteps = (steps: LiveStep[]) => {
    if (!steps.length) return;
    for (const st of steps) opts.onStep?.(st);
    writing = writing.then(() => opts.log.appendSteps(id, steps)).catch(() => undefined);
  };
  // Scrubbed before it is shortened: a key cut in half would no longer be recognised.
  const show = (line: string) => showSteps(parseLive(scrubText(line)));
  const onSignal = () => stop("user");
  if (opts.signal?.aborted) onSignal();
  opts.signal?.addEventListener("abort", onSignal, { once: true });
  const poll = setInterval(() => void opts.log.stopRequested(id).then((yes) => yes && stop("user")), opts.stopPollMs ?? 500);

  let result: ExecResult = { code: 143, stdout: "", stderr: "", timedOut: false };
  let outcome: AgentOutcome = { ok: false, usageLimit: false, message: "no agent ran" };
  const limited: AgentId[] = [];
  // How much of the plan's limits the run used, so the scheduler learns what this loop needs. Never holds up a run.
  const store = watchesLimits(loop, opts.env) ? opts.limits : undefined;
  const readNow = async (agent: AgentId): Promise<LimitReading[]> => (store ? (opts.readLimits ?? readLimits)(agent).catch(() => []) : []);
  let limitsBefore: LimitReading[] = [];
  const totals: Partial<Record<"inputTokens" | "outputTokens" | "cachedTokens" | "costUsd" | "premiumRequests", number>> = {};
  try {
    for (const agent of lineUp) {
      const previous = limited.at(-1);
      let ask = prompt;
      if (previous) {
        const cli = AGENT_CLI[agent];
        if (!(await resolver(cli.command))) {
          findings.push({ guard: "budget", severity: "warn", message: `${cli.label} could not take over: ${cli.command} was not found on this computer` });
          continue;
        }
        if (cap > 0 && usedBefore >= cap) {
          findings.push({ guard: "budget", severity: "warn", message: `${cli.label} did not take over: the run had already used its ${fmtTokens(cap)} tokens` });
          break;
        }
        const partial = (await runDiff(cwd, startCommit).catch(() => "")).trim() !== "";
        ask += `\n\n---\n\nAnother agent (${AGENT_CLI[previous].label}) started this task and stopped when it reached its usage limit. ${partial ? "Its unfinished changes are in the working tree: check them, keep what is right, and finish the task." : "It had not changed any files."}`;
        showSteps([{ kind: "say", text: `${AGENT_CLI[previous].label} reached its usage limit. ${cli.label} takes over.` }]);
        base.agent = agent;
        await opts.log.append(base);
      }
      // Model names do not carry over between vendors, so a fallback agent uses its own default.
      const inv = buildInvocation(agent === loop.agent ? loop : { ...loop, agent, model: "" }, ask, opts.env ?? process.env);
      for (const u of inv.unsupported) findings.push({ guard: "budget", severity: "warn", message: u });
      const command = (await resolver(inv.command)) ?? inv.command;
      meter = new UsageMeter();
      // Claude Code says so itself when it starts; Codex has it in its last session file.
      if (agent === "codex") limitsBefore = await readNow(agent);
      const lines = { stdout: new LineBuffer(show), stderr: new LineBuffer(show) };
      if (stopped) result = { code: 143, stdout: "", stderr: "", timedOut: false };
      else {
        result = await exec(command, inv.args, {
          cwd,
          env: inv.env,
          unsetEnv: inv.unsetEnv,
          timeoutMs: opts.timeoutMs ?? 60 * 60 * 1000,
          signal: abort.signal,
          onOutput: (chunk, stream) => {
            lines[stream].feed(chunk);
            if (stream !== "stdout") return;
            meter.feed(chunk);
            // Once the agent has reported its result there is nothing left to stop.
            if (cap > 0 && !meter.finished && usedBefore + meter.counted > cap) stop("token-cap");
          },
        });
      }
      lines.stdout.flush();
      lines.stderr.flush();
      meter.flush();
      outcome =
        stopped === "user"
          ? { ok: false, usageLimit: false, message: "stopped by you" }
          : stopped === "token-cap"
            ? { ok: false, usageLimit: false, message: `stopped at about ${fmtTokens(atStop)} tokens: over this loop's limit of ${fmtTokens(cap)} a run` }
            : outcomeFor(agent, result);
      // A run that ended early never printed its totals; use what was counted on the way.
      const counted = meter.usage;
      for (const [k, v] of Object.entries({
        inputTokens: outcome.inputTokens ?? (counted.inputTokens || undefined),
        outputTokens: outcome.outputTokens ?? (counted.outputTokens || undefined),
        cachedTokens: outcome.cachedTokens ?? (counted.cachedTokens || undefined),
        costUsd: outcome.costUsd ?? counted.costUsd,
        premiumRequests: outcome.premiumRequests,
      }) as [keyof typeof totals, number | undefined][]) if (v !== undefined) totals[k] = (totals[k] ?? 0) + v;
      usedBefore = (totals.inputTokens ?? 0) + (totals.outputTokens ?? 0);
      if (meter.limits.length) limitsBefore = meter.limits;
      if (stopped || !outcome.usageLimit) break;
      limited.push(agent);
    }
  } finally {
    clearInterval(poll);
    opts.signal?.removeEventListener("abort", onSignal);
  }
  await writing;
  const limitsAfter = await readNow(base.agent);
  await store?.add([...meter.limits, ...limitsAfter]).catch(() => undefined);

  // The agents that gave way to another one; when none could finish, the last to try is `agent`.
  const fallbackFrom = limited.filter((a) => a !== base.agent);
  if (fallbackFrom.length) {
    const names = fallbackFrom.map((a) => AGENT_CLI[a].label).join(" and ");
    findings.push({ guard: "budget", severity: "warn", message: `${names} reached ${fallbackFrom.length > 1 ? "their" : "its"} usage limit; ${AGENT_CLI[base.agent].label} took over` });
  }
  const total = usedBefore;
  if (cap > 0 && !stopped && total > cap) findings.push({ guard: "budget", severity: "warn", message: `used ${fmtTokens(total)} tokens, over this loop's limit of ${fmtTokens(cap)} a run; it was only known at the end` });
  if (loop.worktree.enabled) findings.push(...(await agentGitFindings(cwd, startCommit, branch, remote, tipsBefore)));
  const usage = { ...totals, limitUse: limitUse(limitsBefore, limitsAfter), stopped, fallbackFrom: fallbackFrom.length ? fallbackFrom : undefined };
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
  if (opts.fixOf) {
    const left = [...new Set(addedLines(diff).filter((l) => /^(<{7}|>{7}) /.test(l.text)).map((l) => l.file))];
    findings.push(...left.map((file) => ({ guard: "conflict" as const, severity: "block" as const, file, message: "still has conflict markers" })));
    if (left.length) reached.add("conflict");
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
    const pushed = findings.some((f) => f.guard === "git-permission" && f.severity === "block");
    return finish({ ...common, filesChanged, status: "held", reason: pushed ? "the agent pushed its work itself, before the safety checks; look at it before anyone merges it" : "a guard blocked the changes; nothing was committed", guardFindings: findings });
  }

  // 7. Git, by Lamplighter, only as far as the loop allows.
  const commitBlock = gitActionAllowed(loop, "commit", branch);
  if (commitBlock) return finish({ ...common, filesChanged, status: "succeeded", reason: `changes left uncommitted: ${commitBlock.message}`, guardFindings: findings });
  await git(cwd, ["add", "--all"]);
  // The repo's own commit hooks run as usual; Lamplighter never bypasses them.
  // An agent that committed its own work leaves nothing to add.
  const nothing = (await git(cwd, ["diff", "--cached", "--quiet"])).code === 0;
  const commit = nothing ? { code: 0, stderr: "" } : await git(cwd, ["commit", "-m", `chore(lamplighter): ${loop.name} run ${id}`]);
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
    const pr = await exec("gh", ["pr", "create", "--head", branch, "--base", loop.baseBranch, "--title", `${loop.name}: agent run ${id}`, "--body", `Opened by Lamplighter loop \`${loop.name}\`.\n\n${scrubText(outcome.message)}`], { cwd, env: {}, timeoutMs: 120_000 });
    if (pr.code !== 0) findings.push({ guard: "git-permission", severity: "warn", message: `pushed, but could not open a PR: ${(pr.stderr || pr.stdout).trim().slice(0, 200)}` });
    else return finish({ ...common, filesChanged, status: "succeeded", reason: `PR opened: ${pr.stdout.trim()}`, prUrl: /https:\/\/\S+/.exec(pr.stdout)?.[0], guardFindings: findings });
  }
  return finish({ ...common, filesChanged, status: "succeeded", reason: "pushed", guardFindings: findings });
}

/**
 * Text for a "fix conflict" follow-up run, built from a held run's findings. `applied` means the earlier
 * changes are already in the working tree, with conflict markers where they clash with the base branch.
 */
export function conflictFollowUp(rec: RunRecord, applied = false): string | undefined {
  const files = (rec.guardFindings ?? []).filter((f) => f.guard === "conflict" && f.severity === "block" && f.file).map((f) => `- ${f.file} (${f.message})`);
  if (!files.length) return undefined;
  const list = [...new Set(files)].join("\n");
  const branch = rec.branch ?? "(unknown)";
  return applied
    ? `Follow-up: this run finishes the earlier one on branch ${branch}, whose changes conflict when merged. Those changes are already in your working tree, on top of the latest base branch. Files that clash with it have conflict markers (<<<<<<<, =======, >>>>>>>).\nResolve these files by editing them, keeping both sides' intent, and remove every marker:\n${list}\nIf a file has no markers, it conflicts with the branch named next to it: read that version with git show <branch>:<file> and make the two fit together. Do not start the task over.`
    : `Follow-up: the previous run on branch ${branch} would conflict when merged. Redo its changes on top of the latest base branch, and make these files fit with it, keeping both sides' intent:\n${list}`;
}
