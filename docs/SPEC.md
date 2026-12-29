# Lamplighter v0.1 spec

Lamplighter is a control panel for scheduled, unattended AI agent runs across tools. It does not try to be a live-session dashboard or a log indexer (AgentsView, Agent Cockpit and others already do that). It owns: when a loop fires, what it may spend, what it may change and push, and a log of those runs.

Research and the product decision: "Nujtech next dev tool: AI loop scheduler and developer pain points" (Dec 7, 2026).

## 1. Loop file format v1

One file per loop: `.lamplighter/<name>.loop.md`. YAML frontmatter, then the prompt as the Markdown body.

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `version` | `1` | `1` | Anything else is rejected |
| `name` | string | file name | Lowercase letters, digits, dashes; max 63 |
| `description` | string | `""` | |
| `schedule` | cron or `manual` | `manual` | Five-field cron, local time, vixie semantics, Sunday 0 or 7, no names |
| `endDate` | `YYYY-MM-DD` | none | Last day the loop may run |
| `agent` | `claude-code` \| `codex` \| `copilot` \| `cursor` | `claude-code` | |
| `fallback` | list of agents | `[]` | Tried in order when the agent before stops on its usage limit, in the same worktree. Not for other failures. Fallback agents use their own default model |
| `model` | string | CLI default | Passed through as `--model`, to `agent` only |
| `permissions` | `read-only` \| `edit` \| `full` | `edit` | What the agent may do alone. Claude: `--disallowedTools Edit,Write` / `--permission-mode acceptEdits` / `--dangerously-skip-permissions`. Codex: `--sandbox read-only` / `workspace-write` / bypass. Copilot: `--allow-tool` / `--allow-all-tools`. Cursor: `--force`. Git write commands are denied at every level for Claude (`--disallowedTools`) and Copilot (`--deny-tool`) |
| `allowCommands` | list of strings | none | Shell commands allowed without asking, by prefix (Claude `Bash(cmd:*)`, Copilot `shell(cmd)`) |
| `billing` | `auto` \| `subscription` \| `api-key` | `auto` | `auto`: the environment is passed through, with a note on the run if the agent's API key variable is set. `subscription`: those variables are removed from the agent's environment. `api-key`: passed through, no note |
| `compaction` | `early` \| `default` \| `late` \| `off` | `default` | Mapped per CLI; unsupported levels are reported |
| `baseBranch` | string | `main` | |
| `branch` | template | `agent/{loop}/{date}-{id}` | Placeholders `{loop} {date} {time} {id} {agent} {ticket}`; must include `{id}` or `{time}` |
| `worktree.enabled` | bool | `true` | |
| `worktree.baseDir` | path | `.lamplighter/worktrees` | |
| `worktree.cleanupAfterDays` | number | `14` | Remove the worktree this many days after the run; the branch stays. `0` = never |
| `worktree.cleanupOnMerge` | bool | `true` | Remove the worktree and local branch once merged into `baseBranch` (merge, rebase or squash) |
| `git.commit` | bool | `true` | Lamplighter commits inside the worktree |
| `git.push` | bool | `false` | Needs `commit` |
| `git.openPr` | bool | `false` | Needs `push` |
| `git.protectedBranches` | globs | `main`, `master`, `release/*` | `*` within a segment, `**` across |
| `budget.maxRunsPerDay` | number | `24` | Skipped runs do not count |
| `budget.maxUsdPerWeek` | number | `0` (off) | Rolling 7 days, from run records |
| `budget.maxTokensPerRun` | number | `0` (off) | Input plus output, cached tokens not counted. Claude Code: estimated from the stream and stopped once over. Other CLIs: noted after the run, where they report usage |
| `budget.skipPeakHours` | bool | `false` | Anthropic: weekdays 05:00 to 11:00 Pacific |
| `budget.waitForLimit` | bool | `true` | The scheduler holds a run that would not fit in what is left of a plan limit. No effect with an API key, on Run now, or for agents that do not report limits |
| `budget.keepFree` | percent, 0 to 90 | `0` | Hold scheduled runs that would leave less than this free when the limit resets |
| `guards.secretScan` | bool | `true` | |
| `guards.packageCheck` | bool | `true` | npm and PyPI in v0.1 |
| `guards.conflictCheck` | bool | `true` | Dry-run merge into `baseBranch` |
| `guards.conflictCheckAgainst` | branches | `[]` | v0.2 fills this with open PR branches automatically |
| `instructions` | path | `.lamplighter/instructions.md` | Project instructions every run must follow |
| `enabled` | bool | `true` | |

