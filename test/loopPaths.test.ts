import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { archiveTarget, lamplighterDir, loopLocation, restoreTarget } from "../src/core/loopPaths";

const p = (...a: string[]) => path.join("/r", ...a);

describe("loopPaths", () => {
  it("tells live, archived and other loop files apart", () => {
    expect(loopLocation(p(".lamplighter", "a.loop.md"))).toBe("active");
    expect(loopLocation(p(".lamplighter", "archive", "a.loop.md"))).toBe("archived");
    expect(loopLocation(p("archive", "a.loop.md"))).toBe("other");
    expect(loopLocation(p(".lamplighter", "a.md"))).toBe("other");
    expect(lamplighterDir(p(".lamplighter", "archive", "a.loop.md"))).toBe(p(".lamplighter"));
  });

  it("archives next to older archived copies without overwriting them", async () => {
    const taken = new Set([p(".lamplighter", "archive", "a.loop.md"), p(".lamplighter", "archive", "a-2.loop.md")]);
    expect(await archiveTarget(p(".lamplighter", "a.loop.md"), async (f) => taken.has(f))).toBe(p(".lamplighter", "archive", "a-3.loop.md"));
    expect(await archiveTarget(p(".lamplighter", "b.loop.md"), async (f) => taken.has(f))).toBe(p(".lamplighter", "archive", "b.loop.md"));
  });

  it("restores to the live folder under the same file name", () => {
    expect(restoreTarget(p(".lamplighter", "archive", "a-2.loop.md"))).toBe(p(".lamplighter", "a-2.loop.md"));
  });
});
