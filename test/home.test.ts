import { describe, expect, it } from "vitest";
import type { RunRecord } from "../src/core/types";
import type { WorkItem } from "../src/core/agentWork";
import { workPageHtml } from "../src/views/workPage";
import { homeBody, runsPerDay, type HomeData } from "../src/views/homePage";

const now = new Date(2026, 11, 23, 12, 0);
const run = (o: Partial<RunRecord> & { hoursAgo?: number }): RunRecord => {
  const at = new Date(now.getTime() - (o.hoursAgo ?? 1) * 3_600_000).toISOString();
  return { id: Math.random().toString(16).slice(2, 10), loop: "nightly", agent: "claude-code", status: "succeeded", startedAt: at, finishedAt: at, ...o };
};
const data = (o: Partial<HomeData> = {}): HomeData => ({ schedulerOn: true, loops: [{ name: "nightly", file: "/r/n.loop.md", agent: "claude-code", enabled: true, schedule: "Daily at 13:00", next: new Date(2026, 11, 23, 13, 0), maxUsdPerWeek: 5 }], review: [], work: [], runs: [], limits: [], copies: 0, removable: 0, now, ...o });

describe("runs per day", () => {
  it("counts by calendar day and outcome, leaving out skipped and running ones", () => {
    const d = runsPerDay([run({}), run({ status: "failed" }), run({ status: "failed", stopped: "user" }), run({ status: "held", hoursAgo: 13 }), run({ status: "skipped" }), run({ status: "running" }), run({ hoursAgo: 24 * 40 })], now);
    expect(d).toHaveLength(14);
    expect(d.at(-1)).toMatchObject({ finished: 1, failed: 1, held: 1 });
    expect(d.at(-2)).toMatchObject({ finished: 0, failed: 0, held: 1 });
  });
});

describe("Home page", () => {
  it("offers a first loop when there is nothing yet", () => {
    const h = homeBody(data({ loops: [] }));
    expect(h).toContain("Create your first loop");
    expect(h).not.toContain('class="chart"');
  });

  it("shows what needs review, the next run and the week's spend against the loop's limit", () => {
    const r = run({ filesChanged: 2, summary: "Fixed **two** tests", costUsd: 1.25 });
    const h = homeBody(data({ runs: [r], review: [r], copies: 3, removable: 2 }));
    expect(h).toContain("run needs review");
    expect(h).toContain("Fixed two tests");
    expect(h).toContain("next: nightly");
    expect(h).toContain("$1.25 of $5.00 this week");
    expect(h).toContain("width:25%");
    expect(h).toContain("Clean up 2");
  });

  it("puts loops that can't run first, and claims no next run while the scheduler is off", () => {
    const l = data().loops[0]!;
    const h = homeBody(data({ schedulerOn: false, loops: [l, { ...l, name: "broken", problem: "No agent" }] }));
    expect(h.indexOf("broken")).toBeLessThan(h.indexOf(">nightly<"));
    expect(h).toContain("Scheduler off");
    expect(h).not.toContain("next 13:00");
  });

  it("escapes everything that comes from files and agents", () => {
    const x = '"><img src=x onerror=1>';
    const r = run({ loop: x, summary: x, reason: x });
    const h = homeBody(data({ loops: [{ ...data().loops[0]!, name: x, file: x, repo: x, problem: x }], runs: [r, { ...r, id: x, status: "failed" }], review: [r] }));
    expect(h).not.toContain("<img");
  });

  it("shows how full the plan's limits are, and which loops wait for one", () => {
    const limits = [
      { agent: "claude-code" as const, window: "5h", usedPct: 80, projectedPct: 130, runsOutAt: new Date(2026, 11, 23, 12, 45).getTime(), resetsAt: new Date(2026, 11, 23, 14, 0).getTime(), readAt: now.getTime() },
      { agent: "claude-code" as const, window: "7d", usedPct: 16, projectedPct: 55, resetsAt: new Date(2026, 11, 26, 9, 0).getTime(), readAt: now.getTime() },
      { agent: "claude-code" as const, window: "7d-opus", usedPct: 0, projectedPct: 0, readAt: now.getTime() },
    ];
    const l = { ...data().loops[0]!, waiting: { reason: "Claude Code's 5-hour limit is 97% used", until: new Date(2026, 11, 23, 14, 0).toISOString() } };
    const h = homeBody(data({ limits, loops: [l] }));
    expect(h).toContain("at this pace full 12:45, resets 14:00");
    expect(h).toContain("resets Sat 09:00 · about 55% by then");
    expect(h).not.toContain("for opus");
    expect(h).toContain(">Waiting</span>");
    expect(h).toContain("5-hour limit is 97% used. Starts 14:00, or sooner if there is room.");
    expect(homeBody(data({ loops: [l], schedulerOn: false }))).not.toContain("Waiting");
  });
});

