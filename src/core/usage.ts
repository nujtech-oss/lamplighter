// Copyright 2026 Nujtech
// SPDX-License-Identifier: Apache-2.0

import { fromClaudeEvent, type LimitReading } from "./limits";
import type { AgentId } from "./types";

/** Tokens a run has used so far. */
export interface Usage {
  /** New input tokens: cache writes are counted, cache reads are not. */
  inputTokens: number;
  outputTokens: number;
  /** Tokens read from the prompt cache, shown but not counted against caps. */
  cachedTokens: number;
  /** Cost the CLI reported, when it reports one (Claude Code does, Codex does not). */
  costUsd?: number;
}

/**
 * CLIs that report usage while they work, so a token cap can stop them part-way. Checked Dec 2026.
 * Codex reports usage only when its turn ends, which for `codex exec` is the end of the run.
 */
export const STREAMS_USAGE: Record<AgentId, boolean> = { "claude-code": true, codex: false, cursor: false, copilot: false };

/** Claude Code's own system prompt and tools take 25,000 to 40,000 tokens before it reads the task. */
export const SMALL_TOKEN_CAP = 50_000;

function n(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

interface MessageUse {
  input: number;
  cached: number;
  output: number;
  /** Characters the agent wrote in this message, to estimate output while the real number is not known. */
  chars: number;
}

/**
 * Reads an agent's streamed stdout and keeps a running token count. Feed it chunks as they arrive; partial
 * lines are buffered. Understands Claude Code / Cursor stream-json and Codex `exec --json`.
 *
 * Claude Code 2.1.352 puts a placeholder in `usage.output_tokens` while a message streams (3 for a message
 * of several hundred tokens), and the real number only in the final result. Until then output is estimated
 * from the text and tool calls (about 2 characters a token) plus the thinking-token events.
 */
export class UsageMeter {
  private buf = "";
  private messages = new Map<string, MessageUse>();
  private thinking = 0;
  private turns = { input: 0, output: 0, cached: 0 };
  private final?: Usage;
  /** The agent has reported its closing result: there is nothing left to stop. */
  finished = false;
  /** How full the plan's limits were when the agent said so, at the start of the run. */
  limits: LimitReading[] = [];

  feed(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      this.line(this.buf.slice(0, i));
      this.buf = this.buf.slice(i + 1);
    }
  }

  /** Call once the process has exited, to read a last line that had no newline. */
  flush(): void {
    if (this.buf.trim()) this.line(this.buf);
    this.buf = "";
  }

  private line(raw: string): void {
    const t = raw.trim();
    if (!t.startsWith("{")) return;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(t) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = String(e.type ?? "");
    if (type === "assistant") {
      const msg = (e.message ?? {}) as Record<string, unknown>;
      const u = (msg.usage ?? {}) as Record<string, unknown>;
      // One message arrives as several events with the same id, one per content block.
      const id = typeof msg.id === "string" ? msg.id : `anon-${this.messages.size}`;
      const chars = (Array.isArray(msg.content) ? (msg.content as Record<string, unknown>[]) : []).reduce(
        (s, c) => s + (typeof c.text === "string" ? c.text.length : c.input !== undefined ? JSON.stringify(c.input).length : 0),
        this.messages.get(id)?.chars ?? 0,
      );
      this.messages.set(id, { input: n(u.input_tokens) + n(u.cache_creation_input_tokens), cached: n(u.cache_read_input_tokens), output: n(u.output_tokens), chars });
    } else if (type === "system" && e.subtype === "thinking_tokens") {
      this.thinking += n(e.estimated_tokens_delta);
    } else if (type === "rate_limit_event") {
      const found = fromClaudeEvent(e, Date.now());
      if (found.length) this.limits = found;
    } else if (type === "result") {
      this.finished = true;
      const u = (e.usage ?? {}) as Record<string, unknown>;
      if (Object.keys(u).length || typeof e.total_cost_usd === "number") {
        this.final = {
          inputTokens: n(u.input_tokens) + n(u.cache_creation_input_tokens),
          outputTokens: n(u.output_tokens),
          cachedTokens: n(u.cache_read_input_tokens),
          costUsd: typeof e.total_cost_usd === "number" ? e.total_cost_usd : undefined,
        };
      }
    } else if (type === "turn.completed") {
      this.finished = true;
      // Codex: input_tokens includes cached_input_tokens, and output_tokens includes reasoning tokens.
      const u = (e.usage ?? {}) as Record<string, unknown>;
      const cached = n(u.cached_input_tokens);
      this.turns.input += Math.max(0, n(u.input_tokens) - cached);
      this.turns.output += n(u.output_tokens);
      this.turns.cached += cached;
    }
  }

  /** Tokens so far. The CLI's own totals win once they arrive; before that, output is an estimate. */
  get usage(): Usage {
    if (this.final) return this.final;
    let { input, output, cached } = this.turns;
    output += this.thinking;
    for (const m of this.messages.values()) {
      input += m.input;
      cached += m.cached;
      output += Math.max(m.output, Math.round(m.chars / 2));
    }
    return { inputTokens: input, outputTokens: output, cachedTokens: cached };
  }

  /** What counts against `budget.maxTokensPerRun`: new input plus output. */
  get counted(): number {
    const u = this.usage;
    return u.inputTokens + u.outputTokens;
  }
}

/** Usage from a whole stdout. */
export function usageFrom(stdout: string): Usage {
  const m = new UsageMeter();
  m.feed(stdout);
  m.flush();
  return m.usage;
}

/** Words the agent CLIs print when a plan or rate limit stops them. Only ever applied to a failed run. */
const LIMIT_PATTERNS = [
  /usage[_ ]limit/i,
  /rate[_ ]limit/i,
  /quota (?:exceeded|reached)/i,
  /exceeded your (?:current )?quota/i,
  /insufficient[_ ]quota/i,
  /premium requests?.*(?:exhausted|limit)/i,
  /\b429\b.*too many requests/i,
  /too many requests/i,
];

export function looksLikeUsageLimit(text: string): boolean {
  return LIMIT_PATTERNS.some((re) => re.test(text));
}

export function fmtTokens(v: number): string {
  return v >= 10_000 ? `${Math.round(v / 1000)}k` : v.toLocaleString("en-US");
}
