// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { parseDiff, type DiffFile } from "./diff";
import { git, listWorktrees } from "./git";
import { scanDiffForSecrets } from "./guards";
import { githubRemote } from "./pullRequest";
import { assess, type Risk } from "./risk";
import type { RunRecord } from "./types";
import { effective, type Decision } from "./workDecisions";

/**
 * How each coding agent names its branches and working copies, and which GitHub account it uses. From vendor
 * docs and live public pull requests, checked 2026-12-29. Keep it in this one table.
 */
export const AGENT_SIGNS: { label: string; branches: string[]; folders: string[]; logins: string[] }[] = [
  { label: "Claude Code", branches: ["claude/"], folders: ["/.claude/worktrees/"], logins: ["claude"] },
  { label: "Codex", branches: ["codex/"], folders: ["/.codex/worktrees/"], logins: ["chatgpt-codex-connector", "codex"] },
  { label: "Copilot", branches: ["copilot/"], folders: [], logins: ["copilot", "copilot-swe-agent"] },
  { label: "Cursor", branches: ["cursor/"], folders: ["/.cursor/worktrees/"], logins: ["cursor", "cursoragent"] },
  { label: "Jules", branches: ["jules/", "jules-"], folders: [], logins: ["google-labs-jules"] },
  { label: "Devin", branches: ["devin/"], folders: [], logins: ["devin-ai-integration"] },
  { label: "OpenHands", branches: ["openhands/", "openhands-"], folders: [], logins: ["openhands-agent", "openhands"] },
  { label: "Aider", branches: ["aider/"], folders: [], logins: [] },
  { label: "Lamplighter", branches: ["lamplighter/"], folders: [], logins: [] },
  { label: "Agent", branches: ["agent/", "ai/", "bot/"], folders: [], logins: [] },
];

export function agentOfBranch(branch: string, worktree?: string): string | undefined {
  const dir = worktree ? `${worktree.replace(/\\/g, "/")}/` : "";
  return (AGENT_SIGNS.find((a) => a.folders.some((f) => dir.includes(f))) ?? AGENT_SIGNS.find((a) => a.branches.some((p) => branch.startsWith(p))))?.label;
}

export function agentOfLogin(login: string): string | undefined {
  const n = login.toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");
  return AGENT_SIGNS.find((a) => a.logins.includes(n))?.label;
}

export interface WorkPr {
  number: number;
  url: string;
  /** owner/name */
  repo: string;
  draft: boolean;
  author: string;
  checks: "pass" | "fail" | "pending" | "none";
  /** From a fork, so its branch is not in this repo. */
  fork: boolean;
}

/** One branch or pull request an agent made, outside Lamplighter's own runs. */
export interface WorkItem {
  /** The same branch or pull request always gets the same id. */
  id: string;
  /** For a pull request: the id its branch has when it has no pull request. */
  branchId: string;
  agent: string;
  /** Folder name of the repo. */
  repo: string;
  root: string;
  branch: string;
  /** Branch it goes into, without "origin/". */
  base: string;
  head: string;
  /** There is a local branch; otherwise it is only on origin. */
  local: boolean;
  worktree?: string;
  title: string;
  summary?: string;
  /** ISO time of the last commit or of the pull request's last change. */
  updatedAt: string;
  files: DiffFile[];
  risk: Risk;
  /** Holds what looks like a secret, so Lamplighter will not push it or open a pull request for it. */
  leaks: boolean;
  pr?: WorkPr;
  /** The decision that still stands. New commits bring the item back without one. */
  decision?: Decision;
}

export type Gh = (args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface ScanOptions {
  /** Repos to look in. Several folders of one repo count once. */
  roots: string[];
  /** Lamplighter's own runs. Their branches are reviewed on the run's page, so they are left out here. */
  runs: RunRecord[];
  decisions: Decision[];
  now?: Date;
}

const DAY_MS = 86_400_000;
/** Older branches are leftovers, not work waiting for someone. Open pull requests have no age limit. */
export const MAX_AGE_DAYS = 14;
/** Open pull requests looked through per repo, and how many of the agents' ones are read in full. */
const LIST_PRS = 200;
const READ_PRS = 30;

export const workId = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 10);
export const branchKey = (root: string, branch: string) => `branch:${root}:${branch}`;
export const prKey = (repo: string, n: number) => `pr:${repo.toLowerCase()}#${n}`;

