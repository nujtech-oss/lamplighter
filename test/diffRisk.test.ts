import { describe, expect, it } from "vitest";
import { parseDiff } from "../src/core/diff";
import { scanDiffForSecrets } from "../src/core/guards";
import { assess } from "../src/core/risk";

const fake = (n: number) => "aB3dE6gH9jK2".repeat(20).slice(0, n);
const file = (path: string, o = {}) => ({ path, kind: "M" as const, additions: 1, deletions: 0, ...o });
const ids = (files: ReturnType<typeof file>[], more = {}) => assess({ files, added: [], ...more }).reasons.map((r) => r.id);

describe("reading a diff", () => {
  it("knows new, deleted, renamed and binary files", () => {
    const d = parseDiff(`diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,2 @@
+a
+b
diff --git a/old one.ts b/old one.ts
deleted file mode 100644
--- a/old one.ts\t
+++ /dev/null
@@ -1 +0,0 @@
-a
diff --git a/x.ts b/y.ts
similarity index 100%
rename from x.ts
rename to y.ts
diff --git a/logo.png b/logo.png
index 1..2 100644
Binary files a/logo.png and b/logo.png differ
`);
    expect(d.files).toEqual([
      { path: "new.ts", kind: "A", additions: 2, deletions: 0 },
      { path: "old one.ts", kind: "D", additions: 0, deletions: 1 },
      { path: "y.ts", from: "x.ts", kind: "R", additions: 0, deletions: 0 },
      { path: "logo.png", kind: "M", additions: 0, deletions: 0, binary: true },
    ]);
  });

  it("does not mistake code for a file header, so a key can't hide behind one", () => {
    const key = `AKIA${"ABCDEFGHIJKLMNOP"}`;
    const d = `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,2 @@\n--- removed\n+++ ${key}\n+next\n\\ No newline at end of file\n`;
    expect(parseDiff(d).files).toEqual([{ path: "a.txt", kind: "M", additions: 2, deletions: 1 }]);
    expect(scanDiffForSecrets(d)).toMatchObject([{ file: "a.txt", line: 1 }]);
  });

  it("finds the newer kinds of key", () => {
    for (const k of [`glpat-${fake(20)}`, `npm_${fake(36)}`, `hf_${fake(34)}`, `GOCSPX-${fake(28)}`, `SG.${fake(22)}.${fake(43)}`]) {
      expect(scanDiffForSecrets(`+++ b/x\n@@ -0,0 +1 @@\n+k = "${k}"\n`), k).toHaveLength(1);
    }
  });
});

describe("what deserves a careful look", () => {
  it("names CI, agent rules, dependencies, auth and migrations", () => {
    expect(ids([file(".github/workflows/ci.yml")])).toEqual(["ci"]);
    expect(ids([file("sub/CLAUDE.md")])).toEqual(["agent-rules"]);
    expect(ids([file("package-lock.json")])).toEqual(["deps"]);
    expect(ids([file("src/userSession.ts")])).toEqual(["auth"]);
    expect(ids([file("db/migrate/1_add.rb")])).toEqual(["migration"]);
  });
  it("is quiet about ordinary files, and about words that only contain a sensitive one", () => {
    expect(ids([file("src/author.ts"), file("src/tokenizer.ts"), file("src/oracle.ts"), file("docs/login.md"), file("test/login.test.ts", { additions: 9 })])).toEqual([]);
  });
  it("notices tests that go away or are skipped", () => {
    expect(ids([file("test/a.test.ts", { kind: "D", additions: 0, deletions: 5 })])).toEqual(["tests-deleted"]);
    expect(ids([file("test/a.test.ts", { additions: 0, deletions: 30 })])).toEqual(["tests-shrunk"]);
    expect(assess({ files: [file("a.test.ts")], added: [{ file: "a.test.ts", line: 3, text: 'it.skip("x")' }] }).reasons[0]!.message).toBe("Skips tests in a.test.ts:3");
  });
  it("puts a secret first and adds up to a level", () => {
    const r = assess({ files: [file("package.json")], added: [], conflicts: true, base: "main", checks: "fail", secrets: [{ guard: "secret", severity: "block", message: "npm-token: npm_****", file: "x", line: 2 }] });
    expect(r.level).toBe("high");
    expect(r.reasons.map((x) => x.message)).toEqual(["Adds what looks like a secret: npm-token: npm_**** in x:2", "Checks on GitHub are failing", "Changes dependencies: package.json", "Conflicts with main"]);
    expect(assess({ files: [file("a.ts")], added: [] }).level).toBe("low");
  });
});
