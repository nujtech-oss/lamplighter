# Changelog

## 0.5.1 - 2026-12-30

- The store page now has a 30-second video of the tool. Nothing changes in how it works.
- Built with updated tools (TypeScript 7).

## 0.5.0 - 2026-12-29

- **Agent work: review what other agents did, in one list.** Branches and pull requests from Claude Code, Codex, Copilot, Cursor, Jules, Devin, OpenHands and Aider now show up on Home and in a new "Agent work" view, also when Lamplighter did not start them and you have no loops. Merged work is left out, squash merges included.
- "Where to look": each one lists what deserves a careful look, such as CI workflows, changed agent instructions, new dependencies, sign-in code, migrations, removed or skipped tests, conflicts, failing checks and leaked keys. The list is ordered by it. Lamplighter's own run pages show it too.
- Decide from the page: open a pull request, approve on GitHub, mark reviewed, send back with a note, or discard. New commits bring an item back. Discard keeps the commits for 30 days, and Undo restores the branch and its working copy. Nothing is posted, pushed, closed or deleted without your click.
- Work that looks like it holds a secret can't be pushed or approved from Lamplighter.
- **With the GitHub CLI signed in, Lamplighter now reads the open pull requests of the repos you have open**, at most every ten minutes and only while Home or Agent work is on screen. Set `lamplighter.agentWork` to `local` to leave GitHub out, or to `off`.
- `lamp work` prints the same list in a terminal.
- The secret scan knows more keys: GitLab, npm, PyPI, Hugging Face, Google OAuth, SendGrid, and Slack and Discord webhooks.
- Fixed: the secret scan and package check could miss an added line that starts with `++`, because it looks like a file header in a diff.

## 0.4.0 - 2026-12-29

- Plan limits on Home: how full your Claude Code and Codex limits are, when they reset, and where they are heading at the current pace. `lamp limits` shows the same in a terminal. Lamplighter asks Claude Code with its own `/usage` command, which uses no tokens, and reads Codex's session files. It changes no settings of either.
- **Scheduled runs now wait for room, on by default.** When a run would not fit in what is left of a limit, the scheduler holds it and starts it once there is room, instead of letting it fail halfway. Home and the sidebar show what waits, why and until when. If the loop has a fallback agent with room, that agent does the run right away. Turn it off with `budget: { waitForLimit: false }`.
- Keep room for yourself: `budget.keepFree` ("Keep % of each limit free for my own work") holds scheduled runs that would eat into your share, going by where the limit is heading.
- Each run records how much of each limit went while it ran, and the scheduler uses the last five to judge whether the next one fits.
- Copilot CLI and Cursor CLI do not report their limits, so loops that use them never wait. Neither do loops that pay by API key, or runs you start with Run now.

## 0.3.0 - 2026-12-23

- Home: one page with what needs review, the last 14 days of runs, and every loop with its state, next run and spend against its weekly limit. A loop that can't run comes first and says why. Open it from the house icon in the Loops view.
- Hand over at a usage limit: list other agents under `fallback` ("At its usage limit" in the form). When the first agent stops on its usage limit, the next one continues in the same working copy, and the run page names both. Without a fallback, the run fails as before.
- Open pull request, from the run page: pushes the run's branch and opens a pull request with the agent's summary and the check results. It uses the GitHub CLI; without it, GitHub's own page opens in the browser with the branches chosen.
- Import: turn a claude-code-scheduler task, a Claude Code or Claude Desktop task, or an exported VS Code automation into a loop, from the editor or with `lamp import`. Imported loops start paused, and the original is not changed, so turn it off before you resume the loop.
- Clean-up of old working copies. The settings `worktree.cleanupOnMerge` and `worktree.cleanupAfterDays` were accepted before but did nothing. **They now work, and are on by default.** With the scheduler on, a copy is removed once its branch is merged (squash merges included; the local branch goes too) or 14 days after its run (the branch stays). A copy with uncommitted work is never removed. Set `cleanupOnMerge: false` and `cleanupAfterDays: 0` to keep everything. "Clean up working copies" and `lamp cleanup --dry-run` show what would go.
- `lamp doctor` checks the agents and their versions, git, the GitHub CLI, the scheduler and every registered loop, and says how to fix what it finds. It names API key variables that are set and never prints their values.
- The Loops view now lists claude-code-scheduler tasks in the format its current version writes.
- Secrets are now scrubbed from the text of pull requests that a loop opens by itself, as they already were from the run log.
- `lamp unregister` works for a repo that no longer exists.

## 0.2.0 - 2026-12-23

- Live view: Run now opens the run's page, which shows each step as the agent takes it. When the run ends, the same page becomes the result, with the steps kept under "What the agent did". Setting `lamplighter.openLiveView` turns the automatic opening off.
- Stop a run from its page, from Recent runs, with `lamp stop <run-id>`, or with Ctrl+C in a terminal. The agent and everything it started are ended. Unfinished work stays in the run's working copy, unchecked and uncommitted, until you keep or discard it.
- Token limit per run (`budget.maxTokensPerRun`, "Tokens per run" in the form). Earlier versions accepted this setting but did nothing with it. Claude Code runs are now stopped soon after they pass the limit. Codex reports usage only when it finishes, so going over is noted after the run. Cached tokens are not counted.
- Agents can no longer commit, push, merge, rebase, reset or switch branches themselves in Claude Code and Copilot CLI: those commands are denied, also with full access. Codex and Cursor have no such rule, so there Lamplighter checks after the run. If an agent pushed by itself, the run is held; if it only committed, the run page says so.
- API keys: when a key such as `ANTHROPIC_API_KEY` is set, the run may be billed to it instead of your plan. The run page now says so, and "Use my plan only" (`billing: subscription`) hides the key from the agent. The default is now `auto`, which leaves the key alone. A loop file that already says `billing: subscription` now has the key hidden; before, that setting did nothing.
- Fixed: a run cut off by a restart or crash stayed "running" and blocked its loop. It is now closed as failed.
- Fixed: "Fix conflicts" now applies the held run's changes for the agent, so it no longer depends on the agent running git.
- Contract tests check the command lines and output formats of Claude Code, Codex and Copilot CLI against recorded versions.

