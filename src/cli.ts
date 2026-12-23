#!/usr/bin/env node
// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describeCron, nextRuns } from "./core/cron";
import { repoRoot } from "./core/git";
import type { LiveStep } from "./core/liveLog";
import { discover, SOURCE_LABELS } from "./core/inventory";
import { parseLoopFile } from "./core/loopFile";
import { conflictFollowUp, runLoop } from "./core/runner";
import { RunLog } from "./core/runLog";
import { resolveCommand, widenedPath } from "./core/agentPath";
import { dueLoops, JOB_LABEL, launchdPlist, loadRegistry, saveRegistry, SCHEDULER_MARKER, systemdUnits, windowsTickCmd } from "./core/scheduler";

const HOME = os.homedir();
const STATE_DIR = process.env.LAMPLIGHTER_HOME || path.join(HOME, ".lamplighter");
const REGISTRY = path.join(STATE_DIR, "registry.json");
const log = new RunLog(path.join(STATE_DIR, "runs"));

const HELP = `lamp: Lamplighter command line

  lamp register [repo]        Let the scheduler run this repo's loops (default: current repo)
  lamp unregister [repo]      Stop scheduling this repo's loops
  lamp list                   Every scheduled agent task Lamplighter can find
  lamp next <loop>            Next 5 run times for a loop
  lamp run <loop> [--ticket T] Run a loop now, with all guards
  lamp fix <run-id>           Follow-up run that resolves the conflicts a held run reported
  lamp stop <run-id>          Stop a run that is going; its partial work is kept
  lamp runs                   Recent runs
  lamp install | uninstall    Add or remove the per-minute OS job (launchd, systemd, Task Scheduler)
  lamp tick                   What the OS job calls: start every loop that is due
  lamp status                 Scheduler state and registered repos, as JSON
`;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function currentRepo(dir = process.cwd()): Promise<string> {
  try {
    return await repoRoot(dir);
  } catch {
    throw new Error(`${dir} is not inside a git repository`);
  }
}

async function loopPath(repo: string, name: string): Promise<string> {
  const file = name.endsWith(".loop.md") ? path.resolve(name) : path.join(repo, ".lamplighter", `${name}.loop.md`);
  await fs.access(file).catch(() => {
    throw new Error(`no loop file at ${file}`);
  });
  return file;
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, (err, _o, stderr) => (err ? reject(new Error(`${cmd} ${args.join(" ")}: ${String(stderr).trim() || err.message}`)) : resolve())),
  );
}

/** Ctrl+C stops the agent and records the run as stopped. A second Ctrl+C leaves at once. */
function stopSignal(): AbortSignal {
  const c = new AbortController();
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(s, () => {
      if (c.signal.aborted) process.exit(130);
      c.abort();
    });
  }
  return c.signal;
}

const STEP_MARK: Record<LiveStep["kind"], string> = { say: "  ", do: "> ", blocked: "! ", done: "= ", error: "x ", raw: "  " };

/** Steps go to stderr, and only for a person at a terminal: stdout stays the run's one-line result. */
function printStep(s: LiveStep): void {
  if (process.stderr.isTTY) process.stderr.write(`${STEP_MARK[s.kind]}${s.text}\n`);
}

async function withTickLock(fn: () => Promise<void>): Promise<void> {
  await fs.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
  const lock = path.join(STATE_DIR, "tick.lock");
  try {
    const st = await fs.stat(lock);
    if (Date.now() - st.mtimeMs < 10 * 60 * 1000) return; // another tick is still working
  } catch {
    /* no lock */
  }
  await fs.writeFile(lock, String(process.pid));
  try {
    await fn();
  } finally {
    await fs.rm(lock, { force: true });
  }
}

