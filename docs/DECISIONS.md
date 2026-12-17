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
