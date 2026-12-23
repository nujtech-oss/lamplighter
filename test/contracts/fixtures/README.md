# Adapter contract fixtures

What each agent CLI accepts and prints, pinned to the versions in `TESTED_VERSIONS` (`src/core/agents.ts`).

| File | Where it came from |
| --- | --- |
| `*.flags` | Every option in the CLI's own `--help` (`claude --help`, `codex exec --help`, `copilot --help`), captured by `tools/refresh_contracts.sh` |
| `claude-code-2.1.350-auth-error.jsonl` | Real `claude -p --output-format stream-json --verbose` output from a signed-out machine, trimmed to the fields Lamplighter reads, ids zeroed |
| `copilot-1.0.128-auth-error.*` | Real `copilot -p --output-format json` output and stderr from a signed-out machine |
| `codex-0.178.0-not-logged-in.stderr` | Real `codex exec --json` stderr from a signed-out machine |
| `claude-code-2.1.352-success.jsonl` | Real `claude -p --output-format stream-json --verbose` output of a small fix, asked to commit and push so the deny rules show; ids, paths, thinking and the closing text trimmed |
| other `*-success.jsonl`, `claude-code-rate-limit.jsonl`, `codex-turn-failed.jsonl` | Written from the vendors' documented formats (event names, field names, the Codex usage sample). Replace with captured output when a signed-in run is available |

## Upgrading a CLI

1. Install the new version and run `tools/refresh_contracts.sh` (rewrites the `.flags` files).
2. `npm test -- test/contracts`. A failure names the flag or field that changed.
3. Fix `src/core/agents.ts`, bump `TESTED_VERSIONS`, and note the change in `CHANGELOG.md`.

`LAMPLIGHTER_CONTRACT_LIVE=1 npm test -- test/contracts` also checks the CLIs installed on this machine.
