// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { AGENT_CLI, resolveCommand, widenedPath } from "./agentPath";
import { API_KEY_VARS, TESTED_VERSIONS } from "./agents";
import { gitVersion } from "./git";
import { preflight } from "./preflight";
import { loadRegistry, SCHEDULER_MARKER } from "./scheduler";
import type { AgentId } from "./types";

export type DoctorLevel = "ok" | "info" | "warn" | "error";

export interface DoctorItem {
  group: "Agents" | "Tools" | "Scheduler" | "Loops";
  level: DoctorLevel;
  label: string;
  detail: string;
  fix?: string;
}

export interface DoctorOptions {
  stateDir: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  resolve?: (command: string) => Promise<string | undefined>;
  /** Runs a program and gives its exit code and output. Injectable for tests. */
  run?: (file: string, args: string[]) => Promise<{ code: number; out: string }>;
}

/** "2.1.352 (Claude Code)" -> [2, 1, 352]. */
export function versionParts(text: string): [number, number, number] | undefined {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : undefined;
}

/** Below 0: `a` is older. Above 0: newer. */
export function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function runProgram(file: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) =>
    execFile(file, args, { timeout: 15_000, env: { ...process.env, PATH: widenedPath() } }, (err, stdout, stderr) => resolve({ code: err ? 1 : 0, out: `${stdout}${stderr}` })),
  );
}

const exists = (p: string) => fs.stat(p).then(() => true, () => false);

function age(ms: number): string {
  const min = Math.round(ms / 60_000);
  return min < 120 ? `${min} minutes` : min < 2880 ? `${Math.round(min / 60)} hours` : `${Math.round(min / 1440)} days`;
}

