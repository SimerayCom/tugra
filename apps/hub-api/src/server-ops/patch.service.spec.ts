import { InFlightRegistry } from "../in-flight/in-flight.registry";
import { FleetJobsService } from "./fleet-jobs.service";
import { planEngineStages, buildServiceRecoverScript, parseGuardedServices } from "./patch.service";

/** In-memory stand-in for the Redis calls the fleet job store makes. */
function memRedis() {
  const m = new Map<string, string>();
  return { set: async (k: string, v: string) => void m.set(k, v), get: async (k: string) => m.get(k) ?? null };
}
import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { AgentDisconnectedException, AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { PatchService, patchTiming } from "./patch.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { DeployLogHub } from "../agent-gateway/deploy-log.hub";

const audit = { log: jest.fn() } as unknown as AuditService;

function makeLogs(): DeployLogHub {
  return { begin: jest.fn(), push: jest.fn(), finish: jest.fn(), subscribe: jest.fn().mockReturnValue(null) } as unknown as DeployLogHub;
}

function make(
  prisma: Partial<PrismaService>,
  access: Partial<TeamAccessService>,
  agentWs: Partial<AgentWsServer>,
  logs: DeployLogHub = makeLogs(),
  reboots?: { request: jest.Mock; cancelWindowReboot?: jest.Mock },
) {
  return new PatchService(prisma as PrismaService, access as TeamAccessService, audit, { supportsOp: () => false, agentSupports: () => false, ...agentWs } as unknown as AgentWsServer, logs, new InFlightRegistry(), new FleetJobsService(memRedis() as never, prisma as never, access as never), reboots as never);
}

const server = { id: "s1", teamId: "t1" };

describe("PatchService", () => {
  it("forbids a viewer from checking updates", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockRejectedValue(new ForbiddenException("insufficient role")) } as unknown as TeamAccessService;
    await expect(make(prisma, access, {}).checkUpdates("u1", "s1")).rejects.toThrow(/insufficient role/);
  });

  it("checkUpdates sends a 'patch' command and parses the output", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    let cap = "";
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockImplementation((_s: string, _c: string, capability: string) => {
        cap = capability;
        return Promise.resolve({ exitCode: 0, output: "TUGRA_HOST_ENTERED\nTUGRA_MGR=apt\nTUGRA_UPGRADABLE\nListing...\ndocker-ce/noble 5:29.6.0 amd64 [upgradable from: 5:29.5.0]\n" });
      }),
    } as unknown as AgentWsServer;
    const r = await make(prisma, access, agentWs).checkUpdates("u1", "s1");
    expect(cap).toBe("patch");
    expect(r.count).toBe(1);
    expect(r.packages[0].name).toBe("docker-ce");
  });

  it("checkUpdates reports a phased package separately and keeps it out of the count", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const output = [
      "TUGRA_HOST_ENTERED",
      "TUGRA_MGR=apt",
      "TUGRA_UPGRADABLE",
      "Listing...",
      "snapd/noble-updates 2.78 amd64 [upgradable from: 2.76.3]",
      "TUGRA_PHASED_SIM",
      "The following upgrades have been deferred due to phasing:",
      "  snapd",
      "",
    ].join("\n");
    const agentWs = { isOnline: jest.fn().mockReturnValue(true), sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output }) } as unknown as AgentWsServer;
    const r = await make(prisma, access, agentWs).checkUpdates("u1", "s1");
    expect(r.count).toBe(0);
    expect(r.packages).toEqual([]);
    expect(r.phased).toEqual([{ name: "snapd", group: "other", current: "2.76.3", candidate: "2.78" }]);
  });

  it("checkUpdates throws a typed AgentOfflineException (503) when the agent is offline — not a 500, and signs/audits nothing", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(false),
      sendCommand: jest.fn(),
    } as unknown as AgentWsServer;
    // audit.log is a module-level mock shared by every test (no clearMocks) — reset it so the
    // "never audited" assertion is about THIS call only.
    (audit.log as jest.Mock).mockClear();
    const err = await make(prisma, access, agentWs).checkUpdates("u1", "s1").catch((e: unknown) => e);
    // Clean 503 with a human message (not the masked 500), short-circuiting BEFORE signing + audit.
    expect(err).toBeInstanceOf(AgentOfflineException);
    expect((err as AgentOfflineException).getStatus()).toBe(503);
    expect((err as AgentOfflineException).message).toMatch(/offline/);
    expect(agentWs.sendCommand).not.toHaveBeenCalled();
    expect(audit.log as jest.Mock).not.toHaveBeenCalled();
  });

  it("checkUpdates SURFACES a host-exec failure (no TUGRA_HOST_ENTERED) as an error — never a false 'unsupported'", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      // the wrapper could not enter the host (e.g. rootless docker) → marker, non-zero, no host-entered
      sendCommand: jest.fn().mockResolvedValue({ exitCode: 1, output: "TUGRA_HOST_UNAVAILABLE reason=userns\nTUGRA_HOST_EXEC_RC=1\n" }),
    } as unknown as AgentWsServer;
    await expect(make(prisma, access, agentWs).checkUpdates("u1", "s1")).rejects.toThrow(/host patching unavailable: userns/);
  });

  it("checkUpdatesBulk records a host-exec failure in the per-server error field (not a phantom up-to-date)", async () => {
    const prisma = { server: { findMany: jest.fn().mockResolvedValue([{ id: "s1", teamId: "t1" }]) } } as unknown as PrismaService;
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(["servers:ops"])]])) } as unknown as TeamAccessService;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockResolvedValue({ exitCode: 1, output: "TUGRA_HOST_UNAVAILABLE reason=no-nsenter\n" }),
    } as unknown as AgentWsServer;
    const { results } = await make(prisma, access, agentWs).checkUpdatesBulk("u1", ["s1"]);
    expect(results[0]).toMatchObject({ serverId: "s1", online: true });
    expect(results[0].updates).toBeUndefined();
    expect(results[0].error).toMatch(/host patching unavailable: no-nsenter/);
  });

  it("upgradeAll streams via DeployLogHub and returns final output", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = {
      sendCommand: jest.fn().mockImplementation((_s, _c, _cap, _t, onChunk?: (c: string) => void) => {
        onChunk?.("TUGRA_HOST_ENTERED\nTUGRA_PATCH_MODE=unit\nTUGRA_PATCH_BEGIN\nReading package lists...\n");
        return Promise.resolve({ exitCode: 0, output: "TUGRA_HOST_ENTERED\nTUGRA_PATCH_MODE=unit\nTUGRA_PATCH_STARTED\nTUGRA_PATCH_BEGIN\nReading package lists...\nupgraded 3 packages\n\nTUGRA_PATCH_RC=0\n" });
      }),
    } as unknown as AgentWsServer;
    const logs = makeLogs();
    const r = await make(prisma, access, agentWs, logs).upgradeAll("u1", "s1");
    expect(r.output).toBe("Reading package lists...\nupgraded 3 packages\n");
    expect(r.exitCode).toBe(0);
    // The sent script is the HOST-EXEC wrapper (the real apt command is base64 inside it) — assert we run on
    // the host, not in the agent container.
    expect(agentWs.sendCommand).toHaveBeenCalledWith("s1", expect.stringContaining("--pid=host"), "patch", expect.any(Number), expect.any(Function));
    expect(agentWs.sendCommand).toHaveBeenCalledWith("s1", expect.stringContaining("nsenter -t 1"), "patch", expect.any(Number), expect.any(Function));
    expect(logs.begin).toHaveBeenCalledWith("s1");
    expect(logs.push).toHaveBeenCalledWith("s1", "Reading package lists...\n");
    expect(logs.finish).toHaveBeenCalledWith("s1", expect.objectContaining({ status: "SUCCESS", exitCode: 0 }));
  });

  it("upgradeAll FAILS (not a false success) when the host was never entered, even on exit 0", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = {
      // exit 0 but NO TUGRA_HOST_ENTERED (e.g. base64 missing → `sh -c ""` exits 0) — must NOT look successful
      sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: "" }),
    } as unknown as AgentWsServer;
    const logs = makeLogs();
    await expect(make(prisma, access, agentWs, logs).upgradeAll("u1", "s1")).rejects.toThrow(/host patching unavailable/);
    expect(logs.finish).toHaveBeenCalledWith("s1", expect.objectContaining({ status: "FAILED" }));
  });

  it("surfaces a name-mutex conflict as 'a patch is already running' (busy), not a generic error", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockResolvedValue({ exitCode: 125, output: 'docker: Error response: Conflict. The container name "/tugra-patch" is already in use.\n' }),
    } as unknown as AgentWsServer;
    await expect(make(prisma, access, agentWs).checkUpdates("u1", "s1")).rejects.toThrow(/already running/);
  });

  it("streamLogs subscribes to the server's patch log", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const logs = makeLogs();
    await make(prisma, access, {}, logs).streamLogs("u1", "s1");
    expect(logs.subscribe).toHaveBeenCalledWith("s1");
  });

  it("checkUpdatesBulk checks writable servers, skips non-writable, marks offline ones", async () => {
    const prisma = {
      server: { findMany: jest.fn().mockResolvedValue([{ id: "s1", teamId: "t1" }, { id: "s2", teamId: "t2" }, { id: "s3", teamId: "t1" }]) },
    } as unknown as PrismaService;
    // Only team t1 grants servers:ops → s2 (team t2) is skipped, not an error.
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(["servers:ops"])]])) } as unknown as TeamAccessService;
    const agentWs = {
      isOnline: jest.fn().mockImplementation((id: string) => id === "s1"), // s3 is writable but its agent is offline
      sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: "TUGRA_HOST_ENTERED\nTUGRA_MGR=apt\nTUGRA_UPGRADABLE\nListing...\ndocker-ce/noble 5:29.6.0 amd64 [upgradable from: 5:29.5.0]\n" }),
    } as unknown as AgentWsServer;

    const { results, skipped } = await make(prisma, access, agentWs).checkUpdatesBulk("u1", ["s1", "s2", "s3"]);

    expect(skipped).toEqual(["s2"]);
    expect(results.find((r) => r.serverId === "s1")).toMatchObject({ online: true });
    expect(results.find((r) => r.serverId === "s1")!.updates?.count).toBe(1);
    expect(results.find((r) => r.serverId === "s3")).toMatchObject({ online: false });
    expect(agentWs.sendCommand).toHaveBeenCalledTimes(1); // only the one writable + online server
  });

  it("upgradeAllBulk applies to writable online servers and skips cross-team ones", async () => {
    const prisma = {
      server: { findMany: jest.fn().mockResolvedValue([{ id: "s1", teamId: "t1" }, { id: "s2", teamId: "t2" }]) },
    } as unknown as PrismaService;
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(["servers:ops"])]])) } as unknown as TeamAccessService;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: "TUGRA_HOST_ENTERED\nTUGRA_PATCH_MODE=unit\nTUGRA_PATCH_BEGIN\ndone\n\nTUGRA_PATCH_RC=0\n" }),
    } as unknown as AgentWsServer;

    const { results, skipped } = await make(prisma, access, agentWs).upgradeAllBulk("u1", ["s1", "s2"]);

    expect(skipped).toEqual(["s2"]);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ serverId: "s1", online: true, exitCode: 0 });
    expect(agentWs.sendCommand).toHaveBeenCalledWith("s1", expect.stringContaining("--pid=host"), "patch", expect.any(Number), expect.any(Function));
  });
});