const real = (p: string) => fs.realpath(p).catch(() => p);
const ref = async (root: string, name: string) => (await git(root, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`])).stdout.trim() || undefined;

/** Run `fn` over the list, a few at a time, keeping the order. */
async function pool<T, R>(xs: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, xs.length) }, async () => {
      while (next < xs.length) {
        const i = next++;
        out[i] = await fn(xs[i]!);
      }
    }),
  );
  return out;
}

/** The branch work goes into: origin's default branch, else main or master. */
async function baseOf(root: string): Promise<{ name: string; tips: string[] } | undefined> {
  const head = (await git(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])).stdout.trim().replace(/^origin\//, "");
  for (const name of head ? [head] : ["main", "master", "trunk", "develop"]) {
    const tips = [await ref(root, `refs/remotes/origin/${name}`), await ref(root, `refs/heads/${name}`)].filter((x): x is string => !!x);
    if (tips.length) return { name, tips: [...new Set(tips)] };
  }
  return undefined;
}

/** Unified diff of what a branch added since it left its base, in a form no user git setting can change. */
export async function branchDiff(root: string, base: string, head: string): Promise<string | undefined> {
  const r = await git(root, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--find-renames", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/", `${base}...${head}`]);
  return r.code === 0 ? r.stdout : undefined;
}

interface Facts {
  files: DiffFile[];
  risk: Risk;
  leaks: boolean;
}

function judge(diff: string, more: { conflicts?: boolean; base?: string; checks?: WorkPr["checks"]; files?: DiffFile[] }): Facts {
  const parsed = parseDiff(diff);
  const files = parsed.files.length ? parsed.files : (more.files ?? []);
  const secrets = scanDiffForSecrets(diff);
  return { files, leaks: secrets.length > 0, risk: assess({ files, added: parsed.added, secrets, conflicts: more.conflicts, base: more.base, checks: more.checks }) };
}

type BranchFacts = Facts & { title: string; summary?: string };

/** What one branch holds against its base, or undefined when all of it is already in there. */
async function branchFacts(root: string, head: string, base: { name: string; tips: string[] }): Promise<BranchFacts | undefined> {
  let conflicts = false;
  for (const [i, tip] of base.tips.entries()) {
    if ((await git(root, ["merge-base", "--is-ancestor", head, tip])).code === 0) return undefined;
    // Merging it again in memory shows a squash merge (nothing would change) and conflicts. Needs git 2.38.
    const m = await git(root, ["merge-tree", "--write-tree", "--no-messages", tip, head]);
    if (m.code === 0 && m.stdout.trim() === (await git(root, ["rev-parse", `${tip}^{tree}`])).stdout.trim()) return undefined;
    if (i === 0) conflicts = m.code === 1;
  }
  const messages = (await git(root, ["log", "--reverse", "--max-count=200", "--format=%B%x00", `${base.tips[0]}..${head}`])).stdout.split("\0").map((s) => s.trim()).filter(Boolean);
  const diff = await branchDiff(root, base.tips[0]!, head);
  const facts = judge(diff ?? "", { conflicts, base: base.name });
  if (diff === undefined) facts.risk = { score: 50, level: "high", reasons: [{ id: "unread", points: 50, message: "The change could not be read, so nothing in it was checked" }] };
  return {
    ...facts,
    title: messages[0]?.split("\n")[0] ?? "",
    summary: messages.length > 1 ? messages.map((m) => `- ${m.split("\n")[0]}`).join("\n") : messages[0]?.split("\n").slice(1).join("\n").trim() || undefined,
  };
}

const LIST_FIELDS = "number,author,headRefName,isCrossRepository";
const PR_FIELDS = "number,title,url,isDraft,author,headRefName,baseRefName,headRefOid,updatedAt,isCrossRepository,mergeable,files,body,statusCheckRollup";

interface GhPr {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  author?: { login?: string } | null;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  updatedAt: string;
  isCrossRepository?: boolean;
  mergeable?: string;
  files?: { path: string; additions: number; deletions: number }[] | null;
  body?: string;
  statusCheckRollup?: { conclusion?: string | null; status?: string | null; state?: string | null }[] | null;
}

export function checksOf(roll: GhPr["statusCheckRollup"]): WorkPr["checks"] {
  if (!roll?.length) return "none";
  let pending = false;
  for (const c of roll) {
    const v = (c.conclusion || c.state || "").toUpperCase();
    if (["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(v)) return "fail";
    if (v === "PENDING" || v === "EXPECTED" || (c.status && c.status.toUpperCase() !== "COMPLETED")) pending = true;
  }
  return pending ? "pending" : "pass";
}

function bodyText(body?: string): string | undefined {
  return (body ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/\r/g, "").trim().slice(0, 4000) || undefined;
}

interface RepoScan {
  root: string;
  name: string;
  slug?: string;
  items: WorkItem[];
}

/** Finds agents' branches and pull requests. Keeps what it learned about a commit, so looking again is cheap. */
export class WorkScanner {
  private readonly branches = new Map<string, BranchFacts | undefined>();
  private readonly prDiffs = new Map<string, string | undefined>();
  private viewer: string | undefined;

  /** Local branches, and agents' branches on origin that have no local one. Reads only; never fetches. */
  async local(o: ScanOptions): Promise<RepoScan[]> {
    const now = (o.now ?? new Date()).getTime();
    const mine = new Set(await Promise.all(o.runs.filter((r) => r.repoRoot && r.branch).map(async (r) => branchKey(await real(r.repoRoot!), r.branch!))));
    const roots = new Set<string>();
    for (const list of await pool(o.roots, 6, (r) => listWorktrees(r).catch(() => []))) if (list[0]) roots.add(await real(list[0].path));
    const live = new Set<string>();

    const out = await pool([...roots], 6, async (root): Promise<RepoScan> => {
      const scan: RepoScan = { root, name: path.basename(root), slug: (await githubRemote(root))?.replace("https://github.com/", ""), items: [] };
      const base = await baseOf(root);
      if (!base) return scan;
      const copies = new Map((await listWorktrees(root).catch(() => [])).slice(1).map((w) => [w.branch, w.path]));
      const refs = (await git(root, ["for-each-ref", "refs/heads", "refs/remotes/origin", "--format=%(refname)%00%(objectname)%00%(committerdate:unix)"])).stdout.split("\n").filter(Boolean).map((l) => l.split("\0") as [string, string, string]);
      const local = new Set(refs.filter(([r]) => r.startsWith("refs/heads/")).map(([r]) => r.slice(11)));
      for (const [name, head, unix] of refs) {
        const isLocal = name.startsWith("refs/heads/");
        const branch = isLocal ? name.slice(11) : name.slice("refs/remotes/origin/".length);
        if (branch === base.name || branch === "HEAD" || (!isLocal && local.has(branch))) continue;
        const worktree = isLocal ? copies.get(branch) : undefined;
        const agent = agentOfBranch(branch, worktree);
        if (!agent || now - Number(unix) * 1000 > MAX_AGE_DAYS * DAY_MS || mine.has(branchKey(root, branch))) continue;
        const key = [root, head, ...base.tips].join("\0");
        if (!this.branches.has(key)) this.branches.set(key, await branchFacts(root, head, base));
        live.add(key);
        const f = this.branches.get(key);
        if (!f) continue;
        const id = workId(branchKey(root, branch));
        scan.items.push({ id, branchId: id, agent, repo: scan.name, root, branch, base: base.name, head, local: isLocal, worktree, updatedAt: new Date(Number(unix) * 1000).toISOString(), ...f, title: f.title || branch });
      }
      return scan;
    });
    for (const k of this.branches.keys()) if (!live.has(k)) this.branches.delete(k);
    return out;
  }

  /**
   * Open pull requests that an agent's own account opened, or that you opened from an agent's branch. A
   * teammate's are left to them. Uses your GitHub CLI sign-in, and only reads.
   */
  async pullRequests(repos: RepoScan[], o: ScanOptions, gh: Gh): Promise<{ items: WorkItem[]; note?: string }> {
    const bySlug = new Map(repos.filter((r) => r.slug).map((r) => [r.slug!.toLowerCase(), r]));
    if (!bySlug.size) return { items: [] };
    const cwd = [...bySlug.values()][0]!.root;
    if (!this.viewer) {
      const me = await gh(["api", "user", "--jq", ".login"], cwd);
      if (me.code !== 0) return { items: [], note: "Pull requests are not listed: the GitHub CLI is not signed in. Run gh auth login." };
      this.viewer = me.stdout.trim();
    }
    const mine = new Set(await Promise.all(o.runs.filter((r) => r.repoRoot && r.branch).map(async (r) => branchKey(await real(r.repoRoot!), r.branch!))));
    const failed: string[] = [];
    const live = new Set<string>();
    const lists = await pool([...bySlug.values()], 4, async (repo) => {
      const r = await gh(["pr", "list", "-R", repo.slug!, "--state", "open", "--limit", String(LIST_PRS), "--json", LIST_FIELDS], repo.root);
      let list: GhPr[] = [];
      try {
        if (r.code !== 0) throw new Error(r.stderr);
        list = JSON.parse(r.stdout) as GhPr[];
      } catch {
        failed.push(repo.name);
      }
      const agentOf = (p: GhPr) => agentOfLogin(p.author?.login ?? "") ?? (p.author?.login === this.viewer ? agentOfBranch(p.headRefName) : undefined);
      const theirs = list.filter((p) => agentOf(p) && (p.isCrossRepository || !mine.has(branchKey(repo.root, p.headRefName)))).slice(0, READ_PRS);
      const items: WorkItem[] = [];
      for (const { number } of theirs) {
        const full = await gh(["pr", "view", String(number), "-R", repo.slug!, "--json", PR_FIELDS], repo.root);
        let p: GhPr;
        try {
          if (full.code !== 0) throw new Error(full.stderr);
          p = JSON.parse(full.stdout) as GhPr;
        } catch {
          if (!failed.includes(repo.name)) failed.push(repo.name);
          continue;
        }
        const login = p.author?.login ?? "";
        const agent = agentOf(p) ?? "Agent";
        const fork = !!p.isCrossRepository;
        const key = `${prKey(repo.slug!, p.number)}@${p.headRefOid}`;
        live.add(key);
        if (!this.prDiffs.has(key)) {
          const d = await gh(["pr", "diff", String(p.number), "-R", repo.slug!, "--color", "never"], repo.root);
          this.prDiffs.set(key, d.code === 0 ? d.stdout : undefined);
        }
        const diff = this.prDiffs.get(key);
        const checks = checksOf(p.statusCheckRollup);
        const facts = judge(diff ?? "", { conflicts: p.mergeable === "CONFLICTING", base: p.baseRefName, checks, files: (p.files ?? []).map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions, kind: "M" })) });
        if (diff === undefined) facts.risk.reasons.push({ id: "unread", points: 0, message: "GitHub did not give the full diff (it may be too large), so only the file list was checked" });
        const known = fork ? undefined : repo.items.find((x) => x.local && x.branch === p.headRefName);
        items.push({
          id: workId(prKey(repo.slug!, p.number)),
          branchId: fork ? "" : workId(branchKey(repo.root, p.headRefName)),
          agent,
          repo: repo.name,
          root: repo.root,
          branch: p.headRefName,
          base: p.baseRefName,
          head: p.headRefOid,
          local: !!known,
          worktree: known?.worktree,
          title: p.title,
          summary: bodyText(p.body),
          updatedAt: p.updatedAt,
          ...facts,
          pr: { number: p.number, url: p.url, repo: repo.slug!, draft: p.isDraft, author: login, checks, fork },
        });
      }
      return items;
    });
    for (const k of this.prDiffs.keys()) if (!live.has(k)) this.prDiffs.delete(k);
    const n = failed.length;
    return { items: lists.flat(), note: n ? `Pull requests could not be read for ${failed.slice(0, 3).join(", ")}${n > 3 ? ` and ${n - 3} more` : ""}.` : undefined };
  }
}

/** One list: a branch with a pull request is one item, decisions applied, riskiest first, then longest waiting. */
export function mergeWork(repos: RepoScan[], prs: WorkItem[], decisions: Decision[]): WorkItem[] {
  const covered = new Set(prs.map((p) => p.branchId).filter(Boolean));
  return [...prs, ...repos.flatMap((r) => r.items).filter((i) => !covered.has(i.id))]
    .map((i) => ({ ...i, decision: effective(decisions, i) }))
    .sort((a, b) => Number(!!a.decision) - Number(!!b.decision) || b.risk.score - a.risk.score || a.updatedAt.localeCompare(b.updatedAt));
}
