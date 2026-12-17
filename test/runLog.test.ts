import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunLog, newRunId, scrubText } from "../src/core/runLog";

describe("run log", () => {
  it("keeps the latest state per run, newest first, and never stores secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runs-"));
    const log = new RunLog(dir);
    const a = newRunId();
    const b = newRunId();
    const t0 = new Date(Date.now() - 60_000).toISOString();
    const t1 = new Date().toISOString();
    await log.append({ id: a, loop: "x", agent: "codex", startedAt: t0, status: "running" });
    await log.append({ id: a, loop: "x", agent: "codex", startedAt: t0, status: "failed", reason: "leaked ghp_abcdefghijklmnopqrstuvwxyz0123456789AB" });
    await log.append({ id: b, loop: "y", agent: "claude-code", startedAt: t1, status: "succeeded" });
    const recent = await log.recent();
    expect(recent.map((r) => r.id)).toEqual([b, a]);
    expect(recent[1]!.status).toBe("failed");
    const raw = readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("");
    expect(raw).not.toMatch(/ghp_abcdefghijklmnop/);
  });

  it("scrubs known secret shapes", () => {
    expect(scrubText("key sk-ant-api03-abcdefghijklmnopqrstuv here")).toMatch(/^key sk-a\*+ here$/);
  });
});
