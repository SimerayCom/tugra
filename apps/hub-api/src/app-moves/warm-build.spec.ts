import { WARM_BUILD_STALE_MS, parseWarmBuild, warmBuildDiskShort, warmBuildView } from "./warm-build";

describe("the build after a move, as it is stored and shown", () => {
  const now = Date.parse("2026-01-02T00:00:00.000Z");
  const ago = (ms: number): string => new Date(now - ms).toISOString();

  it("reads only what it wrote", () => {
    expect(parseWarmBuild(null)).toBeNull();
    expect(parseWarmBuild({ state: "else", at: ago(0) })).toBeNull();
    expect(parseWarmBuild({ state: "failed", at: ago(0), reason: "anything" })).toEqual({ state: "failed", at: ago(0) });
    expect(parseWarmBuild({ state: "skipped", at: ago(0), reason: "cache_off" })).toEqual({ state: "skipped", at: ago(0), reason: "cache_off" });
  });

  it("one that a restart of the hub cut off does not read as running for ever", () => {
    expect(warmBuildView({ state: "running", at: ago(1000) }, new Date(now), now)).toMatchObject({ state: "running" });
    expect(warmBuildView({ state: "running", at: ago(WARM_BUILD_STALE_MS + 1) }, new Date(now), now)).toMatchObject({ state: "failed", reason: "interrupted" });
  });

  it("while the move itself still runs it waits, however long that takes", () => {
    expect(warmBuildView({ state: "asked", at: ago(3 * WARM_BUILD_STALE_MS) }, null, now)).toMatchObject({ state: "asked" });
    expect(warmBuildView({ state: "asked", at: ago(0) }, new Date(now - WARM_BUILD_STALE_MS - 1), now)).toMatchObject({ state: "failed", reason: "interrupted" });
  });

  it("which hub process runs it stays inside the hub", () => {
    expect(warmBuildView({ state: "running", at: ago(0), owner: "boot-1" }, new Date(now), now)).toEqual({ state: "running", at: ago(0) });
  });

  it("only a fresh reading says that the disk is short", () => {
    const sample = (age: number, free: number) => ({ ts: new Date(now - age), diskUsed: BigInt(100 - free), diskTotal: 100n });
    expect(warmBuildDiskShort(null, 10, now)).toBe(false);
    expect(warmBuildDiskShort(sample(0, 9), 10, now)).toBe(true);
    expect(warmBuildDiskShort(sample(0, 10), 10, now)).toBe(false);
    expect(warmBuildDiskShort(sample(3600_000, 1), 10, now)).toBe(false);
  });
});
