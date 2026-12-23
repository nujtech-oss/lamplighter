// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { validateCron } from "./cron";
import { defaultBase } from "./git";
import { HIDDEN_UNICODE } from "./guards";
import { parseLoopFile, serializeLoop, splitFrontmatter, updateLoopText } from "./loopFile";
import type { LoopDefinition } from "./types";

/**
 * Bringing other schedulers' tasks into Lamplighter as loops. The other tool's file is never changed.
 *
 * VS Code `.automation.md` (checked Dec 2026 against code.visualstudio.com/docs/agents/run/automations
 * and the agent plugin reference): YAML frontmatter with `version` (1, or 2 with disableConditions),
 * `id` (lowercase, digits, dots, dashes, max 64), `name`, optional `description`, and `schedule` as
 * `{ kind: manual }`, `{ kind: hourly }` or `{ kind: cron, expression, timeZone: local }`. An end date is
 * `disableConditions: [{ kind: afterDate, date: <ISO 8601 with zone> }]`. The body is the prompt.
 * Workspace, agent, model, permissions and enabled state are never in the file: the importer picks them.
 */
export interface AutomationFile {
  id: string;
  name: string;
  description: string;
  /** Lamplighter form: five-field numeric cron, or "manual". */
  schedule: string;
  /** YYYY-MM-DD in local time, or "". */
  endDate: string;
  prompt: string;
  warnings: string[];
}

const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** "0 9,17 * * MON-FRI" -> "0 9,17 * * 1-5". Lamplighter's cron reads numbers only. */
export function normalizeCronNames(expr: string): string {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return expr.trim();
  f[3] = f[3]!.replace(/[A-Za-z]{3}/g, (m) => {
    const i = MONTH_NAMES.indexOf(m.toUpperCase());
    return i >= 0 ? String(i + 1) : m;
  });
  f[4] = f[4]!.replace(/[A-Za-z]{3}/g, (m) => {
    const i = DAY_NAMES.indexOf(m.toUpperCase());
    return i >= 0 ? String(i) : m;
  });
  return f.join(" ");
}

/** A name Lamplighter accepts: lowercase letters, digits and dashes, at most 63 characters. */
export function slugify(text: string, fallback = "imported"): string {
  const s = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  return s || fallback;
}

function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function parseAutomation(text: string, fileName = ""): { automation?: AutomationFile; errors: string[] } {
  const parts = splitFrontmatter(text);
  if (!parts) return { errors: ["missing YAML frontmatter"] };
  let fm: Record<string, unknown>;
  try {
    fm = (parseYaml(parts.frontmatter) ?? {}) as Record<string, unknown>;
  } catch (e) {
    return { errors: [`frontmatter is not valid YAML: ${(e as Error).message}`] };
  }
  const errors: string[] = [];
  const warnings: string[] = [];
  const version = fm.version ?? 1;
  if (version !== 1 && version !== 2) errors.push(`automation file version ${String(version)} is not supported (1 or 2)`);
  const base = fileName.replace(/\.automation\.md$/, "");
  const id = typeof fm.id === "string" ? fm.id : base;
  const name = typeof fm.name === "string" ? fm.name : id;

  let schedule = "manual";
  const sch = fm.schedule;
  if (sch && typeof sch === "object") {
    const s = sch as Record<string, unknown>;
    if (s.kind === "manual") schedule = "manual";
    else if (s.kind === "hourly") schedule = "0 * * * *";
    else if (s.kind === "cron") {
      if (s.timeZone !== undefined && s.timeZone !== "local") errors.push(`time zone "${String(s.timeZone)}" is not supported; only local time is`);
      schedule = normalizeCronNames(String(s.expression ?? ""));
    } else errors.push(`schedule kind "${String(s.kind)}" is not supported`);
  } else if (typeof sch === "string") {
    // Older exports and hand-written files.
    schedule = sch === "manual" || sch === "hourly" ? (sch === "hourly" ? "0 * * * *" : "manual") : normalizeCronNames(sch);
  }
  if (schedule !== "manual") {
    const err = validateCron(schedule);
    if (err) errors.push(`schedule: ${err}`);
  }

  let endDate = "";
  if (Array.isArray(fm.disableConditions)) {
    for (const c of fm.disableConditions as Record<string, unknown>[]) {
      if (c?.kind === "afterDate" && typeof c.date === "string") {
        const d = new Date(c.date);
        if (Number.isNaN(d.getTime())) errors.push(`disableConditions: "${c.date}" is not a date`);
        else {
          endDate = localDate(d);
          if (d.getHours() !== 23 || d.getMinutes() < 59) warnings.push(`VS Code stops at ${d.toLocaleString()}; Lamplighter stops at the end of ${endDate}`);
        }
      } else warnings.push(`disable condition "${String(c?.kind)}" ignored`);
    }
  }
  const prompt = parts.body.trim();
  if (!prompt) errors.push("the prompt is empty");
  if (errors.length) return { errors };
  return { automation: { id, name, description: typeof fm.description === "string" ? fm.description : "", schedule, endDate, prompt, warnings }, errors };
}

