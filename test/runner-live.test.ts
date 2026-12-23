import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { execAgent, runLoop, type ExecFn, type RunOptions } from "../src/core/runner";
import { RunLog } from "../src/core/runLog";
import type { RunRecord } from "../src/core/types";

function setup(loopYaml = "") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "live-")));
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".lamplighter"), { recursive: true });
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo }).toString().trim();
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "T");
  g("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
  writeFileSync(join(repo, ".lamplighter", "instructions.md"), "Be brief.\n");
  writeFileSync(join(repo, ".lamplighter", "job.loop.md"), `---\nname: job\nschedule: manual\n${loopYaml}\n---\nDo the job.\n`);
  g("add", ".");
  g("commit", "-qm", "init");
  const log = new RunLog(join(root, "runs"));
  const run = (exec: ExecFn, over: Partial<RunOptions> = {}) => runLoop({ repoRoot: repo, loopFile: join(repo, ".lamplighter", "job.loop.md"), log, exec, packageExists: async () => true, stopPollMs: 20, env: {}, ...over });
  return { root, repo, g, log, run };
}

const ev = (o: object) => `${JSON.stringify(o)}\n`;
const said = (id: string, text: string, input = 100) => ev({ type: "assistant", message: { id, content: [{ type: "text", text }], usage: { input_tokens: input, output_tokens: 3 } } });
const RESULT = { type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: 0.1, usage: { input_tokens: 100, output_tokens: 50 } };

/** A fake agent that prints events one by one and ends early when aborted, like a real process. */
const streaming = (events: string[], onEvent?: (i: number, cwd: string) => void | Promise<void>): ExecFn => async (_c, _a, opts) => {
  let stdout = "";
  for (const [i, e] of events.entries()) {
    if (opts.signal?.aborted) return { code: 143, stdout, stderr: "", timedOut: false };
    await onEvent?.(i, opts.cwd);
    stdout += e;
    // Cut in the middle, as pipes do.
    opts.onOutput?.(e.slice(0, 15), "stdout");
    opts.onOutput?.(e.slice(15), "stdout");
    await new Promise((r) => setTimeout(r, 5));
  }
  return { code: opts.signal?.aborted ? 143 : 0, stdout, stderr: "", timedOut: false };
};

describe("live steps", () => {
  it("are logged as they happen, whole and with secrets scrubbed", async () => {
    const s = setup();
    const key = "AKIAABCDEFGHIJKLMNOP";
    let during = 0;
    const seen: string[] = [];
    const exec = streaming([said("m1", "Looking around."), said("m2", `${"x".repeat(385)} ${key}`), said("m3", "Almost there."), ev(RESULT)], async (i) => {
      if (i === 3) {
        await new Promise((r) => setTimeout(r, 50));
        const id = (await s.log.recent())[0]!.id;
        during = (await s.log.steps(id)).length;
      }
    });
    const rec = await s.run(exec, { onStep: (x) => seen.push(x.text) });
    expect(during).toBe(3);
    const steps = await s.log.steps(rec.id);
    expect(steps.map((x) => x.kind)).toEqual(["say", "say", "say", "done"]);
    expect(seen).toHaveLength(4);
    expect(JSON.stringify(steps)).not.toContain("AKIAABCDE");
  });

  it("are forgotten after 30 days, unlike the run record", async () => {
    const s = setup();
    await s.log.appendSteps("old", [{ kind: "say", text: "hi" }]);
    const f = join(s.root, "runs", "live", "old.jsonl");
    utimesSync(f, new Date(0), new Date(0));
    await s.log.appendSteps("new", [{ kind: "say", text: "hi" }]);
    await s.log.pruneSteps(new Date());
    expect(await s.log.steps("old")).toEqual([]);
    expect(await s.log.steps("new")).toHaveLength(1);
  });
});

