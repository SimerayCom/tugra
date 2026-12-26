import { ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { ServerScanService } from "./server-scan.service";
import { buildDockerScanScript, buildHostScanScript } from "./server-scan";
import { AgentCommandTimeoutException, AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { REQUIRE_SCOPES } from "../api-tokens/require-scopes.decorator";
import { ServerOpsController } from "./server-ops.controller";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import type { PrismaService } from "../prisma/prisma.service";
import type { TeamAccessService } from "../common/team-access.service";
import type { AuditService } from "../audit/audit.service";

const NOW = new Date("2026-11-24T12:00:00Z");
const DOCKER_OUT = `TUGRA_SCAN_DOCKER_BEGIN
${JSON.stringify(["/cache", "redis:7", "running", "", "", "", "", "", "6379"])}
TUGRA_SCAN_DOCKER_END
`;
const HOST_OUT = `TUGRA_SCAN_HOST_BEGIN
${JSON.stringify({ v: 1, markers: ["nginx"], pm2: [], sites: [], services: [], ports: [], errors: [] })}
TUGRA_SCAN_HOST_END
`;

function setup(over: { server?: Record<string, unknown> | null; send?: jest.Mock; perm?: jest.Mock; role?: string | null; scoped?: boolean } = {}) {
  const server = over.server === undefined ? { id: "s1", teamId: "t1", scanReport: null, scannedAt: null } : over.server;
  const update = jest.fn().mockResolvedValue({});
  const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server), update } } as unknown as PrismaService;
  const access = {
    membershipAccess: jest.fn().mockResolvedValue(over.role === null ? null : { role: over.role ?? "ADMIN", teamRoleId: null, restrictedAccess: !!over.scoped, accessedProjects: ["p1"], accessedResources: [] }),
    requirePermission: over.perm ?? jest.fn().mockResolvedValue(undefined),
  } as unknown as TeamAccessService;
  const audit = { log: jest.fn() } as unknown as AuditService;
  const sendCommand =
    over.send ??
    jest.fn().mockImplementation(async (_id: string, script: string) => ({ exitCode: 0, output: script === buildDockerScanScript() ? DOCKER_OUT : HOST_OUT }));
  const agentWs = { sendCommand, supportsOp: () => false, agentSupports: () => false } as unknown as AgentWsServer;
  return { svc: new ServerScanService(prisma, access, audit, agentWs), update, sendCommand, audit, access };
}

