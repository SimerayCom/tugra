import { describe, expect, it } from "vitest";
import { middleTruncate } from "./truncated-value";

describe("middleTruncate", () => {
  it("keeps short values as they are", () => {
    expect(middleTruncate("nginx:1.27")).toBe("nginx:1.27");
  });
  it("keeps an image's name and the ends of its digest", () => {
    const v = "ghcr.io/willnorris/imageproxy:latest@sha256:c56d0f1e2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8f9bc305";
    expect(middleTruncate(v)).toBe("ghcr.io/willnorris/imageproxy:latest@sha256:c56d…f9bc305");
  });
  it("shortens any other long value in the middle within the limit", () => {
    const v = "https://github.com/someone/a-very-long-repository-name-that-goes-on.git#main";
    const out = middleTruncate(v, 40);
    expect(out.length).toBeLessThanOrEqual(40);
    expect(out).toContain("…");
    expect(out.startsWith("https://github.com/")).toBe(true);
    expect(out.endsWith("on.git#main")).toBe(true);
  });
});