## 0.1.2 - 2026-12-18

- README: install steps for VS Code and for Cursor, VSCodium and Windsurf (Open VSX), requirements, a settings table, and quick links and badges under the logo.

## 0.1.1 - 2026-12-18

- Marketplace and Open VSX pages: the Lamplighter and Nujtech logos now show as images. The stores printed the README's dark-mode `<picture>` markup as text; the packaged README now carries plain images, and GitHub keeps the dark-mode logos.
- Build tooling: `minimatch` (used only by the packaging tool, not shipped in the extension) moved to 11.0.18 for two moderate advisories.

## 0.1.0 - 2026-12-17

- Loop editor: loop files open as a form inside the editor, with schedule picker, agent, permissions, git and limits. Text view one click away; comments are kept.
- Pause, Resume, Duplicate and Delete loops from the sidebar, the form and the Command Palette.
- Loop files open in the form wherever they are opened from (Explorer, search, a breadcrumb, another tool), not only from the sidebar. Choose text once and it stays text; setting `lamplighter.openLoopsIn` makes text the default.
- Archive a loop to stop it for good without deleting it: it moves to `.lamplighter/archive/`, shows under Archived in the Loops view, and Restore brings it back paused.
- Archive runs: hide one run, or every finished run, from Recent runs. Runs that still need review stay. The run log keeps them; Show archived runs lists them again.
- Run worktrees inside the repo are listed in the repo's own `.git/info/exclude`, so they no longer show up as untracked files in Source Control.
- Loops in git repos inside the open folder (for example a folder of projects) now show in the Loops view, labelled with their repo.
- Safety checks on every run page: limits, secret scan, package check and conflict check, each shown as passed, warning, blocked, off, no changes or not reached. Passes are shown too.
- Loop rows show the next run, the last result and what the loop spent in the last 7 days. A loop that can't run says why, and its Run now button is hidden.
- Recent runs is an inbox: runs that need you (held, changes to review, or a failure you have not opened) come first, the rest are grouped by day, and the count shows as a badge on the Lamplighter icon.
- Notifications when a background run fails, is held or has changes to review, with View run. Runs that finished while the editor was closed are summed up in one notification. Setting `lamplighter.notifications`.
- First-run traps caught: template text left in the task or description is flagged, the text view's CodeLens shows why a loop can't run, and a loop outside any git repo gets a one-click Move into a repo.
- The loop form shows the essentials (task, schedule, agent, safety and limits, what happens after a run) and folds the rest under Advanced. A title-bar button switches between the form and the text.
- Get started walkthrough: check setup (agent CLIs, git, GitHub CLI, scheduler), create a loop, run it, review and schedule. New command Lamplighter: Check setup.
- Marketplace listing: new description, README with a "How it differs" table and current screenshots; build steps moved to CONTRIBUTING.md.
- Run details: why a run failed, the agent's summary, changed files with side-by-side diffs, and Push, Mark reviewed, Discard, Run again and Fix conflicts.
- Checks before every run with the fix spelled out: not a git repo, missing base branch, no remote, agent CLI not found, GitHub CLI missing, scheduler off.
- Agent permissions per loop: read only, edit files (plus allowed commands), or full access.
- Finds Claude Code, Codex, Copilot and Cursor CLIs in their usual install folders, not only on PATH.
- Scheduler on and off from the status bar, with the next run shown; keeps working after extension updates.
- New loop starts from ready-made templates and finds the git repo inside a folder of repos.
- Runs that changed nothing, failed or not, leave no branch or worktree behind.
- Codex, Copilot CLI and Cursor CLI support is early. They do not report their cost, so the weekly spend limit works with Claude Code only; the runs-per-day limit works with all.

- CI: a secret scan (pinned gitleaks) and a leak scan (`tools/oss_leak_scan.py`) run on every pull request, so nothing internal enters the history before the repository is public. Known test fixtures are listed in `.gitleaksignore`.
- `CLAUDE.md` is no longer tracked (it stays on disk, ignored): agent context is not published with the source.
- Loop file format v1 (`.lamplighter/<name>.loop.md`) with safe defaults and full validation.
- Five-field cron with next-run preview and plain-English labels.
- Inventory of loops from Lamplighter, VS Code automations, Claude Desktop, Claude Code and claude-code-scheduler.
- Run controls: compaction level, tracked worktrees, project instructions, git permissions, branch name templates.
- Guards: daily run limit, weekly spend cap, provider peak hours, secret scan, hidden-Unicode check on rules files, new-package check, dry-run merge conflict check.
- Run log (JSON Lines, secrets scrubbed) and the Loops and Recent runs views.
- `lamp` CLI: `register`, `list`, `next`, `run`, `fix`, `runs`, `tick`, `install`, `uninstall`.
- Runner: fresh worktree from the latest base, project instructions in every prompt, agent run with timeout, output guards, commit by Lamplighter, conflict dry-run, push and PR only when allowed. Held runs keep work local.
- `lamp fix <run>`: follow-up run that resolves the files a held run reported as conflicting.
- Scheduler: one per-minute OS job on macOS, Linux and Windows with a 7-day single catch-up.
- Run now in the Loops view, sharing the CLI's code path.