describe("PatchService fleet updates leave a protected server alone", () => {
  it("upgradeAllBulk skips a protected server (a single update of it still works)", async () => {
    const prisma = {
      server: { findMany: jest.fn().mockResolvedValue([{ id: "s1", teamId: "t1", bulkProtected: true }, { id: "s2", teamId: "t1", bulkProtected: false }]) },
    } as unknown as PrismaService;
    const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(["servers:ops"])]])) } as unknown as TeamAccessService;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: "TUGRA_HOST_ENTERED\nTUGRA_PATCH_MODE=unit\nTUGRA_PATCH_BEGIN\ndone\n\nTUGRA_PATCH_RC=0\n" }),
    } as unknown as AgentWsServer;
    const { results, skipped } = await make(prisma, access, agentWs).upgradeAllBulk("u1", ["s1", "s2"]);
    expect(skipped).toEqual(["s1"]);
    expect(results.map((r) => r.serverId)).toEqual(["s2"]);
    expect((agentWs.sendCommand as jest.Mock).mock.calls.every((c) => c[0] === "s2")).toBe(true);
  });
});

// ── apply: host-side unit, re-attach across an engine restart ───────────────────────────────────────────────────
describe("PatchService apply (host-side unit)", () => {
  const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server) } } as unknown as PrismaService;
  const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
  const HEAD = "TUGRA_HOST_ENTERED\nTUGRA_PATCH_MODE=unit\n";
  const BEGIN = "TUGRA_PATCH_BEGIN\n";

  /** The driver the host would run, recovered from the outer docker-run wrapper (two base64 layers). */
  function driver(script: string): string {
    const outer = /TUGRA_PATCH_B64='([A-Za-z0-9+/=]+)'/.exec(script);
    expect(outer).not.toBeNull();
    return Buffer.from(outer![1], "base64").toString("utf8");
  }
  const runId = (script: string) => /ID='([a-f0-9]+)'/.exec(driver(script))![1];
  const linesOf = (script: string) => Number(/^POS=(\d+)$/m.exec(driver(script))![1]);

  beforeEach(() => {
    patchTiming.retryPauseMs = 1;
    patchTiming.onlinePollMs = 1;
  });
  afterEach(() => jest.restoreAllMocks());

  it("returns the package manager's own exit code and output; audits BEFORE running", async () => {
    const order: string[] = [];
    (audit.log as jest.Mock).mockImplementation(async () => void order.push("audit"));
    const agentWs = {
      sendCommand: jest.fn().mockImplementation(async () => {
        order.push("send");
        return { exitCode: 0, output: `${HEAD}${BEGIN}E: held broken packages\n\nTUGRA_PATCH_RC=100\n` };
      }),
    } as unknown as AgentWsServer;
    const logs = makeLogs();
    const r = await make(prisma, access, agentWs, logs).upgradeOne("u1", "s1", "vim");
    expect(r).toEqual({ output: "E: held broken packages\n", exitCode: 100 });
    expect(order).toEqual(["audit", "send"]);
    expect(logs.finish).toHaveBeenCalledWith("s1", expect.objectContaining({ status: "FAILED", exitCode: 100 }));
    (audit.log as jest.Mock).mockReset();
  });

  it("an agent that carries other patch.apply templates (built before the hub's builders changed) gets the signed script", async () => {
    const out = { exitCode: 0, output: `${HEAD}${BEGIN}ok\n\nTUGRA_PATCH_RC=0\n` };
    const sendCommand = jest.fn().mockResolvedValue(out);
    const sendOp = jest.fn();
    const agentWs = { sendCommand, sendOp, supportsOp: () => true, agentSupports: (_s: string, f: string) => f === "opv:patch.apply:000000000000" } as unknown as AgentWsServer;
    const r = await make(prisma, access, agentWs, makeLogs()).upgradeOne("u1", "s1", "vim");
    expect(r.exitCode).toBe(0);
    expect(sendOp).not.toHaveBeenCalled();
    expect(sendCommand).toHaveBeenCalled();
  });

  it("an agent with patch.apply gets the operation (kind, package, run numbers), streams its log the same way, and no script is sent", async () => {
    const sendCommand = jest.fn();
    const sendOp = jest.fn().mockImplementation(async (_s: string, _op: string, _a: Record<string, string>, _cap: string, _t: number, onChunk?: (c: string) => void) => {
      onChunk?.(`${HEAD}${BEGIN}Unpacking vim\n`);
      return { exitCode: 0, output: `${HEAD}${BEGIN}Unpacking vim\nok\n\nTUGRA_PATCH_RC=0\n` };
    });
    const { patchApplyVersion } = jest.requireActual("./patch-apply-op") as typeof import("./patch-apply-op");
    const agentWs = { sendCommand, sendOp, supportsOp: (_s: string, op: string) => op === "patch.apply", agentSupports: (_s: string, f: string) => f === `opv:patch.apply:${patchApplyVersion()}` } as unknown as AgentWsServer;
    const logs = makeLogs();
    const r = await make(prisma, access, agentWs, logs).upgradePhased("u1", "s1", "vim");
    expect(r.exitCode).toBe(0);
    expect(sendCommand).not.toHaveBeenCalled();
    const [server, op, args, cap] = sendOp.mock.calls[0] as [string, string, Record<string, string>, string];
    expect([server, op, cap]).toEqual(["s1", "patch.apply", "patch"]);
    expect(args).toMatchObject({ kind: "phased", pkg: "vim", lines: "0", killSec: "10" });
    expect(args.id).toMatch(/^[a-f0-9]{16}$/);
    // the run's numbers are the ones the signed script would carry (the agent's build of them is checked against the golden cases)
    expect(Number(args.remainSec)).toBeGreaterThanOrEqual(30);
    expect(Number(args.unitSec)).toBeGreaterThan(0);
    expect(logs.push).toHaveBeenCalledWith("s1", expect.stringContaining("Unpacking vim"));
  });

  /** The package-manager script (innermost layer) the hub sent for an apply. */
  const innerOf = (sent: string) =>
    Buffer.from(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > "\$D\/\$ID\.sh"/.exec(driver(sent))![1], "base64").toString("utf8");

  it("upgradeAll(except-engine) runs the hold/exclude script, audits the scope, and the driver does not engine-block it", async () => {
    let sent = "";
    const agentWs = {
      sendCommand: jest.fn().mockImplementation(async (_s: string, script: string) => {
        sent = script;
        return { exitCode: 0, output: `${HEAD}${BEGIN}ok\n\nTUGRA_PATCH_RC=0\n` };
      }),
    } as unknown as AgentWsServer;
    const r = await make(prisma, access, agentWs, makeLogs()).upgradeAll("u1", "s1", "except-engine");
    expect(r.exitCode).toBe(0);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.patch.apply", target: "s1", meta: { scope: "except-engine" } }));
    const inner = innerOf(sent);
    expect(inner).toContain("apt-mark hold");
    expect(inner).toContain("trap tugra_release_holds EXIT");
    expect(inner).toContain("--exclude='docker-ce'");
    expect(driver(sent)).not.toContain('PEND=$(tugra_pending_names)');
    (audit.log as jest.Mock).mockReset();
  });

  it("upgradeAll defaults to the full update (engine included) and audits scope all", async () => {
    let sent = "";
    const agentWs = {
      sendCommand: jest.fn().mockImplementation(async (_s: string, script: string) => {
        sent = script;
        return { exitCode: 0, output: `${HEAD}${BEGIN}ok\n\nTUGRA_PATCH_RC=0\n` };
      }),
    } as unknown as AgentWsServer;
    await make(prisma, access, agentWs, makeLogs()).upgradeAll("u1", "s1");
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.patch.apply", meta: { scope: "all" } }));
    expect(innerOf(sent)).not.toContain("apt-mark hold");
    expect(driver(sent)).toContain("PEND=$(tugra_pending_names)");
    (audit.log as jest.Mock).mockReset();
  });

  it("the fleet apply carries the scope into every server's script and the audit entry", async () => {
    const sentScripts: string[] = [];
    const p = { server: { findMany: jest.fn().mockResolvedValue([{ id: "s1", teamId: "t1" }]) } } as unknown as PrismaService;
    const a = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(["servers:ops"])]])) } as unknown as TeamAccessService;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockImplementation(async (_s: string, script: string) => {
        sentScripts.push(script);
        return { exitCode: 0, output: `${HEAD}${BEGIN}ok\n\nTUGRA_PATCH_RC=0\n` };
      }),
    } as unknown as AgentWsServer;
    const { results } = await make(p, a, agentWs).upgradeAllBulk("u1", ["s1"], "except-engine");
    expect(results[0]).toMatchObject({ serverId: "s1", exitCode: 0 });
    expect(innerOf(sentScripts[1])).toContain("--exclude='containerd.io'"); // [0] lists the running host services first
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.patch.apply.bulk", meta: { count: 1, scope: "except-engine" } }));
    (audit.log as jest.Mock).mockReset();
  });

  it("upgradePhased audits first, then runs the forced single-package install as the host-side unit", async () => {
    const order: string[] = [];
    (audit.log as jest.Mock).mockImplementation(async () => void order.push("audit"));
    let sent = "";
    const agentWs = {
      sendCommand: jest.fn().mockImplementation(async (_s: string, script: string) => {
        order.push("send");
        sent = script;
        return { exitCode: 0, output: `${HEAD}${BEGIN}1 upgraded\n\nTUGRA_PATCH_RC=0\n` };
      }),
    } as unknown as AgentWsServer;
    const r = await make(prisma, access, agentWs, makeLogs()).upgradePhased("u1", "s1", "snapd");
    expect(r).toEqual({ output: "1 upgraded\n", exitCode: 0 });
    expect(order).toEqual(["audit", "send"]);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.patch.apply", target: "s1", meta: { pkg: "snapd", phased: true } }));
    const inner = Buffer.from(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > "\$D\/\$ID\.sh"/.exec(driver(sent))![1], "base64").toString("utf8");
    expect(inner).toContain("Always-Include-Phased-Updates=true install --only-upgrade -y snapd");
    (audit.log as jest.Mock).mockReset();
  });

  it("upgradePhased rejects a bad package name before auditing or sending", async () => {
    const agentWs = { sendCommand: jest.fn() } as unknown as AgentWsServer;
    await expect(make(prisma, access, agentWs, makeLogs()).upgradePhased("u1", "s1", "evil; rm -rf /")).rejects.toThrow(/invalid/);
    expect(agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("an apply that drops with the engine restart re-attaches to the SAME unit after the log lines it already has", async () => {
    const sent: string[] = [];
    let call = 0;
    const online = [false, false, true]; // the agent is down for two polls, then back
    const agentWs = {
      isOnline: jest.fn().mockImplementation(() => online.shift() ?? true),
      sendCommand: jest.fn().mockImplementation((_s: string, script: string, _c: string, _t: number, onChunk?: (c: string) => void) => {
        sent.push(script);
        if (++call === 1) {
          // docker-ce's postinst restarts dockerd: the helper and the agent die mid-stream, half a line in
          onChunk?.(`${HEAD}TUGRA_PATCH_STARTED\n${BEGIN}Unpacking docker-ce\nSetting up docker-`);
          return Promise.reject(new AgentDisconnectedException());
        }
        return Promise.resolve({ exitCode: 0, output: `${HEAD}${BEGIN}Setting up docker-ce\nDone\n\nTUGRA_PATCH_RC=0\n` });
      }),
    } as unknown as AgentWsServer;
    const logs = makeLogs();
    const r = await make(prisma, access, agentWs, logs).upgradeAll("u1", "s1");

    expect(sent).toHaveLength(2);
    expect(runId(sent[1])).toBe(runId(sent[0])); // same unit — never a second apply
    expect(linesOf(sent[0])).toBe(0);
    expect(linesOf(sent[1])).toBe(1); // the partial line is re-read, not lost
    expect(r.exitCode).toBe(0);
    expect(r.output).toBe("Unpacking docker-ce\nSetting up docker-ce\nDone\n"); // seamless, nothing duplicated
    // the live stream saw each byte once, in order
    const pushed = (logs.push as jest.Mock).mock.calls.map((c) => c[1]).join("");
    expect(pushed).toBe("Unpacking docker-ce\nSetting up docker-ce\nDone\n");
    expect(logs.finish).toHaveBeenCalledTimes(1);
    expect(logs.finish).toHaveBeenCalledWith("s1", expect.objectContaining({ status: "SUCCESS", exitCode: 0 }));
  });

  it("reads the exit code from the live chunks when the agent's final output is capped at 64 KiB", async () => {
    // exec.go: Result.Output keeps the first 64 KiB then "\n…(truncated)" — the RC marker is past the cap.
    const body = "Setting up pkg ...\n".repeat(5000); // ~95 KB
    const full = `${HEAD}${BEGIN}${body}\nTUGRA_PATCH_RC=0\n`;
    const capped = full.slice(0, 65536) + "\n…(truncated)";
    let attaches = 0;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockImplementation((_s: string, _sc: string, _c: string, _t: number, onChunk?: (c: string) => void) => {
        if (++attaches > 3) return Promise.reject(new Error("re-attach loop")); // a broken parse would spin here
        for (let i = 0; i < full.length; i += 4096) onChunk?.(full.slice(i, i + 4096));
        return Promise.resolve({ exitCode: 0, output: capped });
      }),
    } as unknown as AgentWsServer;
    const logs = makeLogs();
    const r = await make(prisma, access, agentWs, logs).upgradeAll("u1", "s1");
    expect(agentWs.sendCommand).toHaveBeenCalledTimes(1); // no pointless re-attach loop
    expect(r.exitCode).toBe(0);
    expect(r.output).toBe(body.slice(-65536)); // the tail the caller gets, intact
    expect(r.output).not.toContain("truncated");
    expect((logs.push as jest.Mock).mock.calls.map((c) => c[1]).join("")).toBe(body); // the live stream is whole
    expect(logs.finish).toHaveBeenCalledWith("s1", expect.objectContaining({ status: "SUCCESS", exitCode: 0 }));
  });

  it("resumes by log lines: non-UTF-8 text in the log cannot shift the resume point", async () => {
    const sent: string[] = [];
    let call = 0;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockImplementation((_s: string, script: string, _c: string, _t: number, onChunk?: (c: string) => void) => {
        sent.push(script);
        if (++call === 1) {
          // Two split halves of a multibyte character reach the hub as U+FFFD each (3 bytes apiece, 1 byte on the host).
          onChunk?.(`${HEAD}${BEGIN}caf\uFFFD\uFFFD done\nsecond\nthird-par`);
          return Promise.reject(new AgentDisconnectedException());
        }
        return Promise.resolve({ exitCode: 0, output: `${HEAD}${BEGIN}third-part\n\nTUGRA_PATCH_RC=0\n` });
      }),
    } as unknown as AgentWsServer;
    await make(prisma, access, agentWs).upgradeAll("u1", "s1");
    expect(linesOf(sent[1])).toBe(2); // two complete lines, whatever their bytes
  });

  it("re-attaches when the helper ends before the unit does (no exit code yet)", async () => {
    let call = 0;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockImplementation(() =>
        Promise.resolve(++call === 1 ? { exitCode: 137, output: `${HEAD}${BEGIN}partial\n` } : { exitCode: 0, output: `${HEAD}${BEGIN}\nTUGRA_PATCH_RC=0\n` }),
      ),
    } as unknown as AgentWsServer;
    const r = await make(prisma, access, agentWs).upgradeAll("u1", "s1");
    expect(call).toBe(2);
    expect(r).toEqual({ output: "partial\n", exitCode: 0 });
  });

  it("waits out a leftover helper holding the name after a restart, then continues", async () => {
    let call = 0;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockImplementation(() => {
        call++;
        if (call === 1) return Promise.reject(new AgentDisconnectedException());
        if (call === 2) return Promise.resolve({ exitCode: 125, output: 'Conflict. The container name "/tugra-patch" is already in use' });
        return Promise.resolve({ exitCode: 0, output: `${HEAD}${BEGIN}ok\n\nTUGRA_PATCH_RC=0\n` });
      }),
    } as unknown as AgentWsServer;
    expect((await make(prisma, access, agentWs).upgradeAll("u1", "s1")).exitCode).toBe(0);
    expect(call).toBe(3);
  });

  it("gives up with a clear message (the unit keeps running) when the agent never comes back", async () => {
    const t0 = Date.now();
    let n = 0;
    jest.spyOn(Date, "now").mockImplementation(() => (++n <= 2 ? t0 : t0 + 10_000_000));
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(false),
      sendCommand: jest.fn().mockRejectedValue(new AgentDisconnectedException()),
    } as unknown as AgentWsServer;
    const logs = makeLogs();
    await expect(make(prisma, access, agentWs, logs).upgradeAll("u1", "s1")).rejects.toThrow(/disconnected/);
    expect(logs.finish).toHaveBeenCalledWith("s1", expect.objectContaining({ status: "FAILED" }));
  });

  it("does NOT re-attach an inline (no-systemd) run that drops — a re-run would start the upgrade again", async () => {
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockImplementation((_s: string, _sc: string, _c: string, _t: number, onChunk?: (c: string) => void) => {
        onChunk?.("TUGRA_HOST_ENTERED\nTUGRA_PATCH_MODE=inline\nTUGRA_PATCH_BEGIN\nworking\n");
        return Promise.reject(new AgentDisconnectedException());
      }),
    } as unknown as AgentWsServer;
    await expect(make(prisma, access, agentWs).upgradeAll("u1", "s1")).rejects.toThrow(/disconnected/);
    expect(agentWs.sendCommand).toHaveBeenCalledTimes(1);
  });

  it("a container-engine refusal on a host without systemd is a 409 with the packages named", async () => {
    const agentWs = {
      sendCommand: jest.fn().mockResolvedValue({ exitCode: 1, output: "TUGRA_HOST_ENTERED\nTUGRA_PATCH_MODE=inline\nTUGRA_PATCH_ENGINE_BLOCKED=docker-ce,containerd.io\n" }),
    } as unknown as AgentWsServer;
    const err = await make(prisma, access, agentWs).upgradeAll("u1", "s1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as Error).message).toMatch(/docker-ce, containerd\.io/);
    expect((err as Error).message).toMatch(/no systemd/);
  });

  it("another patch unit already running is the 'already running' 503, never a second apply", async () => {
    const agentWs = {
      sendCommand: jest.fn().mockResolvedValue({ exitCode: 1, output: `${HEAD}TUGRA_PATCH_BUSY\n` }),
    } as unknown as AgentWsServer;
    const err = await make(prisma, access, agentWs).upgradeAll("u1", "s1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as Error).message).toMatch(/already running/);
  });

  it("a unit that vanished without an exit code is a failure, not a success", async () => {
    const agentWs = {
      sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: `${HEAD}${BEGIN}x\n\nTUGRA_PATCH_RC=-1\n` }),
    } as unknown as AgentWsServer;
    const r = await make(prisma, access, agentWs).upgradeAll("u1", "s1");
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/without reporting an exit code/);
  });

  it("the fleet apply follows the unit too (no live stream) and reports the exit code", async () => {
    const p = { server: { findMany: jest.fn().mockResolvedValue([{ id: "s1", teamId: "t1" }]) } } as unknown as PrismaService;
    const a = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(["servers:ops"])]])) } as unknown as TeamAccessService;
    let call = 0;
    const agentWs = {
      isOnline: jest.fn().mockReturnValue(true),
      sendCommand: jest.fn().mockImplementation(() => (++call === 1 ? Promise.reject(new AgentDisconnectedException()) : Promise.resolve({ exitCode: 0, output: `${HEAD}${BEGIN}\nTUGRA_PATCH_RC=7\n` }))),
    } as unknown as AgentWsServer;
    const logs = makeLogs();
    const { results } = await make(p, a, agentWs, logs).upgradeAllBulk("u1", ["s1"]);
    expect(results[0]).toMatchObject({ serverId: "s1", online: true, exitCode: 7 });
    expect(logs.begin).not.toHaveBeenCalled();
  });
});

