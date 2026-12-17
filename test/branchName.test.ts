import { describe, expect, it } from "vitest";
import { isProtected, renderBranchName, slug, validateBranchName, validateBranchTemplate } from "../src/core/branchName";

describe("branch names", () => {
  const ctx = { loop: "Nightly Tests", agent: "claude-code", id: "a1b2c3d4", now: new Date(2026, 11, 7, 9, 5) };

  it("renders templates", () => {
    expect(renderBranchName("agent/{loop}/{date}-{id}", ctx)).toBe("agent/nightly-tests/2026-12-07-a1b2c3d4");
    expect(renderBranchName("feat/{ticket}-{time}", { ...ctx, ticket: "ABC-12" })).toBe("feat/abc-12-0905");
  });

  it("validates templates", () => {
    expect(validateBranchTemplate("agent/{loop}/{id}")).toBeUndefined();
    expect(validateBranchTemplate("agent/{nope}/{id}")).toMatch(/unknown placeholder/);
    expect(validateBranchTemplate("agent/{loop}")).toMatch(/\{id\}/);
    expect(validateBranchTemplate("agent//{id}")).toMatch(/\/\//);
  });

  it("applies git ref rules", () => {
    expect(validateBranchName("ok/name-1")).toBeUndefined();
    for (const bad of ["a b", "a..b", "a/", "/a", "a.lock", "a/.b", "a~1", "a:b"]) expect(validateBranchName(bad)).toBeDefined();
  });

  it("slugs free text", () => {
    expect(slug("  Fix: The Bug!! ")).toBe("fix-the-bug");
  });

  it("matches protected patterns", () => {
    const p = ["main", "release/*", "hotfix/**"];
    expect(isProtected("main", p)).toBe(true);
    expect(isProtected("release/1.2", p)).toBe(true);
    expect(isProtected("release/1.2/x", p)).toBe(false);
    expect(isProtected("hotfix/a/b", p)).toBe(true);
    expect(isProtected("agent/x/1", p)).toBe(false);
  });
});
