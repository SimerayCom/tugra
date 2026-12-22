import { httpsHosts, originPullState as state } from "./origin-pull-state";
import { buildConfigSnapshot } from "../deploy/config-snapshot";
import { traefikLabels, type AppSpec } from "../deploy/deploy-script";

type Neighbour = Record<string, unknown>;
const app = { id: "a1", teamId: "t1", serverId: "s1", clusterId: null as string | null, domain: "x.example.com" as string | null, domainRedirect: null as string | null, certType: "le-http", extraDomains: [] as string[], ipAllowlist: ["cloudflare"], cloudflareAop: true, cloudflareAopCa: null as string | null, servingDeploymentId: "d1" as string | null, originLockRanges: "tag" as string | null };
const neighbour = (over: Neighbour = {}): Neighbour => ({ id: "b1", name: "api", teamId: "t1", domain: "x.example.com", domainRedirect: null, certType: "le-http", extraDomains: [], ipAllowlist: [], cloudflareAop: false, cloudflareAopCa: null, serviceDomains: [], ...over });

/** The reader may open every app of team t1 except "hidden". */
const readable = jest.fn(async (apps: { id: string; teamId: string }[]) => new Set(apps.filter((a) => a.teamId === "t1" && a.id !== "hidden").map((a) => a.id)));
const originPullState = (prisma: Parameters<typeof state>[0], a: Parameters<typeof state>[1], services: string[]) => state(prisma, a, services, readable);

function db(o: { snapshot?: unknown; served?: string | null; neighbours?: Neighbour[] } = {}) {
  const findUnique = jest.fn().mockResolvedValue({ configSnapshot: o.snapshot === undefined ? { originPull: true } : o.snapshot, servedOriginPull: o.served ?? null });
  const findMany = jest.fn().mockResolvedValue(o.neighbours ?? []);
  return { prisma: { deployment: { findUnique }, application: { findMany } } as never, findUnique, findMany };
}

describe("originPullState: pending", () => {
  it("is false when the running deployment was rendered with the saved certificate setting", async () => {
    expect(await originPullState(db().prisma, app, [])).toEqual({ pending: false, sharedHost: { apps: [], others: 0 } });
  });

  it("is true once the certificate is turned on after the last deploy, until one renders it", async () => {
    expect((await originPullState(db({ snapshot: {} }).prisma, app, []))?.pending).toBe(true);
  });

  it("is true when it is turned off, alone or with the lock: the running app still refuses every other connection", async () => {
    expect((await originPullState(db().prisma, { ...app, cloudflareAop: false }, []))?.pending).toBe(true);
    expect((await originPullState(db().prisma, { ...app, cloudflareAop: false, ipAllowlist: [] }, []))?.pending).toBe(true);
  });

  it("is true when the own certificate changed, and compares what buildConfigSnapshot recorded", async () => {
    const spec = (ca: string | null) => ({ id: "a1", name: "x", source: "IMAGE", image: "nginx", ipAllowlist: ["cloudflare"], cloudflareAop: true, cloudflareAopCa: ca }) as unknown as AppSpec;
    const recorded = buildConfigSnapshot(spec("PEM-A"));
    expect((await originPullState(db({ snapshot: recorded }).prisma, { ...app, cloudflareAopCa: "PEM-A" }, []))?.pending).toBe(false);
    expect((await originPullState(db({ snapshot: recorded }).prisma, { ...app, cloudflareAopCa: "PEM-B" }, []))?.pending).toBe(true);
    expect((await originPullState(db({ snapshot: recorded }).prisma, app, []))?.pending).toBe(true);
  });

  it("never claims a difference it cannot see: no running deployment, or one without a recorded configuration", async () => {
    expect((await originPullState(db({ snapshot: null }).prisma, app, []))?.pending).toBe(false);
    const t = db();
    expect((await originPullState(t.prisma, { ...app, servingDeploymentId: null }, []))?.pending).toBe(false);
    expect(t.findUnique).not.toHaveBeenCalled();
  });

  it("a version started without a recorded configuration (a rollback), or again with other settings, is compared by what it was started with", async () => {
    expect((await originPullState(db({ snapshot: null, served: "" }).prisma, app, []))?.pending).toBe(true);
    expect((await originPullState(db({ snapshot: null, served: "shared" }).prisma, app, []))?.pending).toBe(false);
    expect((await originPullState(db({ snapshot: null, served: "shared" }).prisma, { ...app, cloudflareAop: false }, []))?.pending).toBe(true);
    expect((await originPullState(db({ snapshot: {}, served: "shared" }).prisma, app, []))?.pending).toBe(false);
  });

  it("asks the database nothing for an app that has nothing to do with it", async () => {
    const t = db();
    expect(await originPullState(t.prisma, { ...app, cloudflareAop: false, ipAllowlist: [], originLockRanges: null }, [])).toBeUndefined();
    expect(await originPullState(t.prisma, { ...app, clusterId: "c1" }, [])).toBeUndefined();
    expect(t.findUnique).not.toHaveBeenCalled();
    expect(t.findMany).not.toHaveBeenCalled();
  });

  it("says nothing for a locked app without the certificate, running as saved", async () => {
    expect(await originPullState(db({ snapshot: {} }).prisma, { ...app, cloudflareAop: false }, [])).toBeUndefined();
  });
});

