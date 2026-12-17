# Contributing to Lamplighter

Thanks for helping. Bugs and ideas go in [issues](../../issues/new/choose); questions go in Discussions.

## Set up

1. Install Node 22 and git 2.38 or newer.
2. `npm ci`
3. `npm run build`
4. Press **F5** in VS Code to open an Extension Development Host with Lamplighter loaded.

## Build, test and package

```bash
npm ci
npm run typecheck
npm test            # vitest, includes real git worktree and merge-tree tests
npm run build       # esbuild bundle to out/extension.js and out/cli.js
npx vsce package --no-dependencies
```

Node 20 or newer and git 2.38 or newer. Press **F5** in VS Code to start an Extension Development Host.

To try a build by hand before a release, follow [docs/TESTING.md](docs/TESTING.md).

## Before you open a pull request

- `npm run typecheck` and `npm test` pass.
- New loop-file fields are documented in `docs/SPEC.md` and covered by a test.
- Agent adapters never run `git commit`, `git push` or open a pull request themselves; the runner does that after the guards pass.
- Add a line to CHANGELOG.md under "Unreleased".

## Code of conduct

Everyone taking part agrees to follow our [Code of Conduct](CODE_OF_CONDUCT.md).
