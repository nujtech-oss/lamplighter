import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { discover } from "../src/core/inventory";

describe("inventory", () => {
  it("finds loops from every source", async () => {
    const root = mkdtempSync(join(tmpdir(), "lamp-"));
    const ws = join(root, "ws");
    const home = join(root, "home");
    mkdirSync(join(ws, ".lamplighter"), { recursive: true });
    mkdirSync(join(ws, ".claude"), { recursive: true });
    mkdirSync(join(ws, "ops"), { recursive: true });
    mkdirSync(join(home, ".claude", "scheduled-tasks", "morning-brief"), { recursive: true });
    writeFileSync(join(ws, ".lamplighter", "nightly.loop.md"), `---\nname: nightly\nschedule: "0 2 * * *"\n---\nrun tests\n`);
    writeFileSync(join(ws, ".lamplighter", "broken.loop.md"), `---\nname: broken\nschedule: "nope"\n---\nx\n`);
    writeFileSync(join(ws, "ops", "triage.automation.md"), `---\nname: Issue triage\nschedule:\n  kind: cron\n  expression: "0 9 * * MON-FRI"\n---\nTriage issues\n`);
    writeFileSync(join(ws, ".claude", "scheduled_tasks.json"), JSON.stringify([{ id: "ab12cd34", cron: "*/5 * * * *", prompt: "check the deploy" }]));
    writeFileSync(join(home, ".claude", "scheduled-tasks", "morning-brief", "SKILL.md"), `---\nname: morning-brief\n---\nSummarize my day\n`);
    writeFileSync(join(home, ".claude", "schedules.json"), JSON.stringify({ version: 1, tasks: [{ name: "review", trigger: { type: "cron", expression: "0 9 * * *" }, execution: { command: "Review" } }] }));

    const all = await discover({ workspaces: [ws], home, scanClaudeDesktop: true, scanClaudeCode: true, scanVSCodeAutomations: true });
    const by = (s: string) => all.filter((e) => e.source === s);

    expect(by("lamplighter").map((e) => [e.name, e.schedule])).toEqual([["broken", ""], ["nightly", "Daily at 02:00"]]);
    expect(by("lamplighter")[0]!.warnings.join()).toMatch(/schedule/);
    expect(by("vscode-automation")[0]).toMatchObject({ name: "Issue triage", schedule: "Weekdays at 09:00", managed: false });
    expect(by("claude-code-session")[0]).toMatchObject({ name: "ab12cd34", schedule: "Every 5 minutes" });
    expect(by("claude-desktop")[0]).toMatchObject({ name: "morning-brief", schedule: "" });
    expect(by("claude-code-scheduler")[0]).toMatchObject({ name: "review", schedule: "Daily at 09:00", taskIndex: 0 });
  });

  it("lists archived loops separately, never enabled", async () => {
    const root = mkdtempSync(join(tmpdir(), "lamp-"));
    mkdirSync(join(root, ".lamplighter", "archive"), { recursive: true });
    writeFileSync(join(root, ".lamplighter", "live.loop.md"), `---\nname: live\nschedule: "0 2 * * *"\n---\nx\n`);
    writeFileSync(join(root, ".lamplighter", "archive", "old.loop.md"), `---\nname: old\nschedule: "0 2 * * *"\nenabled: true\n---\nx\n`);
    const all = await discover({ workspaces: [root], home: root, scanClaudeDesktop: false, scanClaudeCode: false, scanVSCodeAutomations: false });
    expect(all.map((e) => [e.name, e.enabled, e.archived ?? false])).toEqual([
      ["live", true, false],
      ["old", false, true],
    ]);
  });

  it("finds loops in repos nested inside a workspace folder, once each", async () => {
    const root = mkdtempSync(join(tmpdir(), "lamp-"));
    const repoA = join(root, "group", "repo-a");
    mkdirSync(join(repoA, ".lamplighter"), { recursive: true });
    writeFileSync(join(repoA, ".lamplighter", "nightly.loop.md"), `---\nname: nightly\nschedule: "0 2 * * *"\n---\nx\n`);
    const all = await discover({ workspaces: [root], loopRoots: [repoA, `${repoA}/`], home: root, scanClaudeDesktop: false, scanClaudeCode: false, scanVSCodeAutomations: false });
    expect(all.map((e) => [e.name, e.repo])).toEqual([["nightly", "repo-a"]]);
  });

  it("respects the scan switches", async () => {
    const root = mkdtempSync(join(tmpdir(), "lamp-"));
    mkdirSync(join(root, ".claude", "scheduled-tasks", "x"), { recursive: true });
    writeFileSync(join(root, ".claude", "scheduled-tasks", "x", "SKILL.md"), "x");
    const all = await discover({ workspaces: [], home: root, scanClaudeDesktop: false, scanClaudeCode: false, scanVSCodeAutomations: false });
    expect(all).toEqual([]);
  });
});
