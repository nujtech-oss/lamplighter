import { describe, expect, it } from "vitest";
import { describeCron, nextRuns, validateCron } from "../src/core/cron";

const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);

describe("cron", () => {
  it("rejects bad expressions", () => {
    expect(validateCron("* * * *")).toMatch(/5 fields/);
    expect(validateCron("60 * * * *")).toMatch(/outside/);
    expect(validateCron("0 9 * * MON")).toMatch(/not a number/);
    expect(validateCron("5-1 * * * *")).toMatch(/backwards/);
    expect(validateCron("*/0 * * * *")).toMatch(/step/);
    expect(validateCron("0 9 * * 1-5")).toBeUndefined();
  });

  it("finds weekday mornings and skips the weekend", () => {
    // Fri 2026-12-04 10:00 -> Mon 07, Tue 08
    const r = nextRuns("0 9 * * 1-5", at(2026, 12, 4, 10), 2);
    expect(r.map((d) => d.getDate())).toEqual([7, 8]);
    expect(r[0]!.getHours()).toBe(9);
  });

  it("handles steps, lists and Sunday as 7", () => {
    expect(nextRuns("*/15 * * * *", at(2026, 1, 1, 0, 1), 3).map((d) => d.getMinutes())).toEqual([15, 30, 45]);
    expect(nextRuns("0 0 * * 7", at(2026, 12, 7), 1)[0]!.getDay()).toBe(0);
    expect(nextRuns("5,35 8 * * *", at(2026, 1, 1, 8, 10), 2).map((d) => d.getMinutes())).toEqual([35, 5]);
  });

  it("uses vixie OR semantics when both day fields are set", () => {
    // 1st of the month OR any Monday
    const r = nextRuns("0 0 1 * 1", at(2026, 12, 1, 1), 3).map((d) => d.getDate());
    expect(r).toEqual([7, 14, 21]);
  });

  it("returns nothing for impossible dates instead of spinning", () => {
    expect(nextRuns("0 0 30 2 *", at(2026, 1, 1), 1)).toEqual([]);
  });

  it("describes common shapes", () => {
    expect(describeCron("0 9 * * 1-5")).toBe("Weekdays at 09:00");
    expect(describeCron("30 7 * * *")).toBe("Daily at 07:30");
    expect(describeCron("*/10 * * * *")).toBe("Every 10 minutes");
    expect(describeCron("0 18 * * 5")).toBe("Weekly on Fri at 18:00");
    expect(describeCron("manual")).toBe("Manual");
  });
});
