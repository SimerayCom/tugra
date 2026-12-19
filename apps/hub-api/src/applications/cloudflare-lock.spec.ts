import { CLOUDFLARE_ORIGIN_PULL_CA } from "../deploy/cloudflare-origin-pull-ca";
import { normalizeAopCa } from "../deploy/origin-lock-labels";
import { BadRequestException } from "@nestjs/common";
import { ApplicationsService } from "./applications.service";
import { SetDomainOptionsSchema } from "./dto";

describe("SetDomainOptionsSchema ipAllowlist", () => {
  const parse = (ipAllowlist: unknown) => SetDomainOptionsSchema.safeParse({ ipAllowlist });

  it("accepts the cloudflare entry alone and next to addresses and CIDRs", () => {
    for (const list of [["cloudflare"], ["cloudflare", "203.0.113.7", "2001:db8::/32"], ["198.51.100.0/24", "cloudflare"]]) {
      expect(parse(list).success).toBe(true);
    }
  });

  it("accepts only the one spelling, and still refuses everything that is not an address", () => {
    for (const bad of ["Cloudflare", "CLOUDFLARE", " cloudflare", "cloudflare ", "cf", "cloudflare.com", "10.0.0.0/33", "*"]) {
      expect(parse([bad]).success).toBe(false);
    }
  });
});

type Row = Record<string, unknown>;

/** setDomainOptions with only what it touches: the access check, the adopted-app gate, prisma and the audit log. */
function svc(app: Row, server: Row | null = { proxyBind: "public" }) {
  const update = jest.fn().mockResolvedValue({});
  const serverFind = jest.fn().mockResolvedValue(server);
  const s = Object.create(ApplicationsService.prototype) as ApplicationsService & Record<string, unknown>;
  Object.assign(s, {
    prisma: { application: { update }, server: { findUnique: serverFind } },
    audit: { log: jest.fn().mockResolvedValue(undefined) },
    requireMutate: jest.fn().mockResolvedValue({ id: "a1", serverId: "s1", clusterId: null, tunnelExposed: false, ipAllowlist: [], ...app }),
    assertNotAdopted: jest.fn(),
  });
  return { s, update, serverFind };
}

describe("ApplicationsService.setDomainOptions: Cloudflare lock", () => {
  it("stores the lock for a single-server app on a public proxy", async () => {
    const t = svc({});
    await t.s.setDomainOptions("u1", "a1", { ipAllowlist: ["cloudflare", "203.0.113.7"] });
    expect(t.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { ipAllowlist: ["cloudflare", "203.0.113.7"] } });
  });

  it.each([
    ["a clustered app (the routing mesh hides the address)", { clusterId: "c1" }, { proxyBind: "public" }],
    ["a tunnel-exposed app (cloudflared connects from inside)", { tunnelExposed: true }, { proxyBind: "public" }],
    ["an app behind a loopback-bound proxy (a front proxy on the box)", {}, { proxyBind: "loopback" }],
    ["an app on a server whose proxy publishes no port", {}, { proxyBind: "none" }],
  ])("refuses %s and writes nothing", async (_why, app, server) => {
    const t = svc(app, server);
    await expect(t.s.setDomainOptions("u1", "a1", { ipAllowlist: ["cloudflare"] })).rejects.toBeInstanceOf(BadRequestException);
    expect(t.update).not.toHaveBeenCalled();
  });

  it("never refuses an address allowlist, whatever the topology", async () => {
    const t = svc({ clusterId: "c1", tunnelExposed: true }, { proxyBind: "none" });
    await t.s.setDomainOptions("u1", "a1", { ipAllowlist: ["203.0.113.7"] });
    expect(t.update).toHaveBeenCalled();
    expect(t.serverFind).not.toHaveBeenCalled();
  });

  it("does not re-check an app that is already locked (saving other options or removing the lock is never refused)", async () => {
    const t = svc({ ipAllowlist: ["cloudflare"], tunnelExposed: true });
    await t.s.setDomainOptions("u1", "a1", { ipAllowlist: ["cloudflare"], gzip: true });
    await t.s.setDomainOptions("u1", "a1", { ipAllowlist: [] });
    expect(t.update).toHaveBeenCalledTimes(2);
  });
});