describe("planEngineStages", () => {
  const proj = (m: Record<string, string[]>) => new Map(Object.entries(m).map(([k, v]) => [k, new Set(v)]));
  it("starts with a lone canary, groups the rest so no two servers of one project go together, and keeps the hub alone at the end", () => {
    const stages = planEngineStages(["hub", "fe", "be", "st", "x", "y"], new Set(["hub"]), proj({ fe: ["p1"], be: ["p1", "p2"], st: [], x: ["p2"], y: ["p3"] }), 3);
    expect(stages[0]).toEqual(["st"]); // fewest projects first
    expect(stages[stages.length - 1]).toEqual(["hub"]);
    for (const g of stages) {
      const seen = new Set<string>();
      for (const id of g) for (const p of ({ fe: ["p1"], be: ["p1", "p2"], x: ["p2"], y: ["p3"] } as Record<string, string[]>)[id] ?? []) {
        expect(seen.has(p)).toBe(false);
        seen.add(p);
      }
      expect(g.length).toBeLessThanOrEqual(3);
    }
    expect(stages.flat().sort()).toEqual(["be", "fe", "hub", "st", "x", "y"]);
  });
});

describe("host services through an OS update", () => {
  it("guards databases, web servers, PHP, caches and pm2, and nothing else", () => {
    const out = "mariadb.service\nnginx.service\nphp8.3-fpm.service\npm2-root.service\nssh.service\ncron.service\nredis-server.service\npostgresql@16-main.service";
    expect(parseGuardedServices(out)).toEqual(["mariadb.service", "nginx.service", "php8.3-fpm.service", "pm2-root.service", "redis-server.service", "postgresql@16-main.service"]);
  });
  it("starts a stopped one once and reports it, never touching a unit outside the list", () => {
    const s = buildServiceRecoverScript(["mariadb.service", "evil;rm -rf /.service"]);
    expect(s).toContain("systemctl start 'mariadb.service'");
    expect(s).toContain("TUGRA_SVC mariadb.service down");
    expect(s).not.toContain("evil");
  });
});

