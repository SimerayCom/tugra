import { ConflictException, ForbiddenException } from "@nestjs/common";
import { AgentUpdateService, normalizeArch, agentImageRef, outdatedAgents } from "./agent-update.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { AuditService } from "../audit/audit.service";
import type { TeamAccessService } from "../common/team-access.service";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import type { UpdateService } from "../update/update.service";
import type { ConfigService } from "@nestjs/config";
import { Role } from "@prisma/client";
import { InFlightService } from "../in-flight/in-flight.service";
import type { InFlightItem } from "../in-flight/in-flight.dto";

const OK_ENTRY = {
  status: "ok" as const,
  channel: "stable",
  entry: { version: "0.2.0", agentSha256: { amd64: "aaa", arm64: "bbb" } },
};

function make(over: {
  server?: Record<string, unknown> | null;
  servers?: Record<string, unknown>[];
  perms?: Map<string, Set<string>>;
  verified?: unknown;
  sent?: boolean;
  online?: boolean;
  agentImage?: string;
  hub?: { current: string; autoUpdate: boolean; updateAvailable?: boolean };
  inFlight?: InFlightItem[];
  roles?: Map<string, Role>;
  audit?: { action: string; target: string; createdAt: Date; meta: unknown }[];
}) {
  const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const requirePermission = jest.fn().mockResolvedValue(undefined);
  const access = {
    requirePermission,
    permissionsByTeam: jest.fn().mockResolvedValue(over.perms ?? new Map()),
    roleByTeam: jest.fn().mockResolvedValue(over.roles ?? new Map()),
    teamRole: jest.fn(async (_u: string, teamId: string) => (over.roles ?? new Map()).get(teamId) ?? null),
  } as unknown as TeamAccessService;
  const sendAgentUpdate = jest.fn().mockResolvedValue(over.sent ?? true);
  const agentWs = {
    sendAgentUpdate,
    isOnline: jest.fn().mockReturnValue(over.online ?? false),
  } as unknown as AgentWsServer;
  const update = {
    verifyLatestEntry: jest.fn().mockResolvedValue(over.verified ?? OK_ENTRY),
    getStatus: jest.fn().mockResolvedValue(over.hub ?? { current: "0.2.0", autoUpdate: false }),
  } as unknown as UpdateService;
  const prisma = {
    server: {
      findUnique: jest.fn().mockResolvedValue(over.server ?? null),
      findMany: jest.fn().mockResolvedValue(over.servers ?? []),
    },
    auditLog: { findMany: jest.fn().mockResolvedValue(over.audit ?? []) },
  } as unknown as PrismaService;
  const config = { get: jest.fn().mockReturnValue(over.agentImage) } as unknown as ConfigService;
  const list = jest.fn().mockResolvedValue(over.inFlight ?? []);
  const inFlight = { list, listForServers: jest.fn(async (ids: string[]) => (over.inFlight ?? []).filter((i) => i.serverIds.some((x) => ids.includes(x)))) } as unknown as InFlightService;
  const svc = new AgentUpdateService(prisma, access, audit, agentWs, update, config, inFlight);
  return { svc, audit, access, sendAgentUpdate, agentWs, update, requirePermission, prisma, inFlight: inFlight as unknown as { listForServers: jest.Mock } };
}

describe("normalizeArch", () => {
  it("maps uname arches to docker platform arches; unknown → null", () => {
    expect(normalizeArch("x86_64")).toBe("amd64");
    expect(normalizeArch("aarch64")).toBe("arm64");
    expect(normalizeArch("amd64")).toBe("amd64");
    expect(normalizeArch("arm64")).toBe("arm64");
    expect(normalizeArch("armv7l")).toBeNull();
    expect(normalizeArch(null)).toBeNull();
  });
});

describe("agentImageRef", () => {
  it("defaults to the official ghcr image at the target version", () => {
    expect(agentImageRef(undefined, "0.2.0")).toBe("ghcr.io/simeraycom/tugra-agent:0.2.0");
  });
  it("honors an AGENT_IMAGE registry/repo override, replacing its tag with the target version", () => {
    expect(agentImageRef("registry.internal/tugra-agent:0.1.0", "0.2.0")).toBe("registry.internal/tugra-agent:0.2.0");
    expect(agentImageRef("registry.internal:5000/tugra-agent", "0.2.0")).toBe("registry.internal:5000/tugra-agent:0.2.0");
  });
});

