import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dueLoops, launchdPlist, loadRegistry, saveRegistry, schtasksArgs, systemdUnits, type Registry } from "../src/core/scheduler";

function repoWith(loops: Record<string, string>): string {
  const repo = mkdtempSync(join(tmpdir(), "sched-"));
  mkdirSync(join(repo, ".lamplighter"));
  for (const [name, schedule] of Object.entries(loops)) {
    writeFileSync(join(repo, ".lamplighter", `${name}.loop.md`), `---\nname: ${name}\nschedule: "${schedule}"\n---\ngo\n`);
  }
  return repo;
}

describe("dueLoops", () => {
  it("does not fire a loop it sees for the first time", async () => {
    const reg: Registry = { version: 1, repos: [repoWith({ hourly: "0 * * * *" })], lastChecked: {} };
    expect(await dueLoops(reg, new Date(2026, 11, 7, 10, 0))).toEqual([]);
    expect(Object.keys(reg.lastChecked)).toHaveLength(1);
  });

  it("fires on time, then not again in the same minute", async () => {
    const repo = repoWith({ hourly: "0 * * * *" });
    const reg: Registry = { version: 1, repos: [repo], lastChecked: { [`${repo}::hourly`]: new Date(2026, 11, 7, 9, 59).toISOString() } };
    const due = await dueLoops(reg, new Date(2026, 11, 7, 10, 0, 5));
    expect(due.map((d) => [d.name, d.catchUp])).toEqual([["hourly", false]]);
    expect(await dueLoops(reg, new Date(2026, 11, 7, 10, 0, 50))).toEqual([]);
  });

  it("collapses missed fires into one catch-up for the latest", async () => {
    const repo = repoWith({ hourly: "0 * * * *" });
    const reg: Registry = { version: 1, repos: [repo], lastChecked: { [`${repo}::hourly`]: new Date(2026, 11, 7, 1, 30).toISOString() } };
    const due = await dueLoops(reg, new Date(2026, 11, 7, 8, 20));
    expect(due).toHaveLength(1);
    expect(due[0]!.scheduledFor.getHours()).toBe(8);
    expect(due[0]!.catchUp).toBe(true);
  });

  it("ignores manual and paused loops", async () => {
    const repo = repoWith({});
    writeFileSync(join(repo, ".lamplighter", "m.loop.md"), "---\nname: m\nschedule: manual\n---\ngo\n");
    writeFileSync(join(repo, ".lamplighter", "p.loop.md"), "---\nname: p\nschedule: \"* * * * *\"\nenabled: false\n---\ngo\n");
    const reg: Registry = { version: 1, repos: [repo], lastChecked: { [`${repo}::m`]: "2026-01-01T00:00:00Z", [`${repo}::p`]: "2026-01-01T00:00:00Z" } };
    expect(await dueLoops(reg, new Date(2026, 0, 2))).toEqual([]);
  });
});

describe("registry", () => {
  it("round-trips and tolerates a missing file", async () => {
    const f = join(mkdtempSync(join(tmpdir(), "reg-")), "registry.json");
    expect((await loadRegistry(f)).repos).toEqual([]);
    await saveRegistry(f, { version: 1, repos: ["/x"], lastChecked: { a: "b" } });
    expect(await loadRegistry(f)).toEqual({ version: 1, repos: ["/x"], lastChecked: { a: "b" } });
  });
});

describe("OS jobs", () => {
  it("writes a launchd agent that ticks every minute", () => {
    const p = launchdPlist("/usr/local/bin/node", "/Users/a b/cli.js", "/Users/a b/.lamplighter");
    expect(p).toMatch(/<key>StartInterval<\/key><integer>60<\/integer>/);
    expect(p).toMatch(/<string>\/Users\/a b\/cli.js<\/string>/);
  });
  it("writes systemd units with quoting and catch-up", () => {
    const u = systemdUnits("/usr/bin/node", "/home/a b/cli.js");
    expect(u.service).toMatch(/ExecStart=\/usr\/bin\/node "\/home\/a b\/cli.js" tick/);
    expect(u.timer).toMatch(/Persistent=true/);
  });
  it("builds schtasks arguments", () => {
    expect(schtasksArgs("C:\\node.exe", "C:\\lamp\\cli.js")).toContain("MINUTE");
  });
});