Rules: unknown keys are warnings and ignored; all errors are reported at once; `serializeLoop` round-trips.

## 2. Run lifecycle

```
fire (OS scheduler or Run now)
  -> preRunChecks: paused, ended, runs today, weekly spend, peak hours, overlapping run   [block = record "skipped"]
  -> baseMoved: fetch base, warn if local base is behind
  -> addWorktree(branch from template, from origin/base)
  -> composePrompt(instructions + "do not run git" + loop prompt); record instructions hash
  -> buildInvocation -> spawn agent CLI in the worktree (no shell, own process group), with timeout
       steps are appended (scrubbed) to runs/live/<id>.jsonl for the live view
       stop request (runs/live/<id>.stop) or token cap -> end the process group, record "failed" + stopped, keep the worktree if files changed
  -> parse result (Claude: is_error / api_error, never subtype alone) -> tokens, cost
  -> usage limit and a `fallback` agent left: start that agent in the same worktree; tokens and cost are added up
  -> agent's own git: own commits = warning, own push = held
  -> runDiff -> scanDiffForSecrets, checkPackages
  -> commit (if allowed) -> conflictCheck against base (+ conflictCheckAgainst)
  -> any block: status "held", keep branch local, offer "fix conflict" follow-up run
  -> else push / open PR if allowed -> status "succeeded"
  -> append RunRecord (scrubbed)

before a scheduled fire, in the tick: plan limits
  -> read limits (at most 5 minutes old): Claude Code `-p /usage`; Codex, the last `token_count` event in its session files
  -> need = the most this loop used in its last five runs (first run: 5% of a 5-hour limit, 1% of a weekly one)
  -> fits if used + need <= 100, and, with keepFree, max(used, forecast at reset) + need <= 100 - keepFree
  -> the first of agent + fallback that fits, or whose limits are not known, gets the run
  -> none: kept in registry.json under `waiting`, looked at again every 15 minutes and just after the reset. Dropped when the loop is paused, has run since or is 7 days late; a newer fire replaces it

hourly, from the tick, as its own process: cleanup
  -> only worktrees git lists, on the run's own branch, with a clean status, whose loop file can be read (or is gone)
  -> merged: `git worktree remove` (never forced) and delete the branch if it has not moved
  -> older than cleanupAfterDays: `git worktree remove`, keep the branch
```

## 3. Inventory sources

| Source | Where | Lamplighter can |
| --- | --- | --- |
| Lamplighter | `.lamplighter/*.loop.md` | Run, edit, pause |
| VS Code automations | `**/*.automation.md` (exported) | List, import |
| Claude Desktop local tasks | `~/.claude/scheduled-tasks/<name>/SKILL.md` (or `$CLAUDE_CONFIG_DIR`) | List, import, edit the prompt. Schedule lives inside Desktop, so an import is `manual` |
| Claude Code session tasks | `.claude/scheduled_tasks.json` | List, import |
| claude-code-scheduler | `.claude/schedules.json`, `~/.claude/schedules.json` | List, import |
| Cloud (Claude, Cursor, Copilot) | none locally | Links added by hand (v0.2) |

The JSON formats are not documented by their owners, so readers are tolerant and flag files they cannot read.

## 3b. Agent work

What other agents left to review, from the repos in the open folders (`lamp work`: the current and registered repos).

- Local branches, and branches on `origin` without a local one, that match an agent's branch prefix or sit in its worktree folder. Last commit within 14 days, not contained in the base branch (merge, rebase or squash). `src/core/agentWork.ts` holds the table of agents.
- Open pull requests by an agent's GitHub account, or by you from an agent's branch.
- Left out: branches of runs in Lamplighter's own log.

Risk is a sum of points, one reason each (`src/core/risk.ts`): high from 50, medium from 20. It sorts the list and nothing else. A secret found by the secret scan also blocks push and approve.

