// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import type { Gh, WorkItem } from "./agentWork";
import { git, listWorktrees } from "./git";
import { pushAndOpen, type PrDeps, type PrResult } from "./pullRequest";
import { scrubText } from "./runLog";
import type { Decision, DecisionLog, Verdict } from "./workDecisions";

export interface ActContext {
  log: DecisionLog;
  /** The GitHub CLI; undefined when it is not installed. */
  gh?: Gh;
  now?: Date;
}

const said = (r: { stdout: string; stderr: string }) => scrubText((r.stderr.trim() || r.stdout.trim()).split("\n")[0] || "no reason given");

async function record(item: WorkItem, verdict: Verdict, outcome: string, c: ActContext, more: Partial<Decision> = {}): Promise<Decision> {
  const d: Decision = {
    itemId: item.id,
    verdict,
    at: (c.now ?? new Date()).toISOString(),
    outcome,
    title: item.title,
    repo: item.repo,
    root: item.root,
    branch: item.branch,
    head: item.head,
    ...(item.pr ? { pr: { repo: item.pr.repo, number: item.pr.number, url: item.pr.url } } : {}),
    ...more,
  };
  await c.log.add(d);
  return d;
}

async function ghOk(c: ActContext, args: string[], cwd: string, what: string): Promise<void> {
  if (!c.gh) throw new Error("This needs the GitHub CLI (gh). Install it from https://cli.github.com, then run gh auth login.");
  const r = await c.gh(args, cwd);
  if (r.code !== 0) throw new Error(`Could not ${what}: ${said(r)}`);
}

export const markReviewed = (item: WorkItem, c: ActContext) => record(item, "reviewed", "Marked reviewed", c);

/** Push the branch and open a pull request for it. Refused while it holds what looks like a secret. */
export async function openPr(item: WorkItem, c: ActContext, deps: PrDeps = {}): Promise<{ decision: Decision; pr: PrResult }> {
  if (item.pr) throw new Error("This already has a pull request.");
  if (item.leaks) throw new Error("This looks like it holds a secret, so it is not pushed. Take the secret out of the branch's history first.");
  // Push only what was looked at: the branch may have moved since.
  const name = item.local ? `refs/heads/${item.branch}` : `refs/remotes/origin/${item.branch}`;
  if ((await git(item.root, ["rev-parse", "--verify", "--quiet", name])).stdout.trim() !== item.head) throw new Error("The branch has new commits since this page was opened. Refresh and look again.");
  const body = [scrubText(item.summary ?? ""), `Made by ${item.agent} on \`${item.branch}\`, reviewed and opened from Lamplighter.`].filter(Boolean).join("\n\n").slice(0, 60_000);
  const pr = await pushAndOpen({ root: item.root, branch: item.branch, base: item.base, title: scrubText(item.title), body, cwd: item.worktree, pushed: !item.local }, deps);
  const outcome = pr.how === "created" ? "Opened a pull request" : pr.how === "existing" ? "Pushed to the pull request it already had" : "Pushed; finish the pull request in the browser";
  return { pr, decision: await record(item, "pr-opened", outcome, c) };
}

/** Approve on GitHub. A draft is marked ready first. GitHub takes no approval from the author. */
export async function approvePr(item: WorkItem, c: ActContext): Promise<Decision> {
  const pr = item.pr!;
  if (item.leaks) throw new Error("This looks like it holds a secret, so it is not approved from here.");
  const at = [String(pr.number), "-R", pr.repo];
  if (!c.gh) await ghOk(c, [], item.root, "approve it");
  const seen = await c.gh!(["pr", "view", ...at, "--json", "headRefOid", "--jq", ".headRefOid"], item.root);
  if (seen.code !== 0) throw new Error(`Could not read the pull request: ${said(seen)}`);
  if (seen.stdout.trim() !== item.head) throw new Error("The pull request has new commits since this page was opened. Refresh and look again.");
  if (pr.draft) await ghOk(c, ["pr", "ready", ...at], item.root, "mark it ready for review");
  const r = await c.gh!(["pr", "review", ...at, "--approve"], item.root);
  if (r.code === 0) return record(item, "approved", `Approved #${pr.number} on GitHub`, c);
  if (/own pull request/i.test(r.stderr)) return record(item, "reviewed", `Marked reviewed here. #${pr.number} is your own, so GitHub takes no approval from you`, c);
  throw new Error(`Could not approve it: ${said(r)}`);
}

/** For a pull request: request changes on GitHub. For a branch: a prompt for the agent to go on with. */
export async function sendBack(item: WorkItem, note: string, c: ActContext): Promise<{ decision: Decision; prompt?: string }> {
  const text = note.trim();
  if (!text) throw new Error("Say what should change first.");
  if (!item.pr) return { decision: await record(item, "sent-back", "Sent back with a prompt for the agent", c, { note: text }), prompt: fixPrompt(item, text) };
  const at = [String(item.pr.number), "-R", item.pr.repo];
  if (c.gh && (await c.gh(["pr", "review", ...at, "--request-changes", "--body", text], item.root)).code === 0) {
    return { decision: await record(item, "sent-back", `Requested changes on #${item.pr.number}`, c, { note: text }) };
  }
  // GitHub takes no review from the author, so this becomes a comment.
  await ghOk(c, ["pr", "comment", ...at, "--body", text], item.root, "comment on it");
  return { decision: await record(item, "sent-back", `Commented on #${item.pr.number}`, c, { note: text }) };
}