describe("originPullState: an app on the same host with another certificate setting", () => {
  const shared = async (neighbours: Neighbour[], over: Partial<typeof app> = {}, services: string[] = []) => (await originPullState(db({ neighbours }).prisma, { ...app, ...over }, services))?.sharedHost;

  it("names the apps the reader may open and only counts the rest (another team's, or a project the member has no access to)", async () => {
    expect(await shared([neighbour(), neighbour({ id: "b2", name: "secret-name", teamId: "t2" }), neighbour({ id: "hidden", name: "also-secret" })])).toEqual({ apps: ["api"], others: 2 });
  });

  it("is quiet when the neighbour asks for the same certificate", async () => {
    expect(await shared([neighbour({ ipAllowlist: ["cloudflare"], cloudflareAop: true })])).toEqual({ apps: [], others: 0 });
  });

  it("counts a neighbour whose certificate setting is stored but off without the lock", async () => {
    expect(await shared([neighbour({ ipAllowlist: [], cloudflareAop: true })])).toEqual({ apps: ["api"], others: 0 });
  });

  it("counts own certificates as different: each app has its own TLS option, whatever the text", async () => {
    expect(await shared([neighbour({ ipAllowlist: ["cloudflare"], cloudflareAop: true, cloudflareAopCa: "PEM" })], { cloudflareAopCa: "PEM" })).toEqual({ apps: ["api"], others: 0 });
  });

  it("follows the hosts the routers answer on: www redirects, aliases, service domains, letter case; not a name that only looks alike", async () => {
    expect((await shared([neighbour({ domain: "www.x.example.com" })]))?.apps).toEqual([]);
    expect((await shared([neighbour({ domain: "www.x.example.com", domainRedirect: "root" })]))?.apps).toEqual(["api"]);
    expect((await shared([neighbour({ domain: "www.x.example.com" })], { domainRedirect: "both" }))?.apps).toEqual(["api"]);
    expect((await shared([neighbour({ domain: "X.Example.com" })]))?.apps).toEqual(["api"]);
    expect((await shared([neighbour({ domain: "other.example.com", extraDomains: ["x.example.com"] })]))?.apps).toEqual(["api"]);
    expect((await shared([neighbour({ domain: null, serviceDomains: [{ hostname: "x.example.com" }] })]))?.apps).toEqual(["api"]);
    expect((await shared([neighbour({ domain: "s.example.com" })], {}, ["s.example.com"]))?.apps).toEqual(["api"]);
  });

  it("leaves out a plain-http neighbour: it has no TLS router to disagree with", async () => {
    expect((await shared([neighbour({ certType: "http" })]))?.apps).toEqual([]);
  });

  it("looks only at single-server apps on the same server", async () => {
    const t = db();
    await originPullState(t.prisma, app, []);
    expect(t.findMany.mock.calls[0][0].where).toMatchObject({ id: { not: "a1" }, serverId: "s1", clusterId: null, status: { notIn: ["NEW", "STOPPED"] } });
    expect(t.findMany.mock.calls[0][0].where).not.toHaveProperty("servingDeploymentId"); // null on a running app deployed before the column existed
  });
});

describe("httpsHosts", () => {
  it("lists exactly the hosts the rendered labels put on the HTTPS entry point", () => {
    for (const over of [{}, { domainRedirect: "both" }, { domainRedirect: "root", domain: "www.x.example.com" }, { extraDomains: ["alias.example.com"] }, { certType: "http", extraDomains: ["alias.example.com"] }]) {
      const a = { ...app, name: "x", containerPort: 80, ...over };
      const labels = traefikLabels(a as never);
      const secure = labels.map((l) => /^traefik\.http\.routers\.([^.]+)\.entrypoints=websecure$/.exec(l)?.[1]).filter(Boolean);
      const rendered = labels.filter((l) => secure.some((r) => l.startsWith(`traefik.http.routers.${r}.rule=`))).flatMap((l) => [...l.matchAll(/Host\(`([^`]+)`\)/g)].map((m) => m[1]));
      expect(httpsHosts(a as never, []).sort()).toEqual([...new Set(rendered)].sort());
    }
  });
});
