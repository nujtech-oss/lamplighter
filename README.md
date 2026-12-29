<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nujtech-oss/lamplighter/main/images/lamplighter-logo-dark.png">
    <img alt="Lamplighter" src="https://raw.githubusercontent.com/nujtech-oss/lamplighter/main/images/lamplighter-logo.png" width="600">
  </picture>
</p>

<p align="center"><b>Run AI coding agents on a schedule on your own machine.</b><br>Spend limits and safety checks before anything is pushed. Review every agent's work in VS Code.</p>

<p align="center">
  <a href="https://open-vsx.org/extension/nujtech/lamplighter"><img src="https://img.shields.io/open-vsx/v/nujtech/lamplighter?label=Open%20VSX&color=232745" alt="Open VSX version"></a>
  <a href="https://github.com/nujtech-oss/lamplighter/stargazers"><img src="https://img.shields.io/github/stars/nujtech-oss/lamplighter?style=flat&color=e0a458" alt="GitHub stars"></a>
  <a href="https://github.com/nujtech-oss/lamplighter/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-c5c8cc" alt="Apache-2.0 license"></a>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=nujtech.lamplighter"><b>Install for VS Code</b></a> ·
  <a href="https://open-vsx.org/extension/nujtech/lamplighter"><b>Install for Cursor / VSCodium</b></a> ·
  <a href="#getting-started">Get started</a> ·
  <a href="https://github.com/nujtech-oss/lamplighter/blob/main/CONTRIBUTING.md">Contribute</a>
</p>

<p align="center"><a href="https://www.youtube.com/shorts/7in1Gh2PCRI"><img src="https://raw.githubusercontent.com/nujtech-oss/lamplighter/main/images/reel-cover.jpg" alt="Play the Lamplighter reel, about 30 seconds" width="220"></a></p>

Lamplighter works with Claude Code, with early support for Codex, Copilot CLI and Cursor CLI, in VS Code and its forks. Free and open source.

![Create a loop, run it, and review the result with every safety check shown](images/screens/hero.gif)

## Why Lamplighter

- **Safe to leave running.** Every change an agent makes goes through a secret scan, a check that new packages really exist, and a merge-conflict dry run before anything is committed or pushed. A run that fails a check is held for you, not pushed.
- **Any agent you already use.** Claude Code, Codex, Copilot CLI or Cursor CLI, with your own accounts. Switch a loop to another agent with one setting. Claude Code is the tested one; the other three are early, so please report what breaks.
- **Knows your plan limits.** See how full your Claude Code and Codex limits are and when they run out. A scheduled run that would not fit waits until it does, and you can keep a share free for your own work.
- **Keeps going at a usage limit.** Name a second agent, and it takes over in the same working copy when the first one hits its limit.
- **Spend you decide.** Each loop has its own runs-per-day and dollars-per-week limit, and can skip the provider's busy hours. The dollar limit needs the cost the agent reports, which today means Claude Code; the runs-per-day limit works with every agent.
- **Watch it, or stop it.** See each step as the agent takes it, and stop a run with one click. A token limit can stop a Claude Code run that gets out of hand.
- **Review in the morning, inside VS Code.** Runs that need you collect in an inbox with a count on the Lamplighter icon. Open one to see the agent's summary, each check's result and a diff for every file, then open a pull request, push, keep or discard.
- **Every agent's work in one list.** Branches and pull requests that Claude Code, Codex, Copilot, Cursor and others made outside Lamplighter are there too, the riskiest first, with the reason to look.
- **Your machine, your repo.** Each run works in its own copy of the repo (a git worktree), so your files are never touched. Loops are Markdown files you can review and commit.

## How it differs

