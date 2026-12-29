# Decisions

## 2026-12-07: Scope is scheduled, unattended runs only

Live multi-agent session dashboards (AgentsView, Agent Cockpit, SessionDeck, Paneherd) already exist. Lamplighter owns scheduling, budgets, guards and git control for unattended runs. Alternative considered: a full live-session dashboard; rejected as crowded.

## 2026-12-07: Lamplighter does git, not the agent

The prompt tells the agent not to run git write commands. Lamplighter commits, checks for conflicts and pushes only when the loop allows it. This is what makes git permissions enforceable. Alternative: pass permission flags to each CLI; rejected because each CLI differs and some cannot restrict git.

## 2026-12-07: Safe defaults

Worktree on, commit only, nothing pushed, `main`, `master`, `release/*` protected. Unknown keys warn and are ignored.

## 2026-12-07: Compaction mapping

Claude Code: `early` = `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=50`, `off` = `DISABLE_AUTO_COMPACT=1`, `late` unsupported (the override can only lower the trigger). Codex: `early` = `model_auto_compact_token_limit=100000`; no user-facing off switch. Sources: agentsroom.dev guide and openai/codex issue 4106 (checked Dec 2026).

## 2026-12-07: Bundle with esbuild, one runtime dependency

`yaml` is the only runtime dependency. Bundling lets `vsce package --no-dependencies` work and keeps the VSIX small (about 50 KB).

## 2026-12-07: Billing choice per loop

Anthropic announced on May 14, 2026 that headless `claude -p` use would move to API-rate credits from June 15, then paused it. Loops choose `subscription` or `api-key` so a policy change is a one-line edit per loop.

## 2026-12-07: One per-minute OS job, not one job per loop

`lamp install` registers a single job (launchd StartInterval 60, systemd `OnCalendar=*-*-* *:*:00` with `Persistent=true`, schtasks `/SC MINUTE`) that runs `lamp tick`. The tick evaluates every registered repo's cron itself. This avoids translating cron into three schedulers' syntax, and gives every platform the same catch-up rule: one run for the latest missed fire, nothing older than 7 days, nothing retroactive for a loop seen for the first time. Each due loop runs in its own detached process so a long loop never delays others. A lock file stops overlapping ticks.

## 2026-12-07: Commit hooks are respected

Lamplighter's commits run the repo's own hooks. A hook failure fails the run instead of being bypassed.

## 2026-12-07: Editor and scheduler share one code path

The extension's Run now calls the bundled `out/cli.js` (with `ELECTRON_RUN_AS_NODE=1`), the same entry point the OS job calls. Run records live in `~/.lamplighter/runs` (or `$LAMPLIGHTER_HOME/runs`) for both.

## 2026-12-23: `billing` defaults to `auto`

An API key in the environment can switch an agent from the user's plan to pay-per-token without saying so. Always removing the key would break people who only have a key, so `auto` leaves it and says so on the run. `subscription` removes it. This replaces the earlier default, `subscription`, which had no effect.

## 2026-12-23: Git write commands are denied where the CLI can do it

This adds to "Lamplighter does git, not the agent". The prompt alone is not enforcement, so Claude Code and Copilot CLI also get deny rules. Codex and Cursor cannot do this, so the runner looks for the agent's own commits and pushes afterwards. Deny rules match command text and can be worked around by a script, so they are a guard against mistakes and not a sandbox.

## 2026-12-23: Stop is a request file, not a signal from the editor

The editor or CLI writes `runs/live/<id>.stop`; the process that owns the run sees it and ends its own child processes. Nothing kills a process id read from a file, which could by then belong to another program.

## 2026-12-23: A fallback agent continues in the same worktree

Starting again from a clean copy would throw away paid work. The next agent sees the changes so far, and the checks look at the final diff whoever wrote it. Only a usage limit hands over: other failures would most likely fail again and cost twice.

## 2026-12-23: Clean-up is never forced

`git worktree remove` without `--force` refuses when there is uncommitted work, so git is the last check. An old run keeps its branch, because age does not mean the work was unwanted. A merged run's branch can go, because its content is in the base branch. Squash merges are found by merging the branch again in memory (`git merge-tree`): if that changes nothing, it is already in.

## 2026-12-23: Imported loops start paused

The original scheduler still has the task. An import that was active would run it twice.

## 2026-12-29: Plan limits come from the agents, not from logs

Candlemark, an earlier tool, worked limits out from transcripts, a price table and a status line command added to the user's Claude Code settings. Claude Code now prints its limits at the start of every headless run and answers `claude -p "/usage"` without calling a model (checked with 2.1.352). So Lamplighter reads no transcripts, keeps no price list and edits no settings. The text of `/usage` is not a documented format: when it can't be read, the limit counts as unknown.

## 2026-12-29: Not knowing a limit never stops a run

A held run is a missed run if the reason is wrong. So unknown limits, old readings and unread formats all mean "go ahead", and the usage-limit handling of 0.3.0 is the safety net.

## 2026-12-29: Waiting is on by default, keeping room free is not

A run that starts with 2% left fails halfway and wastes that 2%, so waiting is better for everyone. How much to keep for yourself is a preference, so it starts at 0.
