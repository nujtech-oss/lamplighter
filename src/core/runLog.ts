// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { SECRET_RULES, redact } from "./guards";
import type { LiveStep } from "./liveLog";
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

  /** The steps of a run, for the live view: one JSON object a line, short and with secrets scrubbed. */
  private stepsFile(id: string): string {
    return path.join(this.dir, "live", `${id}.jsonl`);
  }

  private stopFile(id: string): string {
    return path.join(this.dir, "live", `${id}.stop`);
  }

  async appendSteps(id: string, steps: LiveStep[]): Promise<void> {
    if (!steps.length) return;
    await fs.mkdir(path.join(this.dir, "live"), { recursive: true, mode: 0o700 });
    await fs.appendFile(this.stepsFile(id), steps.map((s) => `${JSON.stringify({ kind: s.kind, text: scrubText(s.text) })}\n`).join(""), { mode: 0o600 });
  }

  async steps(id: string): Promise<LiveStep[]> {
    const text = await fs.readFile(this.stepsFile(id), "utf8").catch(() => "");
    return text.split("\n").flatMap((l) => {
      try {
        const s = JSON.parse(l) as LiveStep;
        return typeof s.text === "string" ? [s] : [];
      } catch {
        return []; // blank, or a line still being written
      }
    });
  }

  /** Ask the process doing this run to stop its agent. It looks for this twice a second. */
  async requestStop(id: string): Promise<void> {
    await fs.mkdir(path.join(this.dir, "live"), { recursive: true, mode: 0o700 });
    await fs.writeFile(this.stopFile(id), "", { mode: 0o600 });
  }

  async stopRequested(id: string): Promise<boolean> {
    return fs.stat(this.stopFile(id)).then(
      () => true,
      () => false,
    );
  }

  async clearStop(id: string): Promise<void> {
    await fs.rm(this.stopFile(id), { force: true });
  }

  /** Forget the steps of runs older than `days`. The run records themselves are kept. */
  async pruneSteps(now: Date, days = 30): Promise<void> {
    const dir = path.join(this.dir, "live");
    for (const f of await fs.readdir(dir).catch(() => [])) {
      const st = await fs.stat(path.join(dir, f)).catch(() => undefined);
      if (st && now.getTime() - st.mtimeMs > days * 86_400_000) await fs.rm(path.join(dir, f), { force: true });
    }
  }

  /**
   * Close runs whose process is gone (the computer restarted, or the process was killed). Left as "running"
   * they would block their loop for good, because a loop never starts while its last run is going.
   */
  async closeStale(now: Date, alive: (pid: number) => boolean = isAlive): Promise<RunRecord[]> {
    const closed: RunRecord[] = [];
    for (const r of await this.recent()) {
      if (r.status !== "running") continue;
      const hours = (now.getTime() - new Date(r.startedAt).getTime()) / 3_600_000;
      // An agent gets 60 minutes, but the clock stops while the computer sleeps, so a live process is trusted
      // for a day (after that its pid has likely been reused). Records from before 0.2.0 have no pid.
      if (r.runnerPid === undefined ? hours < 2 : hours < 24 && alive(r.runnerPid)) continue;
      const rec: RunRecord = { ...r, status: "failed", finishedAt: now.toISOString(), reason: "the run was cut off: its process ended before it finished (a restart, or it was closed)" };
      await this.append(rec);
      closed.push(rec);
    }
    return closed;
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

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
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
