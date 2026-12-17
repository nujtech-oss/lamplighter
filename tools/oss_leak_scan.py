#!/usr/bin/env python3
# Copyright 2026 Nujtech
# SPDX-License-Identifier: Apache-2.0
"""Scan a repository's git history for internal detail before it is public.

Why history and not the tree: making a repository public publishes every
commit ever made, not the files on main. Something deleted months ago is still
in a commit, and once a public repository has been forked or cached it cannot
be taken back. So the scan reads commits, not the working tree:

  * every line ADDED by each commit (deleted lines were added by an earlier
    commit, which is scanned too),
  * every path a commit adds,
  * every commit message,
  * every author and committer e-mail address (they are published as well).

Secrets are NOT this script's job: gitleaks (secret-scan.yml) scans for them.
This catches the other kind of leak, internal detail that is not a credential:
tracker keys, internal hostnames and resource names, staff e-mail addresses,
agent context files.

Two tiers, by where the patterns may be seen:

  Tier A, built in (PATTERNS, PATH_RULES). Every pattern is a SHAPE (a
  prefix, a key format), never a literal internal name, because a copy of this
  file runs inside a repository that will itself become public, and so do its
  logs. Keep it that way when extending it.

  Tier B, --literals FILE: exact internal names (the organisation's private
  repository names, for one). Only ever passed from the private
  infrastructure repository, whose logs are private.

This file must pass its own tier A scan (oss_leak_scan_test.py checks it), so
that an identical copy can live in each incubating repository.

Output names the rule, the commit and the location, NEVER the matched text:
printing it would put the leak into the run log, which is public too once the
repository is.

A finding that is reviewed and accepted is listed by fingerprint in --accept
(one per line, `#` comments). Accepting does not unpublish anything: for a
history that carries a real finding, publish a fresh history instead.

Exit status: 0 clean, 1 findings, 2 usage or git error. Stdlib only.

    oss_leak_scan.py --repo DIR --full-history [--literals F] [--accept F]
    oss_leak_scan.py --repo DIR --rev-range BASE..HEAD
"""

import argparse
import hashlib
import re
import subprocess
import sys

# --- Tier A: shapes only (see the module docstring) -------------------------

PATTERNS = {
    # Internal tracker keys (Jira). The product name alone is public; a key
    # points at an internal ticket nobody outside can read.
    "tracker-key": re.compile(r"\b(?:NSB|NTS|NCAPS|NPAR|NUJ|LMS)-[0-9]+\b"),
    # Internal document ids: product or company prefix, a series, a number.
    "internal-doc-id": re.compile(r"\b(?:NUJ|NSB|NTS|NCAPS|NPARTY)-[A-Z]{2,8}-[0-9]+\b"),
    # The internal resource prefixes: hosts, projects, buckets, accounts.
    "internal-prefix": re.compile(r"(?<![A-Za-z0-9_-])(?:nss|nuj)-[a-z0-9][a-z0-9-]*"),
    "internal-domain": re.compile(r"\b(?:[a-z0-9-]+\.)*int\.nujtech\.com\b", re.IGNORECASE),
    "tracker-tenant": re.compile(r"\b[a-z0-9-]+\.atlassian\.net\b", re.IGNORECASE),
    "cloud-service-account": re.compile(r"\b[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com\b"),
    "cloud-bucket": re.compile(r"\bgs://[a-z0-9][a-z0-9._-]+"),
    # Staff addresses. Role addresses a public repository genuinely needs
    # (a SECURITY.md contact) are allowed per repository with --allow-email.
    "staff-email": re.compile(r"\b[A-Za-z0-9._%+-]+@nujtech\.(?:com|co\.in)\b", re.IGNORECASE),
}

PATH_RULES = {
    # Agent context files carry internal working rules and names.
    "agent-context-file": re.compile(
        r"(?:^|/)(?:CLAUDE\.md|AGENTS\.md|GEMINI\.md|\.cursorrules)$|(?:^|/)\.(?:claude|cursor)/"
    ),
    "credential-file": re.compile(
        r"(?:^|/)(?:\.env(?:\.[^/]*)?|id_(?:rsa|dsa|ecdsa|ed25519))$"
        r"|\.(?:pem|key|p12|pfx|jks|keystore|tfstate|tfstate\.backup|tfvars)$"
    ),
}
# Templates are meant to be committed.
PATH_EXEMPT = re.compile(r"(?:^|/)\.env\.(?:example|sample|template)$")

# Commit identities that publish nobody's address.
IDENTITY_OK = re.compile(r"(?:@users\.noreply\.github\.com|^noreply@github\.com|\.invalid)$", re.IGNORECASE)

HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")
SEP = "\x1e"  # record separator: cannot appear in a commit message


class ScanError(Exception):
    pass


def fingerprint(commit, where, rule, line):
    return f"{commit}:{where}:{rule}:{line}"