describe("other agents' work", () => {
  const x = '"><img src=x onerror=1>';
  const item: WorkItem = { id: "w1", branchId: "w1", agent: "Codex", repo: "shop", root: "/r", branch: "codex/ci", base: "main", head: "a".repeat(40), local: true, title: "Speed up CI", updatedAt: now.toISOString(), files: [{ path: ".github/workflows/ci.yml", kind: "M", additions: 4, deletions: 1 }], risk: { score: 60, level: "high", reasons: [{ id: "ci", points: 25, message: "Changes CI or release workflows: ci.yml" }] }, leaks: false };
  const page = (o: Partial<WorkItem> = {}, github = true) => workPageHtml("csp", "n", { ...item, ...o }, { github });

  it("shows on Home with the reason to look, also before there is a loop", () => {
    for (const h of [homeBody(data({ work: [item] })), homeBody(data({ loops: [], work: [item] }))]) {
      expect(h).toContain("Speed up CI");
      expect(h).toContain("Changes CI or release workflows");
      expect(h).toContain('data-act="openWork" data-arg="w1"');
    }
    expect(homeBody(data({ work: Array(7).fill(item) }))).toContain("And 2 more under Agent work");
  });

  it("offers what fits: a branch, a pull request, a leak, a decision", () => {
    const has = (h: string) => [...h.matchAll(/data-do="(\w+)"/g)].map((m) => m[1]);
    const pr = { number: 7, url: "https://github.com/a/b/pull/7", repo: "a/b", draft: false, author: "x", checks: "pass" as const, fork: false };
    expect(has(page())).toEqual(["refresh", "pr", "reviewed", "discard", "back"]);
    expect(has(page({}, false))).toEqual(["refresh", "reviewed", "discard", "back"]);
    expect(has(page({ local: false }))).toEqual(["refresh", "pr", "reviewed", "back"]);
    expect(has(page({ pr, worktree: "/w" }))).toEqual(["refresh", "approve", "view", "reviewed", "open", "discard", "back"]);
    expect(has(page({ leaks: true }))).not.toContain("pr");
    expect(has(page({ leaks: true, pr }))).not.toContain("approve");
    expect(has(page({ decision: { itemId: "w1", verdict: "reviewed", at: "", outcome: "Marked reviewed", title: "", repo: "", root: "", branch: "", head: "" } }))).toEqual(["refresh", "undo"]);
  });

  it("escapes everything that comes from branches and GitHub", () => {
    const evil = { title: x, summary: x, branch: x, base: x, repo: x, root: x, worktree: x, agent: x, files: [{ path: x, kind: "M" as const, additions: 1, deletions: 0 }], risk: { score: 1, level: "low" as const, reasons: [{ id: x, points: 1, message: x }] } };
    expect(page({ ...evil, pr: { number: 1, url: x, repo: x, draft: true, author: x, checks: "fail", fork: false } })).not.toContain("<img");
    expect(homeBody(data({ work: [{ ...item, ...evil, id: x }] }))).not.toContain("<img");
  });
});