export interface ImportedLoop {
  name: string;
  text: string;
  warnings: string[];
}

/** Defaults for a loop made from another tool's task. It starts paused, like VS Code's own import. */
export interface ImportDefaults {
  name?: string;
  agent?: LoopDefinition["agent"];
}

/** Build loop text from parts, through the parser so every default and check is the usual one. */
export function loopTextFrom(parts: { name: string; description: string; schedule: string; endDate: string; prompt: string; source: string }, d: ImportDefaults = {}): string {
  const draft = `---\nversion: 1\nname: ${slugify(d.name ?? parts.name)}\nschedule: manual\n---\n${parts.prompt}\n`;
  const r = parseLoopFile(draft);
  if (!r.loop) throw new Error(r.errors.join("; "));
  const loop: LoopDefinition = {
    ...r.loop,
    description: parts.description || `Imported from ${parts.source}`,
    schedule: parts.schedule,
    endDate: parts.endDate,
    agent: d.agent ?? "claude-code",
    // Start paused: review agent, permissions and git settings before it fires on its own.
    enabled: false,
  };
  const text = serializeLoop(loop);
  const check = parseLoopFile(text);
  if (!check.loop) throw new Error(check.errors.join("; "));
  return text;
}

export function automationToLoopText(a: AutomationFile, d: ImportDefaults = {}): string {
  return loopTextFrom({ name: a.id || a.name, description: a.description || a.name, schedule: a.schedule, endDate: a.endDate, prompt: a.prompt, source: "a VS Code automation" }, d);
}

/**
 * Tasks from JSON schedulers. claude-code-scheduler (schema checked Dec 2026) keeps
 * `tasks: [{ name, description, enabled, trigger: { type: "cron", expression, timezone }, execution: { command, workingDirectory } }]`.
 * Claude Code's own `.claude/scheduled_tasks.json` is not documented, so flat key names are accepted as well,
 * and what could not be read is said.
 */
export interface JsonTask {
  name: string;
  description: string;
  /** Lamplighter form: five-field numeric cron, or "manual". */
  schedule: string;
  prompt: string;
  enabled: boolean;
  warnings: string[];
}

export function jsonTasks(text: string): JsonTask[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const list = [data, d.tasks, d.schedules].find((x): x is unknown[] => Array.isArray(x)) ?? [];
  const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const pick = (t: Record<string, unknown>, keys: string[]) => keys.map((k) => t[k]).find((v): v is string => typeof v === "string" && v.trim() !== "");
  return list
    .filter((t): t is Record<string, unknown> => !!t && typeof t === "object")
    .map((t, i) => {
      const warnings: string[] = [];
      const trigger = obj(t.trigger);
      const execution = obj(t.execution);
      const rawCron = pick(trigger, ["expression"]) ?? pick(t, ["cron", "schedule", "cronExpression", "expression"]) ?? "";
      let schedule = rawCron ? normalizeCronNames(rawCron) : "manual";
      if (schedule !== "manual" && validateCron(schedule)) {
        warnings.push(`schedule "${rawCron}" is not five-field cron, so the loop is manual; set when it runs`);
        schedule = "manual";
      }
      const zone = pick(trigger, ["timezone"]) ?? pick(t, ["timezone"]);
      if (zone && zone !== "local" && schedule !== "manual") warnings.push(`the original used the ${zone} time zone; Lamplighter uses this computer's, so check the time`);
      const folder = pick(execution, ["workingDirectory"]);
      if (folder && folder !== ".") warnings.push(`the original ran in ${folder}; the loop runs at the top of the repo`);
      const prompt = pick(execution, ["command"]) ?? pick(t, ["prompt", "task", "command", "message", "instructions"]) ?? "";
      const name = pick(t, ["name", "title", "id"]) ?? (prompt ? prompt.split(/\s+/).slice(0, 5).join(" ") : `task ${i + 1}`);
      return { name, description: pick(t, ["description"]) ?? "", schedule, prompt, enabled: t.enabled !== false && t.disabled !== true, warnings };
    });
}

