import { describe, expect, it } from "vitest";
import { summarizeGuards } from "../src/core/guards";
import type { GuardFinding } from "../src/core/types";
import { checksHtml } from "../src/views/checks";

const on = { guards: { secretScan: true, packageCheck: true, conflictCheck: true, conflictCheckAgainst: [] } } as never;
const all = new Set(["limits", "secret", "package", "conflict"] as const);

describe("safety checks", () => {
  it("reports passes, warnings and blocks per check", () => {
    const findings: GuardFinding[] = [
      { guard: "package", severity: "warn", message: "x" },
      { guard: "conflict", severity: "block", message: "y" },
    ];
    expect(summarizeGuards(on, all, false, findings, []).map((r) => r.state)).toEqual(["pass", "pass", "warn", "block"]);
  });

  it("judges limits on pre-run findings only", () => {
    const notes: GuardFinding[] = [{ guard: "budget", severity: "warn", message: "instructions file missing" }];
    expect(summarizeGuards(on, all, false, notes, [])[0]).toEqual({ check: "limits", state: "pass" });
    expect(summarizeGuards(on, all, false, [], [{ guard: "peak-hours", severity: "block", message: "peak" }])[0]!.state).toBe("block");
  });

  it("says off, nothing to check and not reached", () => {
    const off = { guards: { secretScan: false, packageCheck: true, conflictCheck: true, conflictCheckAgainst: [] } } as never;
    expect(summarizeGuards(off, new Set(["limits"]), true, [], []).map((r) => r.state)).toEqual(["pass", "off", "nothing", "nothing"]);
    expect(summarizeGuards(on, new Set(["limits"]), false, [], []).map((r) => r.state)).toEqual(["pass", "not-reached", "not-reached", "not-reached"]);
  });

  it("shows the strip only when a check got somewhere", () => {
    const base = { id: "a", loop: "l", agent: "codex", startedAt: "2026-12-17T00:00:00Z", status: "failed" } as const;
    expect(checksHtml({ ...base })).toBe("");
    expect(checksHtml({ ...base, guardResults: [{ check: "limits", state: "not-reached" }] })).toBe("");
    const html = checksHtml({ ...base, guardResults: [{ check: "secret", state: "pass" }, { check: "conflict", state: "block" }] });
    expect(html).toMatch(/Secret scan <span class="pill on">Passed/);
    expect(html).toMatch(/Conflict check <span class="pill failed">Blocked/);
  });
});
