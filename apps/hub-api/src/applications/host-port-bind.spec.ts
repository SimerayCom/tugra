import { BadRequestException } from "@nestjs/common";
import { ApplicationsService } from "./applications.service";
import { CreateAppSchema, SetHostPortBindSchema } from "./dto";
import { buildConfigSnapshot, diffSnapshots } from "../deploy/config-snapshot";

type Row = Record<string, unknown>;

function svc(app: Row) {
  const update = jest.fn().mockResolvedValue({});
  const s = Object.create(ApplicationsService.prototype) as ApplicationsService & Record<string, unknown>;
  Object.assign(s, {
    prisma: { application: { update }, cluster: { findUnique: jest.fn().mockResolvedValue(null) } },
    audit: { log: jest.fn().mockResolvedValue(undefined) },
    requireMutate: jest.fn().mockResolvedValue({ id: "a1", teamId: "t1", source: "IMAGE", hostPort: 8080, hostPortLoopback: false, clusterId: null, dbNetwork: false, gpus: null, containerEntrypoint: null, containerCommand: null, ipAllowlist: [], ...app }),
  });
  return { s, update };
}

describe("host port bind: API shape", () => {
  it("takes only public or loopback", () => {
    expect(SetHostPortBindSchema.safeParse({ bind: "loopback" }).success).toBe(true);
    expect(SetHostPortBindSchema.safeParse({ bind: "public" }).success).toBe(true);
    for (const bad of [{ bind: "0.0.0.0" }, { bind: "127.0.0.1" }, {}, { bind: "loopback", extra: 1 }]) expect(SetHostPortBindSchema.safeParse(bad).success).toBe(false);
  });

  it("accepts the bind at create and stays optional", () => {
    const base = { name: "x", serverId: "s1", image: "nginx:alpine", hostPort: 18080 };
    expect(CreateAppSchema.safeParse(base).success).toBe(true);
    expect(CreateAppSchema.safeParse({ ...base, hostPortBind: "loopback" }).success).toBe(true);
    expect(CreateAppSchema.safeParse({ ...base, hostPortBind: "any" }).success).toBe(false);
  });
});

describe("ApplicationsService.setHostPortBind", () => {
  it("stores the choice for a classic app with a host port", async () => {
    const t = svc({});
    await t.s.setHostPortBind("u1", "a1", "loopback");
    expect(t.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { hostPortLoopback: true } });
    await t.s.setHostPortBind("u1", "a1", "public");
    expect(t.update).toHaveBeenLastCalledWith({ where: { id: "a1" }, data: { hostPortLoopback: false } });
  });

  it.each([
    ["a compose app (its file declares its ports)", { source: "COMPOSE" }, "loopback"],
    ["an app with no host port", { hostPort: null }, "loopback"],
    ["a clustered app (the routing mesh publishes on every node)", { clusterId: "c1" }, "loopback"],
  ] as const)("refuses %s and writes nothing", async (_why, app, bind) => {
    const t = svc(app);
    await expect(t.s.setHostPortBind("u1", "a1", bind)).rejects.toBeInstanceOf(BadRequestException);
    expect(t.update).not.toHaveBeenCalled();
  });

  it("lets a clustered app go back to every interface", async () => {
    const t = svc({ clusterId: "c1", hostPortLoopback: true });
    await t.s.setHostPortBind("u1", "a1", "public");
    expect(t.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { hostPortLoopback: false } });
  });

  it("refuses to put an app whose host port is on 127.0.0.1 on a cluster", async () => {
    const t = svc({ hostPortLoopback: true });
    await expect(t.s.setClusterConfig("u1", "a1", { clusterId: "c1" })).rejects.toThrow(/loopback address only/);
  });

  it("refuses to put an app with extra ports on a cluster (a swarm service would drop them without a word)", async () => {
    const t = svc({ extraPorts: [{ hostPort: 9000, containerPort: 9000, protocol: "tcp" }] });
    await expect(t.s.setClusterConfig("u1", "a1", { clusterId: "c1" })).rejects.toThrow(/not extra ports\. Remove them first/);
    expect(t.update).not.toHaveBeenCalled();
  });
});

describe("ApplicationsService.setExtraPorts on a swarm app", () => {
  it("refuses ports a swarm service would never publish, and still lets stored ones be cleared", async () => {
    const t = svc({ clusterId: "c1", extraPorts: [{ hostPort: 9000, containerPort: 9000, protocol: "tcp" }] });
    await expect(t.s.setExtraPorts("u1", "a1", [{ hostPort: 9000, containerPort: 9000, protocol: "tcp" }])).rejects.toThrow(/not extra ports/);
    expect(t.update).not.toHaveBeenCalled();
    await t.s.setExtraPorts("u1", "a1", []);
    expect(t.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { extraPorts: [] } });
  });
});

describe("config snapshot: host port bind", () => {
  const spec = { id: "a1", image: "nginx:1", env: {}, hostPort: 8080, containerPort: 80 };
  it("records loopback only, so every snapshot of a public port is unchanged, and diffs the switch", () => {
    expect(buildConfigSnapshot(spec)).not.toHaveProperty("hostPortBind");
    expect(buildConfigSnapshot({ ...spec, hostPortLoopback: false })).not.toHaveProperty("hostPortBind");
    const lo = buildConfigSnapshot({ ...spec, hostPortLoopback: true });
    expect(lo.hostPortBind).toBe("loopback");
    expect(diffSnapshots(buildConfigSnapshot(spec), lo)).toEqual([{ field: "hostPortBind", kind: "changed", before: "—", after: "loopback" }]);
    expect(buildConfigSnapshot({ ...spec, hostPort: null, hostPortLoopback: true })).not.toHaveProperty("hostPortBind");
  });
});

describe("CreateAppSchema.domain", () => {
  const app = { name: "web", serverId: "s1", image: "nginx" };
  it("accepts a hostname, trimmed", () => {
    expect(CreateAppSchema.parse({ ...app, domain: " web.example.com " }).domain).toBe("web.example.com");
  });
  it.each(["a.example.com`) || Host(`panel.example.com", "a.example.com`) || PathPrefix(`/", "https://a.example.com", "a.example.com/x", "a b.example.com", "localhost", `${"a".repeat(250)}.com`])("refuses %s, as the domain setting does", (domain) => {
    expect(CreateAppSchema.safeParse({ ...app, domain }).success).toBe(false);
  });
});