describe("PatchService.upgradeAll: an optional reboot in the same window", () => {
  const okOutput = "TUGRA_HOST_ENTERED\nTUGRA_PATCH_MODE=unit\nTUGRA_PATCH_STARTED\nTUGRA_PATCH_BEGIN\nupgraded\n\nTUGRA_PATCH_RC=0\n";
  const failOutput = "TUGRA_HOST_ENTERED\nTUGRA_PATCH_MODE=unit\nTUGRA_PATCH_STARTED\nTUGRA_PATCH_BEGIN\nE: broken\n\nTUGRA_PATCH_RC=100\n";
  const setup = (exitCode: number) => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", name: "edge-box", teamId: "t1", isLocal: false }) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const sendCommand = jest.fn().mockResolvedValue({ exitCode, output: exitCode === 0 ? okOutput : failOutput });
    const reboots = { request: jest.fn().mockResolvedValue({ id: "r1", state: "STARTING" }) };
    return { svc: make(prisma, access, { sendCommand } as unknown as AgentWsServer, makeLogs(), reboots), sendCommand, reboots };
  };

  it("reboots right after a successful update, through the reboot flow (typed name, its own checks)", async () => {
    const t = setup(0);
    const r = await t.svc.upgradeAll("u1", "s1", "all", { confirmName: "edge-box" });
    expect(r.exitCode).toBe(0);
    expect(t.reboots.request).toHaveBeenCalledWith("u1", "s1", { mode: "now", confirmName: "edge-box" });
    expect(r.reboot).toEqual({ id: "r1", state: "STARTING" });
  });

  it("a wrong name is refused before anything runs; a failed update does not reboot", async () => {
    const wrong = setup(0);
    await expect(wrong.svc.upgradeAll("u1", "s1", "all", { confirmName: "other" })).rejects.toThrow(/does not match the server name/);
    expect(wrong.sendCommand).not.toHaveBeenCalled();
    const failed = setup(100);
    const r = await failed.svc.upgradeAll("u1", "s1", "all", { confirmName: "edge-box" });
    expect(r.exitCode).not.toBe(0);
    expect(failed.reboots.request).not.toHaveBeenCalled();
  });

  it("a reboot the flow refuses (a deploy is running, the host is busy) is reported, and the update result stands", async () => {
    const t = setup(0);
    t.reboots.request.mockRejectedValue(new Error("a deploy is running on this server"));
    const r = await t.svc.upgradeAll("u1", "s1", "all", { confirmName: "edge-box" });
    expect(r.exitCode).toBe(0);
    expect(r.rebootError).toBe("a deploy is running on this server");
  });
});

