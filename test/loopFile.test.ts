import { describe, expect, it } from "vitest";
import { parseLoopFile, serializeLoop } from "../src/core/loopFile";

const minimal = `---
name: nightly-tests
schedule: "0 2 * * *"
---
Run the tests and fix what fails.
`;

describe("loop file", () => {
  it("fills safe defaults", () => {
    const r = parseLoopFile(minimal);
    expect(r.errors).toEqual([]);
    const l = r.loop!;
    expect(l.agent).toBe("claude-code");
    expect(l.git).toMatchObject({ commit: true, push: false, openPr: false });
    expect(l.git.protectedBranches).toContain("main");
    expect(l.worktree.enabled).toBe(true);
    expect(l.guards).toMatchObject({ secretScan: true, packageCheck: true, conflictCheck: true });
    expect(l.compaction).toBe("default");
    expect(l.instructionsFile).toBe(".lamplighter/instructions.md");
    expect(l.prompt).toBe("Run the tests and fix what fails.");
  });

  it("reports every problem at once", () => {
    const r = parseLoopFile(`---
name: Bad Name
schedule: "0 25 * * *"
agent: gemini
compaction: sometimes
branch: "agent/{loop}"
git: { push: true, commit: false, openPr: true }
extra: 1
---
`);
    expect(r.loop).toBeUndefined();
    const all = r.errors.join("\n");
    expect(all).toMatch(/name must be/);
    expect(all).toMatch(/schedule/);
    expect(all).toMatch(/agent must be/);
    expect(all).toMatch(/compaction must be/);
    expect(all).toMatch(/\{id\} or \{time\}/);
    expect(all).toMatch(/git.push needs git.commit/);
    expect(all).toMatch(/prompt/);
    expect(r.warnings.join()).toMatch(/unknown key "extra"/);
  });

  it("needs frontmatter", () => {
    expect(parseLoopFile("just text").errors[0]).toMatch(/frontmatter/);
  });

  it("round-trips through serializeLoop", () => {
    const a = parseLoopFile(minimal).loop!;
    const b = parseLoopFile(serializeLoop(a)).loop!;
    expect(b).toEqual(a);
  });

  it("handles Windows line endings and a BOM", () => {
    expect(parseLoopFile("﻿" + minimal.replace(/\n/g, "\r\n")).loop?.name).toBe("nightly-tests");
  });
});

describe("example loops", () => {
  it("parse without errors or warnings", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = "examples/.lamplighter";
    const files = readdirSync(dir).filter((f) => f.endsWith(".loop.md"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const r = parseLoopFile(readFileSync(`${dir}/${f}`, "utf8"));
      expect({ f, errors: r.errors, warnings: r.warnings }).toEqual({ f, errors: [], warnings: [] });
    }
  });
});