describe("AgentUpdateService.updateOne", () => {
  const server = { id: "s1", teamId: "t1", arch: "x86_64", agentVersion: "0.1.0" };

  it("sends a digest-pinned update for a permitted, online, outdated agent + audits", async () => {
    const { svc, sendAgentUpdate, audit, requirePermission } = make({ server, sent: true });
    const res = await svc.updateOne("u1", "s1");
    expect(requirePermission).toHaveBeenCalledWith("u1", "t1", "servers:manage");
    // target comes ONLY from the verified manifest, never the caller: version + arch-specific sha256.
    expect(sendAgentUpdate).toHaveBeenCalledWith("s1", "0.2.0", "ghcr.io/simeraycom/tugra-agent:0.2.0", "aaa");
    expect(res).toMatchObject({ status: "ok", total: 1, sent: 1, results: [{ serverId: "s1", status: "sent" }] });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "agent.update.request" }));
  });

  it("propagates unconfigured/error from the manifest verify (no send)", async () => {
    const { svc, sendAgentUpdate } = make({ server, verified: { status: "unconfigured" } });
    expect(await svc.updateOne("u1", "s1")).toEqual({ status: "unconfigured", total: 0, sent: 0, offline: 0, skipped: 0, held: 0, results: [] });
    expect(sendAgentUpdate).not.toHaveBeenCalled();
  });

  it("skips already-current (never-downgrade) when the agent is not older than the target", async () => {
    const { svc, sendAgentUpdate } = make({ server: { ...server, agentVersion: "0.2.0" } });
    const res = await svc.updateOne("u1", "s1");
    expect(res.results[0]).toEqual({ serverId: "s1", status: "skipped", reason: "already-current" });
    expect(sendAgentUpdate).not.toHaveBeenCalled();
  });

  it("proceeds when agentVersion is null/garbage (can't confirm current; re-pull is safe)", async () => {
    const { svc, sendAgentUpdate } = make({ server: { ...server, agentVersion: null }, sent: true });
    await svc.updateOne("u1", "s1");
    expect(sendAgentUpdate).toHaveBeenCalled();
  });

  it("skips no-digest-for-arch (never sends an unpinned update)", async () => {
    const { svc, sendAgentUpdate } = make({ server: { ...server, arch: "riscv64" }, sent: true });
    const res = await svc.updateOne("u1", "s1");
    expect(res.results[0]).toEqual({ serverId: "s1", status: "skipped", reason: "no-digest-for-arch" });
    expect(sendAgentUpdate).not.toHaveBeenCalled();
  });

  it("reports offline when the agent isn't connected", async () => {
    const { svc } = make({ server, sent: false, online: false });
    const res = await svc.updateOne("u1", "s1");
    expect(res).toMatchObject({ offline: 1, results: [{ serverId: "s1", status: "offline" }] });
  });

  it("reports capability-not-granted when online but the send is refused", async () => {
    const { svc } = make({ server, sent: false, online: true });
    const res = await svc.updateOne("u1", "s1");
    expect(res.results[0]).toEqual({ serverId: "s1", status: "skipped", reason: "capability-not-granted" });
  });
});

describe("AgentUpdateService.updateFleet", () => {
  it("skips not-permitted servers (no 403), sends to permitted ones", async () => {
    const servers = [
      { id: "s1", teamId: "t1", arch: "x86_64", agentVersion: "0.1.0" },
      { id: "s2", teamId: "t2", arch: "aarch64", agentVersion: "0.1.0" },
    ];
    const perms = new Map([["t1", new Set(["servers:manage"])]]); // t2 not permitted
    const { svc, sendAgentUpdate } = make({ servers, perms, sent: true, online: true });
    const res = await svc.updateFleet("u1", ["s1", "s2"]);
    expect(res.total).toBe(2);
    expect(res.results).toContainEqual({ serverId: "s1", status: "sent" });
    expect(res.results).toContainEqual({ serverId: "s2", status: "skipped", reason: "not-permitted" });
    // s2 (arm64) never dispatched; s1 got the amd64 digest.
    expect(sendAgentUpdate).toHaveBeenCalledTimes(1);
    expect(sendAgentUpdate).toHaveBeenCalledWith("s1", "0.2.0", "ghcr.io/simeraycom/tugra-agent:0.2.0", "aaa");
  });
});

