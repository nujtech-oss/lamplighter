// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

/** Template text that means the loop was never filled in. Older builds used longer variants of the prompt. */
export const PLACEHOLDER_PROMPT = /^\s*Describe the task here\b/;
export const PLACEHOLDER_DESCRIPTION = "What this loop does, in one line";

/** Ready-made loops offered by "New loop". Each one is safe by default: nothing is pushed. */
export interface LoopTemplate {
  id: string;
  label: string;
  detail: string;
  schedule: string;
  permissions: "read-only" | "edit" | "full";
  allowCommands: string[];
  prompt: string;
}

export const TEMPLATES: LoopTemplate[] = [
  {
    id: "fix-tests",
    label: "Fix failing tests every night",
    detail: "Weekdays at 02:00. Runs the tests, fixes what fails, commits to a review branch.",
    schedule: "0 2 * * 1-5",
    permissions: "edit",
    allowCommands: ["npm test", "npm run test", "pnpm test", "yarn test", "pytest", "go test", "cargo test"],
    prompt:
      "Run the project's test suite. If any tests fail, find the cause and fix the code (not the tests, unless a test is clearly wrong).\n" +
      "Run the tests again to confirm. Finish with a short summary: what failed, why, and what you changed.\n" +
      "If everything passes, change nothing and say so.",
  },
  {
    id: "deps",
    label: "Review dependency updates weekly",
    detail: "Mondays at 07:00. Updates minor and patch versions, checks the build, explains each change.",
    schedule: "0 7 * * 1",
    permissions: "edit",
    allowCommands: ["npm outdated", "npm install", "npm test", "npm run build"],
    prompt:
      "Update dependencies to their latest minor and patch versions only (no major upgrades).\n" +
      "Run the build and tests after updating. If something breaks, revert that one dependency.\n" +
      "Finish with a table: package, old version, new version, and anything notable in its changelog.",
  },
  {
    id: "lint",
    label: "Clean up lint warnings",
    detail: "Fridays at 16:00. Fixes lint and type warnings without changing behaviour.",
    schedule: "0 16 * * 5",
    permissions: "edit",
    allowCommands: ["npm run lint", "npx eslint", "npx tsc --noEmit", "ruff check"],
    prompt:
      "Run the project's linter and type checker. Fix warnings and errors that can be fixed without changing behaviour.\n" +
      "Do not disable rules or add ignore comments. Finish with a count of what you fixed and what you left, and why.",
  },
  {
    id: "docs",
    label: "Keep the README in step with the code",
    detail: "Sundays at 20:00. Updates docs where the code has changed since they were written.",
    schedule: "0 20 * * 0",
    permissions: "edit",
    allowCommands: [],
    prompt:
      "Read the README and the docs folder, then check them against the current code: commands, options, examples and file paths.\n" +
      "Fix anything out of date. Do not change code. Finish with a list of what you corrected.",
  },
  {
    id: "review",
    label: "Morning review of yesterday's commits",
    detail: "Weekdays at 08:00. Reads only: writes a review note, changes no code.",
    schedule: "0 8 * * 1-5",
    permissions: "read-only",
    allowCommands: ["git log", "git show", "git diff"],
    prompt:
      "Review the commits made on the base branch in the last 24 hours. Look for bugs, missing tests, security problems and unclear code.\n" +
      "Do not change any files. Reply with a short review: one line per finding, with the file and line, most important first.",
  },
  {
    id: "blank",
    label: "Blank loop",
    detail: "Start from scratch.",
    schedule: "manual",
    permissions: "edit",
    allowCommands: [],
    prompt: "Describe the task here, and what the agent should report when it finishes.",
  },
];