describe("ServerScanService.getView", () => {
  it("is not for a member of some projects only: the report names everything on the host", async () => {
    await expect(setup({ role: "VIEWER", scoped: true }).svc.getView("u1", "s1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(await setup({ role: "VIEWER" }).svc.getView("u1", "s1")).toEqual({ report: null });
    expect(await setup({ role: "OWNER", scoped: true }).svc.getView("u1", "s1")).toEqual({ report: null }); // an owner is never limited
  });

  it("never talks to the agent; null when never scanned", async () => {
    const { svc, sendCommand } = setup();
    expect(await svc.getView("u1", "s1")).toEqual({ report: null });
    expect(sendCommand).not.toHaveBeenCalled();
  });
  it("404s an unknown server and 403s a non-member", async () => {
    await expect(setup({ server: null }).svc.getView("u1", "nope")).rejects.toBeInstanceOf(NotFoundException);
    await expect(setup({ role: null }).svc.getView("u1", "s1")).rejects.toBeInstanceOf(ForbiddenException);
  });
  it("a corrupt stored row degrades to never scanned", async () => {
    const { svc } = setup({ server: { id: "s1", teamId: "t1", scanReport: { v: 0 }, scannedAt: NOW } });
    expect(await svc.getView("u1", "s1")).toEqual({ report: null });
  });
});

describe("ServerScanService.run", () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(NOW));
  afterEach(() => jest.useRealTimers());

  it("requires servers:ops on the server's team", async () => {
    const perm = jest.fn().mockRejectedValue(new ForbiddenException("no"));
    const { svc, sendCommand } = setup({ perm });
    await expect(svc.run("u1", "s1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(perm).toHaveBeenCalledWith("u1", "t1", "servers:ops");
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it("runs both probes on the bulk capability, stores the report and audits counts only", async () => {
    const { svc, sendCommand, update, audit } = setup();
    const v = await svc.run("u1", "s1");
    expect(sendCommand).toHaveBeenCalledWith("s1", buildDockerScanScript(), "bulk", expect.any(Number));
    expect(sendCommand).toHaveBeenCalledWith("s1", buildHostScanScript(), "bulk", expect.any(Number));
    expect(v.report?.software.map((s) => s.id).sort()).toEqual(["docker", "nginx", "redis"]);
    expect(update).toHaveBeenCalledWith({ where: { id: "s1" }, data: { scanReport: v.report, scannedAt: NOW, scanExposedCount: v.report?.exposed.length, scanPanels: [] } });
    const log = (audit.log as jest.Mock).mock.calls[0][0];
    expect(log).toMatchObject({ actor: "u1", action: "server.scan", target: "s1" });
    expect(JSON.stringify(log)).not.toMatch(/redis|cache/);
  });

  it("returns the cached report inside the throttle window without agent traffic", async () => {
    const first = setup();
    const v = await first.svc.run("u1", "s1");
    const { svc, sendCommand } = setup({ server: { id: "s1", teamId: "t1", scanReport: v.report, scannedAt: new Date(NOW.getTime() - 3000) } });
    const again = await svc.run("u1", "s1");
    expect(again.report).toEqual(v.report);
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it("collapses concurrent scans of one server into one run", async () => {
    const { svc, sendCommand } = setup();
    const [a, b] = await Promise.all([svc.run("u1", "s1"), svc.run("u1", "s1")]);
    expect(a).toBe(b);
    expect(sendCommand).toHaveBeenCalledTimes(2); // docker + host, once
  });

  it("an offline agent is surfaced as such, nothing is stored", async () => {
    const send = jest.fn().mockRejectedValue(new AgentOfflineException("s1"));
    const { svc, update } = setup({ send });
    await expect(svc.run("u1", "s1")).rejects.toBeInstanceOf(AgentOfflineException);
    expect(update).not.toHaveBeenCalled();
  });

  it("a revoked capability grant is a 403", async () => {
    const send = jest.fn().mockRejectedValue(new ForbiddenException("capability"));
    await expect(setup({ send }).svc.run("u1", "s1")).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("host probe failing still yields a docker report that says why the host part is missing", async () => {
    const send = jest.fn().mockImplementation(async (_i: string, script: string) => {
      if (script === buildHostScanScript()) throw new Error("timeout");
      return { exitCode: 0, output: DOCKER_OUT };
    });
    const v = await setup({ send }).svc.run("u1", "s1");
    expect(v.report?.host).toEqual({ status: "unavailable", reason: "failed" });
    expect(v.report?.containers).toHaveLength(1);
  });

  it("an old agent image (empty host output) is reported as agent_outdated, docker part intact", async () => {
    const send = jest.fn().mockImplementation(async (_i: string, script: string) => ({
      exitCode: 0,
      output: script === buildHostScanScript() ? "TUGRA_SCAN_HOST_BEGIN\n\nTUGRA_SCAN_HOST_END\n" : DOCKER_OUT,
    }));
    const v = await setup({ send }).svc.run("u1", "s1");
    expect(v.report?.host.reason).toBe("agent_outdated");
  });

  it("both probes failing is a 503 and stores nothing (never an empty 'nothing runs here' report)", async () => {
    const send = jest.fn().mockResolvedValue({ exitCode: 1, output: "" });
    const { svc, update } = setup({ send });
    await expect(svc.run("u1", "s1")).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(update).not.toHaveBeenCalled();
  });

  it("the 503 says why: agent timeout vs. unusable output", async () => {
    const timeout = jest.fn().mockRejectedValue(new AgentCommandTimeoutException());
    await expect(setup({ send: timeout }).svc.run("u1", "s1")).rejects.toThrow(/did not answer in time/);
    const empty = jest.fn().mockResolvedValue({ exitCode: 1, output: "" });
    await expect(setup({ send: empty }).svc.run("u1", "s1")).rejects.toThrow(/no usable output/);
  });

  it("a failure while storing the report is a 503 with a reason, never a raw 500", async () => {
    const { svc, update } = setup();
    update.mockRejectedValue(new Error("connection terminated"));
    const err = await svc.run("u1", "s1").catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(String(err.message)).toMatch(/could not be assembled or saved/);
    expect(String(err.message)).not.toMatch(/connection terminated/); // the cause is logged, not leaked
  });

  it("a docker-less host with a working host probe is a valid report", async () => {
    const send = jest.fn().mockImplementation(async (_i: string, script: string) => ({ exitCode: 0, output: script === buildHostScanScript() ? HOST_OUT : "TUGRA_NO_DOCKER\n" }));
    const v = await setup({ send }).svc.run("u1", "s1");
    expect(v.report?.docker.available).toBe(false);
    expect(v.report?.software.map((s) => s.id)).toEqual(["nginx"]);
  });
});

describe("ServerOpsController scan routes", () => {
  const meta = (fn: unknown, key: string) => Reflect.getMetadata(key, fn as object);
  it("wires GET scan (no scope, membership) and POST scan (scope deploy)", () => {
    const proto = ServerOpsController.prototype;
    expect(meta(proto.getScan, "path")).toBe("scan");
    expect(meta(proto.getScan, "method")).toBe(0);
    expect(meta(proto.getScan, REQUIRE_SCOPES)).toBeUndefined();
    expect(meta(proto.runScan, "path")).toBe("scan");
    expect(meta(proto.runScan, "method")).toBe(1);
    expect(meta(proto.runScan, "__httpCode__")).toBe(200);
    expect(meta(proto.runScan, REQUIRE_SCOPES)).toEqual(["deploy"]);
  });
});

describe("ServerScanService: the hub keeps a stored scan current by itself", () => {
  const H = 3_600_000;
  function fleet(servers: Array<Record<string, unknown>>, send?: jest.Mock) {
    const update = jest.fn().mockResolvedValue({});
    const findMany = jest.fn(async ({ where }: { where: { status: string; scannedAt: { not: null; lt: Date } } }) =>
      servers.filter((s) => s.status === where.status && s.scannedAt && (s.scannedAt as Date) < where.scannedAt.lt),
    );
    const prisma = {
      server: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => servers.find((s) => s.id === where.id) ?? null), findMany, update },
    } as unknown as PrismaService;
    const access = { teamRole: jest.fn(), requirePermission: jest.fn() } as unknown as TeamAccessService;
    const audit = { log: jest.fn() } as unknown as AuditService;
    const sendCommand =
      send ?? jest.fn().mockImplementation(async (_id: string, script: string) => ({ exitCode: 0, output: script === buildDockerScanScript() ? DOCKER_OUT : HOST_OUT }));
    return { svc: new ServerScanService(prisma, access, audit, { sendCommand, supportsOp: () => false, agentSupports: () => false } as unknown as AgentWsServer), update, sendCommand, audit, access, findMany };
  }

  it("rescans an online server whose stored report is over 6 hours old; never one that was never scanned, a fresh one or an offline one", async () => {
    const now = Date.now();
    const t = fleet([
      { id: "old", teamId: "t1", status: "ONLINE", scannedAt: new Date(now - 7 * H) },
      { id: "fresh", teamId: "t1", status: "ONLINE", scannedAt: new Date(now - 1 * H) },
      { id: "never", teamId: "t1", status: "ONLINE", scannedAt: null },
      { id: "away", teamId: "t1", status: "OFFLINE", scannedAt: new Date(now - 9 * H) },
    ]);
    await t.svc.refreshStale(now);
    expect([...new Set(t.sendCommand.mock.calls.map((c) => c[0]))]).toEqual(["old"]);
    expect(t.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "old" } }));
    // a refresh by the hub is the system's, needs no member's permission, and is audited as such
    expect(t.access.requirePermission).not.toHaveBeenCalled();
    expect((t.audit.log as jest.Mock).mock.calls[0][0]).toMatchObject({ actor: "system", action: "server.scan", target: "old", meta: expect.objectContaining({ reason: "schedule" }) });
  });

  it("a refresh that fails (agent away, capability revoked) is logged and never thrown", async () => {
    const t = fleet([{ id: "old", teamId: "t1", status: "ONLINE", scannedAt: new Date(Date.now() - 7 * H) }], jest.fn().mockRejectedValue(new AgentOfflineException("s")));
    await expect(t.svc.refresh("old", "cleanup")).resolves.toBe(false);
    await expect(t.svc.refreshStale(Date.now())).resolves.toBeUndefined();
    expect(t.update).not.toHaveBeenCalled();
  });

  it("refresh(reason) after a cleanup or a retire scans at once and says why", async () => {
    const t = fleet([{ id: "s9", teamId: "t1", status: "ONLINE", scannedAt: new Date() }]);
    await expect(t.svc.refresh("s9", "cleanup")).resolves.toBe(true);
    expect((t.audit.log as jest.Mock).mock.calls[0][0].meta).toMatchObject({ reason: "cleanup" });
  });
});

describe("ServerScanService: the origin check of a scan", () => {
  const withOrigin = (over: { publicIp?: string | null; failApps?: boolean } = {}) => {
    const server = { id: "s1", teamId: "t1", scanReport: null, scannedAt: null, publicIp: over.publicIp === undefined ? "203.0.113.10" : over.publicIp };
    const update = jest.fn().mockResolvedValue({});
    const findMany = over.failApps
      ? jest.fn().mockRejectedValue(new Error("db down"))
      : jest.fn().mockResolvedValue([
          { name: "shop", domain: "shop.example.com", extraDomains: ["www.shop.example.com"], ipAllowlist: ["cloudflare"] },
          { name: "blog", domain: null, extraDomains: [], ipAllowlist: [] },
        ]);
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server), update }, application: { findMany } } as unknown as PrismaService;
    const access = { teamRole: jest.fn().mockResolvedValue("ADMIN"), requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const audit = { log: jest.fn() } as unknown as AuditService;
    const sendCommand = jest.fn().mockImplementation(async (_id: string, script: string) => ({ exitCode: 0, output: script === buildDockerScanScript() ? DOCKER_OUT : HOST_OUT }));
    const asked: string[] = [];
    const origin = {
      addresses: jest.fn(async () => []),
      ask: jest.fn(async (address: string, host: string) => {
        asked.push(`${address} ${host}`);
        return { status: host === "shop.example.com" ? 200 : 403 };
      }),
    };
    const svc = new ServerScanService(prisma, access, audit, { sendCommand, supportsOp: () => false, agentSupports: () => false } as unknown as AgentWsServer, origin as never);
    return { svc, update, audit, asked, findMany };
  };

  it("asks the server's public address for its locked apps' domains and stores what answered, counted in the audit", async () => {
    const { svc, update, audit, asked } = withOrigin();
    const { report } = await svc.run("u1", "s1");
    expect(asked.sort()).toEqual(["203.0.113.10 shop.example.com", "203.0.113.10 www.shop.example.com"]);
    expect(report!.origin).toEqual({
      address: "203.0.113.10",
      skipped: 0,
      checks: [
        { host: "shop.example.com", app: "shop", locked: true, outcome: "open", status: 200 },
        { host: "www.shop.example.com", app: "shop", locked: true, outcome: "refused", status: 403 },
      ],
    });
    expect((update.mock.calls[0][0] as { data: { scanReport: { origin: unknown } } }).data.scanReport.origin).toEqual(report!.origin);
    expect((audit.log as jest.Mock).mock.calls[0][0].meta).toMatchObject({ originOpen: 1 });
  });

  it("no public address, or a check that cannot run, leaves the origin unasked; the scan itself still succeeds", async () => {
    for (const o of [{ publicIp: null }, { publicIp: "10.0.0.5" }, { failApps: true }]) {
      const { svc, asked } = withOrigin(o);
      const { report } = await svc.run("u1", "s1");
      expect(report!.origin).toBeNull();
      expect(asked).toEqual([]);
    }
  });
});
