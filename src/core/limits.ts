// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AGENT_CLI, resolveCommand, widenedPath } from "./agentPath";
import { API_KEY_VARS } from "./agents";
import type { AgentId, LoopDefinition, RunRecord } from "./types";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** How full one limit of a plan was, as the agent itself reported it. */
export interface LimitReading {
  agent: AgentId;
  /** "5h", "7d", or a limit for one model only: "7d-opus". */
  window: string;
  /** When it was read, epoch ms. */
  at: number;
  usedPct: number;
  /** When the limit starts again from zero, epoch ms. */
  resetsAt?: number;
  /** Length of the window. */
  minutes?: number;
}

// ---------- Reading ----------

const CLAUDE_WINDOWS: Record<string, { window: string; minutes: number }> = {
  five_hour: { window: "5h", minutes: 300 },
  seven_day: { window: "7d", minutes: 10_080 },
};

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The `rate_limit_event` Claude Code prints in its stream at the start of every run (2.1.352). */
export function fromClaudeEvent(e: unknown, now: number): LimitReading[] {
  const info = (e as { rate_limit_info?: { unifiedWindows?: Record<string, { utilization?: unknown; resetsAt?: unknown }> } } | undefined)?.rate_limit_info;
  return Object.entries(info?.unifiedWindows ?? {}).flatMap(([k, w]) => {
    const known = CLAUDE_WINDOWS[k];
    if (!known || !isNum(w?.utilization)) return [];
    return [{ agent: "claude-code" as const, ...known, at: now, usedPct: Math.round(w.utilization * 1000) / 10, ...(isNum(w.resetsAt) ? { resetsAt: w.resetsAt * 1000 } : {}) }];
  });
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "Dec 29 at 7:20pm", "Jan 3, 2027 at 5:30pm" or "7pm", in this computer's time zone. */
export function parseResetTime(text: string, now: number): number | undefined {
  const m = /(?:([A-Za-z]{3})[a-z]* (\d{1,2})(?:, (\d{4}))?(?: at |, ))?(\d{1,2})(?::(\d{2}))?\s*([ap]m)/i.exec(text);
  if (!m) return undefined;
  const hour = (Number(m[4]) % 12) + (m[6]!.toLowerCase() === "pm" ? 12 : 0);
  const n = new Date(now);
  const month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : n.getMonth();
  if (month < 0) return undefined;
  const at = (y: number, d: number) => new Date(y, month, d, hour, Number(m[5] ?? 0)).getTime();
  if (!m[1]) {
    const today = at(n.getFullYear(), n.getDate());
    return today >= now - MIN ? today : at(n.getFullYear(), n.getDate() + 1);
  }
  const t = at(Number(m[3] ?? n.getFullYear()), Number(m[2]));
  // Without a year, a date months back means next year: "Jan 2" read in December.
  return !m[3] && t < now - 180 * DAY ? at(n.getFullYear() + 1, Number(m[2])) : t;
}

/** What `claude -p "/usage"` prints: "Current session: 28% used · 3h 57m of 5h · resets Dec 29 at 7:20pm (Asia/Calcutta)". */
export function fromClaudeUsage(text: string, now: number): LimitReading[] {
  return text.split("\n").flatMap((l) => {
    const m = /^\s*Current (session|week)(?: \(([^)]+)\))?:\s*(\d+(?:\.\d+)?)% used(.*)$/i.exec(l);
    if (!m) return [];
    const base = m[1]!.toLowerCase() === "session" ? CLAUDE_WINDOWS.five_hour! : CLAUDE_WINDOWS.seven_day!;
    const model = m[2] && !/^all models$/i.test(m[2]) ? `-${m[2].toLowerCase().replace(/[^a-z0-9.]+/g, "-")}` : "";
    const resetsAt = parseResetTime(/resets (.*)$/i.exec(m[4]!)?.[1] ?? "", now);
    return [{ agent: "claude-code" as const, window: base.window + model, minutes: base.minutes, at: now, usedPct: Number(m[3]), ...(resetsAt ? { resetsAt } : {}) }];
  });
}