describe("AgentUpdateService: protected servers sit out fleet-wide agent updates", () => {
  it("updateFleet and updateOutdated skip a protected server with the reason; updating it alone still works", async () => {
    const perms = new Map([["t1", new Set(["servers:manage"])]]);
    const servers = [
      { id: "s1", teamId: "t1", arch: "x86_64", agentVersion: "0.1.0", bulkProtected: true },
      { id: "s2", teamId: "t1", arch: "x86_64", agentVersion: "0.1.0", bulkProtected: false },
    ];
    const fleet = make({ servers, perms, hub: { current: "0.2.0", autoUpdate: false } });
    const r = await fleet.svc.updateFleet("u1", ["s1", "s2"]);
    expect(r.results).toEqual(expect.arrayContaining([{ serverId: "s1", status: "skipped", reason: "protected" }, { serverId: "s2", status: "sent" }]));
    const out = make({ servers, perms, hub: { current: "0.2.0", autoUpdate: false } });
    const o = await out.svc.updateOutdated("u1");
    expect(o.results).toEqual(expect.arrayContaining([{ serverId: "s1", status: "skipped", reason: "protected" }]));
    expect(out.sendAgentUpdate.mock.calls.map((c) => c[0])).toEqual(["s2"]);
  });
});

describe("outdatedAgents", () => {
  it("counts only agents provably older than the hub; unknown/garbage versions are never guessed", () => {
    const rows = [
      { id: "a", agentVersion: "0.1.0-beta.24" },
      { id: "b", agentVersion: "0.1.0-beta.27" },
      { id: "c", agentVersion: "0.1.0" },
      { id: "d", agentVersion: null },
      { id: "e", agentVersion: "dev-build" },
      { id: "f", agentVersion: "0.1.0-beta.26" },
    ];
    expect(outdatedAgents(rows, "0.1.0-beta.27").map((r) => r.id)).toEqual(["a", "f"]);
    expect(outdatedAgents(rows, "0.1.0").map((r) => r.id)).toEqual(["a", "b", "f"]);
  });
});

describe("AgentUpdateService.fleetStatus (the '3/24 agents' notice)", () => {
  const rows = [
    { id: "s1", teamId: "t1", arch: "x86_64", agentVersion: "0.1.0" },
    { id: "s2", teamId: "t1", arch: "x86_64", agentVersion: "0.2.0" },
    { id: "s3", teamId: "t1", arch: "aarch64", agentVersion: "0.1.5" },
  ];

  it("counts the outdated remote agents of the teams the caller manages", async () => {
    const perms = new Map([["t1", new Set(["servers:manage"])]]);
    const { svc } = make({ servers: rows, perms, hub: { current: "0.2.0", autoUpdate: true } });
    expect(await svc.fleetStatus("u1")).toEqual({
      current: "0.2.0",
      total: 3,
      outdated: 2,
      outdatedServerIds: ["s1", "s3"],
      autoUpdate: true,
      held: [],
      hubBehind: false,
      failed: [],
    });
  });

  it("names the agents whose last update failed, with the step and the agent's reason, until a newer try or the new version", async () => {
    const perms = new Map([["t1", new Set(["servers:manage"])]]);
    const at = new Date("2026-12-19T10:00:00Z");
    const audit = [
      { action: "agent.update.request", target: "s1", createdAt: new Date(at.getTime() - 60_000), meta: { to: "0.2.0" } },
      { action: "agent.update.failed", target: "s1", createdAt: at, meta: { to: "0.2.0", phase: "pull", error: "docker pull: failed to cleanup extract" } },
      // s3 failed, then was sent again: the newer try is what counts
      { action: "agent.update.failed", target: "s3", createdAt: at, meta: { to: "0.2.0", phase: "pull", error: "x" } },
      { action: "agent.update.request", target: "s3", createdAt: new Date(at.getTime() + 1000), meta: { to: "0.2.0" } },
      // s2 is on the version now
      { action: "agent.update.failed", target: "s2", createdAt: at, meta: { to: "0.2.0", phase: "pull", error: "x" } },
    ];
    const { svc, prisma } = make({ servers: rows, perms, hub: { current: "0.2.0", autoUpdate: false }, audit });
    expect((await svc.fleetStatus("u1")).failed).toEqual([
      { serverId: "s1", to: "0.2.0", phase: "pull", error: "docker pull: failed to cleanup extract", at: at.toISOString() },
    ]);
    const w = (prisma as unknown as { auditLog: { findMany: jest.Mock } }).auditLog.findMany.mock.calls[0][0].where;
    expect(w.target).toEqual({ in: ["s1", "s2", "s3"] });
  });

  it("flags a hub that is behind the published release so the notice does not claim agents are updating", async () => {
    const perms = new Map([["t1", new Set(["servers:manage"])]]);
    const { svc } = make({ servers: rows, perms, hub: { current: "0.2.0", autoUpdate: true, updateAvailable: true } });
    expect(await svc.fleetStatus("u1")).toMatchObject({ autoUpdate: true, hubBehind: true });
  });

  it("queries only manageable teams, remote servers with an enrolled agent (team scoping)", async () => {
    const perms = new Map([
      ["t1", new Set(["servers:manage"])],
      ["t2", new Set(["servers:read"])], // a viewer team: never counted
    ]);
    const { svc, prisma } = make({ servers: [], perms });
    await svc.fleetStatus("u1");
    const where = (prisma.server.findMany as jest.Mock).mock.calls[0][0].where;
    expect(where.teamId).toEqual({ in: ["t1"] });
    expect(where.isLocal).toBe(false);
    expect(where.status).toEqual({ not: "PENDING" });
  });

  it("never touches the DB for a caller who manages no team", async () => {
    const { svc, prisma } = make({ perms: new Map([["t2", new Set(["servers:read"])]]) });
    expect(await svc.fleetStatus("u1")).toMatchObject({ total: 0, outdated: 0, outdatedServerIds: [] });
    expect(prisma.server.findMany).not.toHaveBeenCalled();
  });
});

