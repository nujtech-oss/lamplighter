import { describe, expect, it } from "vitest";
import type { LiveStep } from "../src/core/liveLog";
import type { RunRecord } from "../src/core/types";
import { liveHtml, liveUpdate, MAX_STEPS } from "../src/views/live";

const rec = (status: RunRecord["status"]): RunRecord => ({ id: "a", loop: "l", agent: "claude-code", startedAt: "2026-12-23T00:00:00Z", status });
const steps = (n: number): LiveStep[] => Array.from({ length: n }, (_, i) => ({ kind: "do", text: `step-${i}.` }));

describe("live steps on the run page", () => {
  it("a running run shows them open, even before the first one", () => {
    expect(liveHtml(rec("running"), [])).toMatch(/role="log"[^]*<\/ol>/);
    expect(liveHtml(rec("running"), [])).toContain("Waiting for the agent");
    expect(liveHtml(rec("running"), steps(1))).toContain("1 step so far");
  });
  it("a finished run folds them away, and older runs without steps show nothing", () => {
    expect(liveHtml(rec("succeeded"), steps(2))).toMatch(/^<details/);
    expect(liveHtml(rec("succeeded"), [])).toBe("");
  });
  it("escapes what the agent wrote", () => {
    expect(liveUpdate([{ kind: "say", text: "<img src=x onerror=alert(1)>" }]).html).not.toContain("<img");
    expect(liveUpdate([{ kind: "x\" onload=\"y" as LiveStep["kind"], text: "t" }]).html).toContain('class="raw"');
  });
  it("keeps to the newest steps", () => {
    const u = liveUpdate(steps(MAX_STEPS + 5));
    expect(u.html).not.toContain("step-4.");
    expect(u.html).toContain("step-5.");
    expect(u.count).toBe(`${MAX_STEPS + 5} steps so far`);
  });
});