describe("PatchService: the last update check is kept on the server", () => {
  const ok = "TUGRA_HOST_ENTERED\nTUGRA_MGR=apt\nTUGRA_UPGRADABLE\nListing...\ndocker-ce/noble 5:29.6.0 amd64 [upgradable from: 5:29.5.0]\n";

  it("a manual check records when, how many and the reboot state; a host it cannot enter records why", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = { isOnline: jest.fn().mockReturnValue(true), sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: ok }) } as unknown as AgentWsServer;
    await make(prisma, access, agentWs).checkUpdates("u1", "s1");
    expect(update).toHaveBeenCalledWith({ where: { id: "s1" }, data: { patchCheckedAt: expect.any(Date), patchError: null, patchCount: 1, patchSecurity: expect.anything(), patchReboot: false } });
    const blocked = { isOnline: jest.fn().mockReturnValue(true), sendCommand: jest.fn().mockResolvedValue({ exitCode: 1, output: "TUGRA_HOST_UNAVAILABLE reason=userns\nTUGRA_HOST_EXEC_RC=1\n" }) } as unknown as AgentWsServer;
    await make(prisma, access, blocked).checkUpdates("u1", "s1").catch(() => undefined);
    expect(update).toHaveBeenLastCalledWith({ where: { id: "s1" }, data: { patchCheckedAt: expect.any(Date), patchError: "host_unreachable" } });
  });

  it("a record that cannot be written never fails the check", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue(server), update: jest.fn().mockRejectedValue(new Error("db down")) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = { isOnline: jest.fn().mockReturnValue(true), sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: ok }) } as unknown as AgentWsServer;
    expect((await make(prisma, access, agentWs).checkUpdates("u1", "s1")).count).toBe(1);
  });

  it("the scheduled pass checks the stale online unprotected servers (oldest first, a few), skips an agent that is away, and audits as the system", async () => {
    const findMany = jest.fn().mockResolvedValue([{ id: "s1" }, { id: "s2" }, { id: "s3" }]);
    const update = jest.fn().mockResolvedValue({});
    const prisma = { server: { findMany, update } } as unknown as PrismaService;
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: ok });
    const agentWs = { isOnline: jest.fn((id: string) => id !== "s2"), sendCommand } as unknown as AgentWsServer;
    const now = new Date("2026-12-20T03:00:00Z");
    const n = await make(prisma, {}, agentWs).checkStale(now);
    expect(n).toBe(2);
    const where = findMany.mock.calls[0][0];
    expect(where.where).toEqual({ status: "ONLINE", bulkProtected: false, OR: [{ patchCheckedAt: null }, { patchCheckedAt: { lt: new Date("2026-12-19T03:00:00Z") } }] });
    expect(where.orderBy).toEqual({ patchCheckedAt: { sort: "asc", nulls: "first" } });
    expect(where.take).toBe(200);
    expect(sendCommand.mock.calls.map((c) => c[0]).sort()).toEqual(["s1", "s3"]);
    expect(update).toHaveBeenCalledTimes(2);
    expect((audit.log as jest.Mock).mock.calls.at(-1)?.[0]).toMatchObject({ actor: "system", action: "server.patch.check.scheduled", meta: { count: 2 } });
  });
});

