// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { resolveCommand } from "../core/agentPath";
import { mergeWork, WorkScanner, type Gh, type WorkItem } from "../core/agentWork";
import { git } from "../core/git";
import { githubRemote, runCommand } from "../core/pullRequest";
import type { RunRecord } from "../core/types";
import { approvePr, discard, markReviewed, openPr, sendBack, undo, type ActContext } from "../core/workActions";
import { standing, type Decision, type DecisionLog } from "../core/workDecisions";
import { nonce } from "./html";
import { ago } from "./rowText";
import { lineCount, workPageHtml } from "./workPage";

export interface WorkHost {
  /** Repos in the open folders. */
  roots(): Promise<string[]>;
  runs(): Promise<RunRecord[]>;
  mode(): "all" | "local" | "off";
  /** Something outside the sidebar shows the list, so keep it fresh. */
  shown(): boolean;
  changed(): void;
}

export type WorkNode = { kind: "item"; item: WorkItem } | { kind: "decided" } | { kind: "decision"; decision: Decision };

const LOCAL_MS = 60_000;
const PRS_MS = 600_000;
const DAY_MS = 86_400_000;

export async function findGh(): Promise<Gh | undefined> {
  const gh = await resolveCommand("gh");
  return gh ? (args, cwd) => runCommand(gh, args, cwd) : undefined;
}

/** What other agents left to review: the "Agent work" view, one page per item, and the list Home shows. */
export class WorkInbox implements vscode.TreeDataProvider<WorkNode>, vscode.Disposable {
  private readonly treeChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.treeChanged.event;
  private readonly view: vscode.TreeView<WorkNode>;
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  private readonly scanner = new WorkScanner();
  private repos: Awaited<ReturnType<WorkScanner["local"]>> = [];
  private prs: WorkItem[] = [];
  private items: WorkItem[] = [];
  private decided: Decision[] = [];
  private localAt = 0;
  private prsAt = 0;
  private scanning: Promise<void> | undefined;

  constructor(
    private readonly host: WorkHost,
    private readonly log: DecisionLog,
  ) {
    this.view = vscode.window.createTreeView("lamplighter.work", { treeDataProvider: this });
    this.view.onDidChangeVisibility(() => void this.poll());
  }

  /** Waiting for a decision, riskiest first. */
  waiting(): WorkItem[] {
    return this.items.filter((i) => !i.decision);
  }

  /** Look again if the list is on screen and old enough. Pull requests are asked for at most every ten minutes. */
  async poll(force = false): Promise<void> {
    if (!force && !this.view.visible && !this.host.shown()) return;
    if (this.scanning) {
      await this.scanning;
      if (!force) return;
    }
    const now = Date.now();
    const off = this.host.mode() === "off";
    if (!force && !off && now - this.localAt < LOCAL_MS) return;
    this.scanning = this.scan(force || now - this.prsAt > PRS_MS).catch((e: Error) => void (this.view.message = `Could not look for agent work: ${e.message}`));
    try {
      await this.scanning;
    } finally {
      this.scanning = undefined;
    }
  }

  private async scan(withPrs: boolean): Promise<void> {
    const mode = this.host.mode();
    this.localAt = Date.now();
    if (mode === "off") {
      this.repos = [];
      this.prs = [];
      this.prsAt = 0;
      return this.publish([], "Turned off in settings (lamplighter.agentWork).");
    }
    const o = { roots: await this.host.roots(), runs: await this.host.runs(), decisions: [] };
    this.repos = await this.scanner.local(o);
    if (mode === "local") {
      this.prs = [];
      this.prsAt = 0;
      return this.publish(await this.log.all());
    }
    await this.publish(await this.log.all(), this.view.message);
    if (!withPrs) return;
    this.prsAt = Date.now();
    const gh = await findGh();
    // Without gh the branches are still worth showing, and nobody has to install it.
    const r = gh ? await this.scanner.pullRequests(this.repos, o, gh) : { items: [] as WorkItem[], note: undefined };
    this.prs = r.items;
    await this.publish(await this.log.all(), r.note);
  }

  private async publish(decisions: Decision[], note?: string): Promise<void> {
    this.items = mergeWork(this.repos, this.prs, decisions);
    const roots = new Set(this.repos.map((r) => r.root));
    this.decided = standing(decisions).filter((d) => roots.has(d.root) && Date.now() - Date.parse(d.at) < 14 * DAY_MS).slice(0, 30);
    this.view.message = note;
    this.treeChanged.fire();
    this.host.changed();
  }

  // ---------- sidebar ----------

