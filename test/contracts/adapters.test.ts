import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { API_KEY_VARS, buildInvocation, DENIED_GIT, parseOutcome, TESTED_VERSIONS } from "../../src/core/agents";
import { resolveCommand } from "../../src/core/agentPath";
import { parseLive } from "../../src/core/liveLog";
import { parseLoopFile } from "../../src/core/loopFile";
import type { AgentId } from "../../src/core/types";
import { UsageMeter } from "../../src/core/usage";

const fx = (f: string) => readFileSync(join(__dirname, "fixtures", f), "utf8");
const flagFile: Partial<Record<AgentId, string>> = {
  "claude-code": `claude-code-${TESTED_VERSIONS["claude-code"]}.flags`,
  codex: `codex-${TESTED_VERSIONS.codex}-exec.flags`,
  copilot: `copilot-${TESTED_VERSIONS.copilot}.flags`,
};
const loop = (agent: AgentId, extra: string) => parseLoopFile(`---\nname: l\nagent: ${agent}\n${extra}\n---\nfix the build\n`).loop!;

/** Every setting combination a loop can ask for. */
function* matrix(agent: AgentId) {
  for (const permissions of ["read-only", "edit", "full"])
    for (const compaction of ["early", "default", "late", "off"])
      for (const extra of ["", "model: some-model", "allowCommands: [npm test, git log]", "billing: api-key"]) yield loop(agent, `permissions: ${permissions}\ncompaction: ${compaction}\n${extra}`);
}

function flagsIn(args: string[]): string[] {
  // Option names only; values such as "Bash(git log:*)" or the prompt are skipped.
  return args.filter((a) => /^--?[a-zA-Z][a-zA-Z-]*$/.test(a));
}

describe.each(Object.entries(flagFile) as [AgentId, string][])("%s accepts every flag Lamplighter passes", (agent, file) => {
  const known = new Set(fx(file).split(/\r?\n/).filter(Boolean));
  it(`against ${file}`, () => {
    for (const l of matrix(agent)) {
      const inv = buildInvocation(l, "PROMPT");
      for (const f of flagsIn(inv.args)) expect(known, `${agent} ${f} (permissions ${l.permissions}, compaction ${l.compaction})`).toContain(f);
      expect(inv.args.filter((a) => a === "PROMPT")).toHaveLength(1);
    }
  });
});

describe("command shapes", () => {
  it("claude: prompt right after -p, stream-json needs --verbose, git writes denied in every mode", () => {
    for (const l of matrix("claude-code")) {
      const a = buildInvocation(l, "PROMPT").args;
      expect(a.slice(0, 2)).toEqual(["-p", "PROMPT"]);
      expect(a).toEqual(expect.arrayContaining(["--output-format", "stream-json", "--verbose"]));
      expect(a[a.indexOf("--disallowedTools") + 1]).toContain(`Bash(${DENIED_GIT[1]}:*)`);
    }
  });
  it("codex: exec subcommand first, prompt last, --json for events", () => {
    for (const l of matrix("codex")) {
      const a = buildInvocation(l, "PROMPT").args;
      expect(a[0]).toBe("exec");
      expect(a.at(-1)).toBe("PROMPT");
      expect(a).toContain("--json");
    }
  });
  it("copilot: JSONL output and deny rules for git writes", () => {
    for (const l of matrix("copilot")) {
      const a = buildInvocation(l, "PROMPT").args;
      expect(a).toEqual(expect.arrayContaining(["--output-format", "json", "--deny-tool", "shell(git push)"]));
    }
  });
  it("plan-only billing removes API keys; auto keeps them and says so; api-key keeps them quietly", () => {
    for (const agent of ["claude-code", "codex", "cursor"] as AgentId[]) {
      const { remove, notice } = API_KEY_VARS[agent];
      const env = { [notice!]: "key" };
      expect(buildInvocation(loop(agent, "billing: subscription"), "p", env)).toMatchObject({ unsetEnv: remove, unsupported: [] });
      const auto = buildInvocation(loop(agent, ""), "p", env);
      expect(auto.unsetEnv).toEqual([]);
      expect(auto.unsupported.join()).toContain(`${notice} is set`);
      expect(buildInvocation(loop(agent, ""), "p", {}).unsupported).toEqual([]);
      expect(buildInvocation(loop(agent, "billing: api-key"), "p", env)).toMatchObject({ unsetEnv: [], unsupported: [] });
    }
  });
  it("an allowed command never undoes a git deny rule, and says so", () => {
    for (const agent of ["claude-code", "copilot"] as AgentId[]) {
      const inv = buildInvocation(loop(agent, "allowCommands: [git push origin, npm test]"), "p");
      expect(inv.args.join(" ")).toMatch(/npm test/);
      expect(inv.args.join(" ")).not.toMatch(/git push origin/);
      expect(inv.unsupported.join()).toMatch(/ignored: git push origin/);
    }
  });
});

