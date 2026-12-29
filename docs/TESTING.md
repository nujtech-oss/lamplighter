# Testing a build by hand

Use this before a release, or to try a branch, on your own machine. It takes about 30 minutes. Each
run uses your own agent account: in our tests one small run cost $0.13 to $0.69 with Claude Code, so allow a few
dollars for the whole list.

## 1. What you need

- VS Code 1.95 or newer, Node 20 or newer, git 2.38 or newer.
- At least one agent CLI installed and signed in: Claude Code (`claude`), Codex CLI (`codex`), GitHub Copilot CLI
  (`copilot`) or Cursor CLI. Run it once in a terminal first so it is signed in.
- Optional: `gh`, signed in, to test pushing and opening a pull request.

## 2. Get a build

Pick one.

**A. Run from source (best for trying a branch)**

```bash
git clone <this repository> lamplighter && cd lamplighter
git checkout <branch>        # or stay on main
npm ci
npm run build
code .
```

Press **F5**. A second window opens (title starts with "Extension Development Host") with Lamplighter loaded.
Do all the steps below in that window. After changing code, run `npm run build` and reload that window
(**Developer: Reload Window**).

**B. Install a VSIX (closest to what users get)**

```bash
npm ci
npx vsce package --no-dependencies     # writes lamplighter-<version>.vsix
code --install-extension lamplighter-<version>.vsix
```

Or in VS Code: Extensions view, **...** menu, **Install from VSIX...**. Reload the window when asked.

To keep the test away from your normal setup, use a separate profile: **Profiles: New Profile**, then install the
VSIX there.

## 3. Make a test repo

Never test on a repo you care about. Make a small one with a failing test:

```bash
mkdir ~/lamplighter-test && cd ~/lamplighter-test
git init -b main
npm init -y >/dev/null
cat > sum.js <<'JS'
module.exports = (a, b) => a - b;
JS
cat > sum.test.js <<'JS'
const sum = require("./sum");
const assert = require("node:assert");
assert.strictEqual(sum(2, 3), 5);
console.log("ok");
JS
npm pkg set scripts.test="node sum.test.js"
git add . && git commit -m "start"
code .
```

## 4. Check each feature

Tick each line. If one fails, note what you saw and go on.

**First run**

- [ ] The Lamplighter icon is in the activity bar. With no loops, the view offers **Get started** and **Check setup**.
- [ ] **Get started** opens a walkthrough with four steps.
- [ ] **Check setup** lists each agent (found or not installed), git, gh and the scheduler. Picking a missing agent
      copies its install command.

**Make a loop**

- [ ] **New loop** (+ in the Loops view) offers templates. Pick **Fix failing tests every night**, keep the name.
- [ ] The loop opens in the form, not as text. Task, When, Agent and Safety and limits are visible; **Advanced** is
      folded.
- [ ] The row in the sidebar says when it runs next.
- [ ] Open the same file with Quick Open (Cmd/Ctrl+P, `fix-tests.loop.md`): it also opens in the form.
- [ ] **Open as text** shows the file, with **Run now** above it; the title bar button goes back to the form.

**Run it**

- [ ] Press **Run now** in the form. A message says it is running and you can keep working, and the run's page opens with
      each step as it happens.
- [ ] When it finishes, a notification says what happened, with **View run**.
- [ ] The Lamplighter icon shows a count, and the run is under **Needs review** in Recent runs.
- [ ] **View run** shows what happened, the agent's summary, the four **Safety checks** (all passed) and the
      changed files. **Diff** shows the change. Your test repo's own files are untouched (the work is on an
      `agent/...` branch in a separate working copy).
- [ ] **Mark reviewed** takes it out of Needs review.
- [ ] Run it again and press **Discard** on the new run: its branch and working copy are deleted.
- [ ] Source Control in the test repo shows no new untracked files from the run.

**Stop and limits**

- [ ] Start a run and press **Stop** on its page. It ends within a few seconds, the page says **Stopped**, and any
      unfinished work is offered to keep or discard, without **Push**.
- [ ] Start a run and stop it with the Stop icon on its row in Recent runs.
- [ ] Set **Tokens per run** to 10000: the form warns that it is low, and a Claude Code run stops with the reason.

**Safety checks that stop a run**

- [ ] Duplicate the loop. In its task, ask the agent to add a dependency that does not exist, for example
      "Add the npm package jsonparse-turbo-zq7 to package.json and do nothing else." Run it: the run is **held**,
      the package check says **blocked**, and nothing is committed.
- [ ] New loop from **Blank loop**, give it a name, leave the task text as it is: the row and the form say it can't run, and
      **Run now** in the text view is replaced by the reason.

**Archive**

- [ ] **Archive** a loop from the form: it moves under **Archived**, with **Undo** in the notification.
- [ ] **Restore** brings it back paused; **Resume** turns it on.
- [ ] **Archive finished runs** (Recent runs title bar) hides finished runs but keeps the ones that need review.

**Home, import and clean-up**

- [ ] The house icon in the Loops view opens **Home**. The numbers match Recent runs, and it updates when a run ends.
- [ ] Put a claude-code-scheduler file in `.claude/schedules.json`, or export a VS Code automation. **Import** on Home
      lists it and makes a paused loop. The original file is unchanged.
- [ ] Merge a run's branch into `main`, then run **Lamplighter: Clean up working copies**: it lists that run, and removes
      its copy and branch after you confirm.
- [ ] `lamp doctor` lists your agents and says what to fix.

**Plan limits**

- [ ] Home shows your Claude Code limits. They match what `/usage` says in Claude Code.
- [ ] Set **Keep % of each limit free** to 90 on a scheduled loop and let its time come: the loop shows **Waiting** with the
      reason. Set it back to 0: the run starts within 15 minutes.

**Agent work**

- [ ] Make a branch such as `claude/test` with a commit that changes `package.json`. It shows up under **Agent work** and on
      Home within a minute, and its page says it changes dependencies.
- [ ] **Discard** removes the branch; **Undo** brings it back. **Mark reviewed** takes it off the list, and a new commit on the
      branch puts it back.
- [ ] With the GitHub CLI signed in, a pull request from that branch replaces it in the list. **Diff** opens each file.

**Pull request and hand-over** (needs a GitHub test repo; hand-over also needs a second agent)

- [ ] **Open pull request** on a finished run pushes its branch and opens the pull request. The button becomes
      **View pull request**.
- [ ] Tick a second agent under **At its usage limit**. When the first one is at its limit, the run page names both.

**Scheduler** (this adds one per-minute job to your OS: launchd, systemd or Task Scheduler)

- [ ] Click the Lamplighter item in the status bar and turn the scheduler on. Set the test loop to run a minute or
      two from now (When, Every day, time). It runs on its own, and you are notified.
- [ ] Turn the scheduler off again when you are done.

## 5. Report a problem

Open an issue with: what you did, what you expected, what happened, a screenshot, your OS and VS Code version,
and the Lamplighter version (Extensions view). Run records are in `~/.lamplighter/runs/` as JSON lines; attach the
line for the run if it helps, after checking it holds nothing private.

## 6. Clean up

```bash
lamp uninstall            # or turn the scheduler off from the status bar
rm -rf ~/lamplighter-test ~/.lamplighter
code --uninstall-extension nujtech.lamplighter   # if you installed the VSIX
```

If `lamp` is not on your PATH, use `node out/cli.js uninstall` from the source folder.