describe("PatchService: the scheduled pass is never held back by servers whose agent is away", () => {
  it("checks the first five due servers with a live agent, however many away ones come first", async () => {
    const ids = [...Array.from({ length: 8 }, (_, i) => `away${i}`), "s1", "s2", "s3", "s4", "s5", "s6"];
    const prisma = { server: { findMany: jest.fn().mockResolvedValue(ids.map((id) => ({ id }))), update: jest.fn().mockResolvedValue({}) } } as unknown as PrismaService;
    const ok = "TUGRA_HOST_ENTERED\nTUGRA_MGR=apt\nTUGRA_UPGRADABLE\nListing...\n";
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: ok });
    const agentWs = { isOnline: jest.fn((id: string) => !id.startsWith("away")), sendCommand } as unknown as AgentWsServer;
    expect(await make(prisma, {}, agentWs).checkStale(new Date("2026-12-20T03:00:00Z"))).toBe(5);
    expect(sendCommand.mock.calls.map((c) => c[0]).sort()).toEqual(["s1", "s2", "s3", "s4", "s5"]);
  });

  it("does not store a check taken while an update runs", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1" }), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = { isOnline: jest.fn().mockReturnValue(true), sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: "TUGRA_HOST_ENTERED\nTUGRA_MGR=apt\nTUGRA_PATCH_RUNNING\nTUGRA_UPGRADABLE\nListing...\n" }) } as unknown as AgentWsServer;
    const info = await make(prisma, access, agentWs).checkUpdates("u1", "s1");
    expect(info.applyRunning).toBe(true);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("PatchService: the owner's nightly update window", () => {
  const { autoApplyDue, localHour } = jest.requireActual("./patch.service") as typeof import("./patch.service");
  const base = { patchAutoApply: true, patchAutoHour: 3, patchAutoAppliedAt: null as Date | null, patchCheckedAt: new Date("2026-12-20T00:00:00Z"), patchCount: 4, patchError: null as string | null, timezone: null as string | null };
  const at = new Date("2026-12-20T03:10:00Z");

  it("is due at its hour in the server's own time zone, with a fresh check that found updates, once per night", () => {
    expect(autoApplyDue(base, at)).toBe(true);
    expect(autoApplyDue({ ...base, patchAutoApply: false }, at)).toBe(false);
    expect(autoApplyDue({ ...base, patchAutoHour: 4 }, at)).toBe(false);
    expect(localHour(at, "Europe/Istanbul")).toBe(6);
    expect(autoApplyDue({ ...base, timezone: "Europe/Istanbul" }, at)).toBe(false);
    expect(autoApplyDue({ ...base, timezone: "Europe/Istanbul", patchAutoHour: 6 }, at)).toBe(true);
    expect(autoApplyDue({ ...base, patchAutoAppliedAt: new Date("2026-12-20T03:00:00Z") }, at)).toBe(false); // the second half-hour of the same hour
    expect(autoApplyDue({ ...base, patchAutoAppliedAt: new Date("2026-12-19T03:00:00Z") }, at)).toBe(true);
    expect(autoApplyDue({ ...base, patchCount: 0 }, at)).toBe(false);
    expect(autoApplyDue({ ...base, patchError: "check_failed" }, at)).toBe(false);
    expect(autoApplyDue({ ...base, patchCheckedAt: new Date("2026-12-18T00:00:00Z") }, at)).toBe(false); // a stale count is not trusted
    expect(localHour(at, "Not/AZone")).toBe(3); // an unknown zone reads as UTC
  });

  it("installs with the apps kept running on the due servers only, stamps before it runs, checks again after, and never reboots", async () => {
    const rows = [{ id: "s1", ...base }, { id: "s2", ...base, patchAutoHour: 9 }, { id: "s3", ...base }];
    const update = jest.fn().mockResolvedValue({});
    const prisma = { server: { findMany: jest.fn().mockResolvedValue(rows), update } } as unknown as PrismaService;
    const agentWs = { isOnline: jest.fn((id: string) => id !== "s3") } as unknown as AgentWsServer;
    const svc = make(prisma, {}, agentWs);
    const order: string[] = [];
    const s = svc as unknown as Record<string, jest.Mock>;
    s.applyOne = jest.fn(async (id: string, scope: string) => (order.push(`apply:${id}:${scope}`), { serverId: id, online: true, exitCode: 0 }));
    s.checkOne = jest.fn(async (id: string) => (order.push(`check:${id}`), { serverId: id, online: true }));
    const n = await svc.applyWindows(at);
    expect(n).toBe(1);
    expect((prisma.server.findMany as jest.Mock).mock.calls[0][0].where).toEqual({ status: "ONLINE", bulkProtected: false, patchAutoApply: true });
    expect(update.mock.calls[0][0]).toEqual({ where: { id: "s1" }, data: { patchAutoAppliedAt: at } });
    expect(order).toEqual(["apply:s1:except-engine", "check:s1"]); // the engine is left out, and nothing else runs (no reboot)
    expect((audit.log as jest.Mock).mock.calls.some((c) => c[0].action === "server.patch.window" && c[0].target === "s1")).toBe(true);
  });

  it("the owner sets it on a server they may change", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1", name: "box" }), update } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    await make(prisma, access, {}).setWindow("u1", "s1", { enabled: true, hour: 4 });
    expect(update).toHaveBeenCalledWith({ where: { id: "s1" }, data: { patchAutoApply: true, patchAutoHour: 4 } });
  });

  describe("on many servers at once", () => {
    function fleet() {
      const updateMany = jest.fn().mockResolvedValue({ count: 0 });
      const rows = [
        { id: "s1", teamId: "t1", bulkProtected: false },
        { id: "s2", teamId: "t1", bulkProtected: true },
        { id: "s3", teamId: "t2", bulkProtected: false },
        { id: "s4", teamId: "t1", bulkProtected: false },
      ];
      const prisma = { server: { findMany: jest.fn().mockResolvedValue(rows), updateMany } } as unknown as PrismaService;
      const access = { permissionsByTeam: jest.fn().mockResolvedValue(new Map([["t1", new Set(["servers:ops"])], ["t2", new Set(["servers:view"])]])) } as unknown as TeamAccessService;
      const cancelWindowReboot = jest.fn().mockResolvedValue(undefined);
      return { svc: make(prisma, access, {}, undefined, { request: jest.fn(), cancelWindowReboot }), updateMany, cancelWindowReboot };
    }
    const windowEntries = () => (audit.log as jest.Mock).mock.calls.map((c) => c[0]).filter((e) => e.action === "server.patch.window.update");
    beforeEach(() => (audit.log as jest.Mock).mockClear());

    it("sets the hour where the caller may, leaves protected and foreign servers out, and records each server", async () => {
      const f = fleet();
      const r = await f.svc.setWindowBulk("u1", ["s1", "s1", "s2", "s3", "s4", "gone"], { enabled: true, hour: 4 });
      expect(r).toEqual({ applied: ["s1", "s4"], skipped: ["s3", "gone"], protected: ["s2"] });
      expect(f.updateMany).toHaveBeenCalledTimes(1);
      // the consent to restart is not part of it: it takes the server's name, on its own page
      expect(f.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["s1", "s4"] } }, data: { patchAutoApply: true, patchAutoHour: 4 } });
      expect(windowEntries().map((e) => e.target)).toEqual(["s1", "s4"]);
      expect(f.cancelWindowReboot).not.toHaveBeenCalled();
    });

    it("turning it off keeps each server's hour, ends the consent to restart and calls off a restart that waits", async () => {
      const f = fleet();
      await f.svc.setWindowBulk("u1", ["s1", "s4"], { enabled: false });
      expect(f.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["s1", "s4"] } }, data: { patchAutoApply: false, patchAutoReboot: false, patchAutoRebootBy: null } });
      expect(f.cancelWindowReboot.mock.calls.map((c) => c[0])).toEqual(["s1", "s4"]);
    });

    it("writes nothing when no chosen server may be changed", async () => {
      const f = fleet();
      expect(await f.svc.setWindowBulk("u1", ["s3"], { enabled: true, hour: 4 })).toEqual({ applied: [], skipped: ["s3"], protected: [] });
      expect(f.updateMany).not.toHaveBeenCalled();
      expect(windowEntries()).toEqual([]);
    });
  });
});

