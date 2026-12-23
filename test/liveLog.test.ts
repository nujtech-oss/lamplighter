import { describe, expect, it } from "vitest";
import { parseLive } from "../src/core/liveLog";

describe("parseLive", () => {
  it("reads Claude stream-json", () => {
    const lines = [
      { type: "system", subtype: "init" },
      { type: "assistant", message: { content: [{ type: "text", text: "Let me run the tests." }, { type: "tool_use", name: "Bash", input: { command: "npm test" } }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "src/cart.ts" } }] } },
      { type: "result", is_error: false, total_cost_usd: 0.123 },
    ].map((l) => JSON.stringify(l));
    expect(parseLive(lines.join("\n"))).toEqual([
      { kind: "say", text: "Let me run the tests." },
      { kind: "do", text: "Run npm test" },
      { kind: "do", text: "Edit src/cart.ts" },
      { kind: "done", text: "Finished · $0.12" },
    ]);
  });

  it("reads Codex events and plain text", () => {
    const text = [
      JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "pytest -q" } }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "All green." } }),
      "plain line",
    ].join("\n");
    expect(parseLive(text).map((s) => s.text)).toEqual(["Run pytest -q", "All green.", "plain line"]);
  });
});