function windowName(minutes: number): string {
  return minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

/** The last `token_count` event with limits in a Codex session file. */
export function fromCodexLog(text: string): LimitReading[] {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes('"rate_limits":{')) continue;
    try {
      const e = JSON.parse(lines[i]!) as { timestamp?: string; payload?: { rate_limits?: Record<string, { used_percent?: unknown; window_minutes?: unknown; resets_at?: unknown } | null> } };
      const at = Date.parse(e.timestamp ?? "");
      const found = ["primary", "secondary"].flatMap((slot): LimitReading[] => {
        const w = e.payload?.rate_limits?.[slot];
        if (!w || !isNum(w.used_percent) || !isNum(w.window_minutes) || w.window_minutes <= 0 || !Number.isFinite(at)) return [];
        return [{ agent: "codex", window: windowName(w.window_minutes), minutes: w.window_minutes, at, usedPct: w.used_percent, ...(isNum(w.resets_at) ? { resetsAt: w.resets_at * 1000 } : {}) }];
      });
      if (found.length) return found;
    } catch {
      /* cut off at the start of the part that was read, or still being written */
    }
  }
  return [];
}

const TAIL = 512 * 1024;

/** The newest limits Codex wrote to its session files. Only the ends of the newest few files are read. */
export async function readCodexLimits(codexHome: string): Promise<LimitReading[]> {
  const files: { file: string; mtime: number; size: number }[] = [];
  for (const dir of ["sessions", "archived_sessions"]) {
    for (const f of await fs.readdir(path.join(codexHome, dir), { recursive: true }).catch(() => [] as string[])) {
      if (!/(^|[\\/])rollout-[^\\/]*\.jsonl$/.test(f)) continue;
      const file = path.join(codexHome, dir, f);
      const st = await fs.stat(file).catch(() => undefined);
      if (st) files.push({ file, mtime: st.mtimeMs, size: st.size });
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  for (const f of files.slice(0, 5)) {
    const h = await fs.open(f.file, "r").catch(() => undefined);
    if (!h) continue;
    try {
      const buf = Buffer.alloc(Math.min(TAIL, f.size));
      await h.read(buf, 0, buf.length, f.size - buf.length);
      const found = fromCodexLog(buf.toString("utf8"));
      if (found.length) return found;
    } finally {
      await h.close();
    }
  }
  return [];
}

/** Agents that say how full their limits are. */
export const REPORTS_LIMITS: Partial<Record<AgentId, true>> = { "claude-code": true, codex: true };

export type ReadLimits = (agent: AgentId) => Promise<LimitReading[]>;

/**
 * Ask an agent how full its limits are. Claude Code answers `/usage` without calling a model, so it costs nothing;
 * settings, hooks and MCP servers are left out so nothing of the user's runs, and the budget is a stop in case an
 * older version takes it for a question. Codex is read from its own session
 * files. An empty list means "not known", never an error.
 */
export const readLimits: ReadLimits = async (agent) => {
  if (agent === "codex") return readCodexLimits(process.env.CODEX_HOME || path.join(os.homedir(), ".codex")).catch(() => []);
  if (agent !== "claude-code") return [];
  const file = await resolveCommand(AGENT_CLI["claude-code"].command);
  if (!file) return [];
  // An API key has no plan limits; without it the answer is about the plan.
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: widenedPath() };
  for (const k of API_KEY_VARS["claude-code"].remove) delete env[k];
  return new Promise((resolve) => {
    const child = execFile(file, ["-p", "/usage", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--model", "haiku", "--max-budget-usd", "0.01"], { env, cwd: os.tmpdir(), timeout: 20_000, windowsHide: true }, (err, stdout) =>
      resolve(err ? [] : fromClaudeUsage(String(stdout), Date.now())),
    );
    child.stdin?.end();
  });
};

// ---------- Keeping readings ----------

const KEEP_DAYS = 14;

/** Readings over time, one JSON object a line, so a pace can be worked out. */
export class LimitStore {
  constructor(private readonly file: string) {}

  async all(): Promise<LimitReading[]> {
    const text = await fs.readFile(this.file, "utf8").catch(() => "");
    return text.split("\n").flatMap((l) => {
      try {
        const r = JSON.parse(l) as LimitReading;
        return r && r.agent in AGENT_CLI && typeof r.window === "string" && isNum(r.at) && isNum(r.usedPct) ? [r] : [];
      } catch {
        return [];
      }
    });
  }

  async add(readings: LimitReading[]): Promise<void> {
    if (!readings.length) return;
    const have = await this.all();
    const fresh = readings.filter((r) => !have.some((h) => h.agent === r.agent && h.window === r.window && h.at >= r.at));
    if (!fresh.length) return;
    const lines = (rs: LimitReading[]) => rs.map((r) => `${JSON.stringify(r)}\n`).join("");
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    if (have.length < 5000) return fs.appendFile(this.file, lines(fresh), { mode: 0o600 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, lines([...have.filter((r) => r.at > Date.now() - KEEP_DAYS * DAY).slice(-2500), ...fresh]), { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }

  /** Every reading, after asking the agents whose newest one is older than `maxAgeMs`. */
  async fresh(agents: AgentId[], maxAgeMs: number, read: ReadLimits = readLimits, now = Date.now()): Promise<LimitReading[]> {
    const have = await this.all();
    const old = [...new Set(agents)].filter((a) => REPORTS_LIMITS[a] && !have.some((r) => r.agent === a && now - r.at < maxAgeMs && r.at <= now + MIN));
    if (!old.length) return have;
    await this.add((await Promise.all(old.map((a) => read(a)))).flat());
    return this.all();
  }
}

// ---------- Forecast ----------

export interface LimitForecast {
  agent: AgentId;
  window: string;
  /** Used right now. 0 once the limit has reset since it was last read. */
  usedPct: number;
  readAt: number;
  resetsAt?: number;
  /** Used when it resets, at the pace so far. */
  projectedPct: number;
  /** When it is full, if that is before it resets. */
  runsOutAt?: number;
}

/** Same period of a limit: reset times read at different moments differ by seconds. */
const samePeriod = (a: LimitReading, b: LimitReading) => Math.abs((a.resetsAt ?? 0) - (b.resetsAt ?? 0)) <= 5 * MIN;

/**
 * Where each limit stands and where it is going. The pace is the average since the window opened; a short window
 * also looks at the last fifth of it, so a burst that has just started counts.
 */
export function forecast(readings: LimitReading[], now: number): LimitForecast[] {
  const groups = new Map<string, LimitReading[]>();
  for (const r of readings) if (r.at <= now + MIN) groups.set(`${r.agent} ${r.window}`, [...(groups.get(`${r.agent} ${r.window}`) ?? []), r]);
  const out: LimitForecast[] = [];
  for (const list of groups.values()) {
    list.sort((a, b) => a.at - b.at);
    const last = list.at(-1)!;
    const length = (last.minutes ?? 0) * MIN;
    const base = { agent: last.agent, window: last.window, readAt: last.at };
    if (last.resetsAt === undefined) {
      // No reset time, as when nothing has been used yet. Good until the window it belongs to is over.
      if (length && now - last.at < length) out.push({ ...base, usedPct: last.usedPct, projectedPct: last.usedPct });
      continue;
    }
    if (now >= last.resetsAt) {
      // A limit that reset long ago says nothing about today, except that it is not in the way.
      if (now - last.resetsAt < Math.max(length, DAY)) out.push({ ...base, usedPct: 0, projectedPct: 0 });
      continue;
    }
    const used = last.usedPct;
    // Early in a window a few percent would look like a sprint, so at least a tenth of it is assumed to have passed.
    const elapsed = length ? Math.max(length - (last.resetsAt - now), length / 10) : 0;
    let pace = elapsed ? used / elapsed : 0;
    if (length && length < DAY) {
      const from = list.find((r) => samePeriod(r, last) && r.at >= now - length / 5);
      if (from && now - from.at >= 10 * MIN) pace = 0.4 * pace + 0.6 * (Math.max(0, used - from.usedPct) / (now - from.at));
    }
    const projected = used + pace * (last.resetsAt - now);
    out.push({
      ...base,
      usedPct: used,
      resetsAt: last.resetsAt,
      projectedPct: Math.round(projected * 10) / 10,
      ...(projected > 100 && used < 100 && pace > 0 ? { runsOutAt: now + (100 - used) / pace } : {}),
    });
  }
  const order = (w: string) => (w === "5h" ? 0 : w === "7d" ? 1 : 2);
  return out.sort((a, b) => a.agent.localeCompare(b.agent) || order(a.window) - order(b.window) || a.window.localeCompare(b.window));
}

/** "5-hour limit", "weekly limit", "weekly limit for opus". */
export function windowLabel(window: string): string {
  const [w, ...model] = window.split("-");
  const m = /^(\d+)([mhd])$/.exec(w!);
  const base = w === "7d" ? "weekly limit" : m ? `${m[1]}-${{ m: "minute", h: "hour", d: "day" }[m[2] as "m" | "h" | "d"]} limit` : `${w} limit`;
  return model.length ? `${base} for ${model.join(" ")}` : base;
}

// ---------- Does a run fit? ----------

/** Percent of each limit used by one run, from the readings before and after it. Other work at the same time is in it too. */
export function limitUse(before: LimitReading[], after: LimitReading[]): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  for (const b of before) {
    const a = after.find((x) => x.agent === b.agent && x.window === b.window);
    if (a && samePeriod(a, b) && a.usedPct >= b.usedPct) out[b.window] = Math.round((a.usedPct - b.usedPct) * 10) / 10;
  }
  return Object.keys(out).length ? out : undefined;
}

const FIRST_GUESS: Record<string, number> = { "5h": 5, "7d": 1 };

/** Percent of a limit the next run is expected to use: the most of the loop's last five, or a guess for a new loop. */
export function expectedUse(loop: Pick<LoopDefinition, "name" | "budget">, agent: AgentId, window: string, runs: RunRecord[]): number {
  const past = runs
    .filter((r) => r.loop === loop.name && r.agent === agent && r.limitUse?.[window] !== undefined)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, 5)
    .map((r) => r.limitUse![window]!);
  // Capped, so a loop that once used a whole window can still start in a fresh one.
  return Math.min(past.length ? Math.max(1, ...past) : FIRST_GUESS[window] ?? 1, 50, (100 - loop.budget.keepFree) * 0.8);
}

/** A limit that applies to this loop: every general one, and one for a single model only when the loop names that model. */
const applies = (f: LimitForecast, model: string) => {
  const only = f.window.split("-").slice(1).join("-");
  return !only || model.toLowerCase().includes(only);
};

export interface Verdict {
  /** The agent to run with; undefined means wait. */
  agent?: AgentId;
  /** Agents passed over because the run does not fit in their limit. */
  skip: AgentId[];
  /** Why, in words that follow "waiting: " or stand on a run page. */
  reason?: string;
  /** When the limit in the way resets. */
  until?: number;
}

/**
 * Can this loop run now without running into a limit? The first of its agents that has room gets the run. An agent
 * that does not report its limits is taken as having room: not knowing must never stop scheduled work.
 * `reserved` is what runs started moments ago are expected to use, which no reading shows yet.
 */
export function roomFor(loop: LoopDefinition, limits: LimitForecast[], runs: RunRecord[], reserved: Record<string, number> = {}): Verdict {
  const skip: AgentId[] = [];
  const why: { reason: string; until?: number }[] = [];
  const { keepFree } = loop.budget;
  for (const agent of [loop.agent, ...loop.fallback]) {
    const tight = limits.filter((f) => {
      if (f.agent !== agent || !applies(f, agent === loop.agent ? loop.model : "")) return false;
      const need = expectedUse(loop, agent, f.window, runs) + (reserved[`${agent} ${f.window}`] ?? 0);
      return f.usedPct + need > 100 || (keepFree > 0 && Math.max(f.usedPct, f.projectedPct) + need > 100 - keepFree);
    });
    if (!tight.length) return { agent, skip, reason: why[0]?.reason };
    // Everything in the way has to clear, so the last reset counts.
    const last = tight.reduce((a, b) => ((b.resetsAt ?? 0) > (a.resetsAt ?? 0) ? b : a));
    const full = keepFree === 0 || last.usedPct + expectedUse(loop, agent, last.window, runs) > 100;
    skip.push(agent);
    why.push({
      reason: `${AGENT_CLI[agent].label}'s ${windowLabel(last.window)} is ${Math.round(last.usedPct)}% used${full ? "" : `, and this loop keeps ${keepFree}% free`}`,
      until: last.resetsAt,
    });
  }
  const first = why.filter((w) => w.until !== undefined).sort((a, b) => a.until! - b.until!)[0] ?? why[0]!;
  return { skip, ...first };
}

/** Plan limits do not matter to a loop that pays by API key, or that has turned waiting off. */
export function watchesLimits(loop: LoopDefinition, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!loop.budget.waitForLimit || loop.billing === "api-key") return false;
  const key = API_KEY_VARS[loop.agent].notice;
  return !(loop.billing === "auto" && key && env[key]);
}
