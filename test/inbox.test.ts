import { describe, expect, it } from "vitest";
import type { RunRecord } from "../src/core/types";
import { groupRuns, needsReview, newlyFinished, runNotice } from "../src/views/inbox";

const now = new Date(2026, 11, 16, 12, 0);
const at = (d: number, h: number) => new Date(2026, 11, d, h, 0).toISOString();
const run = (id: string, over: Partial<RunRecord>): RunRecord => ({ id, loop: "l", agent: "codex", startedAt: at(16, 9), status: "succeeded", ...over });
const none = new Set<string>();

describe("runs inbox", () => {
  it("needs review: held, changes, unopened failures, until decided or archived", () => {
    expect(needsReview(run("a", { status: "held" }), none, none)).toBe(true);
    expect(needsReview(run("a", { filesChanged: 2 }), none, none)).toBe(true);
    expect(needsReview(run("a", { filesChanged: 0 }), none, none)).toBe(false);
    expect(needsReview(run("a", { status: "failed" }), none, none)).toBe(true);
    expect(needsReview(run("a", { status: "failed" }), none, new Set(["a"]))).toBe(false);
    expect(needsReview(run("a", { status: "held", resolution: "discarded" }), none, none)).toBe(false);
    expect(needsReview(run("a", { status: "held" }), new Set(["a"]), none)).toBe(false);
    expect(needsReview(run("a", { status: "skipped" }), none, none)).toBe(false);
  });

  it("a stopped run needs review while its unfinished work is kept, opened or not", () => {
    const stopped = { status: "failed", stopped: "user", reason: "stopped by you" } as const;
    expect(needsReview(run("a", { ...stopped, worktree: "/w" }), none, new Set(["a"]))).toBe(true);
    expect(needsReview(run("a", stopped), none, none)).toBe(false);
    expect(needsReview(run("a", { ...stopped, worktree: "/w", resolution: "discarded" }), none, none)).toBe(false);
    expect(runNotice(run("a", { ...stopped }))).toBe("l was stopped: stopped by you");
  });

  it("puts needs-review first, then the rest by day, without repeats", () => {
    const runs = [
      run("old", { startedAt: at(10, 9) }),
      run("y", { startedAt: at(15, 22) }),
      run("t", { startedAt: at(16, 8) }),
      run("h", { startedAt: at(14, 3), status: "held" }),
    ];
    const g = groupRuns(runs, none, none, false, now);
    expect(g.map((x) => [x.label, x.runs.map((r) => r.id)])).toEqual([
      ["Needs review", ["h"]],
      ["Today", ["t"]],
      ["Yesterday", ["y"]],
      ["Thu, Dec 10", ["old"]],
    ]);
  });

  it("leaves archived runs out unless asked, and caps the day groups", () => {
    const runs = [run("a", {}), run("b", { startedAt: at(16, 8) })];
    expect(groupRuns(runs, new Set(["a"]), none, false, now).flatMap((x) => x.runs.map((r) => r.id))).toEqual(["b"]);
    expect(groupRuns(runs, new Set(["a"]), none, true, now).flatMap((x) => x.runs.map((r) => r.id))).toEqual(["a", "b"]);
    expect(groupRuns(runs, none, none, false, now, 1).flatMap((x) => x.runs.map((r) => r.id))).toEqual(["a"]);
  });
});

describe("run notifications", () => {
  it("announces each finished run once, oldest first, never Run now's own", () => {
    const runs = [
      run("b", { finishedAt: at(16, 11) }),
      run("a", { finishedAt: at(16, 10) }),
      run("old", { finishedAt: at(15, 10) }),
      run("live", { status: "running" }),
      run("mine", { loop: "own", finishedAt: at(16, 11) }),
    ];
    expect(newlyFinished(runs, at(16, 0), new Set(["b"]), new Set(["own"])).map((r) => r.id)).toEqual(["a"]);
    expect(newlyFinished(runs, at(16, 0), new Set(), new Set()).map((r) => r.id)).toEqual(["a", "b", "mine"]);
  });

  it("says what happened in one line", () => {
    expect(runNotice(run("a", { status: "held", reason: "a guard blocked the changes" }))).toBe("l is held for review: a guard blocked the changes");
    expect(runNotice(run("a", { filesChanged: 3 }))).toBe("l finished with 3 changed files to review.");
    expect(runNotice(run("a", { status: "failed", reason: "usage limit reached" }))).toBe("l failed: usage limit reached");
  });
});
