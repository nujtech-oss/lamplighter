import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { automationToLoopText, desktopTaskToLoopText, importLoops, jsonTasks, normalizeCronNames, parseAutomation, saveImported, slugify } from "../src/core/interop";
import { parseLoopFile } from "../src/core/loopFile";

// The shape from VS Code's agent plugin reference (Dec 2026).
const WEEKLY = `---
version: 1
id: weekly-review
name: Weekly review
description: Look back at the week
schedule:
  kind: cron
  expression: "30 10 * * 5"
  timeZone: local
---

Review the workspace changes from the past week.
`;

describe("VS Code automations", () => {
  it("reads the documented format", () => {
    const r = parseAutomation(WEEKLY, "weekly-review.automation.md");
    expect(r.automation).toMatchObject({ id: "weekly-review", name: "Weekly review", schedule: "30 10 * * 5", endDate: "", prompt: "Review the workspace changes from the past week." });
  });

  it("maps hourly and manual, and day names in cron", () => {
    const sch = (s: string) => parseAutomation(`---\nversion: 1\nid: x\nname: X\nschedule:\n${s}\n---\nGo.\n`).automation?.schedule;
    expect(sch("  kind: hourly")).toBe("0 * * * *");
    expect(sch("  kind: manual")).toBe("manual");
    expect(sch('  kind: cron\n  expression: "0 9,17 * * MON-FRI"\n  timeZone: local')).toBe("0 9,17 * * 1-5");
  });

  it("reads a version 2 end date and refuses named time zones", () => {
    const v2 = `---\nversion: 2\nid: x\nname: X\nschedule:\n  kind: manual\ndisableConditions:\n  - kind: afterDate\n    date: "2027-01-31T23:59:59"\n---\nGo.\n`;
    expect(parseAutomation(v2).automation?.endDate).toBe("2027-01-31");
    const tz = `---\nversion: 1\nid: x\nname: X\nschedule:\n  kind: cron\n  expression: "0 9 * * *"\n  timeZone: Europe/Paris\n---\nGo.\n`;
    expect(parseAutomation(tz).errors[0]).toMatch(/only local time/);
  });

  it("imports as a paused loop that passes the loop parser", () => {
    const text = automationToLoopText(parseAutomation(WEEKLY, "weekly-review.automation.md").automation!);
    const loop = parseLoopFile(text).loop!;
    expect(loop).toMatchObject({ name: "weekly-review", schedule: "30 10 * * 5", enabled: false, agent: "claude-code", git: { push: false } });
    expect(loop.prompt).toBe("Review the workspace changes from the past week.");
  });
});

describe("JSON schedulers", () => {
  // The shape of claude-code-scheduler's own schema (src/types.ts, Dec 2026).
  const SCHEDULER = JSON.stringify({
    version: 1,
    tasks: [{ id: "daily-review", name: "Daily Code Review", description: "Look at yesterday", enabled: true, trigger: { type: "cron", expression: "0 9 * * 1-5", timezone: "Europe/Paris" }, execution: { command: "Review yesterday's commits", workingDirectory: "api", timeout: 300, skipPermissions: true }, tags: [] }],
    settings: { defaultTimezone: "local" },
  });

  it("reads claude-code-scheduler files, and says what does not carry over", () => {
    const [l] = importLoops("/x/.claude/schedules.json", SCHEDULER);
    expect(parseLoopFile(l!.text).loop).toMatchObject({ name: "daily-code-review", description: "Look at yesterday", schedule: "0 9 * * 1-5", prompt: "Review yesterday's commits", enabled: false, permissions: "edit" });
    expect(l!.warnings.join()).toMatch(/Europe\/Paris time zone.*ran in api/);
  });

  it("reads flat lists and {tasks}, and takes nothing from other JSON", () => {
    expect(jsonTasks('[{"name":"a","cron":"0 9 * * *","prompt":"do a"}]')[0]).toMatchObject({ name: "a", schedule: "0 9 * * *", prompt: "do a" });
    expect(jsonTasks('{"tasks":[{"id":"b","schedule":"*/5 * * * *","task":"do b","enabled":false}]}')[0]).toMatchObject({ name: "b", enabled: false });
    for (const t of ['{"settings":{"prompt":"x"}}', "null", "7", "nope"]) expect(jsonTasks(t)).toEqual([]);
    expect(() => importLoops("/x/package.json", '{"tasks":[{"name":"a"}]}')).toThrow(/no prompt/);
  });

  it("warns about invisible text in a task", () => {
    expect(importLoops("/x/t.json", JSON.stringify([{ name: "a", prompt: "hi\u200b there" }]))[0]!.warnings.join()).toMatch(/invisible/);
  });

  it("imports bad schedules as manual and says so", () => {
    const t = jsonTasks('[{"name":"x","cron":"@daily","prompt":"p"}]')[0]!;
    expect(t.schedule).toBe("manual");
    expect(t.warnings[0]).toMatch(/so the loop is manual/);
  });

  it("imports one task or all of them, skipping tasks with no prompt", () => {
    const json = '[{"name":"Lint All","cron":"0 9 * * *","prompt":"lint"},{"name":"empty"},{"name":"Docs","prompt":"docs"}]';
    expect(importLoops("/x/.claude/schedules.json", json).map((l) => l.name)).toEqual(["lint-all", "docs"]);
    expect(importLoops("/x/.claude/schedules.json", json, { taskIndex: 2, name: "my-docs" }).map((l) => l.name)).toEqual(["my-docs"]);
  });
});

describe("Claude Desktop tasks", () => {
  it("imports SKILL.md as a manual loop", () => {
    const skill = "---\nname: morning-digest\ndescription: Summarise overnight PRs\n---\n\nSummarise the PRs.\n";
    const loop = parseLoopFile(desktopTaskToLoopText("morning-digest", skill)).loop!;
    expect(loop).toMatchObject({ name: "morning-digest", schedule: "manual", description: "Summarise overnight PRs", prompt: "Summarise the PRs." });
    expect(importLoops("/h/.claude/scheduled-tasks/morning-digest/SKILL.md", skill)[0]!.warnings[0]).toMatch(/keeps this task's schedule/);
  });
});

describe("saving", () => {
  it("never overwrites, renames inside the file too, and starts from the repo's own branch", async () => {
    const repo = mkdtempSync(join(tmpdir(), "imp-"));
    execFileSync("git", ["init", "-q", "-b", "trunk", repo]);
    const loops = importLoops("/x/schedules.json", '[{"name":"Lint","prompt":"lint"}]');
    const [a] = await saveImported(repo, loops);
    const [b] = await saveImported(repo, loops);
    expect([a!.name, b!.name]).toEqual(["lint", "lint-2"]);
    expect(parseLoopFile(readFileSync(b!.file, "utf8")).loop).toMatchObject({ name: "lint-2", baseBranch: "trunk", enabled: false });
  });
});

describe("helpers", () => {
  it("slugify and cron names", () => {
    expect(slugify("Weekly Review: Q4!")).toBe("weekly-review-q4");
    expect(slugify("Révision d'été")).toBe("revision-d-ete");
    expect(slugify("!!!")).toBe("imported");
    expect(normalizeCronNames("0 0 1 JAN,jul *")).toBe("0 0 1 1,7 *");
  });
  it("rejects unknown files", () => {
    expect(() => importLoops("/x/notes.txt", "hi")).toThrow(/imports/);
  });
});
