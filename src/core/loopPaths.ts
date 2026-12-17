// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import * as path from "node:path";

/** Archived loops live in `.lamplighter/archive/`. The scheduler reads only `.lamplighter/*.loop.md`, so they never run. */
export const ARCHIVE_DIR = "archive";

export type LoopLocation = "active" | "archived" | "other";

/** Where a `*.loop.md` file sits: a live loop, an archived one, or somewhere Lamplighter does not manage. */
export function loopLocation(file: string): LoopLocation {
  if (!file.endsWith(".loop.md")) return "other";
  const dir = path.dirname(file);
  if (path.basename(dir) === ".lamplighter") return "active";
  if (path.basename(dir) === ARCHIVE_DIR && path.basename(path.dirname(dir)) === ".lamplighter") return "archived";
  return "other";
}

/** The `.lamplighter` folder that owns a live or archived loop file. */
export function lamplighterDir(file: string): string {
  const dir = path.dirname(file);
  return loopLocation(file) === "archived" ? path.dirname(dir) : dir;
}

/**
 * Where to move a live loop when it is archived: `archive/<name>.loop.md`, or `<name>-2`, `<name>-3`... when an
 * older archived loop already has that name.
 */
export async function archiveTarget(file: string, exists: (p: string) => Promise<boolean>): Promise<string> {
  const dir = path.join(lamplighterDir(file), ARCHIVE_DIR);
  const base = path.basename(file, ".loop.md");
  for (let n = 1; ; n++) {
    const candidate = path.join(dir, `${n === 1 ? base : `${base}-${n}`}.loop.md`);
    if (!(await exists(candidate))) return candidate;
  }
}

/** Where an archived loop goes back to. The caller refuses when a live loop already has that name. */
export function restoreTarget(file: string): string {
  return path.join(lamplighterDir(file), path.basename(file));
}
