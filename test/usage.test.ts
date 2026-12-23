import { describe, expect, it } from "vitest";
import { looksLikeUsageLimit, UsageMeter, usageFrom } from "../src/core/usage";

const claudeMsg = (id: string, input: number, output: number, cacheRead = 0, cacheWrite = 0) =>
  JSON.stringify({ type: "assistant", message: { id, content: [], usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite } } }) + "\n";

describe("UsageMeter", () => {
  it("counts Claude stream-json per message id, not per event", () => {
    const m = new UsageMeter();
    m.feed(claudeMsg("m1", 100, 10, 5000, 200));
    m.feed(claudeMsg("m1", 100, 40, 5000, 200)); // same message, later block: replaces, not adds
    m.feed(claudeMsg("m2", 50, 20));
    expect(m.usage).toEqual({ inputTokens: 350, outputTokens: 60, cachedTokens: 5000 });
    expect(m.counted).toBe(410);
  });

  it("buffers partial lines across chunks", () => {
    const m = new UsageMeter();
    const line = claudeMsg("m1", 7, 3);
    m.feed(line.slice(0, 20));
    expect(m.counted).toBe(0);
    m.feed(line.slice(20));
    expect(m.counted).toBe(10);
  });

  it("prefers the final result totals and cost", () => {
    const m = new UsageMeter();
    m.feed(claudeMsg("m1", 1, 1));
    expect(m.finished).toBe(false);
    m.feed(JSON.stringify({ type: "result", total_cost_usd: 0.25, usage: { input_tokens: 900, output_tokens: 100, cache_read_input_tokens: 10 } }));
    m.flush();
    expect(m.usage).toEqual({ inputTokens: 900, outputTokens: 100, cachedTokens: 10, costUsd: 0.25 });
  });

  it("estimates output from what was written while the CLI only streams a placeholder", () => {
    const m = new UsageMeter();
    const ev = (content: object) => `${JSON.stringify({ type: "assistant", message: { id: "m1", content: [content], usage: { input_tokens: 10, output_tokens: 3 } } })}\n`;
    m.feed(ev({ type: "text", text: "x".repeat(200) }));
    m.feed(ev({ type: "tool_use", name: "Write", input: { content: "y".repeat(1000) } }));
    m.feed(`${JSON.stringify({ type: "system", subtype: "thinking_tokens", estimated_tokens: 190, estimated_tokens_delta: 90 })}\n`);
    expect(m.usage.outputTokens).toBeGreaterThan(690);
    expect(m.usage.outputTokens).toBeLessThan(720);
  });

  it("sums Codex turns and leaves cached input out of the count", () => {
    const turn = (i: number, c: number, o: number, r = 0) => JSON.stringify({ type: "turn.completed", usage: { input_tokens: i, cached_input_tokens: c, output_tokens: o, reasoning_output_tokens: r } });
    const u = usageFrom([turn(24763, 24448, 122), turn(1000, 0, 50, 25)].join("\n"));
    expect(u).toEqual({ inputTokens: 315 + 1000, outputTokens: 172, cachedTokens: 24448 });
  });

  it("ignores text and broken JSON", () => {
    expect(usageFrom("hello\n{not json\n")).toEqual({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
  });
});

describe("looksLikeUsageLimit", () => {
  it.each([
    "Claude AI usage limit reached|1765000000",
    "You've hit your usage limit. Resets at 5pm",
    "ERROR: exceeded your current quota",
    "429 Too Many Requests",
    "Error: rate_limit_error",
    "You have exhausted your premium requests limit",
  ])("spots %s", (t) => expect(looksLikeUsageLimit(t)).toBe(true));
  it.each(["TypeError: x is undefined", "tests failed: 3", "permission denied"])("ignores %s", (t) => expect(looksLikeUsageLimit(t)).toBe(false));
});