|  | Lamplighter | A vendor's own scheduled agent |
|---|---|---|
| Agents | Claude Code; early support for Codex, Copilot CLI and Cursor CLI | That vendor's agent only |
| Where it runs | Your machine, a fresh worktree per run | Often the vendor's cloud |
| Spend control | Runs per day, per loop; dollars per week and tokens per run with Claude Code | Plan or account limits |
| Before anything is pushed | Secret scan, package check, merge-conflict dry run | Varies by vendor |
| Near a usage limit | Waits until the run fits, or another agent takes over | Varies by vendor |
| Review | One list in VS Code for all your agents: what to look at, diff, pull request, keep or discard | The vendor's app or web page |
| Price | Free, Apache-2.0 | Part of the vendor's plan |

## Install

**VS Code:** open Extensions (`Ctrl+Shift+X` / `⌘⇧X`), search **Lamplighter** and click **Install**.

**Cursor, VSCodium, Windsurf:** search the same name. These editors install from [Open VSX](https://open-vsx.org/extension/nujtech/lamplighter).

**From the command line:**

```bash
code --install-extension nujtech.lamplighter
```

### Requirements

- **One agent CLI, installed and signed in:** [Claude Code](https://code.claude.com/docs), or (early support) Codex, Copilot CLI or Cursor CLI. Loops run with your own account.
- **git**, and a repo for the loop to work in.
- **GitHub CLI (`gh`)**, for loops that open pull requests by themselves, and to list agents' pull requests. The **Open pull request** button works without it, through the browser.
- **macOS, Linux or Windows.** The scheduler is one per-minute job: launchd, systemd or Task Scheduler.
- Scheduled runs need the computer awake. If it slept through a run, the loop runs once when it wakes (runs missed more than 7 days ago are skipped).

**Check setup** in the walkthrough tells you which of these are missing.

## Getting started

Open **Get started with Lamplighter** from the Welcome page, or the **Get started** link in the Lamplighter sidebar. It walks through four steps:

1. **Check your setup.** Lamplighter finds the agent CLIs you have installed and tells you what is missing. One agent is enough.
2. **Create a loop** from a ready-made one, such as "Fix failing tests every night". Set when it runs and what the agent may do in the form.
3. **Run it now** to try it. Lamplighter checks first and tells you exactly what to fix if something is missing.
4. **Review the result, then turn the scheduler on.** Loops then run on time even with the editor closed, as long as the computer is awake.

## Home

![Home: runs that need review, the last 14 days, and every loop with its state and spend](images/screens/home.png)

The house icon in the sidebar opens **Home**: what needs review, how the last 14 days went, and each loop with its next run and its spend against the weekly limit. A loop that can't run is at the top, with the reason and a **Fix** button.

## The sidebar

![Loops with their next run, last result and spend; runs that need review at the top](images/screens/sidebar.png)

- **Loops** shows each loop's next run, last result and what it spent this week. A loop that can't run says why, in red.
- **Recent runs** puts runs that need you first: held by a check, changes to review, or a failure you have not opened. The count shows on the Lamplighter icon, and you get a notification when a background run needs you.
- **Archive** a loop to stop it without deleting it, and archive finished runs to keep the list short. Nothing is lost: archived loops can be restored, and the run log keeps every run.

## The loop form

![The loop form: task, schedule, agent, safety and limits](images/screens/loop-editor.png)

The task, schedule, agent, safety checks and limits are on one page. Branches, the worktree, busy hours and compaction are under **Advanced**. Changes save to the loop file as you go; **Open as text** in the title bar shows the file itself.

## Live view

![A run in progress: each step the agent takes, with a Stop button](images/screens/live-run.png)

**Run now** opens the run's page and shows each step as it happens. **Stop** ends the agent and everything it started; what it changed so far stays in its own working copy for you to keep or discard. You can close the page and keep working, and the run goes on.

## Run details

![A run with its summary, every safety check and the changed files](images/screens/run-details.png)

Each run shows what the agent did and why, every safety check with its result (passes included), the files it changed with a side-by-side diff, and what it cost.

**Open pull request** pushes the run's branch and opens a pull request with the agent's summary and the check results.

## Review other agents' work

![Agent work: a branch with the points to look at, its changes, and what you can do with it](images/screens/agent-work.png)

**Agent work** in the sidebar, and the same list on Home, collects what your agents left behind anywhere in the repos you have open: local branches and worktrees, branches a cloud agent pushed, and open pull requests. You don't need a loop for it.

**Where to look** names what deserves care in each one: CI workflows, agent instructions, dependencies, sign-in code, migrations, removed or skipped tests, conflicts, failing checks, leaked keys. It is a list of simple rules that tells you where to start. It does not judge whether the change is right.

Then decide:

- **Open pull request**, or **Approve on GitHub** if there is one already.
- **Send it back** with a note. On a pull request it is posted as a review; for a branch you get a prompt to paste into the agent.
- **Discard** closes the pull request and removes the local branch and its working copy. **Undo** brings them back for 30 days. Branches on GitHub are never deleted.
- **Mark reviewed** takes it off the list until the agent commits again.

An agent's work is recognised by its branch name (`claude/`, `codex/`, `copilot/`, `cursor/` and so on), its worktree folder or its GitHub account. Branches older than 14 days are left out. Of the pull requests you open yourself, only those from an agent's branch are listed, and a teammate's are left to them. Pull requests need the [GitHub CLI](https://cli.github.com), signed in.

## Plan limits

Home shows how full each Claude Code and Codex limit is, when it resets, and where it is heading at the current pace. The scheduler uses the same numbers:

- **A run that would not fit waits.** Lamplighter learns how much of a limit each loop uses. If the next scheduled run needs more than is left, it is held and starts once there is room. Home says why and until when. **Run now** never waits.
- **Your share stays yours.** Set **Keep % of each limit free for my own work** in the form, and scheduled runs leave that much for you.

The numbers come from the agents themselves: Claude Code's `/usage` command, which uses no tokens, and Codex's session files, which are as recent as your last Codex session. Copilot CLI and Cursor CLI do not report limits, so their loops never wait. The forecast is an estimate from your pace so far.

## When an agent hits its limit

Under **At its usage limit** in the form, tick the agents that may take over (`fallback` in the file). When the first agent stops on its usage limit, the next one gets the same task in the same working copy, with the changes made so far. The same safety checks run at the end. Your runs-per-day, dollar and token limits count the whole run, not each agent.

## Bring your existing schedules

**Import** on Home turns a task from claude-code-scheduler, Claude Code, Claude Desktop or an exported VS Code automation into a loop. Lamplighter does not change the original. The loop starts paused: check it, turn the original off, then press **Resume**. Claude Desktop keeps its schedule inside the app, so set the time again for those.

## Clean-up

Each run leaves a working copy in `.lamplighter/worktrees`. With the scheduler on, Lamplighter removes a copy:

- when its branch is merged into the base branch, squash merges included. The local branch goes too. A merge on GitHub is noticed after the next fetch.
- 14 days after the run. The branch stays, so the work is not lost.

A copy with uncommitted work is never removed, so held and stopped runs wait for you. Change this per loop with `worktree: { cleanupOnMerge: false, cleanupAfterDays: 0 }`, or run **Lamplighter: Clean up working copies** yourself; it shows the list first.

## A loop file

Every loop is a plain Markdown file in `.lamplighter/`, so it can be reviewed and committed like code.

```markdown
---
version: 1
name: nightly-tests
schedule: "0 2 * * *"        # five-field cron, local time, or "manual"
agent: claude-code           # claude-code | codex | copilot | cursor
fallback: [codex]            # takes over at a usage limit; leave out for none
compaction: early            # early | default | late | off
branch: "agent/{loop}/{date}-{id}"
git: { commit: true, push: false, openPr: false }
budget: { maxRunsPerDay: 1, maxUsdPerWeek: 3, skipPeakHours: true, maxTokensPerRun: 0, keepFree: 20 }   # 0 = no limit; keepFree in %
guards: { secretScan: true, packageCheck: true, conflictCheck: true }
instructions: .lamplighter/instructions.md
---

Run the test suite and fix what fails. Finish with a short summary.
```

Every field except `name` and the task has a safe default: worktree on, commit only, nothing pushed, `main`, `master` and `release/*` protected. The full format is in [docs/SPEC.md](https://github.com/nujtech-oss/lamplighter/blob/main/docs/SPEC.md).

## Command line

```bash
lamp register              # let the scheduler run this repo's loops
lamp install               # one per-minute OS job: launchd, systemd or Task Scheduler
lamp run nightly-tests     # run a loop now, with every check
lamp runs                  # recent runs, status and cost
lamp stop <run-id>         # stop a run in progress
lamp fix <run-id>          # follow-up run that resolves a held run's conflicts
lamp list                  # every scheduled agent task Lamplighter can find
lamp import <file>         # turn another scheduler's task into a paused loop
lamp cleanup --dry-run     # which old working copies would be removed
lamp work                  # branches and pull requests other agents left to review
lamp limits                # how full your plan limits are, and what waits for them
lamp doctor                # check agents, git, gh, the scheduler and every loop
```

Lamplighter also lists the scheduled tasks you already have elsewhere (Claude Desktop local tasks, Claude Code session tasks, claude-code-scheduler files and exported VS Code automations), so they are all in one place.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `lamplighter.openLoopsIn` | `form` | Open loop files in the form or as text. |
| `lamplighter.openLiveView` | on | Open the live page when you press Run now. |
| `lamplighter.notifications` | `needsReview` | `needsReview`: notify when a background run fails, is held or has changes to review. `all`: every finished run. `off`: none. |
| `lamplighter.agentWork` | `all` | `all`: list other agents' branches and pull requests. `local`: branches only, GitHub is never asked. `off`: neither. |
| `lamplighter.scanClaudeDesktop` | on | List Claude Desktop local scheduled tasks. |
| `lamplighter.scanClaudeCode` | on | List Claude Code session tasks and claude-code-scheduler files. |
| `lamplighter.scanVSCodeAutomations` | on | List exported VS Code automations. |

## Git and the agent

Lamplighter does the git work, not the agent, so your push and branch settings hold. With Claude Code and Copilot CLI, commands such as `git commit`, `git push`, `git merge` and `git reset` are denied, even with full access. Codex and Cursor have no such rule, so Lamplighter looks for the agent's own commits and pushes after the run, and holds the run if it finds a push. These rules stop mistakes; they are not a sandbox. An agent with full access can run any program, so use that only in repos and on machines you trust it with.

## Privacy and costs

Lamplighter sends no telemetry. Loops, run logs and settings stay on your machine (`~/.lamplighter`), and secrets are scrubbed from the run log. If the GitHub CLI is signed in, Lamplighter uses it to read the open pull requests of the repos you have open, while Home or Agent work is on screen; `lamplighter.agentWork` turns that off. Loops run with your own agent accounts, so their usage and costs are yours; set the limits in each loop to cap them.

- **Tokens per run** counts input and output, without cached tokens. The count during a run is an estimate and is checked after each step, so a run can end somewhat over the limit. Claude Code uses 25,000 to 40,000 tokens before it starts on the task, so limits under 50,000 stop most runs early.
- **An API key on your computer** (for example `ANTHROPIC_API_KEY`) can make an agent charge that key instead of your plan. The run page tells you when one is set. **Use my plan only**, under Advanced, hides it from the agent.

## Contributing

Found a bug or have an idea? [Open an issue](https://github.com/nujtech-oss/lamplighter/issues/new/choose). Pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) to build and test it.

**If Lamplighter saves you a morning, please ⭐ star the repo.** It helps other developers find it.

## License

Apache-2.0. Copyright 2026 Nujtech.

---

<p align="center">
  <a href="https://github.com/nujtech-oss">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/nujtech-oss/lamplighter/main/images/nujtech-logo-white-400w.png">
      <img src="https://raw.githubusercontent.com/nujtech-oss/lamplighter/main/images/nujtech-logo-color-400w.png" alt="Nujtech" height="28">
    </picture>
  </a><br>
  <sub>Made and maintained by Nujtech. Free and open source under the Apache-2.0 license.</sub>
</p>
