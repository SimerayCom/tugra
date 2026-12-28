import {
  BUILD_ADMIT_HEADROOM_BYTES,
  DEFAULT_BUILD_NEED_BYTES,
  METRIC_FRESH_MS,
  admitBuild,
  asBuildWait,
  buildDiskNeedBytes,
  buildHostOf,
  buildLimitOf,
  buildNeedBytes,
  freeMemoryOf,
  loadBuildMemoryLimit,
  runningBuildsWhere,
  takesBuildSlot,
} from "./build-slots";

const GIB = 1024 ** 3;

describe("build admission", () => {
  it("sizes a build from the app's highest measured peak ×1.25, else a high default", () => {
    expect(buildNeedBytes([])).toBe(DEFAULT_BUILD_NEED_BYTES);
    expect(buildNeedBytes([null, undefined, 0n])).toBe(DEFAULT_BUILD_NEED_BYTES);
    expect(buildNeedBytes([1n * BigInt(GIB), 2n * BigInt(GIB), null])).toBe(Math.ceil(2 * GIB * 1.25));
    expect(DEFAULT_BUILD_NEED_BYTES).toBeGreaterThanOrEqual(3 * GIB); // a Nuxt/Next build without history
  });

  it("asks twice the last image of disk, at least 5 GiB", () => {
    expect(buildDiskNeedBytes(null)).toBe(5 * GIB);
    expect(buildDiskNeedBytes(1 * GIB)).toBe(5 * GIB);
    expect(buildDiskNeedBytes(4n * BigInt(GIB))).toBe(8 * GIB);
  });

  it("trusts only a fresh memory reading", () => {
    const now = Date.now();
    expect(freeMemoryOf({ ts: new Date(now - 10_000), memUsed: 1n * BigInt(GIB), memTotal: 4n * BigInt(GIB) }, now)).toBe(3 * GIB);
    expect(freeMemoryOf({ ts: new Date(now - METRIC_FRESH_MS - 1), memUsed: 0, memTotal: 4 * GIB }, now)).toBeNull();
    expect(freeMemoryOf(null, now)).toBeNull();
  });

  it("always lets the first build on a server start", () => {
    expect(admitBuild({ needBytes: 9 * GIB, runningNeeds: [], freeBytes: null, limit: null })).toBeNull();
    expect(admitBuild({ needBytes: 9 * GIB, runningNeeds: [], freeBytes: 1 * GIB, limit: null })).toBeNull();
  });

  it("holds a second Nuxt build on the 4 GB server of 3 Dec (2.4 GB free, one build running)", () => {
    const w = admitBuild({ needBytes: 3 * GIB, runningNeeds: [3 * GIB], freeBytes: 2.4 * GIB, limit: null });
    expect(w).toEqual({ code: "ram", needBytes: 3 * GIB, freeBytes: 2.4 * GIB, running: 1, limit: null });
  });

  it("admits a further build only when both fit with the headroom", () => {
    const need = 2 * GIB;
    const fits = 2 * GIB + need + BUILD_ADMIT_HEADROOM_BYTES;
    expect(admitBuild({ needBytes: need, runningNeeds: [2 * GIB], freeBytes: fits, limit: null })).toBeNull();
    expect(admitBuild({ needBytes: need, runningNeeds: [2 * GIB], freeBytes: fits - 1, limit: null })?.code).toBe("ram");
  });

  it("waits when it cannot read the memory (unsure → queue)", () => {
    expect(admitBuild({ needBytes: GIB, runningNeeds: [GIB], freeBytes: null, limit: null })?.code).toBe("unknown");
  });

  it("never goes over the operator's limit, however much memory is free", () => {
    expect(admitBuild({ needBytes: GIB, runningNeeds: [GIB], freeBytes: 60 * GIB, limit: 1 })?.code).toBe("cap");
    expect(admitBuild({ needBytes: GIB, runningNeeds: [GIB], freeBytes: 60 * GIB, limit: 2 })).toBeNull();
    expect(buildLimitOf({ maxConcurrentBuilds: null })).toBeNull();
    expect(buildLimitOf({ maxConcurrentBuilds: 0 })).toBeNull();
    expect(buildLimitOf({ maxConcurrentBuilds: 99 })).toBe(8);
  });

  it("reads a stored wait reason back, and nothing else", () => {
    expect(asBuildWait({ code: "ram", needBytes: 5, freeBytes: 3, running: 1, limit: null })).toEqual({ code: "ram", needBytes: 5, freeBytes: 3, running: 1, limit: null });
    expect(asBuildWait({ code: "cleanup", needBytes: 0, freeBytes: null, running: 0, limit: null })).toMatchObject({ code: "cleanup" });
    expect(asBuildWait({ code: "boom" })).toBeNull();
    expect(asBuildWait(null)).toBeNull();
  });

  it("builds on the build server when one is set, else on the app's own server", () => {
    expect(buildHostOf({ source: "GIT", serverId: "s1" })).toBe("s1");
    expect(buildHostOf({ source: "GIT", serverId: "s1", buildServerId: "b1" })).toBe("b1");
    expect(buildHostOf({ source: "COMPOSE", gitUrl: "https://x/y.git", serverId: "s1" })).toBe("s1");
  });

  it("reads the operator's memory limit; one that is absent, too small or unreadable means automatic, never a failed deploy", async () => {
    const of = (r: unknown) => loadBuildMemoryLimit({ server: { findUnique: async () => r } } as never, "s1");
    expect(await Promise.all([of({ buildMemoryLimitMb: 2048 }), of({ buildMemoryLimitMb: null }), of(null), of({ buildMemoryLimitMb: 100 })])).toEqual([2048, null, null, null]);
    expect(await loadBuildMemoryLimit({ server: { findUnique: async () => Promise.reject(new Error("db")) } } as never, "s1")).toBeNull();
  });

  it("has no build host for an image app, a stored compose stack or a swarm app", () => {
    expect(buildHostOf({ source: "IMAGE", serverId: "s1" })).toBeNull();
    expect(buildHostOf({ source: "COMPOSE", gitUrl: null, serverId: "s1" })).toBeNull();
    expect(buildHostOf({ source: "GIT", serverId: "s1", clusterId: "c1" })).toBeNull();
  });

  it("gates only a normal deploy, never a rollback or an app move's deploy", () => {
    expect(takesBuildSlot({ kind: "DEPLOY", idempotencyKey: null })).toBe(true);
    expect(takesBuildSlot({ kind: "DEPLOY", idempotencyKey: "gh:push:abc" })).toBe(true);
    expect(takesBuildSlot({ kind: "ROLLBACK" })).toBe(false);
    expect(takesBuildSlot({ kind: "DEPLOY", idempotencyKey: "move:m1" })).toBe(false);
    expect(takesBuildSlot({ kind: "DEPLOY", idempotencyKey: "move:m1:rb" })).toBe(false);
  });

  it("counts the running builds of apps that build on the host, by build server first", () => {
    const w = runningBuildsWhere("s1") as { status: string; kind: string; application: { AND: unknown[] } };
    expect(w.status).toBe("RUNNING");
    expect(w.kind).toBe("DEPLOY");
    expect(w.application.AND).toContainEqual({ OR: [{ buildServerId: "s1" }, { buildServerId: null, serverId: "s1" }] });
  });

  it("a deploy whose build is over no longer holds a slot while it cuts over, soaks and checks health", () => {
    expect((runningBuildsWhere("s1") as { buildFinishedAt?: unknown }).buildFinishedAt).toBeNull();
  });
});
