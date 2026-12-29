import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expectedUse, forecast, fromClaudeEvent, fromClaudeUsage, fromCodexLog, limitUse, LimitStore, parseResetTime, readCodexLimits, roomFor, watchesLimits, windowLabel, type LimitReading } from "../src/core/limits";
import { parseLoopFile } from "../src/core/loopFile";
import { gateByLimits, type WaitingLoop } from "../src/core/scheduler";
import type { RunRecord } from "../src/core/types";

const HOUR = 3_600_000;
const NOW = new Date(2026, 11, 29, 18, 0).getTime();
const loop = (yaml = "") => parseLoopFile(`---\nname: l\nschedule: "0 2 * * *"\n${yaml}\n---\nDo it.\n`).loop!;
const reading = (o: Partial<LimitReading> = {}): LimitReading => ({ agent: "claude-code", window: "5h", minutes: 300, at: NOW, usedPct: 50, resetsAt: NOW + 2 * HOUR, ...o });
const past = (use: Record<string, number>, o: Partial<RunRecord> = {}): RunRecord => ({ id: "a", loop: "l", agent: "claude-code", startedAt: new Date(NOW - 24 * HOUR).toISOString(), status: "succeeded", limitUse: use, ...o });

// Printed by Claude Code 2.1.352 for `claude -p "/usage"`.
const USAGE = `You are currently using your subscription to power your Claude Code usage

Current session: 28% used · 3h 57m of 5h · resets Dec 29 at 7:20pm (Asia/Calcutta)
Current week (all models): 16% used · day 3 of 7 · resets Jan 3, 2027 at 5:30pm (Asia/Calcutta)
Current week (Fable): 22% used · resets Jan 3, 2027 at 5:30pm (Asia/Calcutta)

What's contributing to your usage?
  82%  Start fresh when you switch tasks · run /clear
`;

describe("reading limits", () => {
  it("reads /usage, model limits included, and nothing else in it", () => {
    const r = fromClaudeUsage(USAGE, NOW);
    expect(r.map((x) => [x.window, x.usedPct])).toEqual([["5h", 28], ["7d", 16], ["7d-fable", 22]]);
    expect(r[0]!.resetsAt).toBe(new Date(2026, 11, 29, 19, 20).getTime());
    expect(r[1]!.resetsAt).toBe(new Date(2027, 0, 3, 17, 30).getTime());
    expect(fromClaudeUsage("You are using an API key.\nTotal cost: $0.00", NOW)).toEqual([]);
  });
  it("reads short reset times, the year's end and midnight", () => {
    expect(parseResetTime("7pm (UTC)", NOW)).toBe(new Date(2026, 11, 29, 19, 0).getTime());
    expect(parseResetTime("1:05am", NOW)).toBe(new Date(2026, 11, 30, 1, 5).getTime());
    expect(parseResetTime("Jan 2 at 12am", NOW)).toBe(new Date(2027, 0, 2, 0, 0).getTime());
    expect(parseResetTime("soon", NOW)).toBeUndefined();
  });
  it("reads the event Claude Code prints at the start of a run", () => {
    const e = { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.27, resetsAt: 1798552200 }, seven_day: { utilization: 0.15, resetsAt: 1798977600 }, odd: {} } } };
    expect(fromClaudeEvent(e, NOW)).toEqual([
      { agent: "claude-code", window: "5h", minutes: 300, at: NOW, usedPct: 27, resetsAt: 1798552200000 },
      { agent: "claude-code", window: "7d", minutes: 10080, at: NOW, usedPct: 15, resetsAt: 1798977600000 },
    ]);
    expect(fromClaudeEvent({}, NOW)).toEqual([]);
  });
  it("takes the last limits from the newest Codex session that has some", async () => {
    const line = (used: number) => JSON.stringify({ timestamp: "2026-12-29T10:00:00Z", type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: 1798552200 }, secondary: null } } });
    expect(fromCodexLog(`${line(8)}\n${line(9)}\n{"cut`).map((r) => [r.window, r.usedPct])).toEqual([["5h", 9]]);
    const home = mkdtempSync(join(tmpdir(), "cx-"));
    const dir = join(home, "sessions", "2026", "12", "29");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "rollout-a.jsonl"), line(30));
    writeFileSync(join(dir, "rollout-b.jsonl"), "{}\n");
    utimesSync(join(dir, "rollout-a.jsonl"), 1000, 1000);
    expect((await readCodexLimits(home))[0]!.usedPct).toBe(30);
    expect(await readCodexLimits(join(home, "none"))).toEqual([]);
  });
  it("asks an agent only when its last reading is old, and never one that has no limits to report", async () => {
    const store = new LimitStore(join(mkdtempSync(join(tmpdir(), "ls-")), "limits.jsonl"));
    const asked: string[] = [];
    const read = async (a: string) => (asked.push(a), a === "claude-code" ? [reading()] : []);
    await store.fresh(["claude-code", "copilot"], 60_000, read, NOW);
    await store.fresh(["claude-code"], 60_000, read, NOW + 30_000);
    expect(asked).toEqual(["claude-code"]);
    await store.add([reading({ at: NOW - 1 })]);
    expect(await store.all()).toHaveLength(1);
  });
});

