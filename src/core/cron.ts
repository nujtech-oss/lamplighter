// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

/**
 * Five-field cron (minute hour day-of-month month day-of-week), local time, vixie-cron semantics:
 * when both day fields are restricted, a date matches if either matches. Sunday is 0 or 7.
 * Names (MON, JAN) and extensions (L, W, ?) are not supported, matching Claude Code and VS Code.
 */

interface Field {
  values: Set<number>;
  /** The field was "*" (or "*\/1"), which matters for the day-of-month / day-of-week rule. */
  any: boolean;
}

export interface CronSpec {
  minute: Field;
  hour: Field;
  dom: Field;
  month: Field;
  dow: Field;
}

const RANGES: ReadonlyArray<[number, number, string]> = [
  [0, 59, "minute"],
  [0, 23, "hour"],
  [1, 31, "day of month"],
  [1, 12, "month"],
  [0, 7, "day of week"],
];

function parseField(text: string, min: number, max: number, label: string): Field {
  const values = new Set<number>();
  let any = false;
  for (const part of text.split(",")) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`${label}: "${part}" is not a number, range, list or step`);
    const base = m[1] ?? "";
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) throw new Error(`${label}: step must be 1 or more`);
    let lo: number;
    let hi: number;
    if (base === "*") {
      lo = min;
      hi = max;
      if (step === 1) any = true;
    } else if (base.includes("-")) {
      const [a, b] = base.split("-").map(Number) as [number, number];
      lo = a;
      hi = b;
      if (lo > hi) throw new Error(`${label}: range ${base} runs backwards`);
    } else {
      lo = Number(base);
      hi = m[2] === undefined ? lo : max;
    }
    if (lo < min || hi > max) throw new Error(`${label}: ${part} is outside ${min}-${max}`);
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return { values, any };
}

export function parseCron(expr: string): CronSpec {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`expected 5 fields, got ${parts.length}`);
  const fields = parts.map((p, i) => {
    const [min, max, label] = RANGES[i] as [number, number, string];
    return parseField(p, min, max, label);
  });
  const dow = fields[4] as Field;
  if (dow.values.has(7)) {
    dow.values.delete(7);
    dow.values.add(0);
  }
  return { minute: fields[0]!, hour: fields[1]!, dom: fields[2]!, month: fields[3]!, dow };
}

/** Returns an error message, or undefined when the expression is valid. */
export function validateCron(expr: string): string | undefined {
  try {
    parseCron(expr);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

function dayMatches(spec: CronSpec, d: Date): boolean {
  const domOk = spec.dom.values.has(d.getDate());
  const dowOk = spec.dow.values.has(d.getDay());
  if (spec.dom.any && spec.dow.any) return true;
  if (spec.dom.any) return dowOk;
  if (spec.dow.any) return domOk;
  return domOk || dowOk;
}

/**
 * Next `count` fire times strictly after `from`, in local time.
 * Searches at most ~5 years ahead so impossible dates (Feb 30) end instead of spinning.
 */
export function nextRuns(expr: string, from: Date, count: number): Date[] {
  const spec = parseCron(expr);
  const out: Date[] = [];
  const t = new Date(from.getTime());
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() + 1);
  const limit = from.getTime() + 5 * 366 * 24 * 3600 * 1000;

  while (out.length < count && t.getTime() <= limit) {
    if (!spec.month.values.has(t.getMonth() + 1)) {
      t.setMonth(t.getMonth() + 1, 1);
      t.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(spec, t)) {
      t.setDate(t.getDate() + 1);
      t.setHours(0, 0, 0, 0);
      continue;
    }
    if (!spec.hour.values.has(t.getHours())) {
      t.setHours(t.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!spec.minute.values.has(t.getMinutes())) {
      t.setMinutes(t.getMinutes() + 1, 0, 0);
      continue;
    }
    out.push(new Date(t.getTime()));
    t.setMinutes(t.getMinutes() + 1, 0, 0);
  }
  return out;
}

/** Short plain-English label for common shapes; falls back to the expression itself. */
export function describeCron(expr: string): string {
  if (expr === "manual") return "Manual";
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [mi, h, dom, mon, dow] = p as [string, string, string, string, string];
  const pad = (s: string) => s.padStart(2, "0");
  const time = /^\d+$/.test(mi) && /^\d+$/.test(h) ? `${pad(h)}:${pad(mi)}` : "";
  if (dom === "*" && mon === "*") {
    if (/^\*\/\d+$/.test(mi) && h === "*" && dow === "*") return `Every ${mi.slice(2)} minutes`;
    if (/^\d+$/.test(mi) && h === "*" && dow === "*") return `Hourly at :${pad(mi)}`;
    if (time && dow === "*") return `Daily at ${time}`;
    if (time && dow === "1-5") return `Weekdays at ${time}`;
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    if (time && /^\d$/.test(dow)) return `Weekly on ${days[Number(dow)]} at ${time}`;
  }
  return expr;
}