class Scanner:
    def __init__(self, literals=(), allow_emails=()):
        self.literals = [
            (lit, re.compile(r"(?<![A-Za-z0-9_-])" + re.escape(lit) + r"(?![A-Za-z0-9_-])", re.IGNORECASE))
            for lit in sorted({x.strip() for x in literals if x.strip()})
        ]
        self.allow_emails = [re.compile(a, re.IGNORECASE) for a in allow_emails]
        self.findings = []

    def _add(self, commit, where, rule, line):
        self.findings.append((commit, where, rule, line))

    def _email_allowed(self, addr):
        return any(a.fullmatch(addr) for a in self.allow_emails)

    def scan_text(self, commit, where, line_no, text):
        for rule, rx in PATTERNS.items():
            for m in rx.finditer(text):
                if rule == "staff-email" and self._email_allowed(m.group(0)):
                    continue
                self._add(commit, where, rule, line_no)
                break
        for _lit, rx in self.literals:
            if rx.search(text):
                self._add(commit, where, "internal-name", line_no)
                break

    def scan_path(self, commit, path):
        if PATH_EXEMPT.search(path):
            return
        for rule, rx in PATH_RULES.items():
            if rx.search(path):
                self._add(commit, path, rule, 0)

    def scan_identity(self, commit, role, addr):
        if not IDENTITY_OK.search(addr) and not self._email_allowed(addr):
            self._add(commit, f"({role})", "commit-identity", 0)

    def scan_log(self, stream):
        """Parse `git log -p -U0` output in the format git_log() requests."""
        commit = None
        path = None
        new_line = 0
        in_msg = False
        msg_line = 0
        for raw in stream:
            line = raw.rstrip("\n")
            if line == SEP + "END":
                in_msg = False
                continue
            if line.startswith(SEP):
                _, commit, author, committer = line.split(SEP)[:4]
                self.scan_identity(commit, "author", author)
                self.scan_identity(commit, "committer", committer)
                in_msg, msg_line, path = True, 0, None
                continue
            if commit is None:
                continue
            if in_msg:
                msg_line += 1
                self.scan_text(commit, "(commit message)", msg_line, line)
                continue
            if line.startswith("diff --git "):
                path = None
            elif line.startswith("+++ "):
                target = line[4:]
                path = None if target == "/dev/null" else target[2:] if target.startswith("b/") else target
                if path is not None:
                    self.scan_path(commit, path)
            elif line.startswith("--- "):
                continue
            elif line.startswith("@@"):
                m = HUNK.match(line)
                new_line = int(m.group(1)) if m else 0
            elif line.startswith("+") and path is not None:
                self.scan_text(commit, path, new_line, line[1:])
                new_line += 1
            elif line.startswith("rename to ") or line.startswith("copy to "):
                # A rename with no content change has no +++ line.
                self.scan_path(commit, line.split(" to ", 1)[1])

    def unaccepted(self, accepted):
        seen = set()
        out = []
        for commit, where, rule, line in self.findings:
            fp = fingerprint(commit, where, rule, line)
            if fp in accepted or fp in seen:
                continue
            seen.add(fp)
            out.append((commit, where, rule, line, fp))
        return out


def git_log(repo, revs):
    fmt = SEP + "%H" + SEP + "%ae" + SEP + "%ce%n%B%n" + SEP + "END"
    cmd = [
        "git", "-C", repo, "-c", "core.quotepath=off", "log", "-p", "-U0", "--no-color",
        "--no-ext-diff", "--no-textconv", "--no-renames", "--format=" + fmt,
    ] + revs + ["--"]
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, encoding="utf-8", errors="replace")
    except OSError as exc:
        raise ScanError(f"cannot run git: {exc}")
    return proc


def read_lines(path):
    with open(path, encoding="utf-8") as fh:
        return [ln.strip() for ln in fh if ln.strip() and not ln.lstrip().startswith("#")]


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--repo", required=True, help="path to the git repository")
    scope = ap.add_mutually_exclusive_group(required=True)
    scope.add_argument("--full-history", action="store_true", help="every commit reachable from any ref")
    scope.add_argument("--rev-range", help="e.g. BASE..HEAD: the commits a pull request adds")
    ap.add_argument("--literals", help="tier B: file of exact internal names (private runs only)")
    ap.add_argument("--accept", help="file of reviewed, accepted finding fingerprints")
    ap.add_argument("--allow-email", action="append", default=[], help="regex for an address that may appear")
    ap.add_argument("--github", action="store_true", help="emit ::error:: annotations")
    args = ap.parse_args(argv[1:])

    try:
        literals = read_lines(args.literals) if args.literals else []
        accepted = set(read_lines(args.accept)) if args.accept else set()
    except OSError as exc:
        print(f"oss-leak-scan: {exc}", file=sys.stderr)
        return 2

    revs = ["--all"] if args.full_history else [args.rev_range]
    scanner = Scanner(literals, args.allow_email)
    try:
        proc = git_log(args.repo, revs)
        scanner.scan_log(proc.stdout)
        err = proc.stderr.read()
        if proc.wait() != 0:
            raise ScanError(f"git log failed: {err.strip()}")
    except ScanError as exc:
        print(f"oss-leak-scan: {exc}", file=sys.stderr)
        return 2

    found = scanner.unaccepted(accepted)
    for commit, where, rule, line, fp in found:
        loc = f"{where}:{line}" if line else where
        msg = f"{rule} in {commit[:12]} {loc}  [{fp}]"
        print(f"::error::{msg}" if args.github else msg)
    print(f"oss-leak-scan: {len(found)} finding(s)"
          f"{f', {len(scanner.findings) - len(found)} accepted or repeated' if len(scanner.findings) != len(found) else ''}.")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
