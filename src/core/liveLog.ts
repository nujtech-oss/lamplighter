// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

/** One line of the live view: what the agent said, or what it did. */
export interface LiveStep {
  kind: "say" | "do" | "blocked" | "done" | "error" | "raw";
  text: string;
}

function short(v: unknown, n = 120): string {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** "Read src/cart.ts", "Run npm test", "Edit README.md": the gist of a tool call. */
function toolGist(name: string, input: Record<string, unknown>): string {
  const file = input.file_path ?? input.path ?? input.notebook_path;
  if (typeof file === "string") return `${name} ${file}`;
  if (typeof input.command === "string") return `Run ${short(input.command, 100)}`;
  if (typeof input.pattern === "string") return `${name} "${short(input.pattern, 60)}"`;
  if (typeof input.url === "string") return `${name} ${input.url}`;
  if (typeof input.description === "string") return `${name}: ${short(input.description, 100)}`;
  return name;
}

/**
 * Turn an agent's streamed output into readable steps. Understands Claude Code and Cursor stream-json,
 * and Codex --json events; anything else is shown as plain text lines.
 */
export function parseLive(text: string): LiveStep[] {
  const steps: LiveStep[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    if (!t.startsWith("{")) {
      steps.push({ kind: "raw", text: short(t, 300) });
      continue;
    }
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(t) as Record<string, unknown>;
    } catch {
      steps.push({ kind: "raw", text: short(t, 300) });
      continue;
    }
    const type = String(e.type ?? "");
    if (type === "system") {
      // Claude Code: a command its permission rules refused, such as git push.
      if (e.subtype === "permission_denied") steps.push({ kind: "blocked", text: `Not allowed: ${short(e.message ?? e.tool_name ?? "", 200)}` });
    } else if (type === "assistant") {
      const content = ((e.message as { content?: unknown[] } | undefined)?.content ?? []) as Record<string, unknown>[];
      for (const c of content) {
        if (c.type === "text" && typeof c.text === "string" && c.text.trim()) steps.push({ kind: "say", text: short(c.text, 400) });
        if (c.type === "tool_use") steps.push({ kind: "do", text: toolGist(String(c.name ?? "tool"), (c.input ?? {}) as Record<string, unknown>) });
      }
    } else if (type === "result") {
      const cost = typeof e.total_cost_usd === "number" ? ` · $${e.total_cost_usd.toFixed(2)}` : "";
      const failed = e.is_error === true || (typeof e.exitCode === "number" && e.exitCode !== 0);
      steps.push({ kind: failed ? "error" : "done", text: `${failed ? "Stopped with an error" : "Finished"}${cost}` });
    } else if (type === "item.completed" || type === "item.started") {
      // Codex exec --json
      const item = (e.item ?? {}) as Record<string, unknown>;
      const it = String(item.type ?? item.item_type ?? "");
      if (type === "item.started" && it !== "command_execution") continue;
      if (it === "agent_message" && typeof item.text === "string") steps.push({ kind: "say", text: short(item.text, 400) });
      else if (it === "command_execution") {
        if (type === "item.started") steps.push({ kind: "do", text: `Run ${short(item.command, 100)}` });
      } else if (it === "file_change") {
        const paths = (item.changes as { path?: string }[] | undefined)?.map((c) => c.path).join(", ");
        steps.push({ kind: "do", text: `Edit ${short(paths ?? "files", 100)}` });
      } else if (it === "reasoning" && typeof item.text === "string") steps.push({ kind: "say", text: short(item.text, 200) });
    } else if (type === "turn.completed") {
      steps.push({ kind: "done", text: "Finished" });
    } else if (type === "turn.failed" || type === "error") {
      const err = (e.error ?? {}) as Record<string, unknown>;
      steps.push({ kind: "error", text: `Stopped with an error: ${short(err.message ?? e.message ?? "", 200)}` });
    } else {
      // Other JSONL agents (Copilot CLI): show any event that carries text, skip the rest.
      const data = (e.data ?? e) as Record<string, unknown>;
      const t2 = [data.content, data.text, data.message].find((v): v is string => typeof v === "string" && v.trim() !== "");
      if (t2 && !["user", "active_goal", "autocompact_state"].includes(type)) steps.push({ kind: type.includes("tool") ? "do" : "say", text: short(t2, 400) });
    }
  }
  return steps;
}

/** Splits a stream into whole lines, so a JSON event cut in half by a chunk boundary is never misread. */
export class LineBuffer {
  private buf = "";

  constructor(private readonly onLine: (line: string) => void) {}

  feed(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      this.onLine(this.buf.slice(0, i));
      this.buf = this.buf.slice(i + 1);
    }
  }

  flush(): void {
    if (this.buf) this.onLine(this.buf);
    this.buf = "";
  }
}
