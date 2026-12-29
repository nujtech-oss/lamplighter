// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

/** A = added, M = modified, D = deleted, R = renamed. */
export interface DiffFile {
  path: string;
  kind: "A" | "M" | "D" | "R";
  additions: number;
  deletions: number;
  binary?: boolean;
  /** Where a renamed file was before. */
  from?: string;
}

export interface AddedLine {
  file: string;
  line: number;
  text: string;
}

const NULL = "/dev/null";

function headerPath(raw: string): string {
  // Git ends a path that holds spaces with a tab, and puts one with special characters in quotes.
  const p = raw.replace(/\t$/, "").trim().replace(/^"(.*)"$/, "$1");
  return p === NULL ? NULL : p.replace(/^[ab]\//, "");
}

/**
 * Files and added lines of a unified diff, from `git diff` or `gh pr diff`. Lines inside a hunk are counted, so
 * code that looks like a diff header ("++ x" added shows as "+++ x") is still read as code.
 */
export function parseDiff(diff: string): { files: DiffFile[]; added: AddedLine[] } {
  const files: DiffFile[] = [];
  const added: AddedLine[] = [];
  let cur: DiffFile | undefined;
  let old = "";
  let line = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const raw of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = raw[0];
      if (c === "+") {
        newLeft--;
        if (cur) {
          cur.additions++;
          added.push({ file: cur.path, line, text: raw.slice(1).replace(/\r$/, "") });
        }
        line++;
        continue;
      }
      if (c === "-") {
        oldLeft--;
        if (cur) cur.deletions++;
        continue;
      }
      if (c === "\\") continue;
      if (c === " " || raw === "") {
        oldLeft--;
        newLeft--;
        line++;
        continue;
      }
      // Not a hunk line: the counts were wrong, so read it as a header.
      oldLeft = newLeft = 0;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      line = Number(hunk[2]);
      newLeft = Number(hunk[3] ?? 1);
    } else if (raw.startsWith("diff --git ")) {
      // Both names are the same unless renamed, and then "rename to" follows.
      const m = /^diff --git "?a\/(.+?)"? "?b\/\1"?$/.exec(raw);
      cur = { path: m?.[1] ?? "", kind: "M", additions: 0, deletions: 0 };
      files.push(cur);
      old = "";
    } else if (raw.startsWith("--- ")) old = headerPath(raw.slice(4));
    else if (raw.startsWith("+++ ")) {
      const p = headerPath(raw.slice(4));
      // A bare patch has no "diff --git" line; every "+++" then starts a file.
      if (!cur || cur.additions || cur.deletions) files.push((cur = { path: "", kind: "M", additions: 0, deletions: 0 }));
      if (p === NULL) cur.kind = "D";
      else if (old === NULL) cur.kind = "A";
      cur.path = p === NULL ? old : p;
    } else if (!cur) continue;
    else if (raw.startsWith("new file mode")) cur.kind = "A";
    else if (raw.startsWith("deleted file mode")) cur.kind = "D";
    else if (raw.startsWith("rename from ")) {
      cur.kind = "R";
      cur.from = headerPath(raw.slice(12));
    } else if (raw.startsWith("rename to ")) cur.path = headerPath(raw.slice(10));
    else if (raw.startsWith("Binary files ") || raw === "GIT binary patch") cur.binary = true;
  }
  return { files: files.filter((f) => f.path), added };
}