/** Everything a run or the scheduler depends on, checked for real where that is quick. Changes nothing. */
export async function doctor(o: DoctorOptions): Promise<DoctorItem[]> {
  const env = o.env ?? process.env;
  const now = o.now ?? new Date();
  const resolve = o.resolve ?? resolveCommand;
  const run = o.run ?? runProgram;
  const items: DoctorItem[] = [];

  const agents = await Promise.all(
    (Object.keys(AGENT_CLI) as AgentId[]).map(async (id): Promise<DoctorItem[]> => {
      const cli = AGENT_CLI[id];
      const at = await resolve(cli.command);
      if (!at) return [{ group: "Agents", level: "info", label: cli.label, detail: "not installed", fix: `Optional. ${cli.install}` }];
      const have = versionParts((await run(at, ["--version"])).out);
      const tested = (TESTED_VERSIONS as Partial<Record<AgentId, string>>)[id];
      const want = tested ? versionParts(tested) : undefined;
      const early = id === "claude-code" ? "" : "; early support";
      const out: DoctorItem[] = [];
      if (!have) out.push({ group: "Agents", level: "warn", label: cli.label, detail: `found at ${at}, but it did not report a version${early}`, fix: `Run ${cli.command} once in a terminal to see what it says.` });
      else {
        const diff = want ? compareVersions(have, want) : 0;
        const note = !want ? "" : diff === 0 ? ", the version Lamplighter is tested with" : diff > 0 ? `, newer than the tested ${tested}` : `, older than the tested ${tested}`;
        out.push({ group: "Agents", level: "ok", label: cli.label, detail: `${have.join(".")}${note}${early} (${at})`, fix: diff < 0 ? "Update it if a run fails in an unexpected way." : undefined });
      }
      const key = API_KEY_VARS[id].notice;
      // Only whether it is set. Its value is never read further or shown.
      if (key && env[key]) out.push({ group: "Agents", level: "info", label: key, detail: `is set here, so ${cli.label} may bill that key instead of your plan`, fix: 'Turn on "Use my plan only" in a loop (billing: subscription) to ignore it.' });
      return out;
    }),
  );
  items.push(...agents.flat());
  if (!agents.flat().some((i) => i.level === "ok" || i.level === "warn")) {
    items.push({ group: "Agents", level: "error", label: "No agent", detail: "no agent CLI was found, so no loop can run", fix: `Install one, for example Claude Code: ${AGENT_CLI["claude-code"].install}` });
  }

  const gv = await gitVersion();
  if (!gv) items.push({ group: "Tools", level: "error", label: "git", detail: "not found", fix: "Install git 2.38 or later." });
  else if (gv[0] < 2 || (gv[0] === 2 && gv[1] < 38)) items.push({ group: "Tools", level: "warn", label: "git", detail: `${gv.join(".")} is too old for the conflict check`, fix: "Update to git 2.38 or later." });
  else items.push({ group: "Tools", level: "ok", label: "git", detail: gv.join(".") });
  const gh = await resolve("gh");
  if (!gh) items.push({ group: "Tools", level: "info", label: "GitHub CLI", detail: "not installed", fix: "Optional, for opening pull requests: https://cli.github.com" });
  else if ((await run(gh, ["auth", "status"])).code === 0) items.push({ group: "Tools", level: "ok", label: "GitHub CLI", detail: `signed in (${gh})` });
  else items.push({ group: "Tools", level: "warn", label: "GitHub CLI", detail: "found, but not signed in or offline", fix: "Run gh auth login." });

  const reg = await loadRegistry(path.join(o.stateDir, "registry.json"));
  const marker = await fs.readFile(path.join(o.stateDir, SCHEDULER_MARKER), "utf8").then((t) => JSON.parse(t) as { installedAt?: string; node?: string; cli?: string }, () => undefined);
  let scheduled = 0;
  const loops: DoctorItem[] = [];
  for (const repo of reg.repos) {
    if (!(await exists(repo))) {
      loops.push({ group: "Loops", level: "warn", label: repo, detail: "is registered but no longer exists", fix: `lamp unregister "${repo}"` });
      continue;
    }
    const dir = path.join(repo, ".lamplighter");
    for (const f of (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith(".loop.md")).sort()) {
      const r = await preflight(path.join(dir, f), { resolve });
      const on = r.loop ? r.loop.enabled : true;
      if (r.loop?.enabled && r.loop.schedule !== "manual") scheduled++;
      const worst = r.issues.find((i) => i.level === "error") ?? r.issues.find((i) => i.level === "warn");
      const label = `${path.basename(repo)}/${f.replace(/\.loop\.md$/, "")}`;
      if (worst) loops.push({ group: "Loops", level: worst.level === "error" && on ? "error" : "warn", label, detail: worst.message, fix: worst.fix });
      else loops.push({ group: "Loops", level: "ok", label, detail: on ? "ready" : "ready, paused" });
    }
  }

  if (!marker) {
    items.push({ group: "Scheduler", level: scheduled ? "warn" : "info", label: "Scheduler", detail: scheduled ? `off, so ${scheduled} scheduled loop${scheduled === 1 ? "" : "s"} will not run by ${scheduled === 1 ? "itself" : "themselves"}` : "off", fix: "Turn it on in the editor's status bar, or with lamp install." });
  } else {
    const missing: string[] = [];
    for (const p of [marker.node, marker.cli]) if (p && !(await exists(p))) missing.push(p);
    // Every tick stamps each loop it looked at, so the newest stamp is the last time the job ran.
    const last = Math.max(0, ...Object.values(reg.lastChecked).map((t) => Date.parse(t) || 0));
    const since = now.getTime() - Math.max(last, Date.parse(marker.installedAt ?? "") || 0);
    if (missing.length) items.push({ group: "Scheduler", level: "error", label: "Scheduler", detail: `on, but ${missing.join(" and ")} is gone, so it cannot start`, fix: "Turn the scheduler off and on again." });
    else if (scheduled && since > 5 * 60_000) items.push({ group: "Scheduler", level: "warn", label: "Scheduler", detail: `on, but it has not run for ${age(since)}`, fix: "Normal right after the computer wakes. Otherwise turn the scheduler off and on again." });
    else items.push({ group: "Scheduler", level: "ok", label: "Scheduler", detail: `on, ${reg.repos.length} repo${reg.repos.length === 1 ? "" : "s"} registered` });
  }
  if (!loops.length) loops.push({ group: "Loops", level: "info", label: "Loops", detail: "none in a registered repo", fix: "Create one in the editor, then run lamp register in its repo." });
  return [...items, ...loops];
}
