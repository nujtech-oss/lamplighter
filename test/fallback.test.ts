import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LimitStore } from "../src/core/limits";
import { parseLoopFile, serializeLoop } from "../src/core/loopFile";
import { runLoop, type ExecFn, type ExecResult, type RunOptions } from "../src/core/runner";
import { RunLog } from "../src/core/runLog";

function setup(yaml: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fb-")));
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".lamplighter"), { recursive: true });
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo }).toString().trim();
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "T");
  writeFileSync(join(repo, ".lamplighter", "instructions.md"), "Be brief.\n");
  writeFileSync(join(repo, ".lamplighter", "job.loop.md"), `---\nname: job\nschedule: manual\nmodel: opus\n${yaml}\n---\nDo the job.\n`);
  g("add", ".");
  g("commit", "-qm", "init");
  const log = new RunLog(join(root, "runs"));
  const calls: { command: string; args: string[]; unset: string[] }[] = [];
  const run = (agents: Record<string, (cwd: string, o: Parameters<ExecFn>[2]) => ExecResult | Promise<ExecResult>>, over: Partial<RunOptions> = {}) =>
    runLoop({
      repoRoot: repo,
      loopFile: join(repo, ".lamplighter", "job.loop.md"),
      log,
      env: {},
      stopPollMs: 20,
      packageExists: async () => true,
      exec: async (command, args, o) => {
        calls.push({ command, args, unset: o.unsetEnv ?? [] });
        const r = await agents[command]!(o.cwd, o);
        if (r.stdout) o.onOutput?.(r.stdout, "stdout");
        return r;
      },
      ...over,
    });
  return { repo, log, run, calls };
}

const res = (o: Partial<ExecResult>): ExecResult => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...o });
const claudeLimit = (input = 100) => res({ code: 1, stdout: `${JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "limit", total_cost_usd: 0.25, usage: { input_tokens: input, output_tokens: 10 } })}\n` });
const codexOk = res({ stdout: `${[{ type: "item.completed", item: { type: "agent_message", text: "Finished it." } }, { type: "turn.completed", usage: { input_tokens: 40, output_tokens: 5 } }].map((x) => JSON.stringify(x)).join("\n")}\n` });
const codexLimit = res({ code: 1, stdout: `${JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit." } })}\n` });

describe("fallback list", () => {
  const parse = (v: string) => parseLoopFile(`---\nname: l\nfallback: ${v}\n---\nx\n`);
  it("reads a list or one name, once each, and survives a round trip", () => {
    expect(parse("[codex, cursor, codex]").loop!.fallback).toEqual(["codex", "cursor"]);
    expect(parse("copilot").loop!.fallback).toEqual(["copilot"]);
    expect(parseLoopFile(serializeLoop(parse("[codex]").loop!)).loop!.fallback).toEqual(["codex"]);
  });
  it("refuses unknown agents and the loop's own", () => {
    expect(parse("[gemini]").errors[0]).toMatch(/"gemini" is not one of/);
    expect(parse("[claude-code]").errors[0]).toMatch(/own agent/);
  });
});

