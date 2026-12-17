---
version: 1
name: nightly-tests
description: Fix failing tests on main every night, keep the branch local for review
schedule: "0 2 * * *"
agent: claude-code
compaction: early
baseBranch: main
branch: "agent/{loop}/{date}-{id}"
worktree:
  enabled: true
git:
  commit: true
  push: false
budget:
  maxRunsPerDay: 1
  maxUsdPerWeek: 3
guards:
  conflictCheck: true
---

Run the full test suite. If any test fails, find the cause and fix it with the smallest change that works.
Do not change test expectations unless the test itself is wrong, and explain why if you do.
Finish with a short summary: what failed, what you changed, and the final test result.
