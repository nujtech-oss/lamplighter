---
version: 1
name: dependency-review
description: Weekly dependency updates as a pull request
schedule: "0 6 * * 1"
agent: codex
compaction: default
baseBranch: main
branch: "deps/{date}-{id}"
git:
  commit: true
  push: true
  openPr: true
budget:
  maxRunsPerDay: 1
  maxUsdPerWeek: 2
guards:
  secretScan: true
  packageCheck: true
  conflictCheck: true
---

Update dependencies with patch and minor releases only. Run the tests after each update group.
Skip any update that breaks tests and list it in your summary with the error.
