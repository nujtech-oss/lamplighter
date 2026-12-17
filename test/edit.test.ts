import { describe, expect, it } from "vitest";
import { parseLoopFile, updateLoopText } from "../src/core/loopFile";
import { cronFromPreset, presetFromCron } from "../src/core/schedulePresets";

const SRC = `---
version: 1
name: demo
schedule: "0 9 * * 1-5"   # weekdays
git:
  commit: true
  push: false
---

Do the thing.
`;

describe("updateLoopText", () => {
  it("keeps comments and prompt while changing fields", () => {
    const out = updateLoopText(SRC, [{ path: ["enabled"], value: false }, { path: ["git", "push"], value: true }]);
    expect(out).toContain("# weekdays");
    expect(out).toContain("Do the thing.");
    const r = parseLoopFile(out);
    expect(r.loop?.enabled).toBe(false);
    expect(r.loop?.git.push).toBe(true);
  });
  it("replaces the prompt and removes keys", () => {
    const out = updateLoopText(SRC, [{ path: ["git"], value: undefined }], "New task.");
    const r = parseLoopFile(out);
    expect(r.loop?.prompt).toBe("New task.");
    expect(out).not.toContain("push");
  });
  it("reads permissions with a safe default", () => {
    expect(parseLoopFile(SRC).loop?.permissions).toBe("edit");
    expect(parseLoopFile(SRC.replace("version: 1", "version: 1\npermissions: sudo")).errors[0]).toMatch(/permissions/);
  });
});

describe("schedule presets", () => {
  it.each([
    ["manual", { kind: "manual" }],
    ["15 * * * *", { kind: "hourly", minute: 15 }],
    ["0 9 * * *", { kind: "daily", time: "09:00" }],
    ["30 7 * * 1-5", { kind: "weekdays", time: "07:30" }],
    ["0 18 * * 5,1", { kind: "weekly", time: "18:00", days: [1, 5] }],
    ["*/5 * * * *", { kind: "custom", cron: "*/5 * * * *" }],
  ])("%s round-trips", (cron, preset) => {
    expect(presetFromCron(cron)).toEqual(preset);
    const back = cronFromPreset(presetFromCron(cron));
    expect(presetFromCron(back)).toEqual(preset);
  });
});