describe("fallback on a usage limit", () => {
  it("continues in the same copy with the next agent and keeps both agents' work, tokens and cost", async () => {
    const s = setup("fallback: [codex]\nbilling: subscription");
    let cwdA = "";
    const rec = await s.run({
      claude: (cwd) => {
        cwdA = cwd;
        writeFileSync(join(cwd, "half.txt"), "half\n");
        return claudeLimit();
      },
      codex: (cwd) => {
        expect(cwd).toBe(cwdA);
        expect(readFileSync(join(cwd, "half.txt"), "utf8")).toBe("half\n");
        writeFileSync(join(cwd, "rest.txt"), "rest\n");
        return codexOk;
      },
    });
    expect(rec).toMatchObject({ status: "succeeded", agent: "codex", fallbackFrom: ["claude-code"], filesChanged: 2, inputTokens: 140, outputTokens: 15, costUsd: 0.25, summary: "Finished it.", baseBranch: "main" });
    expect(rec.guardFindings!.map((f) => f.message).join()).toMatch(/Claude Code reached its usage limit; Codex CLI took over/);
    const codex = s.calls[1]!;
    expect(codex.args).not.toContain("opus");
    expect(codex.args.at(-1)).toMatch(/Its unfinished changes are in the working tree/);
    expect(codex.unset).toContain("OPENAI_API_KEY");
    expect((await s.log.steps(rec.id)).map((x) => x.text).join("\n")).toMatch(/Codex CLI takes over/);
  });

  it("does nothing for other failures, or without a list", async () => {
    const s = setup("fallback: [codex]");
    const rec = await s.run({ claude: () => res({ code: 1, stdout: `${JSON.stringify({ type: "result", is_error: true, result: "boom" })}\n` }), codex: () => codexOk });
    expect(rec).toMatchObject({ status: "failed", agent: "claude-code" });
    expect(s.calls).toHaveLength(1);
    const t = setup("");
    expect(await t.run({ claude: () => claudeLimit() })).toMatchObject({ status: "failed", reason: "usage limit reached", fallbackFrom: undefined });
  });

  it("skips an agent that is not installed and says so when none can finish", async () => {
    const s = setup("fallback: [cursor, codex]");
    const rec = await s.run({ claude: () => claudeLimit(), codex: () => codexLimit }, { resolveCommand: async (c) => (c === "cursor-agent" ? undefined : c) });
    expect(rec).toMatchObject({ status: "failed", reason: "usage limit reached", agent: "codex", fallbackFrom: ["claude-code"] });
    expect(rec.guardFindings!.map((f) => f.message).join()).toMatch(/Cursor CLI could not take over/);
    expect(rec.worktree).toBeUndefined();
  });

  it("counts the token limit over the whole run", async () => {
    const s = setup("fallback: [codex]\nbudget: { maxTokensPerRun: 1000 }");
    const rec = await s.run({ claude: () => claudeLimit(2000), codex: () => codexOk });
    expect(s.calls).toHaveLength(1);
    expect(rec.guardFindings!.map((f) => f.message).join()).toMatch(/did not take over: the run had already used/);
  });

  it("a stop during the second agent stops the run", async () => {
    const s = setup("fallback: [codex, copilot]");
    const c = new AbortController();
    const rec = await s.run({ claude: () => claudeLimit(), codex: () => (c.abort(), res({ code: 143 })), copilot: () => res({}) }, { signal: c.signal });
    expect(rec).toMatchObject({ status: "failed", stopped: "user", reason: "stopped by you" });
    expect(s.calls.map((x) => x.command)).toEqual(["claude", "codex"]);
  });
});

describe("plan limits during a run", () => {
  const usage = (pct: number) => [{ agent: "claude-code" as const, window: "5h", minutes: 300, at: Date.now(), usedPct: pct, resetsAt: 1798552200000 }];
  const started = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: 1798552200 } } } });
  const claudeOk = res({ stdout: `${started}\n${JSON.stringify({ type: "result", subtype: "success", result: "Done.", usage: { input_tokens: 5, output_tokens: 5 } })}\n` });
  const store = () => new LimitStore(join(mkdtempSync(join(tmpdir(), "ls-")), "limits.jsonl"));

  it("records what the run used and keeps the readings", async () => {
    const { run } = setup("agent: claude-code");
    const limits = store();
    const rec = await run({ claude: () => claudeOk }, { limits, readLimits: async () => usage(26) });
    expect(rec.limitUse).toEqual({ "5h": 6 });
    expect((await limits.all()).map((r) => r.usedPct)).toContain(26);
  });
  it("never lets a failed reading fail the run, and does not ask when the loop pays by key", async () => {
    const { run } = setup("agent: claude-code");
    expect((await run({ claude: () => claudeOk }, { limits: store(), readLimits: async () => { throw new Error("no"); } })).status).toBe("succeeded");
    let asked = 0;
    await run({ claude: () => claudeOk }, { limits: store(), env: { ANTHROPIC_API_KEY: "x" }, readLimits: async () => (asked++, []) });
    expect(asked).toBe(0);
  });
  it("starts with the next agent when the scheduler passes the first one over", async () => {
    const { run, calls } = setup("agent: claude-code\nfallback: [codex]");
    const rec = await run({ codex: () => codexOk }, { skipAgents: ["claude-code"], skipReason: "Claude Code's 5-hour limit is 97% used" });
    expect(rec).toMatchObject({ agent: "codex", status: "succeeded" });
    expect(rec.fallbackFrom).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args.join(" ")).not.toMatch(/opus|Another agent/);
    expect(rec.guardFindings!.map((f) => f.message)).toContain("Claude Code's 5-hour limit is 97% used, so Codex CLI did this run");
  });
});
