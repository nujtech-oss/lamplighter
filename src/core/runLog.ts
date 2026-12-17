// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { SECRET_RULES, redact } from "./guards";
import type { RunRecord } from "./types";

/**
 * Run records are JSON Lines, one file per month (`2026-12.jsonl`), in ~/.lamplighter/runs by default.
 * A record is appended at start (status "running") and again at the end; the last line per id wins.
 */
export class RunLog {
  constructor(private readonly dir: string) {}

  static defaultDir(home: string): string {
    return path.join(home, ".lamplighter", "runs");
  }

  private fileFor(d: Date): string {
    return path.join(this.dir, `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}.jsonl`);
  }

  async append(rec: RunRecord): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const safe = scrubRecord(rec);
    await fs.appendFile(this.fileFor(new Date(rec.startedAt)), `${JSON.stringify(safe)}\n`, { mode: 0o600 });
  }

  /** Latest state of every run, newest first. Reads the current and previous month by default. */
  async recent(months = 2): Promise<RunRecord[]> {
    const byId = new Map<string, RunRecord>();
    const now = new Date();
    for (let i = months - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      let text = "";
      try {
        text = await fs.readFile(this.fileFor(d), "utf8");
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as RunRecord;
          if (r && typeof r.id === "string") byId.set(r.id, r);
        } catch {
          /* skip a torn line from a crash mid-write */
        }
      }
    }
    return [...byId.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
}

export function newRunId(): string {
  return randomBytes(4).toString("hex");
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Never write a secret into the log, even inside an agent's own message. */
export function scrubText(s: string): string {
  let out = s;
  for (const rule of SECRET_RULES) {
    const g = new RegExp(rule.re.source, rule.re.flags.includes("g") ? rule.re.flags : `${rule.re.flags}g`);
    out = out.replace(g, (m) => redact(m));
  }
  return out;
}

function scrubRecord(rec: RunRecord): RunRecord {
  return {
    ...rec,
    reason: rec.reason === undefined ? undefined : scrubText(rec.reason),
    guardFindings: rec.guardFindings?.map((f) => ({ ...f, message: scrubText(f.message) })),
  };
}