export function jsonTaskToLoopText(t: JsonTask, source: string, d: ImportDefaults = {}): string {
  if (!t.prompt) throw new Error(`"${t.name}" has no prompt to import`);
  return loopTextFrom({ name: t.name, description: t.description, schedule: t.schedule, endDate: "", prompt: t.prompt, source }, d);
}

/**
 * Claude Desktop local task: `scheduled-tasks/<name>/SKILL.md`, frontmatter (name, description) and the
 * prompt as body. The schedule lives inside Desktop, so the loop starts manual.
 */
export function desktopTaskToLoopText(dirName: string, text: string, d: ImportDefaults = {}): string {
  const parts = splitFrontmatter(text);
  let fm: Record<string, unknown> = {};
  try {
    fm = parts ? ((parseYaml(parts.frontmatter) ?? {}) as Record<string, unknown>) : {};
  } catch {
    /* use defaults */
  }
  const prompt = (parts ? parts.body : text).trim();
  if (!prompt) throw new Error("the task's SKILL.md has no prompt");
  return loopTextFrom(
    { name: typeof fm.name === "string" ? fm.name : dirName, description: typeof fm.description === "string" ? fm.description : "", schedule: "manual", endDate: "", prompt, source: "a Claude Desktop task (set the schedule here)" },
    d,
  );
}

/** Any supported file, by its name. Returns one loop per task in the file (or the one asked for). */
export function importLoops(file: string, text: string, opts: ImportDefaults & { taskIndex?: number } = {}): ImportedLoop[] {
  const base = file.split(/[\\/]/).pop() ?? file;
  const out = (t: string, warnings: string[] = []) => {
    const loop = parseLoopFile(t).loop!;
    // Someone else's file: text that can't be seen could tell the agent anything.
    const hidden = HIDDEN_UNICODE.test(loop.prompt) ? ["the task contains invisible characters; read it as text before you run it"] : [];
    return { name: loop.name, text: t, warnings: [...warnings, ...hidden] };
  };
  if (base.endsWith(".automation.md")) {
    const r = parseAutomation(text, base);
    if (!r.automation) throw new Error(r.errors.join("; "));
    return [out(automationToLoopText(r.automation, opts), r.automation.warnings)];
  }
  if (base === "SKILL.md") {
    const dir = file.split(/[\\/]/).slice(-2, -1)[0] ?? "desktop-task";
    return [out(desktopTaskToLoopText(dir, text, opts), ["Claude Desktop keeps this task's schedule; set one in the loop form"])];
  }
  if (base.endsWith(".json")) {
    const source = base === "schedules.json" ? "claude-code-scheduler" : "a Claude Code scheduled task";
    const tasks = jsonTasks(text);
    if (!tasks.length) throw new Error(`no tasks found in ${base}`);
    const chosen = opts.taskIndex === undefined ? tasks : [tasks[opts.taskIndex]].filter((t): t is JsonTask => !!t);
    if (!chosen.length) throw new Error(`there is no task ${opts.taskIndex} in ${base}`);
    const usable = chosen.filter((t) => t.prompt);
    if (!usable.length) throw new Error(`${base} has no prompt to import`);
    return usable.map((t) => out(jsonTaskToLoopText(t, source, usable.length === 1 ? opts : { agent: opts.agent }), t.warnings));
  }
  throw new Error(`${base}: Lamplighter imports *.automation.md, Claude Desktop SKILL.md and scheduler .json files`);
}

/** Write imported loops into a repo's `.lamplighter` folder, under a free name each. Nothing is overwritten. */
export async function saveImported(repo: string, loops: ImportedLoop[]): Promise<{ name: string; file: string; warnings: string[] }[]> {
  const dir = path.join(repo, ".lamplighter");
  await fs.mkdir(dir, { recursive: true });
  const base = await defaultBase(repo);
  const out: { name: string; file: string; warnings: string[] }[] = [];
  for (const l of loops) {
    for (let i = 1; ; i++) {
      const name = i === 1 ? l.name : `${l.name.slice(0, 60)}-${i}`;
      const file = path.join(dir, `${name}.loop.md`);
      const text = updateLoopText(l.text, [
        { path: ["name"], value: name },
        { path: ["baseBranch"], value: base },
      ]);
      try {
        await fs.writeFile(file, text, { flag: "wx" });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw e;
      }
      out.push({ name, file, warnings: l.warnings });
      break;
    }
  }
  return out;
}
