# Security policy

Lamplighter starts AI agents on a schedule and can commit, push and open pull requests for you, so we treat security reports as a priority.

## Reporting a problem

Please report security problems privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Don't open a public issue.

We aim to reply within 3 working days and to ship a fix for confirmed problems within 30 days.

## Supported versions

Only the latest release gets security fixes.

## What Lamplighter stores

Everything stays on your machine. Run logs are in `~/.lamplighter/runs` with secrets scrubbed. Lamplighter sends no telemetry. To list pull requests it asks GitHub through your own GitHub CLI sign-in; set `lamplighter.agentWork` to `local` to turn that off. Decisions about agents' work are in `~/.lamplighter/decisions.jsonl`.
