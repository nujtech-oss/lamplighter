import { describe, expect, it } from "vitest";
import { buildInvocation, composePrompt, DENIED_GIT, parseClaudeResult } from "../src/core/agents";
import { parseLoopFile } from "../src/core/loopFile";

const loop = (extra: string) => parseLoopFile(`---\nname: l\n${extra}\n---\nfix the build\n`).loop!;

describe("invocations", () => {
  it("maps compaction to each CLI and reports what it cannot do", () => {
    expect(buildInvocation(loop("compaction: early"), "p").env).toEqual({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" });
    expect(buildInvocation(loop("compaction: off"), "p").env).toEqual({ DISABLE_AUTO_COMPACT: "1" });
    expect(buildInvocation(loop("compaction: late"), "p").unsupported[0]).toMatch(/cannot compact later/);
    expect(buildInvocation(loop("agent: codex\ncompaction: early"), "p").args).toContain("model_auto_compact_token_limit=100000");
    expect(buildInvocation(loop("agent: copilot\ncompaction: early"), "p").unsupported).toHaveLength(1);
  });

  it("passes the prompt as one argument, never through a shell", () => {
    const inv = buildInvocation(loop("model: opus"), "a; rm -rf /");
    expect(inv.command).toBe("claude");
    expect(inv.args).toEqual(["-p", "a; rm -rf /", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--disallowedTools", DENIED_GIT.map((c) => `Bash(${c}:*)`).join(","), "--model", "opus"]);
  });

  it("maps permissions and allowed commands per agent", () => {
    const ro = buildInvocation(loop("permissions: read-only\nallowCommands: [git log]"), "x");
    expect(ro.args).toEqual(expect.arrayContaining(["--disallowedTools", expect.stringMatching(/^Edit,Write,NotebookEdit,Bash\(git commit/), "--allowedTools", "Bash(git log:*)"]));
    const full = buildInvocation(loop("permissions: full"), "x");
    expect(full.args).toContain("--dangerously-skip-permissions");
    const codex = buildInvocation(loop("agent: codex"), "x");
    expect(codex.args).toEqual(expect.arrayContaining(["--sandbox", "workspace-write"]));
    const cursor = buildInvocation(loop("agent: cursor\nallowCommands: [npm test]"), "x");
    expect(cursor.unsupported.join(" ")).toMatch(/cannot limit commands/);
  });

  it("puts project instructions first and tells the agent not to touch git", () => {
    const p = composePrompt(loop(""), "Use pnpm.");
    expect(p.indexOf("Use pnpm.")).toBeLessThan(p.indexOf("fix the build"));
    expect(p).toMatch(/Do not run git commit/);
  });
});

describe("claude -p result", () => {
  it("treats a usage-limit exit as a failure even when subtype says success", () => {
    const out = JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error: "usage_limit_reached", status: 429 });
    expect(parseClaudeResult(out, 1)).toMatchObject({ ok: false, usageLimit: true });
  });
  it("reads tokens and cost from a good run", () => {
    const out = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.42, usage: { input_tokens: 1200, output_tokens: 300 } });
    expect(parseClaudeResult(out, 0)).toMatchObject({ ok: true, costUsd: 0.42, inputTokens: 1200, outputTokens: 300 });
  });
  it("handles an empty weekly-limit exit", () => {
    expect(parseClaudeResult("", 1)).toMatchObject({ ok: false, message: expect.stringMatching(/code 1/) });
  });
});