  getChildren(node?: WorkNode): WorkNode[] {
    if (!node) return [...this.waiting().map((item) => ({ kind: "item" as const, item })), ...(this.decided.length ? [{ kind: "decided" as const }] : [])];
    return node.kind === "decided" ? this.decided.map((decision) => ({ kind: "decision", decision })) : [];
  }

  getTreeItem(node: WorkNode): vscode.TreeItem {
    if (node.kind === "decided") {
      const t = new vscode.TreeItem("Decided", vscode.TreeItemCollapsibleState.Collapsed);
      t.id = "work:decided";
      t.description = String(this.decided.length);
      t.iconPath = new vscode.ThemeIcon("history");
      return t;
    }
    if (node.kind === "decision") {
      const d = node.decision;
      const t = new vscode.TreeItem(d.title, vscode.TreeItemCollapsibleState.None);
      t.id = `decision:${d.itemId}`;
      t.description = `${d.verdict.replace("-", " ")} · ${ago(d.at, new Date())}`;
      t.tooltip = `${d.outcome}\n${d.repo}, ${d.branch}\n${new Date(d.at).toLocaleString()}`;
      t.contextValue = "decision";
      t.iconPath = new vscode.ThemeIcon(d.verdict === "discarded" ? "trash" : d.verdict === "sent-back" ? "reply" : "pass");
      if (this.items.some((i) => i.id === d.itemId)) t.command = { command: "lamplighter.openWork", title: "Open", arguments: [d.itemId] };
      return t;
    }
    const i = node.item;
    const t = new vscode.TreeItem(i.title, vscode.TreeItemCollapsibleState.None);
    t.id = `work:${i.id}`;
    const many = new Set(this.items.map((x) => x.root)).size > 1;
    t.description = [i.agent, many ? i.repo : "", i.pr ? `#${i.pr.number}` : "", lineCount(i), ago(i.updatedAt, new Date())].filter(Boolean).join(" · ");
    const colour = i.risk.level === "high" ? "errorForeground" : i.risk.level === "medium" ? "editorWarning.foreground" : undefined;
    t.iconPath = new vscode.ThemeIcon(i.pr ? "git-pull-request" : "git-branch", colour ? new vscode.ThemeColor(colour) : undefined);
    const md = new vscode.MarkdownString();
    md.appendText([i.title, `${i.repo}, ${i.branch}`, ...i.risk.reasons.map((r) => `• ${r.message}`)].join("\n"));
    t.tooltip = md;
    t.accessibilityInformation = { label: `${i.title}, ${t.description}, ${i.risk.level === "high" ? "look closely" : i.risk.level === "medium" ? "check" : i.risk.reasons.length ? "minor" : "no flags"}` };
    t.contextValue = "work";
    t.command = { command: "lamplighter.openWork", title: "Review", arguments: [i.id] };
    return t;
  }

  // ---------- one item ----------