describe("AgentUpdateService.updateOutdated (one click: update all)", () => {
  const perms = new Map([["t1", new Set(["servers:manage"])]]);
  const rows = [
    { id: "s1", teamId: "t1", arch: "x86_64", agentVersion: "0.1.0" },
    { id: "s2", teamId: "t1", arch: "aarch64", agentVersion: "0.1.0" },
    { id: "s3", teamId: "t1", arch: "x86_64", agentVersion: "0.2.0" },
  ];

  it("sends a signed, digest-pinned update to every outdated agent, each with its own arch digest", async () => {
    const { svc, sendAgentUpdate } = make({ servers: rows, perms, sent: true, online: true });
    const res = await svc.updateOutdated("u1");
    expect(res).toMatchObject({ status: "ok", total: 2, sent: 2 });
    expect(sendAgentUpdate).toHaveBeenCalledWith("s1", "0.2.0", "ghcr.io/simeraycom/tugra-agent:0.2.0", "aaa");
    expect(sendAgentUpdate).toHaveBeenCalledWith("s2", "0.2.0", "ghcr.io/simeraycom/tugra-agent:0.2.0", "bbb");
    expect(sendAgentUpdate).not.toHaveBeenCalledWith("s3", expect.anything(), expect.anything(), expect.anything());
  });

  it("is a no-op (and fetches no manifest) when nothing is behind", async () => {
    const { svc, update, sendAgentUpdate } = make({ servers: [rows[2]], perms });
    expect(await svc.updateOutdated("u1")).toMatchObject({ status: "ok", total: 0 });
    expect(update.verifyLatestEntry).not.toHaveBeenCalled();
    expect(sendAgentUpdate).not.toHaveBeenCalled();
  });

  it("never runs agents ahead of the hub: refuses while the published release is newer than the hub", async () => {
    const { svc, sendAgentUpdate } = make({ servers: rows, perms, sent: true, hub: { current: "0.1.5", autoUpdate: false } });
    expect(await svc.updateOutdated("u1")).toMatchObject({ status: "hub-behind", total: 0, sent: 0 });
    expect(sendAgentUpdate).not.toHaveBeenCalled();
  });

  it("propagates an unverifiable manifest without sending anything", async () => {
    const { svc, sendAgentUpdate } = make({ servers: rows, perms, verified: { status: "error", reason: "fetch" } });
    expect(await svc.updateOutdated("u1")).toMatchObject({ status: "error", sent: 0 });
    expect(sendAgentUpdate).not.toHaveBeenCalled();
  });

  it("does nothing for a caller without servers:manage anywhere", async () => {
    const { svc, sendAgentUpdate } = make({ servers: rows, perms: new Map([["t1", new Set(["servers:read"])]]), sent: true });
    expect(await svc.updateOutdated("u1")).toMatchObject({ status: "ok", total: 0 });
    expect(sendAgentUpdate).not.toHaveBeenCalled();
  });
});