Decisions are lines in `~/.lamplighter/decisions.jsonl`, the last one per item counts, and hold for the commit they were made on. A discarded branch is kept as `refs/lamplighter/discarded/<id>` for 30 days, then dropped by `lamp cleanup`.

## 4. Task list

Done in this scaffold:

- [x] LL-01 Repo skeleton: TypeScript, esbuild, vitest, CI on Linux, macOS, Windows, Apache-2.0
- [x] LL-02 Loop file parser, validator and serializer
- [x] LL-03 Cron parser, next runs, plain-English labels
- [x] LL-04 Branch templates, git ref validation, protected-branch globs
- [x] LL-05 Pre-run guards: runs per day, weekly spend, peak hours, overlap, end date
- [x] LL-06 Output guards: secret scan, hidden Unicode in rules files, new-package check
- [x] LL-07 Git helpers: worktrees, run diff, base-moved check, merge-tree conflict check
- [x] LL-08 Agent invocations and compaction mapping; Claude result parser
- [x] LL-09 Inventory of all local sources
- [x] LL-10 Run log (JSONL, scrubbed)
- [x] LL-11 Views: Loops, Recent runs, CodeLens, New loop, Next 5 runs

Next, in order:

- [x] LL-12 Runner: `lamp run <loop>` CLI using the lifecycle above, with a 60-minute timeout
- [x] LL-12b Token cap mid-run where the CLI streams usage (Claude Code); `billing: subscription` removes API key variables
- [ ] LL-12c API key from the OS keychain for `billing: api-key`
- [x] LL-27 Live run view; Stop from the page, Recent runs and `lamp stop`; interrupted runs are closed
- [x] LL-13 OS scheduler: one per-minute job (launchd, systemd user timer, Task Scheduler) runs `lamp tick`, which fires due loops from registered repos; one catch-up for the latest missed fire within 7 days
- [x] LL-14 Import: VS Code `.automation.md`, claude-code-scheduler, Claude Code and Claude Desktop tasks, as paused loops
- [ ] LL-14b Export to VS Code `.automation.md`
- [x] LL-15 Worktree cleanup on age and on merge, automatic and by command
- [ ] LL-15b Worktree view: every Lamplighter worktree with loop, branch, last run, size
- [x] LL-28 Home page: review count, 14 days of runs, loops with state and spend
- [x] LL-29 `fallback` agents at a usage limit
- [x] LL-30 Open pull request from the run page
- [x] LL-31 `lamp doctor`
- [x] LL-32 Plan limits: readings, forecast on Home, `lamp limits`, holding scheduled runs, `keepFree`
- [x] LL-33 Agent work: other agents' branches and pull requests, "Where to look", decisions with undo, `lamp work`
- [x] LL-16 Commit, push, open PR (GitHub via `gh` if present, else push only) gated by `gitActionAllowed`
- [x] LL-17 "Fix conflict" follow-up run seeded with the conflicted files
- [x] LL-21 Loop editor: `*.loop.md` opens as a form (custom text editor); edits keep comments and key order
- [x] LL-22 Loop actions: Run now, Pause, Resume, Duplicate, Delete (to trash) from the sidebar, editor and form
- [x] LL-23 Run details panel: reason, agent summary, error output, changed files with diffs, push, mark reviewed, discard, run again, fix conflicts
- [x] LL-24 Preflight: not a git repo, base branch, remote, agent CLI found (PATH plus usual install folders, `LAMPLIGHTER_<CMD>_PATH`), gh for PRs, git version, instructions file, scheduler on and repo registered
- [x] LL-25 Scheduler on and off from the status bar; stable CLI copy in `~/.lamplighter/bin`; PATH and Electron-as-Node handled in launchd, systemd and Task Scheduler
- [x] LL-26 New loop from templates; picks the git repo inside a multi-repo folder
- [ ] LL-18 Morning digest notification and status bar count of held and failed runs
- [x] LL-19 Adapter contract tests pinned to CLI versions (Claude Code, Codex, Copilot CLI)
- [ ] LL-19b The same for Cursor CLI
- [ ] LL-20 Marketplace and Open VSX listing (icon, screenshots, README), owner approval before publish

v0.2: conflict check against open PR branches, project instructions written out to CLAUDE.md, AGENTS.md and `.cursor/rules`, cloud task links, Agent Host Protocol runner.