export function fixPrompt(item: WorkItem, note: string): string {
  const files = item.files.map((f) => f.path);
  return [
    `Go on with the work on the git branch "${item.branch}"${item.worktree ? `, checked out in ${item.worktree}` : ""}. It was reviewed and needs changes:`,
    "",
    note,
    "",
    `It started from ${item.base} and changes ${files.slice(0, 20).join(", ")}${files.length > 20 ? ` and ${files.length - 20} more files` : ""}.`,
    ...(item.risk.reasons.length ? ["", "The review also noted:", ...item.risk.reasons.map((r) => `- ${r.message}`)] : []),
    "",
    "Make the changes, run the tests, and commit on the same branch. Do not push and do not open a pull request.",
  ].join("\n");
}

/** Can the local branch go? Throws the reason when not. */
async function localCopy(item: WorkItem): Promise<{ commit: string; worktree?: string } | undefined> {
  const commit = (await git(item.root, ["rev-parse", "--verify", "--quiet", `refs/heads/${item.branch}`])).stdout.trim();
  if (!commit) return undefined;
  const [main, ...others] = await listWorktrees(item.root);
  if (main?.branch === item.branch) throw new Error(`${item.branch} is checked out in ${main.path}. Switch to another branch there first.`);
  const worktree = others.find((w) => w.branch === item.branch)?.path;
  if (worktree) {
    const st = await git(worktree, ["status", "--porcelain"]);
    if (st.code === 0 && st.stdout.trim()) throw new Error("Its working copy has changes that are not committed. The agent may still be at work. Commit or remove them first.");
  }
  return { commit, worktree };
}

/**
 * Close the pull request, if any, and remove the local branch with its working copy. The commits are kept under
 * `refs/lamplighter/discarded/` so it can be undone. A branch on GitHub is never deleted.
 */
export async function discard(item: WorkItem, c: ActContext): Promise<Decision> {
  if (!item.pr && !item.local) throw new Error("This branch is only on GitHub. Lamplighter does not delete branches there.");
  if (item.pr && !c.gh) await ghOk(c, [], item.root, "close it");
  const copy = item.pr?.fork ? undefined : await localCopy(item);
  if (copy && !item.pr && copy.commit !== item.head) throw new Error("The branch has new commits since this page was opened. Refresh and look again.");
  const done: string[] = [];
  const backup = copy && { ref: `refs/lamplighter/discarded/${item.id}`, ...copy };
  if (backup) {
    const kept = await git(item.root, ["update-ref", backup.ref, backup.commit]);
    if (kept.code !== 0) throw new Error(`Could not keep a backup, so nothing was discarded: ${said(kept)}`);
    if (backup.worktree) {
      // Not forced, so git refuses when work turned up meanwhile or the agent has locked the copy.
      const r = await git(item.root, ["worktree", "remove", backup.worktree]);
      if (r.code !== 0) throw new Error(`Could not remove its working copy: ${said(r)}`);
    }
  }
  if (item.pr) {
    try {
      await ghOk(c, ["pr", "close", String(item.pr.number), "-R", item.pr.repo], item.root, "close the pull request");
    } catch (e) {
      if (backup?.worktree) await git(item.root, ["worktree", "add", backup.worktree, item.branch]);
      throw e;
    }
    done.push(`Closed #${item.pr.number}`);
  }
  if (backup) {
    const r = await git(item.root, ["branch", "-D", item.branch]);
    done.push(r.code === 0 ? "removed the local branch" : "kept the local branch, which git would not remove");
  }
  const outcome = done.join(", ");
  return record(item, "discarded", outcome[0]!.toUpperCase() + outcome.slice(1), c, backup ? { backup } : {});
}

/** Take a decision back. What is already on GitHub stays, except that a closed pull request is opened again. */
export async function undo(d: Decision, c: ActContext): Promise<string> {
  const done: string[] = [];
  if (d.verdict === "discarded") {
    if (d.backup) {
      const { ref, commit, worktree } = d.backup;
      if ((await git(d.root, ["rev-parse", "--verify", "--quiet", `refs/heads/${d.branch}`])).code !== 0) {
        const r = await git(d.root, ["branch", d.branch, commit]);
        if (r.code !== 0) throw new Error(`Could not bring the branch back: ${said(r)}`);
      }
      done.push("the branch is back");
      if (worktree && (await git(d.root, ["worktree", "add", worktree, d.branch])).code === 0) done.push("so is its working copy");
      await git(d.root, ["update-ref", "-d", ref, commit]);
    }
    if (d.pr) {
      await ghOk(c, ["pr", "reopen", String(d.pr.number), "-R", d.pr.repo], d.root, `reopen #${d.pr.number}`);
      done.push(`#${d.pr.number} is open again`);
    }
  } else if (d.pr || d.verdict === "pr-opened") done.push("what is already on GitHub stays there");
  const { backup: _gone, note: _note, ...rest } = d;
  const text = ["Back in the list", ...done].join("; ");
  await c.log.add({ ...rest, verdict: "undone", at: (c.now ?? new Date()).toISOString(), outcome: text });
  return text;
}