const item = (id: string, serverIds: string[], kind: InFlightItem["kind"] = "migration-run"): InFlightItem => ({ kind, id, label: id, serverIds, teamId: "t1", since: "2026-11-27T10:00:00.000Z" });

describe("agent update while work is in flight", () => {
  const s1 = { id: "s1", teamId: "t1", arch: "x86_64", agentVersion: "0.1.0" };
  const s2 = { id: "s2", teamId: "t1", arch: "x86_64", agentVersion: "0.1.0" };
  const run = item("run1", ["s1"]);

  it("single: answers 409 migration-active with the list and sends nothing", async () => {
    const { svc, sendAgentUpdate, update } = make({ server: s1, inFlight: [run], sent: true });
    const err = await svc.updateOne("u1", "s1").catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({ code: "migration-active", inFlight: [run] });
    expect(sendAgentUpdate).not.toHaveBeenCalled();
    expect(update.verifyLatestEntry).not.toHaveBeenCalled();
  });

  it("single: work on another server does not hold this one", async () => {
    const { svc, sendAgentUpdate } = make({ server: s1, inFlight: [item("run2", ["s9"])], sent: true });
    expect(await svc.updateOne("u1", "s1")).toMatchObject({ sent: 1 });
    expect(sendAgentUpdate).toHaveBeenCalledTimes(1);
  });

  it("single: force by an owner or admin of the team goes ahead and audits the list", async () => {
    const { svc, sendAgentUpdate, audit } = make({ server: s1, inFlight: [run], sent: true, roles: new Map([["t1", Role.ADMIN]]) });
    expect(await svc.updateOne("u1", "s1", true)).toMatchObject({ sent: 1, results: [{ serverId: "s1", status: "sent" }] });
    expect(sendAgentUpdate).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "agent.update.force", target: "s1", meta: { inFlight: [{ kind: "migration-run", id: "run1", label: "run1" }], count: 1 } }));
  });

  it("single: force by a member who is not owner or admin is a 403 and nothing is sent", async () => {
    const { svc, sendAgentUpdate, audit } = make({ server: s1, inFlight: [run], sent: true, roles: new Map([["t1", Role.VIEWER]]) });
    await expect(svc.updateOne("u1", "s1", true)).rejects.toBeInstanceOf(ForbiddenException);
    expect(sendAgentUpdate).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "agent.update.force" }));
  });

  it("force cuts a restore off only when it is named: one server, many, all outdated", async () => {
    const restore = { ...run, kind: "restore" as const, id: "r1", label: "shop" };
    const perms = new Map([["t1", new Set(["servers:manage"])]]);
    const { svc, sendAgentUpdate, audit } = make({ server: s1, servers: [s1, s2], perms, inFlight: [run, restore], sent: true, roles: new Map([["t1", Role.OWNER]]) });
    const err = await svc.updateOne("u1", "s1", true, ["other"]).catch((e) => e);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({ code: "migration-active", inFlight: [run, restore] });
    expect(sendAgentUpdate).not.toHaveBeenCalled();
    for (const res of [await svc.updateFleet("u1", ["s1", "s2"], true), await svc.updateOutdated("u1", true)]) {
      expect(res.results).toContainEqual({ serverId: "s1", status: "held", reason: "restore-running", inFlight: [run, restore] });
      expect(res.results).toContainEqual({ serverId: "s2", status: "sent" });
    }
    expect(audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "agent.update.force" }));
    expect((await svc.updateOne("u1", "s1", true, ["r1"])).sent).toBe(1);
    expect((await svc.updateFleet("u1", ["s1"], true, ["r1"])).sent).toBe(1);
    expect((await svc.updateOutdated("u1", true, ["r1"])).held).toBe(0);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "agent.update.force", target: "s1", meta: expect.objectContaining({ count: 2 }) }));
  });

  it("fleet: a restore that starts while the servers before it are updated holds that server; the others go", async () => {
    const { svc, sendAgentUpdate, inFlight } = make({ servers: [s1, { ...s1, id: "s2" }], perms: new Map([["t1", new Set(["servers:manage"])]]), sent: true });
    inFlight.listForServers.mockImplementation(async (ids: string[]) => (ids[0] === "s2" ? [{ ...run, kind: "restore", id: "r1", serverIds: ["s2"] }] : []));
    const res = await svc.updateFleet("u1", ["s1", "s2"]);
    expect(res.results.map((r) => [r.serverId, r.status, r.reason])).toEqual([["s1", "sent", undefined], ["s2", "held", "restore-running"]]);
    expect(sendAgentUpdate).toHaveBeenCalledTimes(1);
  });

  it("fleet: a forced update that went out is audited even when a later server can not be read", async () => {
    const { svc, audit, inFlight } = make({ servers: [s1, s2], perms: new Map([["t1", new Set(["servers:manage"])]]), inFlight: [run], sent: true, roles: new Map([["t1", Role.OWNER]]) });
    inFlight.listForServers.mockImplementation(async (ids: string[]) => {
      if (ids[0] === "s2") throw new Error("db down");
      return [run];
    });
    await expect(svc.updateFleet("u1", ["s1", "s2"], true)).rejects.toThrow("db down");
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "agent.update.force", target: "s1" }));
  });

  it("single: a restore that starts while the release is read holds the update", async () => {
    const { svc, sendAgentUpdate, inFlight } = make({ server: s1, sent: true });
    inFlight.listForServers.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...run, kind: "restore", id: "r1" }]);
    await expect(svc.updateOne("u1", "s1")).rejects.toBeInstanceOf(ConflictException);
    expect(sendAgentUpdate).not.toHaveBeenCalled();
  });

  it("single: force with nothing in flight is a plain update (no force audit)", async () => {
    const { svc, audit } = make({ server: s1, sent: true });
    await svc.updateOne("u1", "s1", true);
    expect(audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "agent.update.force" }));
  });

  it("bulk: updates the free servers and reports the held one with its list", async () => {
    const perms = new Map([["t1", new Set(["servers:manage"])]]);
    const { svc, sendAgentUpdate } = make({ servers: [s1, s2], perms, inFlight: [run], sent: true });
    const res = await svc.updateFleet("u1", ["s1", "s2"]);
    expect(res).toMatchObject({ status: "ok", total: 2, sent: 1, held: 1 });
    expect(res.results).toContainEqual({ serverId: "s1", status: "held", reason: "migration-active", inFlight: [run] });
    expect(res.results).toContainEqual({ serverId: "s2", status: "sent" });
    expect(sendAgentUpdate).toHaveBeenCalledTimes(1);
    expect(sendAgentUpdate.mock.calls[0][0]).toBe("s2");
  });

  it("bulk: force includes the held server where the caller is owner/admin, and keeps it held where they are not", async () => {
    const t2 = { id: "s3", teamId: "t2", arch: "x86_64", agentVersion: "0.1.0" };
    const perms = new Map([["t1", new Set(["servers:manage"])], ["t2", new Set(["servers:manage"])]]);
    const roles = new Map([["t1", Role.OWNER], ["t2", Role.VIEWER]]);
    const { svc, sendAgentUpdate, audit } = make({ servers: [s1, t2], perms, roles, inFlight: [run, item("run3", ["s3"])], sent: true });
    const res = await svc.updateFleet("u1", ["s1", "s3"], true);
    expect(res.results).toContainEqual({ serverId: "s1", status: "sent" });
    expect(res.results).toContainEqual({ serverId: "s3", status: "held", reason: "force-not-permitted", inFlight: [expect.objectContaining({ id: "run3" })] });
    expect(sendAgentUpdate).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "agent.update.force", target: "s1" }));
    expect(audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "agent.update.force", target: "s3" }));
  });

  it("update-all: leaves the held server out and says so", async () => {
    const perms = new Map([["t1", new Set(["servers:manage"])]]);
    const { svc, sendAgentUpdate } = make({ servers: [s1, s2], perms, inFlight: [run], sent: true });
    const res = await svc.updateOutdated("u1");
    expect(res).toMatchObject({ sent: 1, held: 1 });
    expect(res.results.find((r) => r.serverId === "s1")).toMatchObject({ status: "held", reason: "migration-active" });
    expect(sendAgentUpdate).toHaveBeenCalledTimes(1);
  });

  it("fleet status lists the servers with work in flight and why", async () => {
    const perms = new Map([["t1", new Set(["servers:manage"])]]);
    const { svc } = make({ servers: [s1, s2], perms, inFlight: [run], hub: { current: "0.2.0", autoUpdate: true } });
    expect(await svc.fleetStatus("u1")).toMatchObject({ held: [{ serverId: "s1", inFlight: [run] }] });
  });

  it("byServer only returns servers that have work", () => {
    expect([...InFlightService.byServer([run], ["s1", "s2"]).keys()]).toEqual(["s1"]);
  });
});
