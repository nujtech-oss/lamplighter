import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TESTED_VERSIONS } from "../src/core/agents";
import { compareVersions, doctor, versionParts, type DoctorOptions } from "../src/core/doctor";

const now = new Date("2026-12-23T12:00:00Z");
function setup(o: { scheduler?: object; lastChecked?: string; repos?: string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "doc-"));
  const repo = join(root, "shop");
  mkdirSync(join(repo, ".lamplighter"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: repo });
  writeFileSync(join(repo, ".lamplighter", "instructions.md"), "x");
  writeFileSync(join(repo, ".lamplighter", "ok.loop.md"), `---\nname: ok\ndescription: d\nschedule: "0 2 * * *"\n---\nDo it.\n`);
  writeFileSync(join(repo, ".lamplighter", "bad.loop.md"), `---\nname: bad\nbaseBranch: nope\n---\nDo it.\n`);
  writeFileSync(join(root, "registry.json"), JSON.stringify({ version: 1, repos: [repo, ...(o.repos ?? [])], lastChecked: { [`${repo}::ok`]: o.lastChecked } }));
  if (o.scheduler) writeFileSync(join(root, "scheduler.json"), JSON.stringify(o.scheduler));
  const check = async (over: Partial<DoctorOptions> = {}) => {
    const items = await doctor({ stateDir: root, now, env: {}, resolve: async (c) => (["claude", "gh"].includes(c) ? `/bin/${c}` : undefined), run: async (f) => ({ code: 0, out: f.endsWith("claude") ? `${TESTED_VERSIONS["claude-code"]} (Claude Code)` : "" }), ...over });
    return (label: string | RegExp) => items.find((i) => (typeof label === "string" ? i.label === label : label.test(i.label)));
  };
  return { root, check };
}

describe("lamp doctor", () => {
  it("reports agents, tools and each loop", async () => {
    const at = await setup().check();
    expect(at("Claude Code")).toMatchObject({ level: "ok", detail: expect.stringMatching(/tested with/) });
    expect(at("Codex CLI")).toMatchObject({ level: "info", detail: "not installed" });
    expect(at("GitHub CLI")).toMatchObject({ level: "ok" });
    expect(at("shop/ok")).toMatchObject({ level: "ok" });
    expect(at("shop/bad")).toMatchObject({ level: "error", detail: expect.stringMatching(/Base branch "nope"/) });
    expect(at("Scheduler")).toMatchObject({ level: "warn", detail: expect.stringMatching(/1 scheduled loop will not run by itself/) });
  });

  it("notices a scheduler that is on but not running, or can't start", async () => {
    const on = { installedAt: "2026-12-01T00:00:00Z", node: process.execPath, cli: process.execPath };
    expect((await setup({ scheduler: on, lastChecked: "2026-12-23T11:59:30Z" }).check())("Scheduler")).toMatchObject({ level: "ok" });
    expect((await setup({ scheduler: on, lastChecked: "2026-12-23T09:00:00Z" }).check())("Scheduler")).toMatchObject({ level: "warn", detail: expect.stringMatching(/not run for 3 hours/) });
    expect((await setup({ scheduler: { ...on, node: "/gone/node" } }).check())("Scheduler")).toMatchObject({ level: "error", detail: expect.stringMatching(/\/gone\/node is gone/) });
  });

  it("names an API key without showing it, and finds missing repos, agents and sign-in", async () => {
    const s = setup({ repos: ["/gone/repo"] });
    const at = await s.check({ env: { ANTHROPIC_API_KEY: "sk-very-secret" }, run: async () => ({ code: 1, out: "" }) });
    expect(at("ANTHROPIC_API_KEY")).toMatchObject({ level: "info" });
    expect(JSON.stringify(at("ANTHROPIC_API_KEY"))).not.toContain("very-secret");
    expect(at("/gone/repo")).toMatchObject({ level: "warn", fix: 'lamp unregister "/gone/repo"' });
    expect(at("GitHub CLI")).toMatchObject({ level: "warn" });
    expect((await s.check({ resolve: async () => undefined }))("No agent")).toMatchObject({ level: "error" });
  });

  it("compares versions by number", () => {
    expect(versionParts("codex-cli 0.178.0")).toEqual([0, 178, 0]);
    expect(compareVersions([2, 1, 9], [2, 1, 352])).toBeLessThan(0);
    expect(compareVersions([2, 10, 0], [2, 9, 9])).toBeGreaterThan(0);
  });
});