describe("PatchService: the nightly window restarts a server when an update needs it (its own opt-in)", () => {
  const { AUTO_REBOOT_LEAD_MS, AUTO_REBOOT_GAP_HOURS } = jest.requireActual("./patch.service") as typeof import("./patch.service");
  const at = new Date("2026-12-20T03:10:00Z");
  const base = {
    id: "s1", name: "box", bulkProtected: false, patchAutoApply: true, patchAutoReboot: true, patchAutoRebootBy: "u1" as string | null, patchAutoHour: 3, patchAutoAppliedAt: null as Date | null,
    patchCheckedAt: new Date("2026-12-20T00:00:00Z") as Date | null, patchCount: 4, patchReboot: true as boolean | null, patchError: null as string | null, timezone: null as string | null,
  };
  const after = { supported: true, checkFailed: false, applyRunning: false, rebootRequired: true };
  /** `now` is the server as it is once the update is done (the owner may have changed it meanwhile). */
  function night(row: Partial<typeof base> = {}, o: { apply?: object; check?: object; now?: Partial<typeof base>; recent?: object | null; request?: jest.Mock } = {}) {
    const server = { ...base, ...row };
    const update = jest.fn().mockResolvedValue({});
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const findFirst = jest.fn().mockResolvedValue(o.recent ?? null);
    const prisma = { server: { findMany: jest.fn().mockResolvedValue([server]), findUnique: jest.fn().mockResolvedValue({ ...server, ...o.now }), update, updateMany }, serverReboot: { findFirst } } as unknown as PrismaService;
    const request = o.request ?? jest.fn().mockResolvedValue({ id: "rb1" });
    const svc = make(prisma, {}, { isOnline: () => true }, undefined, { request });
    const s = svc as unknown as Record<string, jest.Mock>;
    s.applyOne = jest.fn(async () => ({ serverId: "s1", online: true, exitCode: 0, ...o.apply }));
    s.checkOne = jest.fn(async () => ({ serverId: "s1", online: true, updates: after, ...o.check }));
    return { svc, request, updateMany, findFirst, applyOne: s.applyOne };
  }
  beforeEach(() => (audit.log as jest.Mock).mockClear());

  it("after a good update it schedules a reboot through the reboot flow, in the name of whoever allowed it", async () => {
    const n = night();
    const before = Date.now();
    await n.svc.applyWindows(at);
    expect(n.request).toHaveBeenCalledTimes(1);
    const [who, id, body, opts] = n.request.mock.calls[0];
    expect([who, id, body.mode, body.confirmName, opts]).toEqual(["u1", "s1", "scheduled", "box", { byWindow: true }]);
    expect(new Date(body.at).getTime()).toBeGreaterThanOrEqual(before + AUTO_REBOOT_LEAD_MS);
  });

  it.each<[string, Partial<typeof base>, Parameters<typeof night>[1]]>([
    ["it is not allowed", { patchAutoReboot: false }, {}],
    ["nobody on record allowed it", { patchAutoRebootBy: null }, {}],
    ["the owner turned the window off during the update", {}, { now: { patchAutoApply: false } }],
    ["the server was protected during the update", {}, { now: { bulkProtected: true } }],
    ["no reboot is pending", {}, { check: { updates: { ...after, rebootRequired: false } } }],
    ["the update failed", {}, { apply: { exitCode: 100 } }],
    ["the update was cut off", {}, { apply: { error: "timeout" } }],
    ["a service stayed down after the update", {}, { apply: { servicesDown: ["nginx"] } }],
    ["the check after it failed", {}, { check: { error: "x" } }],
    ["the check after it could not read the repositories", {}, { check: { updates: { ...after, checkFailed: true } } }],
    ["the check after it is unsupported", {}, { check: { updates: { ...after, supported: false } } }],
    ["an update still runs on the host", {}, { check: { updates: { ...after, applyRunning: true } } }],
  ])("does not when %s", async (_n, row, o) => {
    const n = night(row, o);
    await n.svc.applyWindows(at);
    expect(n.applyOne).toHaveBeenCalled();
    expect(n.request).not.toHaveBeenCalled();
  });

  it("a night with nothing to install restarts nothing, so an update that failed the night before is not rebooted into", async () => {
    const n = night({ patchCount: 0 });
    await n.svc.applyWindows(at);
    expect(n.applyOne).not.toHaveBeenCalled();
    expect(n.request).not.toHaveBeenCalled();
  });

  it("at most once a week, whatever became of the last one", async () => {
    const n = night({}, { recent: { id: "rb0" } });
    await n.svc.applyWindows(at);
    expect(n.request).not.toHaveBeenCalled();
    const { where } = n.findFirst.mock.calls[0][0];
    expect(Object.keys(where).sort()).toEqual(["byWindow", "createdAt", "serverId"]);
    expect(Math.abs(Date.now() - AUTO_REBOOT_GAP_HOURS * 3600_000 - where.createdAt.gte.getTime())).toBeLessThan(10_000);
  });

  it("one server's failure does not stop the pass", async () => {
    const n = night();
    n.findFirst.mockRejectedValue(new Error("db"));
    await expect(n.svc.applyWindows(at)).resolves.toBe(1);
    expect(n.request).not.toHaveBeenCalled();
  });

  it("turns itself off when whoever allowed it may no longer operate the server; another refusal is only recorded", async () => {
    const gone = night({}, { request: jest.fn().mockRejectedValue(new ForbiddenException("no")) });
    await gone.svc.applyWindows(at);
    expect(gone.updateMany).toHaveBeenCalledWith({ where: { id: "s1", patchAutoRebootBy: "u1" }, data: { patchAutoReboot: false, patchAutoRebootBy: null } });
    const busy = night({}, { request: jest.fn().mockRejectedValue(new ConflictException("a reboot is already scheduled")) });
    await busy.svc.applyWindows(at);
    expect(busy.updateMany).not.toHaveBeenCalled();
    const skipped = (audit.log as jest.Mock).mock.calls.map((c) => c[0]).filter((e) => e.action === "server.patch.window.reboot_skipped");
    expect(skipped.map((e) => e.meta.reason)).toEqual(["unauthorized", "a reboot is already scheduled"]);
  });

  it("is turned on with the server's name only, kept by a later save, and ends with the window", async () => {
    const setup = (patchAutoReboot: boolean) => {
      const update = jest.fn().mockResolvedValue({});
      const prisma = { server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1", name: "box", patchAutoReboot }), update } } as unknown as PrismaService;
      const cancelWindowReboot = jest.fn().mockResolvedValue(undefined);
      return { update, cancelWindowReboot, svc: make(prisma, { requirePermission: jest.fn().mockResolvedValue(undefined) }, {}, undefined, { request: jest.fn(), cancelWindowReboot }) };
    };
    const off = setup(false);
    await expect(off.svc.setWindow("u1", "s1", { enabled: true, hour: 4, reboot: true })).rejects.toThrow(/does not match/);
    await expect(off.svc.setWindow("u1", "s1", { enabled: true, hour: 4, reboot: true, confirmName: "bix" })).rejects.toThrow(/does not match/);
    expect(off.update).not.toHaveBeenCalled();
    await off.svc.setWindow("u1", "s1", { enabled: true, hour: 4, reboot: true, confirmName: "box" });
    expect(off.update.mock.calls[0][0].data).toEqual({ patchAutoApply: true, patchAutoHour: 4, patchAutoReboot: true, patchAutoRebootBy: "u1" });
    const on = setup(true);
    await on.svc.setWindow("u2", "s1", { enabled: true, hour: 5, reboot: true }); // another person moves the hour: the consent stays whose it was
    expect(on.update.mock.calls[0][0].data).toEqual({ patchAutoApply: true, patchAutoHour: 5 });
    expect(on.cancelWindowReboot).not.toHaveBeenCalled();
    await on.svc.setWindow("u2", "s1", { enabled: false, hour: 5, reboot: true });
    expect(on.update.mock.calls[1][0].data).toEqual({ patchAutoApply: false, patchAutoHour: 5, patchAutoReboot: false, patchAutoRebootBy: null });
    expect(on.cancelWindowReboot).toHaveBeenCalledWith("s1"); // one it already scheduled goes with the consent
  });
});

describe("PatchService: the update check through the agent's operation catalog (protocol v3)", () => {
  it("the agent's embedded patch.check script is exactly what the hub's builder makes", () => {
    const { buildCheckScript, wrapHostExec } = jest.requireActual("./patch-script") as typeof import("./patch-script");
    const fs = jest.requireActual("node:fs") as typeof import("node:fs");
    const embedded = fs.readFileSync(require.resolve("../../../../agent/internal/opcatalog/scripts/patch-check.sh"), "utf8");
    expect(embedded).toBe(wrapHostExec(buildCheckScript(), { deadlineSec: 100, killSec: 5 }));
  });

  it("an agent with patch.check is asked by name; an older one gets the signed script", async () => {
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1", name: "box" }), update: jest.fn().mockResolvedValue({}) } } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const out = { exitCode: 0, output: "TUGRA_HOST_ENTERED\nTUGRA_MGR=apt\nTUGRA_UPGRADABLE\nListing...\n" };
    const sendOp = jest.fn().mockResolvedValue(out);
    const sendCommand = jest.fn().mockResolvedValue(out);
    const { buildCheckScript, wrapHostExec } = jest.requireActual("./patch-script") as typeof import("./patch-script");
    const { shortSha } = jest.requireActual("./patch-apply-op") as typeof import("./patch-apply-op");
    const current = `opv:patch.check:${shortSha(wrapHostExec(buildCheckScript(), { deadlineSec: 100, killSec: 5 }))}`;
    await make(prisma, access, { isOnline: () => true, supportsOp: () => true, agentSupports: (_s: string, f: string) => f === current, sendOp, sendCommand } as never).checkUpdates("u1", "s1");
    expect(sendOp).toHaveBeenCalledWith("s1", "patch.check", {}, "patch", expect.any(Number));
    expect(sendCommand).not.toHaveBeenCalled();
    // an agent that carries another check script gets the signed one
    sendOp.mockClear();
    await make(prisma, access, { isOnline: () => true, supportsOp: () => true, agentSupports: () => false, sendOp, sendCommand } as never).checkUpdates("u1", "s1");
    expect(sendOp).not.toHaveBeenCalled();
    expect(sendCommand).toHaveBeenCalled();
  });
});