async function main(): Promise<void> {
  const [cmd, a1] = process.argv.slice(2);
  switch (cmd) {
    case "register":
    case "unregister": {
      const repo = await currentRepo(a1 ? path.resolve(a1) : undefined);
      const reg = await loadRegistry(REGISTRY);
      reg.repos = cmd === "register" ? [...new Set([...reg.repos, repo])] : reg.repos.filter((r) => r !== repo);
      await saveRegistry(REGISTRY, reg);
      console.log(`${cmd === "register" ? "Registered" : "Unregistered"} ${repo}`);
      return;
    }
    case "list": {
      const reg = await loadRegistry(REGISTRY);
      const cwdRepo = await currentRepo().catch(() => undefined);
      const entries = await discover({
        workspaces: [...new Set([...(cwdRepo ? [cwdRepo] : []), ...reg.repos])],
        home: HOME,
        claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
        scanClaudeDesktop: true,
        scanClaudeCode: true,
        scanVSCodeAutomations: true,
      });
      for (const e of entries) {
        console.log(`${SOURCE_LABELS[e.source].padEnd(22)} ${e.name.padEnd(28)} ${(e.schedule || "(schedule kept elsewhere)").padEnd(26)} ${e.warnings[0] ?? ""}`);
      }
      if (!entries.length) console.log("No scheduled agent tasks found.");
      return;
    }
    case "next": {
      if (!a1) throw new Error("usage: lamp next <loop>");
      const file = await loopPath(await currentRepo(), a1);
      const r = parseLoopFile(await fs.readFile(file, "utf8"), a1);
      if (!r.loop) throw new Error(r.errors.join("; "));
      if (r.loop.schedule === "manual") return void console.log(`${r.loop.name} runs only when started by hand.`);
      console.log(`${r.loop.name}: ${describeCron(r.loop.schedule)}`);
      for (const d of nextRuns(r.loop.schedule, new Date(), 5)) console.log(`  ${d.toLocaleString()}`);
      return;
    }
    case "run": {
      if (!a1) throw new Error("usage: lamp run <loop>");
      const repo = arg("--repo") ? path.resolve(arg("--repo")!) : await currentRepo();
      const rec = await runLoop({ repoRoot: repo, loopFile: await loopPath(repo, a1), log, ticket: arg("--ticket"), signal: stopSignal(), onStep: printStep });
      console.log(`${rec.loop} ${rec.id}: ${rec.status}${rec.reason ? `: ${rec.reason}` : ""}`);
      for (const f of rec.guardFindings ?? []) console.log(`  ${f.severity === "block" ? "BLOCK" : "warn "} ${f.guard}: ${f.message}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}`);
      if (rec.branch) console.log(`  branch ${rec.branch}`);
      process.exitCode = rec.status === "failed" ? 1 : 0;
      return;
    }
    case "fix": {
      const held = (await log.recent()).find((r) => r.id === a1);
      if (!held) throw new Error(`no run ${a1}`);
      if (!conflictFollowUp(held)) throw new Error(`run ${a1} has no conflicts to fix`);
      const repo = await currentRepo();
      const rec = await runLoop({ repoRoot: repo, loopFile: await loopPath(repo, held.loop), log, fixOf: held, signal: stopSignal(), onStep: printStep });
      console.log(`${rec.loop} ${rec.id}: ${rec.status}${rec.reason ? `: ${rec.reason}` : ""}`);
      return;
    }
    case "stop": {
      if (!a1) throw new Error("usage: lamp stop <run-id>");
      await log.closeStale(new Date());
      const rec = (await log.recent()).find((r) => r.id === a1);
      if (!rec) throw new Error(`no run ${a1}`);
      if (rec.status !== "running") throw new Error(`run ${a1} is not running (${rec.status})`);
      await log.requestStop(a1);
      console.log(`Stopping ${rec.loop}. What it changed so far stays in its working copy.`);
      return;
    }
    case "runs": {
      for (const r of (await log.recent()).slice(0, 30)) {
        const cost = r.costUsd !== undefined ? ` $${r.costUsd.toFixed(2)}` : "";
        console.log(`${r.startedAt.slice(0, 16).replace("T", " ")}  ${r.id}  ${r.loop.padEnd(24)} ${r.status.padEnd(9)}${cost}  ${r.reason ?? ""}`);
      }
      return;
    }
    case "tick": {
      await withTickLock(async () => {
        const reg = await loadRegistry(REGISTRY);
        const due = await dueLoops(reg, new Date());
        await saveRegistry(REGISTRY, reg);
        for (const d of due) {
          // Each run is its own detached process, so one long loop never delays the others.
          const child = spawn(process.execPath, [__filename, "run", d.loopFile, "--repo", d.repo], { detached: true, stdio: "ignore", cwd: d.repo });
          child.unref();
          console.log(`${new Date().toISOString()} started ${d.name}${d.catchUp ? " (catch-up)" : ""}`);
        }
      });
      return;
    }
    case "status": {
      const reg = await loadRegistry(REGISTRY);
      const marker = await fs.readFile(path.join(STATE_DIR, SCHEDULER_MARKER), "utf8").then((t) => JSON.parse(t) as unknown, () => undefined);
      console.log(JSON.stringify({ schedulerOn: !!marker, scheduler: marker, repos: reg.repos }, null, 2));
      return;
    }
    case "install":
    case "uninstall": {
      const install = cmd === "install";
      // A stable copy of this CLI, so editor updates (which move the extension folder) never break the job.
      const binDir = path.join(STATE_DIR, "bin");
      const cli = path.join(binDir, "lamp.js");
      // Prefer a real Node; inside the editor, fall back to the editor's own runtime in Node mode.
      const realNode = await resolveCommand(process.platform === "win32" ? "node.exe" : "node");
      const node = realNode ?? process.execPath;
      const env: Record<string, string> = { PATH: widenedPath(), LAMPLIGHTER_HOME: STATE_DIR };
      if (!realNode) env.ELECTRON_RUN_AS_NODE = "1";
      if (install) {
        await fs.mkdir(binDir, { recursive: true, mode: 0o700 });
        if (path.resolve(__filename) !== path.resolve(cli)) await fs.copyFile(__filename, cli);
      }
      if (process.platform === "darwin") {
        const plist = path.join(HOME, "Library", "LaunchAgents", `${JOB_LABEL}.plist`);
        await run("launchctl", ["bootout", `gui/${process.getuid?.() ?? 501}`, plist]).catch(() => undefined);
        if (install) {
          await fs.mkdir(path.dirname(plist), { recursive: true });
          await fs.writeFile(plist, launchdPlist(node, cli, STATE_DIR, env));
          await run("launchctl", ["bootstrap", `gui/${process.getuid?.() ?? 501}`, plist]);
        } else await fs.rm(plist, { force: true });
      } else if (process.platform === "linux") {
        const dir = path.join(HOME, ".config", "systemd", "user");
        if (install) {
          const units = systemdUnits(node, cli, env);
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, "lamplighter.service"), units.service);
          await fs.writeFile(path.join(dir, "lamplighter.timer"), units.timer);
          await run("systemctl", ["--user", "daemon-reload"]);
          await run("systemctl", ["--user", "enable", "--now", "lamplighter.timer"]);
        } else {
          await run("systemctl", ["--user", "disable", "--now", "lamplighter.timer"]).catch(() => undefined);
          await fs.rm(path.join(dir, "lamplighter.service"), { force: true });
          await fs.rm(path.join(dir, "lamplighter.timer"), { force: true });
        }
      } else if (process.platform === "win32") {
        const wrapper = path.join(binDir, "lamp-tick.cmd");
        if (install) {
          await fs.writeFile(wrapper, windowsTickCmd(node, cli, env));
          await run("schtasks", ["/Create", "/F", "/SC", "MINUTE", "/MO", "1", "/TN", "Nujtech Lamplighter", "/TR", `"${wrapper}"`]);
        } else await run("schtasks", ["/Delete", "/F", "/TN", "Nujtech Lamplighter"]).catch(() => undefined);
      } else throw new Error(`no scheduler support for ${process.platform}`);
      const marker = path.join(STATE_DIR, SCHEDULER_MARKER);
      if (install) await fs.writeFile(marker, JSON.stringify({ installedAt: new Date().toISOString(), node, cli }, null, 2));
      else await fs.rm(marker, { force: true });
      console.log(install ? "Lamplighter will check for due loops every minute." : "Lamplighter scheduler removed.");
      return;
    }
    default:
      console.log(HELP);
  }
}

main().catch((e: unknown) => {
  console.error(`lamp: ${(e as Error).message}`);
  process.exitCode = 1;
});
