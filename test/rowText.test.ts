import { describe, expect, it } from "vitest";
import type { RunRecord } from "../src/core/types";
import { ago, loopRowText, whenShort } from "../src/views/rowText";

// Wednesday 2026-12-16, 08:00 local time.
const now = new Date(2026, 11, 16, 8, 0, 0);
const run = (over: Partial<RunRecord>): RunRecord => ({ id: "x", loop: "nightly", agent: "claude-code", startedAt: new Date(2026, 11, 16, 6, 0).toISOString(), finishedAt: new Date(2026, 11, 16, 6, 0).toISOString(), status: "succeeded", ...over });

describe("loop row text", () => {
  it("shows next run, last result and spend this week", () => {
    const runs = [run({ costUsd: 0.3 }), run({ id: "y", startedAt: new Date(2026, 11, 14, 6, 0).toISOString(), costUsd: 0.12 }), run({ id: "z", startedAt: new Date(2026, 11, 1).toISOString(), costUsd: 9 })];
    expect(loopRowText({ enabled: true, cron: "0 9 * * *", name: "nightly" }, runs, now)).toBe("next 09:00 · ✓ 2h · $0.42/wk");
  });

  it("puts why it can't run first, and nothing else", () => {
    expect(loopRowText({ enabled: true, cron: "0 9 * * *", cantRun: "/Users/x/repos is not a git repository, so there is nothing for the agent to work on.", name: "a" }, [], now)).toBe(
      "can't run: /Users/x/repos is not a git repository, so ther…",
    );
  });

  it("says paused, manual or running instead of a next time", () => {
    expect(loopRowText({ enabled: false, cron: "0 9 * * *", name: "a" }, [], now)).toBe("paused");
    expect(loopRowText({ enabled: true, cron: "manual", name: "a" }, [], now)).toBe("manual");
    expect(loopRowText({ enabled: true, cron: "0 9 * * *", schedulerOff: true, name: "a" }, [], now)).toBe("scheduler off");
    expect(loopRowText({ enabled: true, cron: "0 9 * * *", name: "nightly" }, [run({ status: "running", finishedAt: undefined })], now)).toBe("running");
  });

  it("marks a held, failed or pushed last run, and labels the repo", () => {
    expect(loopRowText({ enabled: false, name: "nightly", repo: "api" }, [run({ status: "held" })], now)).toBe("api · paused · ⚑ 2h");
    expect(loopRowText({ enabled: false, name: "nightly" }, [run({ status: "failed" })], now)).toBe("paused · ✗ 2h");
    expect(loopRowText({ enabled: false, name: "nightly" }, [run({ resolution: "pushed" })], now)).toBe("paused · ↑ 2h");
  });

  it("formats times short", () => {
    expect(ago(new Date(2026, 11, 16, 7, 57).toISOString(), now)).toBe("3m");
    expect(ago(new Date(2026, 11, 12, 8, 0).toISOString(), now)).toBe("4d");
    expect(whenShort(new Date(2026, 11, 17, 9, 0), now)).toBe("Thu 09:00");
    expect(whenShort(new Date(2026, 11, 30, 9, 0), now)).toBe("Dec 30");
  });
});