describe("forecast", () => {
  const one = (...r: LimitReading[]) => forecast(r, NOW)[0]!;
  it("carries the pace to the reset", () => {
    // 50% in the first 3 of 5 hours: 83% at the end.
    expect(one(reading()).projectedPct).toBeCloseTo(83.3, 1);
    expect(one(reading()).runsOutAt).toBeUndefined();
    // 80% in 3 hours: full 45 minutes from now.
    expect((one(reading({ usedPct: 80 })).runsOutAt! - NOW) / 60_000).toBeCloseTo(45, 0);
  });
  it("counts a recent burst in a short window", () => {
    const f = one(reading({ at: NOW - HOUR / 2, usedPct: 20 }), reading());
    expect(f.projectedPct).toBeGreaterThan(100);
  });
  it("does not call the first minutes of a window a sprint", () => {
    expect(one(reading({ usedPct: 2, resetsAt: NOW + 5 * HOUR - 60_000 })).projectedPct).toBeLessThan(25);
  });
  it("starts from zero after a reset, and forgets what is long past", () => {
    expect(one(reading({ at: NOW - 3 * HOUR, resetsAt: NOW - HOUR, usedPct: 97 }))).toMatchObject({ usedPct: 0, projectedPct: 0 });
    expect(forecast([reading({ at: NOW - 900 * HOUR, resetsAt: NOW - 890 * HOUR })], NOW)).toEqual([]);
  });
  it("names limits in words", () => {
    expect(["5h", "7d", "7d-fable"].map(windowLabel)).toEqual(["5-hour limit", "weekly limit", "weekly limit for fable"]);
  });
});

describe("does a run fit", () => {
  const at = (usedPct: number, o: Partial<LimitReading> = {}) => forecast([reading({ usedPct, ...o })], NOW);
  it("learns what the loop needs from its own runs", () => {
    expect(limitUse([reading({ usedPct: 27 })], [reading({ usedPct: 31.5 })])).toEqual({ "5h": 4.5 });
    expect(limitUse([reading()], [reading({ resetsAt: NOW + 7 * HOUR, usedPct: 60 })])).toBeUndefined();
    expect(expectedUse(loop(), "claude-code", "5h", [])).toBe(5);
    expect(expectedUse(loop(), "claude-code", "5h", [past({ "5h": 12 }), past({ "5h": 3 })])).toBe(12);
    expect(expectedUse(loop(), "claude-code", "5h", [past({ "5h": 100 })])).toBe(50);
  });
  it("waits when too little is left, and says until when", () => {
    expect(roomFor(loop(), at(94), []).agent).toBe("claude-code");
    const v = roomFor(loop(), at(94), [past({ "5h": 12 })]);
    expect(v).toEqual({ skip: ["claude-code"], until: NOW + 2 * HOUR, reason: "Claude Code's 5-hour limit is 94% used" });
  });
  it("keeps room for the person, going by where the limit is heading", () => {
    expect(roomFor(loop(), at(50), []).agent).toBe("claude-code");
    const v = roomFor(loop("budget: { keepFree: 30 }"), at(50), []);
    expect(v.agent).toBeUndefined();
    expect(v.reason).toBe("Claude Code's 5-hour limit is 50% used, and this loop keeps 30% free");
    // A fresh window always has room, or the loop would never run.
    expect(roomFor(loop("budget: { keepFree: 90 }"), at(0), [past({ "5h": 60 })]).agent).toBe("claude-code");
  });
  it("gives the run to a fallback agent that has room, known or not", () => {
    expect(roomFor(loop("fallback: [codex]"), at(99), [])).toMatchObject({ agent: "codex", skip: ["claude-code"] });
    const both = forecast([reading({ usedPct: 99 }), reading({ agent: "codex", usedPct: 100, resetsAt: NOW + HOUR })], NOW);
    expect(roomFor(loop("fallback: [codex]"), both, [])).toEqual({ skip: ["claude-code", "codex"], until: NOW + HOUR, reason: "Codex CLI's 5-hour limit is 100% used" });
  });
  it("never waits for what it does not know, or for another model's limit", () => {
    expect(roomFor(loop(), [], []).agent).toBe("claude-code");
    const opus = at(100, { window: "7d-opus" });
    expect(roomFor(loop(), opus, []).agent).toBe("claude-code");
    expect(roomFor(loop("model: claude-opus-5-6"), opus, []).agent).toBeUndefined();
  });
  it("leaves loops alone that pay by key or turned it off", () => {
    expect(watchesLimits(loop(), {})).toBe(true);
    expect(watchesLimits(loop(), { ANTHROPIC_API_KEY: "x" })).toBe(false);
    expect(watchesLimits(loop("billing: subscription"), { ANTHROPIC_API_KEY: "x" })).toBe(true);
    expect(watchesLimits(loop("billing: api-key"), {})).toBe(false);
    expect(watchesLimits(loop("budget: { waitForLimit: false }"), {})).toBe(false);
  });
  it("refuses to keep so much free that nothing could run", () => {
    expect(parseLoopFile("---\nname: l\nbudget: { keepFree: 95 }\n---\nx\n").errors[0]).toMatch(/90 or less/);
  });
});