  async open(id: string): Promise<void> {
    const item = this.items.find((i) => i.id === id);
    if (!item) return void vscode.window.showInformationMessage("This is no longer there: it was merged, deleted or closed.");
    let p = this.panels.get(id);
    if (p) p.reveal();
    else {
      p = vscode.window.createWebviewPanel("lamplighter.work", `Review: ${item.title.slice(0, 40)}`, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
      this.panels.set(id, p);
      const panel = p;
      let shown = item;
      p.onDidDispose(() => this.panels.delete(id));
      p.webview.onDidReceiveMessage(async (m: { type: string; note?: string; file?: string }) => {
        // Act on what the page shows, not on what a later scan found, so nothing unseen is approved.
        const next = await this.act(panel, shown, m);
        if (next) shown = next;
      });
      await this.draw(p, item);
    }
  }

  private async draw(p: vscode.WebviewPanel, item: WorkItem): Promise<void> {
    const html = workPageHtml(p.webview.cspSource, nonce(), item, { github: !!(await githubRemote(item.root)) });
    if ([...this.panels.values()].includes(p)) p.webview.html = html;
  }

  /** Do what a button says. Returns the item the page shows afterwards, when it was drawn again. */
  private async act(p: vscode.WebviewPanel, item: WorkItem, m: { type: string; note?: string; file?: string }): Promise<WorkItem | undefined> {
    const busy = (on: boolean) => void p.webview.postMessage({ type: "busy", on });
    const settle = async (decision: Decision | undefined) => {
      const next = { ...item, decision };
      if (decision?.verdict === "discarded") Object.assign(next, { local: false, worktree: undefined });
      await this.draw(p, next);
      void this.poll(true);
      return next;
    };
    try {
      switch (m.type) {
        case "diff":
          if (m.file) await this.diff(item, m.file);
          return;
        case "view":
          if (item.pr?.url.startsWith("https://")) await vscode.env.openExternal(vscode.Uri.parse(item.pr.url, true));
          return;
        case "open":
          if (item.worktree) await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(item.worktree), { forceNewWindow: true });
          return;
        case "discard": {
          const what = [item.pr ? `Pull request #${item.pr.number} is closed on GitHub.` : "", item.local ? `The local branch ${item.branch}${item.worktree ? " and its working copy are" : " is"} removed. You can undo this for 30 days.` : ""].filter(Boolean).join(" ");
          if ((await vscode.window.showWarningMessage(`Discard "${item.title}"?`, { modal: true, detail: what }, "Discard")) !== "Discard") return;
        }
      }
      busy(true);
      const c: ActContext = { log: this.log, gh: await findGh() };
      switch (m.type) {
        case "refresh": {
          await this.poll(true);
          const now = this.items.find((i) => i.id === item.id);
          if (!now) return void vscode.window.showInformationMessage("This is no longer there: it was merged, deleted or closed.");
          await this.draw(p, now);
          return now;
        }
        case "reviewed":
          return await settle(await markReviewed(item, c));
        case "approve":
          return await settle(await approvePr(item, c));
        case "discard":
          return await settle(await discard(item, c));
        case "pr": {
          const { decision, pr } = await openPr(item, c);
          if (pr.how === "browser") await vscode.env.openExternal(vscode.Uri.parse(pr.url, true));
          else
            void vscode.window.showInformationMessage(`${decision.outcome}.`, "View on GitHub").then((x) => {
              if (x) void vscode.env.openExternal(vscode.Uri.parse(pr.url, true));
            });
          return await settle(decision);
        }
        case "back": {
          const { decision, prompt } = await sendBack(item, m.note ?? "", c);
          if (prompt) {
            await vscode.env.clipboard.writeText(prompt);
            void vscode.window.showInformationMessage("The prompt is on the clipboard. Paste it into the agent.", ...(item.worktree ? ["Open a terminal there"] : [])).then((x) => {
              if (x) vscode.window.createTerminal({ name: item.agent, cwd: item.worktree }).show();
            });
          }
          return await settle(decision);
        }
        case "undo":
          if (!item.decision) return;
          await this.undo(item.decision);
          return this.items.find((i) => i.id === item.id);
      }
    } catch (e) {
      void vscode.window.showErrorMessage(`Lamplighter: ${(e as Error).message}`);
    } finally {
      busy(false);
    }
    return undefined;
  }

  async undo(d: Decision): Promise<void> {
    try {
      const text = await undo(d, { log: this.log, gh: await findGh() });
      await this.poll(true);
      const [p, item] = [this.panels.get(d.itemId), this.items.find((i) => i.id === d.itemId)];
      if (p && item) await this.draw(p, item);
      void vscode.window.showInformationMessage(`${text}.`);
    } catch (e) {
      void vscode.window.showErrorMessage(`Lamplighter: ${(e as Error).message}`);
    }
  }

  /** One file side by side: where the branch left its base, and what the agent made of it. */
  private async diff(item: WorkItem, file: string): Promise<void> {
    const { root } = item;
    if (item.pr && (await git(root, ["cat-file", "-e", `${item.head}^{commit}`])).code !== 0) {
      // Brings in the commits only; no branch of yours changes.
      const r = await git(root, ["fetch", "--quiet", "--no-tags", "origin", item.base, `refs/pull/${item.pr.number}/head`]);
      if (r.code !== 0) throw new Error(`could not get the pull request's commits: ${r.stderr.trim()}`);
    }
    let from = "";
    for (const b of [`refs/remotes/origin/${item.base}`, `refs/heads/${item.base}`]) from ||= (await git(root, ["merge-base", b, item.head])).stdout.trim();
    if (!from) throw new Error(`could not find where ${item.branch} left ${item.base}`);
    const f = item.files.find((x) => x.path === file);
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lamplighter-"));
    const save = async (side: string, commit: string, p: string) => {
      const r = await git(root, ["show", `${commit}:${p}`]);
      const to = path.join(tmp, `${side}-${path.basename(file)}`);
      await fs.writeFile(to, r.code === 0 ? r.stdout : "");
      return vscode.Uri.file(to);
    };
    await vscode.commands.executeCommand("vscode.diff", await save("before", from, f?.from ?? file), await save("after", item.head, file), `${file} (${item.agent})`);
  }

  dispose(): void {
    this.view.dispose();
    for (const p of this.panels.values()) p.dispose();
  }
}
