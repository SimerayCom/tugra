import { CLOUDFLARE_RANGES_TAG } from "@tugra/shared";
import { lockedAppsWhere, namedApps, originLockFilesFor, originLockOutdated, originLockRecordAfter, originLockTagOf, proxyBindLockRefusal } from "./origin-lock-guard";

describe("origin lock guard", () => {
  it("finds a server's locked apps by the stored entry", () => {
    expect(lockedAppsWhere("s1")).toEqual({ serverId: "s1", ipAllowlist: { has: "cloudflare" } });
  });

  it("keeps the files of other servers' locked apps and of every app with a deploy under way, whatever its settings say now", async () => {
    const own = ["cloudflare", "203.0.113.7"];
    const locked = [
      { id: "here", serverId: "s1", ipAllowlist: own },
      { id: "there", serverId: "s2", ipAllowlist: own },
      { id: "plain", serverId: "s1", ipAllowlist: ["cloudflare"] },
    ];
    // "changing": its operator address was removed while its deploy runs with the settings from before
    const findMany = jest.fn(async (q: { where: { deployments?: unknown } }) => (q.where.deployments ? [{ id: "changing" }, { id: "here" }] : locked));
    const files = await originLockFilesFor({ application: { findMany } } as never, "s1");
    expect(files.apps.map((f) => f.name)).toEqual(["tugra-origin-here.yml"]);
    expect([...files.keep!].sort()).toEqual(["tugra-origin-changing.yml", "tugra-origin-here.yml", "tugra-origin-there.yml"]);
    const deploying = findMany.mock.calls.map(([q]) => q.where).find((w) => w.deployments);
    expect(deploying).toEqual({ clusterId: null, deployments: { some: { status: { in: ["QUEUED", "RUNNING"] } } } });
    // asked first: a deploy that ends between the two reads has already started its container, which the server then shows
    expect(findMany.mock.calls[0][0].where.deployments).toBeDefined();
  });

  it("names up to five apps in a refusal and counts the rest", () => {
    expect(namedApps(["a"])).toBe("a");
    expect(namedApps(["a", "b", "c", "d", "e"])).toBe("a, b, c, d, e");
    expect(namedApps(["a", "b", "c", "d", "e", "f", "g"])).toBe("a, b, c, d, e and 2 more");
    expect(proxyBindLockRefusal(["shop"])).toMatch(/locked to Cloudflare \(shop\).*Remove their lock first/);
  });

  it("tags a deploy with the vendored ranges only when its spec is locked on a single server", () => {
    expect(originLockTagOf({ clusterId: null }, { ipAllowlist: ["cloudflare"] })).toBe(CLOUDFLARE_RANGES_TAG);
    expect(originLockTagOf({ clusterId: null }, { ipAllowlist: ["203.0.113.7", "cloudflare"] })).toBe(CLOUDFLARE_RANGES_TAG);
    expect(originLockTagOf({ clusterId: null }, { ipAllowlist: ["203.0.113.7"] })).toBeNull();
    expect(originLockTagOf({ clusterId: null }, { ipAllowlist: undefined })).toBeNull();
    expect(originLockTagOf({ clusterId: "c1" }, { ipAllowlist: ["cloudflare"] })).toBeNull();
  });

  it("writes the record only when it changes", () => {
    expect(originLockRecordAfter({ clusterId: null, originLockRanges: null }, { ipAllowlist: [] })).toEqual({});
    expect(originLockRecordAfter({ clusterId: null }, { ipAllowlist: [] })).toEqual({});
    expect(originLockRecordAfter({ clusterId: null, originLockRanges: null }, { ipAllowlist: ["cloudflare"] })).toEqual({ originLockRanges: CLOUDFLARE_RANGES_TAG });
    expect(originLockRecordAfter({ clusterId: null, originLockRanges: CLOUDFLARE_RANGES_TAG }, { ipAllowlist: ["cloudflare"] })).toEqual({});
    expect(originLockRecordAfter({ clusterId: null, originLockRanges: "00000000" }, { ipAllowlist: ["cloudflare"] })).toEqual({ originLockRanges: CLOUDFLARE_RANGES_TAG });
    expect(originLockRecordAfter({ clusterId: null, originLockRanges: CLOUDFLARE_RANGES_TAG }, { ipAllowlist: ["203.0.113.7"] })).toEqual({ originLockRanges: null });
  });

  it("calls a lock outdated when the serving container does not admit what the settings and this release ask for", () => {
    const base = { clusterId: null, servingDeploymentId: "d1", ipAllowlist: ["cloudflare"] };
    expect(originLockOutdated({ ...base, originLockRanges: CLOUDFLARE_RANGES_TAG })).toBe(false);
    expect(originLockOutdated({ ...base, originLockRanges: "00000000" })).toBe(true); // older ranges
    expect(originLockOutdated({ ...base, originLockRanges: null })).toBe(true); // turned on since the last deploy
    expect(originLockOutdated({ ...base, servingDeploymentId: null, originLockRanges: null })).toBe(false); // never deployed: nothing runs
    expect(originLockOutdated({ ...base, ipAllowlist: [], originLockRanges: "00000000" })).toBe(false); // not locked (any more)
    expect(originLockOutdated({ ...base, clusterId: "c1", originLockRanges: null })).toBe(false);
  });
});