describe("holding scheduled runs", () => {
  const repo = mkdtempSync(join(tmpdir(), "gate-"));
  const now = new Date(NOW);
  const put = (name: string, yaml = "") => {
    const f = join(repo, `${name}.loop.md`);
    writeFileSync(f, `---\nname: ${name}\nschedule: "0 2 * * *"\n${yaml}\n---\nDo it.\n`);
    return { repo, loopFile: f, name, scheduledFor: new Date(NOW - 60_000), catchUp: false };
  };
  const gate = (usedPct: number, runs: RunRecord[] = []) => ({ runs, env: {}, readings: async () => [reading({ usedPct })] });
  const held = (name: string, o: Partial<WaitingLoop> = {}) => ({ [`${repo}::${name}`]: { ...put(name), scheduledFor: new Date(NOW - 6 * HOUR).toISOString(), reason: "r", checkAt: new Date(NOW - 1).toISOString(), ...o } as WaitingLoop });

  it("holds a run that does not fit, then starts it once there is room", async () => {
    const a = await gateByLimits([put("a")], {}, now, gate(98));
    expect(a.start).toEqual([]);
    expect(a.waiting[`${repo}::a`]).toMatchObject({ reason: "Claude Code's 5-hour limit is 98% used", until: new Date(NOW + 2 * HOUR).toISOString(), checkAt: new Date(NOW + HOUR / 4).toISOString() });
    // Not looked at again before its time, so no agent is asked every minute.
    const quiet = await gateByLimits([], a.waiting, new Date(NOW + 60_000), { runs: [], env: {}, readings: async () => { throw new Error("asked"); } });
    expect(quiet.waiting).toEqual(a.waiting);
    const b = await gateByLimits([], a.waiting, new Date(NOW + HOUR / 4), gate(10));
    expect(b.start.map((s) => s.name)).toEqual(["a"]);
    expect(b.waiting).toEqual({});
  });
  it("counts what it just started before letting the next one go", async () => {
    const r = await gateByLimits([put("a"), put("b")], {}, now, gate(92));
    expect(r.start.map((s) => s.name)).toEqual(["a"]);
    expect(Object.keys(r.waiting)).toEqual([`${repo}::b`]);
  });
  it("passes the run to the fallback agent", async () => {
    const r = await gateByLimits([put("a", "fallback: [codex]")], {}, now, gate(100));
    expect(r.start[0]).toMatchObject({ skip: ["claude-code"], reason: "Claude Code's 5-hour limit is 100% used" });
  });
  it("lets go of a held run that is no longer wanted", async () => {
    const ran = past({}, { loop: "a", startedAt: new Date(NOW - HOUR).toISOString() });
    for (const [w, g] of [
      [held("a"), gate(10, [ran])],
      [held("a", { scheduledFor: new Date(NOW - 8 * 24 * HOUR).toISOString() }), gate(10)],
      [held("gone", { loopFile: join(repo, "no.loop.md") }), gate(10)],
    ] as const) expect(await gateByLimits([], w, now, g)).toEqual({ start: [], waiting: {} });
    const w = held("p");
    put("p", "enabled: false");
    expect(await gateByLimits([], w, now, gate(10))).toEqual({ start: [], waiting: {} });
  });
  it("starts one run, not two, when the next time comes while it waits", async () => {
    const w = held("a");
    expect((await gateByLimits([put("a")], w, now, gate(10))).start).toHaveLength(1);
  });
});
