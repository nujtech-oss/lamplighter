// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

/** The schedule choices the loop editor shows, and how they map to five-field cron. */
export type SchedulePreset =
  | { kind: "manual" }
  | { kind: "hourly"; minute: number }
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string }
  | { kind: "weekly"; time: string; days: number[] }
  | { kind: "custom"; cron: string };

const pad = (n: number) => String(n).padStart(2, "0");

function timeOf(min: string, hour: string): string | undefined {
  if (!/^\d{1,2}$/.test(min) || !/^\d{1,2}$/.test(hour)) return undefined;
  const m = Number(min);
  const h = Number(hour);
  return m < 60 && h < 24 ? `${pad(h)}:${pad(m)}` : undefined;
}

export function presetFromCron(schedule: string): SchedulePreset {
  const s = schedule.trim();
  if (!s || s === "manual") return { kind: "manual" };
  const f = s.split(/\s+/);
  if (f.length !== 5) return { kind: "custom", cron: s };
  const [min, hour, dom, mon, dow] = f as [string, string, string, string, string];
  if (dom !== "*" || mon !== "*") return { kind: "custom", cron: s };
  if (hour === "*" && dow === "*" && /^\d{1,2}$/.test(min) && Number(min) < 60) return { kind: "hourly", minute: Number(min) };
  const time = timeOf(min, hour);
  if (!time) return { kind: "custom", cron: s };
  if (dow === "*") return { kind: "daily", time };
  if (dow === "1-5") return { kind: "weekdays", time };
  if (/^[0-6](,[0-6])*$/.test(dow)) return { kind: "weekly", time, days: [...new Set(dow.split(",").map(Number))].sort() };
  return { kind: "custom", cron: s };
}

export function cronFromPreset(p: SchedulePreset): string {
  const hm = (t: string) => {
    const [h, m] = t.split(":").map(Number);
    return `${m ?? 0} ${h ?? 0}`;
  };
  switch (p.kind) {
    case "manual":
      return "manual";
    case "hourly":
      return `${p.minute} * * * *`;
    case "daily":
      return `${hm(p.time)} * * *`;
    case "weekdays":
      return `${hm(p.time)} * * 1-5`;
    case "weekly":
      return `${hm(p.time)} * * ${(p.days.length ? p.days : [1]).join(",")}`;
    case "custom":
      return p.cron.trim() || "manual";
  }
}
