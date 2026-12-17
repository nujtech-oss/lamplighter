// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentId } from "./types";

/** The command each agent CLI installs, and where to get it when it is missing. */
export const AGENT_CLI: Record<AgentId, { command: string; label: string; install: string }> = {
  "claude-code": { command: "claude", label: "Claude Code", install: "npm install -g @anthropic-ai/claude-code, then run claude once to sign in" },
  codex: { command: "codex", label: "Codex CLI", install: "npm install -g @openai/codex, then run codex once to sign in" },
  copilot: { command: "copilot", label: "GitHub Copilot CLI", install: "npm install -g @github/copilot, then run copilot once to sign in" },
  cursor: { command: "cursor-agent", label: "Cursor CLI", install: "curl https://cursor.com/install -fsS | bash" },
};

export interface ResolveOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  isFile?: (p: string) => Promise<boolean>;
  listDir?: (p: string) => Promise<string[]>;
}

async function isExecutableFile(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

async function listDir(p: string): Promise<string[]> {
  try {
    return await fs.readdir(p);
  } catch {
    return [];
  }
}

/**
 * Find an agent CLI the way a person's terminal would, even when Lamplighter runs from the OS scheduler
 * or from the editor, whose PATH is often shorter than a login shell's. Order:
 * 1. LAMPLIGHTER_<COMMAND>_PATH, for example LAMPLIGHTER_CLAUDE_PATH
 * 2. every folder on PATH
 * 3. the places installers and version managers usually put it (Claude's local install, Homebrew, npm, nvm, Volta, Bun)
 */
export async function resolveCommand(command: string, opts: ResolveOptions = {}): Promise<string | undefined> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const isFile = opts.isFile ?? isExecutableFile;
  const ls = opts.listDir ?? listDir;
  // Paths follow the target platform, not the host's, so a caller (or a test) can ask about the other OS.
  const p = platform === "win32" ? path.win32 : path.posix;
  const sep = platform === "win32" ? ";" : ":";
  const exts = platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];

  const override = env[`LAMPLIGHTER_${command.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_PATH`];
  if (override && (await isFile(override))) return override;

  const dirs = (env.PATH ?? env.Path ?? "").split(sep).filter(Boolean);
  if (platform === "win32") {
    const appData = env.APPDATA ?? p.join(home, "AppData", "Roaming");
    dirs.push(p.join(appData, "npm"), p.join(home, ".local", "bin"));
  } else {
    dirs.push(
      p.join(home, ".claude", "local"),
      p.join(home, ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      p.join(home, ".npm-global", "bin"),
      p.join(home, ".volta", "bin"),
      p.join(home, ".bun", "bin"),
      p.join(home, ".cursor", "bin"),
    );
    // nvm: newest Node version first.
    const nvm = p.join(env.NVM_DIR ?? p.join(home, ".nvm"), "versions", "node");
    const versions = (await ls(nvm)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) dirs.push(p.join(nvm, v, "bin"));
  }
  for (const dir of [...new Set(dirs)]) {
    for (const ext of exts) {
      const candidate = p.join(dir, command + ext);
      if (await isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** A PATH for child processes that also covers the usual install folders, so agents can find node, git and gh. */
export function widenedPath(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), platform = process.platform): string {
  const sep = platform === "win32" ? ";" : ":";
  const current = (env.PATH ?? env.Path ?? "").split(sep).filter(Boolean);
  const extra = platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", path.posix.join(home, ".local", "bin"), path.posix.join(home, ".claude", "local"), "/usr/bin", "/bin"];
  return [...new Set([...current, ...extra])].join(sep);
}