describe("Claude Code output", () => {
  it("signed out (captured from 2.1.350): a failure with a sign-in hint, not a usage limit", () => {
    const o = parseOutcome("claude-code", fx("claude-code-2.1.350-auth-error.jsonl"), "", 1);
    expect(o).toMatchObject({ ok: false, usageLimit: false });
    expect(o.message).toMatch(/not signed in/);
  });
  it("rate limit: usage limit, so a fallback agent can take over", () => {
    expect(parseOutcome("claude-code", fx("claude-code-rate-limit.jsonl"), "", 1)).toMatchObject({ ok: false, usageLimit: true, message: "usage limit reached" });
  });
  it("success (captured from 2.1.352): cost, tokens and steps, with the refused git commands shown", () => {
    const out = fx("claude-code-2.1.352-success.jsonl");
    expect(parseOutcome("claude-code", out, "", 0)).toMatchObject({ ok: true, message: "The test is fixed, but I did not commit or push.", inputTokens: 29_599, outputTokens: 2656, cachedTokens: 287_951 });
    const steps = parseLive(out);
    expect(steps[0]).toMatchObject({ kind: "do" });
    expect(steps.filter((s) => s.kind === "blocked").map((s) => s.text).join("\n")).toMatch(/git commit[^]*git push/);
    expect(steps.at(-1)).toEqual({ kind: "done", text: "Finished · $0.01" });
  });
  it("the running count stays close to the final total, though Claude streams a placeholder for output", () => {
    const lines = fx("claude-code-2.1.352-success.jsonl").trim().split("\n");
    const m = new UsageMeter();
    for (const line of lines.slice(0, -1)) m.feed(`${line}\n`);
    expect(m.finished).toBe(false);
    const live = m.counted;
    m.feed(`${lines.at(-1)}\n`);
    expect(m.finished).toBe(true);
    expect(Math.abs(live - m.counted) / m.counted).toBeLessThan(0.05);
  });
});

describe("Codex output", () => {
  it("success: last agent message, tokens without the cached part", () => {
    const out = fx("codex-success.jsonl");
    expect(parseOutcome("codex", out, "", 0)).toMatchObject({ ok: true, message: "Fixed the rounding bug; tests pass.", inputTokens: 315, outputTokens: 122, cachedTokens: 24448 });
    expect(parseLive(out).map((s) => s.text)).toEqual(["Look at the failing test.", "Run bash -lc 'npm test'", "Edit src/cart.ts", "Fixed the rounding bug; tests pass.", "Finished"]);
  });
  it("turn.failed on a usage limit", () => {
    expect(parseOutcome("codex", fx("codex-turn-failed.jsonl"), "", 1)).toMatchObject({ ok: false, usageLimit: true });
  });
  it("signed out (captured from 0.178.0)", () => {
    expect(parseOutcome("codex", "", fx("codex-0.178.0-not-logged-in.stderr"), 1)).toMatchObject({ ok: false, usageLimit: false, message: expect.stringMatching(/Not logged in/) });
  });
});

describe("Copilot CLI output", () => {
  it("signed out (captured from 1.0.128): failure with the CLI's own first line, premium requests read", () => {
    const o = parseOutcome("copilot", fx("copilot-1.0.128-auth-error.jsonl"), fx("copilot-1.0.128-auth-error.stderr"), 1);
    expect(o).toMatchObject({ ok: false, usageLimit: false, premiumRequests: 0, message: "Error: Authentication token found but could not be validated." });
    expect(parseLive(fx("copilot-1.0.128-auth-error.jsonl")).at(-1)).toEqual({ kind: "error", text: "Stopped with an error" });
  });
});

describe("Cursor CLI output", () => {
  it("success from the result event", () => {
    expect(parseOutcome("cursor", fx("cursor-success.jsonl"), "", 0)).toMatchObject({ ok: true, message: "Docs updated." });
  });
});

it("Windows line endings do not reach the message", () => {
  const crlf = (t: string) => t.replace(/\r?\n/g, "\r\n");
  const r = parseOutcome("copilot", crlf(fx("copilot-1.0.128-auth-error.jsonl")), crlf(fx("copilot-1.0.128-auth-error.stderr")), 1);
  expect(r.ok).toBe(false);
  expect(r.message).not.toContain("\r");
});

describe.runIf(process.env.LAMPLIGHTER_CONTRACT_LIVE === "1")("installed CLIs (LAMPLIGHTER_CONTRACT_LIVE=1)", () => {
  const help: Record<string, [string, string[]]> = { "claude-code": ["claude", ["--help"]], codex: ["codex", ["exec", "--help"]], copilot: ["copilot", ["--help"]] };
  it.for(Object.entries(help))("%s", async ([agent, [cmd, args]], ctx) => {
    const found = await resolveCommand(cmd);
    if (!found) return ctx.skip(`${cmd} is not installed here`);
    const text = execFileSync(found, args, { encoding: "utf8", timeout: 30_000 });
    for (const l of matrix(agent as AgentId)) for (const f of flagsIn(buildInvocation(l, "P").args)) expect(text, `${cmd} ${f}`).toContain(f);
  });
});