describe("stopping a run", () => {
  it("ends the agent on a stop request and keeps its partial work, uncommitted", async () => {
    const s = setup();
    const exec = streaming(Array.from({ length: 400 }, (_, i) => said(`m${i}`, `step ${i}`)), async (i, cwd) => {
      if (i !== 2) return;
      writeFileSync(join(cwd, "half.txt"), "half\n");
      await s.log.requestStop((await s.log.recent())[0]!.id);
    });
    const rec = await s.run(exec);
    expect(rec).toMatchObject({ status: "failed", stopped: "user", reason: "stopped by you" });
    expect(readFileSync(join(rec.worktree!, "half.txt"), "utf8")).toBe("half\n");
    expect(s.g("log", "-1", "--format=%s", rec.branch!)).toBe("init");
    expect(await s.log.stopRequested(rec.id)).toBe(false);
  });

  it("leaves nothing behind when the agent had changed nothing, and never starts it when already stopped", async () => {
    const s = setup();
    let started = false;
    const rec = await s.run(async () => ((started = true), { code: 0, stdout: "", stderr: "", timedOut: false }), { signal: AbortSignal.abort() });
    expect(started).toBe(false);
    expect(rec).toMatchObject({ status: "failed", stopped: "user" });
    expect(rec.worktree).toBeUndefined();
    expect(s.g("branch", "--list", "agent/*")).toBe("");
  });

  it.runIf(process.platform !== "win32")("ends the commands the agent started too", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tree-")));
    const c = new AbortController();
    const t0 = Date.now();
    const p = execAgent(process.execPath, ["-e", `const c=require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"});console.log("é"+c.pid);setInterval(()=>{},1000)`], {
      cwd: dir,
      env: {},
      timeoutMs: 20_000,
      signal: c.signal,
      onOutput: () => c.abort(),
    });
    const r = await p;
    expect(Date.now() - t0).toBeLessThan(4_000);
    const pid = Number(/é(\d+)/.exec(r.stdout)![1]);
    expect(pid).toBeGreaterThan(0);
    await new Promise((x) => setTimeout(x, 100));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("leaves out variables a plan-only loop must not see", async () => {
    process.env.LAMP_TEST_KEY = "x";
    try {
      const show = ["-e", "console.log(String(process.env.LAMP_TEST_KEY), process.env.ADDED)"];
      const o = { cwd: tmpdir(), env: { ADDED: "y" }, timeoutMs: 10_000 };
      expect((await execAgent(process.execPath, show, o)).stdout.trim()).toBe("x y");
      expect((await execAgent(process.execPath, show, { ...o, unsetEnv: ["LAMP_TEST_KEY"] })).stdout.trim()).toBe("undefined y");
    } finally {
      delete process.env.LAMP_TEST_KEY;
    }
  });
});

describe("token limit", () => {
  it("stops the agent part-way and reports what it had used", async () => {
    const s = setup("budget: { maxTokensPerRun: 1000 }");
    let events = 0;
    const exec = streaming(Array.from({ length: 50 }, (_, i) => said(`m${i}`, "word ".repeat(40), 200)), (i, cwd) => {
      events++;
      if (i === 0) writeFileSync(join(cwd, "half.txt"), "half\n");
    });
    const rec = await s.run(exec);
    expect(events).toBeLessThan(8);
    expect(rec).toMatchObject({ status: "failed", stopped: "token-cap", reason: expect.stringMatching(/over this loop's limit of 1,000 a run/) });
    expect(rec.inputTokens).toBeGreaterThan(0);
    expect(rec.worktree).toBeTruthy();
  });

  it("never throws away a finished run: going over at the end is a note", async () => {
    const s = setup("budget: { maxTokensPerRun: 1000 }");
    const over = { ...RESULT, usage: { input_tokens: 5000, output_tokens: 10 } };
    const rec = await s.run(streaming([said("m1", "hi"), ev(over)], (_i, cwd) => writeFileSync(join(cwd, "b.txt"), "b\n")));
    expect(rec).toMatchObject({ status: "succeeded", filesChanged: 1 });
    expect(rec.stopped).toBeUndefined();
    expect(rec.guardFindings?.map((f) => f.message).join()).toMatch(/used 5,010 tokens/);
  });
});

describe("runs cut off by a restart", () => {
  const running = (over: Partial<RunRecord>): RunRecord => ({ id: "dead0001", loop: "job", agent: "claude-code", startedAt: new Date().toISOString(), status: "running", ...over });

  it("are closed, so the loop can run again", async () => {
    const s = setup();
    const gone = Number(execFileSync(process.execPath, ["-e", "console.log(process.pid)"]).toString());
    await s.log.append(running({ runnerPid: gone }));
    const rec = await s.run(streaming([ev(RESULT)]));
    expect(rec.status).toBe("succeeded");
    expect((await s.log.recent()).find((r) => r.id === "dead0001")).toMatchObject({ status: "failed", reason: expect.stringMatching(/cut off/) });
  });

  it("but a run that is still going blocks a second one", async () => {
    const s = setup();
    await s.log.append(running({ runnerPid: process.pid }));
    expect(await s.run(streaming([ev(RESULT)]))).toMatchObject({ status: "skipped", reason: expect.stringMatching(/still going/) });
  });

  it("without a pid (before 0.2.0) are closed after two hours", async () => {
    const s = setup();
    await s.log.append(running({}));
    expect(await s.log.closeStale(new Date())).toHaveLength(0);
    expect(await s.log.closeStale(new Date(Date.now() + 3 * 3_600_000))).toHaveLength(1);
  });
});

describe("git the agent did itself", () => {
  const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd });

  it("a commit is noted, still checked, and not committed twice", async () => {
    const s = setup();
    const rec = await s.run(streaming([ev(RESULT)], (_i, cwd) => {
      writeFileSync(join(cwd, "b.txt"), "b\n");
      g(cwd, "add", ".");
      g(cwd, "commit", "-qm", "mine");
    }));
    expect(rec).toMatchObject({ status: "succeeded", filesChanged: 1 });
    expect(rec.guardFindings?.map((f) => f.message).join()).toMatch(/made 1 commit itself/);
  });

  it("a push holds the run", async () => {
    const s = setup();
    const bare = join(s.root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    s.g("remote", "add", "origin", bare);
    s.g("push", "-q", "origin", "main");
    const rec = await s.run(streaming([ev(RESULT)], (_i, cwd) => {
      writeFileSync(join(cwd, "b.txt"), "b\n");
      g(cwd, "add", ".");
      g(cwd, "commit", "-qm", "mine");
      g(cwd, "push", "-q", "origin", "HEAD");
    }));
    expect(rec).toMatchObject({ status: "held", reason: expect.stringMatching(/pushed its work itself/) });
  });

  /** A repo with a remote that a colleague also pushes to, and an agent that acts on both. */
  async function withRemote(act: (cwd: string, bare: string, root: string) => void) {
    const s = setup();
    const bare = join(s.root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    s.g("remote", "add", "origin", bare);
    s.g("push", "-q", "origin", "main");
    return s.run(streaming([ev(RESULT)], (_i, cwd) => act(cwd, bare, s.root)));
  }
  const commit = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), "x\n");
    g(cwd, "add", ".");
    g(cwd, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", file);
  };

  it("a push straight to main holds the run too, also when more commits follow", async () => {
    const rec = await withRemote((cwd) => {
      commit(cwd, "b.txt");
      g(cwd, "push", "-q", "origin", "HEAD:main");
      commit(cwd, "c.txt");
    });
    expect(rec.status).toBe("held");
    expect(rec.guardFindings?.map((f) => f.message).join()).toMatch(/pushed to main itself/);
  });

  it("a colleague's push that was only fetched during the run does not", async () => {
    const rec = await withRemote((cwd, bare, root) => {
      const other = join(root, "other");
      g(root, "clone", "-q", bare, other);
      commit(other, "theirs.txt");
      g(other, "push", "-q", "origin", "HEAD:main");
      g(cwd, "pull", "-q", "--ff-only", "origin", "main");
      commit(cwd, "b.txt");
    });
    expect(rec.status).toBe("succeeded");
    expect(rec.guardFindings?.some((f) => f.severity === "block")).toBe(false);
  });
});

describe("fixing conflicts", () => {
  /** A run held because main moved on in the same place. */
  async function held() {
    const s = setup();
    const first = await s.run(streaming([ev(RESULT)], (_i, cwd) => {
      writeFileSync(join(cwd, "a.txt"), "one\nAGENT\nthree\n");
      writeFileSync(join(cwd, "new.txt"), "new\n");
    }));
    writeFileSync(join(s.repo, "a.txt"), "one\nMAIN\nthree\n");
    s.g("commit", "-qam", "main moved");
    const rec: RunRecord = { ...first, status: "held", guardFindings: [{ guard: "conflict", severity: "block", file: "a.txt", message: "conflicts with main" }] };
    return { s, rec };
  }

  it("starts from the earlier work with the clash marked, though the agent may not merge or rebase", async () => {
    const { s, rec } = await held();
    let before = "";
    let prompt = "";
    const exec: ExecFn = async (_c, args, o) => {
      prompt = args[1]!;
      before = readFileSync(join(o.cwd, "a.txt"), "utf8");
      writeFileSync(join(o.cwd, "a.txt"), "one\nMAIN AGENT\nthree\n");
      return { code: 0, stdout: ev(RESULT), stderr: "", timedOut: false };
    };
    const fixed = await s.run(exec, { fixOf: rec });
    expect(before).toMatch(/<<<<<<<[^]*MAIN[^]*AGENT[^]*>>>>>>>/);
    expect(prompt).toMatch(/already in your working tree/);
    expect(fixed).toMatchObject({ status: "succeeded", filesChanged: 2 });
    expect(s.g("show", `${fixed.branch}:new.txt`)).toBe("new");
    expect(s.g("merge-base", "--is-ancestor", "main", fixed.branch!)).toBe("");
  });

  it("holds the run when markers are left in", async () => {
    const { s, rec } = await held();
    const fixed = await s.run(streaming([ev(RESULT)]), { fixOf: rec });
    expect(fixed.status).toBe("held");
    expect(fixed.guardFindings?.map((f) => f.message)).toContain("still has conflict markers");
  });
});