describe("ApplicationsService.setDomainOptions: Authenticated Origin Pulls", () => {
  it("is stored on a locked app, and with the lock turned on in the same save", async () => {
    const t = svc({ ipAllowlist: ["cloudflare"] });
    await t.s.setDomainOptions("u1", "a1", { cloudflareAop: true });
    expect(t.update).toHaveBeenLastCalledWith({ where: { id: "a1" }, data: { cloudflareAop: true } });
    const u = svc({});
    await u.s.setDomainOptions("u1", "a1", { ipAllowlist: ["cloudflare"], cloudflareAop: true });
    expect(u.update).toHaveBeenLastCalledWith({ where: { id: "a1" }, data: { ipAllowlist: ["cloudflare"], cloudflareAop: true } });
  });

  it("is refused without the lock (it would check nothing the allowlist does not), and nothing is written", async () => {
    for (const app of [{}, { ipAllowlist: ["203.0.113.7"] }]) {
      const t = svc(app);
      await expect(t.s.setDomainOptions("u1", "a1", { cloudflareAop: true })).rejects.toBeInstanceOf(BadRequestException);
      expect(t.update).not.toHaveBeenCalled();
    }
    const t = svc({ ipAllowlist: ["cloudflare"] });
    await expect(t.s.setDomainOptions("u1", "a1", { ipAllowlist: [], cloudflareAop: true })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("is turned off with the lock, and turning it off is never refused", async () => {
    const t = svc({ ipAllowlist: ["cloudflare"], cloudflareAop: true });
    await t.s.setDomainOptions("u1", "a1", { ipAllowlist: ["203.0.113.7"] });
    expect(t.update).toHaveBeenLastCalledWith({ where: { id: "a1" }, data: { ipAllowlist: ["203.0.113.7"], cloudflareAop: false } });
    const u = svc({});
    await u.s.setDomainOptions("u1", "a1", { cloudflareAop: false });
    expect(u.update).toHaveBeenLastCalledWith({ where: { id: "a1" }, data: { cloudflareAop: false } });
    // an app without it is left as it is when the lock goes
    const v = svc({ ipAllowlist: ["cloudflare"] });
    await v.s.setDomainOptions("u1", "a1", { ipAllowlist: [] });
    expect(v.update).toHaveBeenLastCalledWith({ where: { id: "a1" }, data: { ipAllowlist: [] } });
  });
});

describe("ApplicationsService.setDomainOptions: the owner's own origin-pull certificate", () => {
  it("stores the certificate parsed and written again, and clears it with null or an empty text", async () => {
    const t = svc({ ipAllowlist: ["cloudflare"] });
    await t.s.setDomainOptions("u1", "a1", { cloudflareAop: true, cloudflareAopCa: `  pasted:\n${CLOUDFLARE_ORIGIN_PULL_CA}\n` });
    expect(t.update).toHaveBeenLastCalledWith({ where: { id: "a1" }, data: { cloudflareAop: true, cloudflareAopCa: normalizeAopCa(CLOUDFLARE_ORIGIN_PULL_CA) } });
    await t.s.setDomainOptions("u1", "a1", { cloudflareAopCa: null });
    expect(t.update).toHaveBeenLastCalledWith({ where: { id: "a1" }, data: { cloudflareAopCa: null } });
    await t.s.setDomainOptions("u1", "a1", { cloudflareAopCa: "  " });
    expect(t.update).toHaveBeenLastCalledWith({ where: { id: "a1" }, data: { cloudflareAopCa: null } });
  });

  it("refuses a private key or anything that is not a certificate, and writes nothing", async () => {
    for (const bad of ["hello", `${CLOUDFLARE_ORIGIN_PULL_CA}\n-----BEGIN PRIVATE KEY-----\nAA\n-----END PRIVATE KEY-----`]) {
      const t = svc({ ipAllowlist: ["cloudflare"] });
      await expect(t.s.setDomainOptions("u1", "a1", { cloudflareAopCa: bad })).rejects.toBeInstanceOf(BadRequestException);
      expect(t.update).not.toHaveBeenCalled();
    }
  });
});

describe("ApplicationsService.setClusterConfig: Cloudflare lock", () => {
  function clusterSvc(app: Row) {
    const clusterFind = jest.fn().mockResolvedValue(null); // "cluster not found": proves the lock check let the app through
    const s = Object.create(ApplicationsService.prototype) as ApplicationsService & Record<string, unknown>;
    Object.assign(s, {
      prisma: { cluster: { findUnique: clusterFind }, application: { update: jest.fn() } },
      requireMutate: jest.fn().mockResolvedValue({ id: "a1", teamId: "t1", source: "IMAGE", dbNetwork: false, gpus: null, containerEntrypoint: null, containerCommand: null, ipAllowlist: [], ...app }),
    });
    return { s, clusterFind };
  }

  it("refuses to put a locked app on a cluster (the routing mesh would make the lock refuse everyone), before anything is read or written", async () => {
    const t = clusterSvc({ ipAllowlist: ["cloudflare"] });
    await expect(t.s.setClusterConfig("u1", "a1", { clusterId: "c1" })).rejects.toThrow(/locked to Cloudflare.*Remove the lock first/);
    expect(t.clusterFind).not.toHaveBeenCalled();
  });

  it("lets an unlocked app (or one with only addresses) through to the cluster checks", async () => {
    for (const ipAllowlist of [[], ["203.0.113.7"]]) {
      const t = clusterSvc({ ipAllowlist });
      await expect(t.s.setClusterConfig("u1", "a1", { clusterId: "c1" })).rejects.toThrow(/cluster not found/);
      expect(t.clusterFind).toHaveBeenCalled();
    }
  });
});
