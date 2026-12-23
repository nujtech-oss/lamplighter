#!/usr/bin/env bash
# Rewrites test/contracts/fixtures/*.flags from the agent CLIs installed on this machine.
# Usage: tools/refresh_contracts.sh   (needs claude, codex and copilot on PATH)
set -euo pipefail
cd "$(dirname "$0")/.."
out=test/contracts/fixtures
flags() { grep -oE -- '(^|[ ,])--?[a-zA-Z][a-zA-Z-]*' | sed 's/^[ ,]*//' | sort -u; }
ver() { "$@" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -1; }
if command -v claude >/dev/null; then v=$(ver claude); claude --help 2>&1 | flags > "$out/claude-code-$v.flags"; echo "claude $v"; fi
if command -v codex >/dev/null; then v=$(ver codex); codex exec --help 2>&1 | flags > "$out/codex-$v-exec.flags"; echo "codex $v"; fi
if command -v copilot >/dev/null; then v=$(ver copilot); copilot --help 2>&1 | flags > "$out/copilot-$v.flags"; echo "copilot $v"; fi
echo "Now update TESTED_VERSIONS in src/core/agents.ts and the file names in test/contracts/*.test.ts."
