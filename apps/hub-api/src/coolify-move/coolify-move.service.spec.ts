import { ForbiddenException, NotFoundException } from "@nestjs/common";
import type { CoolifySshRunView } from "@tugra/shared";
import { CoolifyMoveService, slimSshRun } from "./coolify-move.service";

const CANARY = "CANARY-do-not-leak-9f3a";
const NOW = new Date("2026-11-26T12:00:00Z");
const later = new Date("2026-11-27T12:00:00Z");
const earlier = new Date("2026-11-20T12:00:00Z");

interface Fx {
  servers?: Array<{ id: string; name: string; status: string }>;
  inventories?: Array<{ serverId: string; teamId?: string; readAt: Date | null; counts: unknown; serverLinks: unknown; snapshot?: unknown; server?: { name: string } }>;
  /** Teams the user is an owner or admin of besides t1 (where another team's Coolify host may sit). */
  otherTeams?: string[];
  takeovers?: Array<{ serverId: string; status: string }>;
  cleanups?: Array<{ serverId: string; status: string; failureCode?: string | null; remnants?: unknown[] }>;
  sessions?: Array<{ id: string }>;
  campaigns?: Array<{ id: string; teamId?: string; label: string; status: string; plan: unknown; createdAt: Date }>;
  moves?: Array<{ phase: string }>;
  secretsGrant?: { revokedAt: Date | null; expiresAt: Date } | null;
  sshGrant?: { runId: string } | null;
  sshTargets?: Array<{ state: string }>;
  role?: string | null;
  verdicts?: unknown[];
  /** COMPLETED real runs of campaigns (teamId + campaign label), for "campaign runs left". */
  completedRuns?: Array<{ teamId: string; campaign: string }>;
  /** The importer's records of Tugra resources made for Coolify resources, and where those resources live. */
  tasks?: Array<{ itemRef: string; resourceId: string; resourceType: string }>;
  tugraApps?: Array<{ id: string; serverId: string }>;
  tugraDbs?: Array<{ id: string; serverId: string }>;
  /** Audit entries: hosts whose Coolify was read, and the deletion of one of them. */
  hostReads?: Array<{ target: string; teamId?: string }>;
  hostDeleted?: { createdAt: Date } | null;
  /** What "Add all Coolify servers" recorded for that host. */
  generated?: Array<{ meta: { created: number; adopted: number; serverIds?: string[] } }>;
}

function make(fx: Fx = {}) {
  const prisma = {
    server: { findMany: jest.fn().mockImplementation(async (q?: { where?: { id?: { in?: string[] } } }) => ((fx.servers ?? []) as Array<{ id: string }>).filter((s) => !q?.where?.id?.in || q.where.id.in.includes(s.id))), findUnique: jest.fn() },
    coolifyInventory: { findMany: jest.fn().mockResolvedValue((fx.inventories ?? []).map((i) => ({ teamId: "t1", ...i }))) },
    coolifyTakeover: { findMany: jest.fn().mockResolvedValue(fx.takeovers ?? []) },
    coolifyCleanup: { findMany: jest.fn().mockResolvedValue(fx.cleanups ?? []) },
    migrationCampaign: { findMany: jest.fn().mockResolvedValue(fx.campaigns ?? []) },
    importSession: { findMany: jest.fn().mockResolvedValue(fx.sessions ?? []) },
    projectMove: { findMany: jest.fn().mockResolvedValue(fx.moves ?? []) },
    coolifyHostGrant: {
      findFirst: jest.fn().mockImplementation(({ where }: { where: { kind: string } }) => Promise.resolve(where.kind === "secrets" ? (fx.secretsGrant ?? null) : (fx.sshGrant ?? null))),
    },
    coolifySshTarget: { findMany: jest.fn().mockResolvedValue(fx.sshTargets ?? []) },
    migrationRun: { findMany: jest.fn().mockResolvedValue(fx.completedRuns ?? []) },
    bulkTask: { findMany: jest.fn().mockResolvedValue(fx.tasks ?? []) },
    application: { findMany: jest.fn().mockResolvedValue(fx.tugraApps ?? []) },
    database: { findMany: jest.fn().mockResolvedValue(fx.tugraDbs ?? []) },
    auditLog: { findMany: jest.fn().mockImplementation(async ({ where }: { where: { action: string } }) => (where.action === "coolify.takeover.servers_generate" ? (fx.generated ?? []) : (fx.hostReads ?? []))), findFirst: jest.fn().mockResolvedValue(fx.hostDeleted ?? null) },
  };
  const access = {
    roleByTeam: jest.fn().mockResolvedValue(new Map([["t1", "OWNER"], ...(fx.otherTeams ?? []).map((t) => [t, "OWNER"] as [string, string]), ["viewer-team", "VIEWER"]])),
    requireRole: jest.fn().mockImplementation(async () => {
      if (fx.role === null) throw new ForbiddenException("insufficient role for this team");
    }),
  };
  const takeover = { list: jest.fn().mockResolvedValue([]) };
  const grants = { list: jest.fn().mockResolvedValue([]) };
  const ssh = { latestRun: jest.fn().mockResolvedValue(null), getRun: jest.fn() };
  const inplace = { list: jest.fn().mockResolvedValue([]), envIntegrity: jest.fn() };
  const campaigns = { list: jest.fn().mockResolvedValue([]), get: jest.fn() };
  const cleanup = { latest: jest.fn().mockResolvedValue(null) };
  const moves = { list: jest.fn().mockResolvedValue([]), get: jest.fn() };
  const hostMatch = { verdicts: jest.fn().mockResolvedValue(fx.verdicts ?? []) };
  const svc = new CoolifyMoveService(prisma as never, access as never, takeover as never, grants as never, ssh as never, inplace as never, campaigns as never, cleanup as never, moves as never, hostMatch as never);
  return { svc, prisma, access, takeover, grants, ssh, inplace, campaigns, cleanup, moves, hostMatch };
}

describe("CoolifyMoveService.status", () => {
  it("a removed Coolify host finishes step D, and with every server cleaned the move is summed up", async () => {
    const fx: Fx = {
      servers: [{ id: "a", name: "a", status: "ONLINE" }],
      takeovers: [{ serverId: "a", status: "VERIFIED" }],
      cleanups: [{ serverId: "a", status: "CLEANED" }],
      hostReads: [{ target: "gone-host", teamId: "t1" }],
      hostDeleted: { createdAt: earlier },
      tugraApps: [{ id: "app1", serverId: "a" }],
      tugraDbs: [{ id: "db1", serverId: "a" }],
      tasks: [{ itemRef: "app:1:u", resourceId: "app1", resourceType: "application" }, { itemRef: "database:1:v", resourceId: "db1", resourceType: "database" }],
    };
    const v = await make(fx).svc.status("u1", "t1", NOW);
    expect(v.hostRemovedAt).toBe(earlier.toISOString());
    expect(v.steps[3]).toEqual({ step: "shutdown", done: 1, total: 1, complete: true });
    expect(v.summary).toEqual({ servers: 1, apps: 1, databases: 1, finishedAt: earlier.toISOString() });
  });

  it("no deletion on record, or a host that still exists, leaves step D open and no summary", async () => {
    const base: Fx = { servers: [{ id: "a", name: "a", status: "ONLINE" }], takeovers: [{ serverId: "a", status: "VERIFIED" }], cleanups: [{ serverId: "a", status: "CLEANED" }] };
    for (const fx of [{ ...base, hostReads: [{ target: "gone-host", teamId: "t1" }] }, { ...base, hostReads: [{ target: "a", teamId: "t1" }], hostDeleted: { createdAt: earlier } }]) {
      const v = await make(fx).svc.status("u1", "t1", NOW);
      expect(v.hostRemovedAt).toBeNull();
      expect(v.summary).toBeNull();
      expect(v.steps[3].complete).toBe(false);
    }
  });

  it("a removed host with nothing that moved is not summed up", async () => {
    const v = await make({ hostReads: [{ target: "gone-host", teamId: "t1" }], hostDeleted: { createdAt: earlier } }).svc.status("u1", "t1", NOW);
    expect(v.hostRemovedAt).toBe(earlier.toISOString());
    expect(v.summary).toBeNull();
  });

  it("Coolify servers that were linked but never taken over keep the move from being summed up", async () => {
    const v = await make({
      servers: [{ id: "a", name: "a", status: "ONLINE" }, { id: "b", name: "b", status: "ONLINE" }],
      takeovers: [{ serverId: "a", status: "VERIFIED" }],
      cleanups: [{ serverId: "a", status: "CLEANED" }],
      hostReads: [{ target: "gone-host", teamId: "t1" }],
      hostDeleted: { createdAt: earlier },
      generated: [{ meta: { created: 1, adopted: 1 } }],
    }).svc.status("u1", "t1", NOW);
    expect(v.summary).toBeNull();
  });

  it("another move's takeovers do not stand in for a linked server that was never taken over", async () => {
    const fx = {
      servers: [{ id: "a", name: "a", status: "ONLINE" }, { id: "b", name: "b", status: "ONLINE" }, { id: "c", name: "c", status: "ONLINE" }],
      takeovers: [{ serverId: "a", status: "VERIFIED" }, { serverId: "c", status: "VERIFIED" }],
      cleanups: [{ serverId: "a", status: "CLEANED" }, { serverId: "c", status: "CLEANED" }],
      hostReads: [{ target: "gone-host", teamId: "t1" }],
      hostDeleted: { createdAt: earlier },
    };
    expect((await make({ ...fx, generated: [{ meta: { created: 2, adopted: 0, serverIds: ["a", "b"] } }] }).svc.status("u1", "t1", NOW)).summary).toBeNull();
    expect((await make({ ...fx, generated: [{ meta: { created: 2, adopted: 0, serverIds: ["a", "c"] } }] }).svc.status("u1", "t1", NOW)).summary).not.toBeNull();
  });

  it("a host removed by another team says nothing about this one", async () => {
    const v = await make({
      otherTeams: ["t2"],
      servers: [{ id: "a", name: "a", status: "ONLINE" }],
      takeovers: [{ serverId: "a", status: "VERIFIED" }],
      cleanups: [{ serverId: "a", status: "CLEANED" }],
      hostReads: [{ target: "gone-host", teamId: "t2" }],
      hostDeleted: { createdAt: earlier },
    }).svc.status("u1", "t1", NOW);
    expect(v.hostRemovedAt).toBeNull();
    expect(v.summary).toBeNull();
  });

  it("is for a team owner or admin only, and reads nothing before the check passes", async () => {
    const m = make({ role: null });
    await expect(m.svc.status("u1", "t1", NOW)).rejects.toBeInstanceOf(ForbiddenException);
    expect(m.prisma.server.findMany).not.toHaveBeenCalled();
    expect(m.access.requireRole.mock.calls[0].slice(0, 2)).toEqual(["u1", "t1"]);
    expect(m.access.requireRole.mock.calls[0][2]).toEqual(["OWNER", "ADMIN"]);
  });

  it("puts every server on the stage it needs next", async () => {
    const m = make({
      servers: [
        { id: "hub", name: "coolify-hub", status: "ONLINE" },
        { id: "a", name: "a", status: "ONLINE" },
        { id: "b", name: "b", status: "ONLINE" },
        { id: "c", name: "c", status: "OFFLINE" },
        { id: "d", name: "d", status: "ONLINE" },
        { id: "e", name: "e", status: "ONLINE" },
      ],
      inventories: [{ serverId: "hub", readAt: earlier, counts: { servers: 5 }, serverLinks: { u1: { teamId: "t1", serverId: "a" }, u2: { teamId: "t1", serverId: "b" }, u3: { teamId: "t1", serverId: "c" }, u4: { teamId: "OTHER", serverId: "e" } } }],
      takeovers: [{ serverId: "a", status: "VERIFIED" }, { serverId: "b", status: "PLANNED" }],
      cleanups: [{ serverId: "a", status: "CLEANED" }],
    });
    const v = await m.svc.status("u1", "t1", NOW);
    const stage = Object.fromEntries(v.servers.map((s) => [s.serverId, s.stage]));
    // a is cleaned; b still has to be taken over; c has no agent; d and e are not known to Coolify (a link of another team does not count).
    expect(stage).toEqual({ hub: "hub", a: "done", b: "takeover", c: "agent", d: "not_coolify", e: "not_coolify" });
    expect(v.steps.map((s) => [s.step, s.done, s.total])).toEqual([["takeover", 1, 3], ["cleanup", 1, 3], ["consolidate", 0, 0], ["shutdown", 0, 1]]);
    expect(v.hub).toMatchObject({ serverId: "hub", name: "coolify-hub", knownServers: 5, secrets: "none", secretsExpiresAt: null, ssh: null });
  });

  it("a check that found nothing of Coolify left counts as cleaned; one that found something does not", async () => {
    const servers = [{ id: "a", name: "a", status: "ONLINE" }, { id: "b", name: "b", status: "ONLINE" }];
    const takeovers = [{ serverId: "a", status: "VERIFIED" }, { serverId: "b", status: "VERIFIED" }];
    const v = await make({ servers, takeovers, cleanups: [{ serverId: "a", status: "READY", failureCode: null, remnants: [] }, { serverId: "b", status: "READY", failureCode: null, remnants: [{ kind: "network", name: "coolify" }] }] }).svc.status("u1", "t1", NOW);
    expect(v.servers.map((s) => s.stage)).toEqual(["done", "cleanup"]);
  });

  it("carries the stored failure code of a failed cleanup so the screen can tell 'read the Coolify first' from a real failure", async () => {
    const m = make({
      servers: [
        { id: "a", name: "a", status: "ONLINE" },
        { id: "b", name: "b", status: "ONLINE" },
        { id: "c", name: "c", status: "ONLINE" },
      ],
      cleanups: [
        { serverId: "a", status: "FAILED", failureCode: "no_coolify_link" },
        { serverId: "b", status: "FAILED", failureCode: "partial" },
        { serverId: "c", status: "READY", failureCode: null },
      ],
    });
    const v = await m.svc.status("u1", "t1", NOW);
    expect(Object.fromEntries(v.servers.map((s) => [s.serverId, s.cleanupFailure]))).toEqual({ a: "no_coolify_link", b: "partial", c: null });
  });

  it("scopes every query to the team and takes only the newest takeover and cleanup per server", async () => {
    const m = make();
    await m.svc.status("u1", "t1", NOW);
    for (const t of ["server", "coolifyTakeover", "coolifyCleanup", "migrationCampaign", "projectMove"] as const) {
      expect(m.prisma[t].findMany.mock.calls[0][0].where).toEqual({ teamId: "t1" });
    }
    // Coolify reads: every team the user owns or admins (a host often sits in another team), never one they only view.
    expect(m.prisma.coolifyInventory.findMany.mock.calls[0][0].where).toEqual({ teamId: { in: ["t1"] } });
    expect(m.prisma.coolifyTakeover.findMany.mock.calls[0][0]).toMatchObject({ orderBy: { createdAt: "desc" }, distinct: ["serverId"] });
    expect(m.prisma.coolifyCleanup.findMany.mock.calls[0][0]).toMatchObject({ orderBy: { createdAt: "desc" }, distinct: ["serverId"] });
  });

  it("reports the consent state: active with its end, expired, revoked, none", async () => {
    const inv = [{ serverId: "hub", readAt: earlier, counts: null, serverLinks: {} }];
    const servers = [{ id: "hub", name: "h", status: "ONLINE" }];
    const active = await make({ servers, inventories: inv, secretsGrant: { revokedAt: null, expiresAt: later } }).svc.status("u1", "t1", NOW);
    expect(active.hub).toMatchObject({ secrets: "active", secretsExpiresAt: later.toISOString() });
    const expired = await make({ servers, inventories: inv, secretsGrant: { revokedAt: null, expiresAt: earlier } }).svc.status("u1", "t1", NOW);
    expect(expired.hub).toMatchObject({ secrets: "expired", secretsExpiresAt: null });
    const revoked = await make({ servers, inventories: inv, secretsGrant: { revokedAt: earlier, expiresAt: later } }).svc.status("u1", "t1", NOW);
    expect(revoked.hub).toMatchObject({ secrets: "revoked", secretsExpiresAt: null });
    const none = await make({ servers, inventories: inv }).svc.status("u1", "t1", NOW);
    expect(none.hub?.secrets).toBe("none");
  });

  it("summarises the newest SSH install as counts and says when it is not finished", async () => {
    const m = make({
      servers: [{ id: "hub", name: "h", status: "ONLINE" }],
      inventories: [{ serverId: "hub", readAt: earlier, counts: null, serverLinks: {} }],
      sshGrant: { runId: "run1" },
      sshTargets: [{ state: "ONLINE" }, { state: "FAILED" }, { state: "SKIPPED_PRESENT" }, { state: "INSTALLING" }],
    });
    const v = await m.svc.status("u1", "t1", NOW);
    expect(v.hub?.ssh).toEqual({ runId: "run1", finished: false, online: 1, failed: 1, skipped: 1, pending: 1, total: 4 });
    expect(m.prisma.coolifySshTarget.findMany.mock.calls[0][0].where).toEqual({ teamId: "t1", serverId: "hub", runId: "run1" });
    const done = await make({ servers: [{ id: "hub", name: "h", status: "ONLINE" }], inventories: [{ serverId: "hub", readAt: earlier, counts: null, serverLinks: {} }], sshGrant: { runId: "r" }, sshTargets: [{ state: "ONLINE" }, { state: "REMOVED" }] }).svc.status("u1", "t1", NOW);
    expect(done.hub?.ssh?.finished).toBe(true);
  });

  it("rolls up campaigns and project moves", async () => {
    const m = make({
      campaigns: [{ id: "c1", label: "wave-1", status: "running", plan: [{}, {}, {}], createdAt: earlier }, { id: "c2", label: "x", status: "draft", plan: "junk", createdAt: earlier }],
      moves: [{ phase: "MOVING" }, { phase: "COMPLETED" }, { phase: "FAILED" }, { phase: "ROLLED_BACK" }, { phase: "COMPLETED" }],
    });
    const v = await m.svc.status("u1", "t1", NOW);
    expect(v.campaigns.map((c) => [c.label, c.runs])).toEqual([["wave-1", 3], ["x", 0]]);
    expect(v.projectMoves).toEqual({ total: 5, active: 1, completed: 2, failed: 2, latestPhase: "MOVING" });
  });

  it("a campaign the user made in another team from an import session of this team shows here too, with its own team", async () => {
    const m = make({ sessions: [{ id: "s1" }], campaigns: [{ id: "c1", teamId: "t1", label: "move", status: "running", plan: [{}], createdAt: earlier }, { id: "c2", teamId: "t2", label: "move", status: "draft", plan: [{}, {}], createdAt: earlier }] });
    const v = await m.svc.status("u1", "t1", NOW);
    expect(m.prisma.migrationCampaign.findMany.mock.calls[0][0].where).toEqual({ OR: [{ teamId: "t1" }, { actorId: "u1", sessionId: { in: ["s1"] } }] });
    expect(m.prisma.importSession.findMany.mock.calls[0][0].where).toEqual({ teamId: "t1", actorId: "u1" });
    expect(v.campaigns.map((c) => [c.teamId, c.label, c.runs])).toEqual([["t1", "move", 1], ["t2", "move", 2]]);
  });

  describe("what still depends on Coolify besides the managed servers (step D)", () => {
    const hubServers = [{ id: "hub", name: "coolify-hub", status: "ONLINE" }];
    const uuidA = "aaaaaaaaaaaaaaaaaaaaaaaa";
    const uuidB = "bbbbbbbbbbbbbbbbbbbbbbbb";
    const snapOf = (over: Record<string, unknown> = {}) => ({
      v: 1,
      servers: [{ id: "1", ip: "10.0.0.1", isLocal: true }, { id: "2", ip: "10.0.0.2", isLocal: false }],
      applications: [{ id: "9", uuid: uuidA, serverId: "1" }, { id: "10", uuid: "cccccccccccccccccccccccc", serverId: "2" }],
      databases: [{ id: "4", uuid: uuidB, serverId: "1" }],
      services: [],
      ...over,
    });
    const inv = (snapshot: unknown) => [{ serverId: "hub", readAt: earlier, counts: { servers: 2 }, serverLinks: {}, snapshot }];

    it("counts the apps and databases that still run on the Coolify host itself (the box that is shut down), not those on managed servers", async () => {
      const m = make({ servers: hubServers, inventories: inv(snapOf()) });
      const v = await m.svc.status("u1", "t1", NOW);
      expect(v.left).toEqual({ host: 2, runs: 0, unlinked: 1 });
      expect(v.steps.find((s) => s.step === "shutdown")?.done).toBe(0);
    });
    it("one that was copied to another server no longer counts; a copy on the host's own machine still does", async () => {
      const m = make({
        servers: hubServers,
        inventories: inv(snapOf()),
        tasks: [{ itemRef: `app:srv:${uuidA}`, resourceId: "ta", resourceType: "application" }, { itemRef: `database:srv:${uuidB}`, resourceId: "tb", resourceType: "database" }],
        tugraApps: [{ id: "ta", serverId: "elsewhere" }],
        tugraDbs: [{ id: "tb", serverId: "hub" }],
      });
      const v = await m.svc.status("u1", "t1", NOW);
      expect(v.left.host).toBe(1);
      const gone = (snapshot: unknown) =>
        make({ servers: hubServers, inventories: inv(snapshot), tasks: [{ itemRef: `app:srv:${uuidA}`, resourceId: "ta", resourceType: "application" }, { itemRef: `database:srv:${uuidB}`, resourceId: "tb", resourceType: "database" }], tugraApps: [{ id: "ta", serverId: "elsewhere" }], tugraDbs: [{ id: "tb", serverId: "elsewhere" }] }).svc.status("u1", "t1", NOW);
      // Coolify still manages a server that is not here: it is not shut down yet
      const open = await gone(snapOf());
      expect(open.left).toEqual({ host: 0, runs: 0, unlinked: 1 });
      expect(open.steps.find((s) => s.step === "shutdown")?.done).toBe(0);
      const done = await gone(snapOf({ servers: [{ id: "1", ip: "10.0.0.1", isLocal: true }] }));
      expect(done.left).toEqual({ host: 0, runs: 0 });
      // a host-only Coolify (no managed server) with nothing left on the host settles step D
      expect(done.steps.find((s) => s.step === "shutdown")?.done).toBe(1);
    });
    it("a read the hub cannot use says unknown, never zero", async () => {
      expect((await make({ servers: hubServers, inventories: inv({ v: 2 }) }).svc.status("u1", "t1", NOW)).left.host).toBeNull();
      expect((await make({ servers: hubServers, inventories: [{ serverId: "hub", readAt: earlier, counts: {}, serverLinks: {} }] }).svc.status("u1", "t1", NOW)).left.host).toBeNull();
      expect((await make({ servers: [] }).svc.status("u1", "t1", NOW)).left.host).toBeNull();
    });
    it("counts the campaign runs that are not COMPLETED: runs that never started count, a cancelled campaign does not, a completed run does not", async () => {
      const m = make({
        servers: hubServers,
        inventories: inv(snapOf({ applications: [], databases: [] })),
        campaigns: [
          { id: "c1", teamId: "t1", label: "wave-1", status: "running", plan: [{}, {}, {}], createdAt: earlier },
          { id: "c2", teamId: "t1", label: "wave-2", status: "cancelled", plan: [{}, {}], createdAt: earlier },
          { id: "c3", teamId: "t1", label: "wave-3", status: "draft", plan: [{}], createdAt: earlier },
        ],
        completedRuns: [{ teamId: "t1", campaign: "wave-1" }, { teamId: "t1", campaign: "wave-1" }],
      });
      const v = await m.svc.status("u1", "t1", NOW);
      expect(v.left).toEqual({ host: 0, runs: 2, unlinked: 1 }); // wave-1: 3 planned, 2 complete -> 1; wave-3: never run -> 1
      expect(v.steps.find((s) => s.step === "shutdown")?.done).toBe(0);
      expect(m.prisma.migrationRun.findMany.mock.calls[0][0].where).toMatchObject({ dryRun: false, status: "COMPLETED" });
    });
  });

  describe("servers the owner added by hand (no stored link)", () => {
    const snap = { v: 1, servers: [{ id: "1", ip: "203.0.113.1", isLocal: true }, { id: "2", ip: "203.0.113.2", isLocal: false }, { id: "3", ip: "203.0.113.3", isLocal: false }, { id: "4", ip: "203.0.113.4", isLocal: false }] };
    const verdict = (uuid: string, serverId: string, teamId: string, status = "probable") => ({ coolifyServerUuid: uuid, status, tugraServerId: serverId, candidates: [{ serverId, teamId, evidence: [{ kind: "address", equal: true }] }] });
    const servers = [{ id: "hub", name: "h", status: "ONLINE" }, { id: "a", name: "a", status: "ONLINE" }, { id: "b", name: "b", status: "ONLINE" }, { id: "z", name: "z", status: "ONLINE" }];
    const inv = (links: unknown = {}) => [{ serverId: "hub", readAt: earlier, counts: { servers: 4 }, serverLinks: links, snapshot: snap }];

    it("matches Coolify's servers by address, so they count as Coolify's without the checklist link step", async () => {
      const m = make({ servers, inventories: inv(), verdicts: [verdict("2", "a", "t1"), verdict("3", "b", "t1", "certain"), verdict("4", "z", "t1", "ambiguous")] });
      const v = await m.svc.status("u1", "t1", NOW);
      const stage = Object.fromEntries(v.servers.map((s) => [s.serverId, s.stage]));
      expect(stage).toMatchObject({ a: "takeover", b: "takeover", z: "not_coolify" });
      expect(v.steps.find((s) => s.step === "takeover")).toMatchObject({ done: 0, total: 2, complete: false });
      // The ambiguous one stays open and is counted so the page can say so.
      expect(v.hub?.unlinkedServers).toBe(1);
      // The local Coolify row is never offered to the matcher.
      const sent = m.hostMatch.verdicts.mock.calls[0];
      expect(sent[0]).toBe("u1");
      expect(sent[1].map((h: { uuid: string }) => h.uuid)).toEqual(["2", "3", "4"]);
      expect(sent[2]).toEqual({ localServerId: "hub" });
    });

    it("does not adopt a match into another team, but does not call it unmatched either (it is that team's server)", async () => {
      const m = make({ servers, inventories: inv(), verdicts: [verdict("2", "a", "OTHER"), verdict("3", "b", "t1"), verdict("4", "z", "OTHER")] });
      const v = await m.svc.status("u1", "t1", NOW);
      expect(v.servers.find((s) => s.serverId === "a")?.stage).toBe("not_coolify");
      expect(v.hub?.unlinkedServers).toBe(0);
    });

    it("counts only the servers matched to no team as unmatched", async () => {
      const m = make({ servers, inventories: inv(), verdicts: [verdict("3", "b", "t1")] });
      const v = await m.svc.status("u1", "t1", NOW);
      expect(v.hub?.unlinkedServers).toBe(2);
    });

    it("skips servers that already have a stored link and does not ask the matcher at all when none is open", async () => {
      const m = make({ servers, inventories: inv({ "2": { teamId: "t1", serverId: "a" }, "3": { teamId: "t1", serverId: "b" }, "4": { teamId: "t1", serverId: "z" } }) });
      const v = await m.svc.status("u1", "t1", NOW);
      expect(m.hostMatch.verdicts).not.toHaveBeenCalled();
      expect(v.hub?.unlinkedServers).toBe(0);
      expect(v.steps.find((s) => s.step === "takeover")).toMatchObject({ total: 3 });
    });

    it("says nothing about unlinked servers before the first read, and writes nothing", async () => {
      const m = make({ servers, inventories: [{ serverId: "hub", readAt: null, counts: null, serverLinks: {}, snapshot: null }] });
      const v = await m.svc.status("u1", "t1", NOW);
      expect(v.hub?.unlinkedServers).toBeNull();
      expect(m.hostMatch.verdicts).not.toHaveBeenCalled();
      expect(Object.keys(m.prisma.coolifyInventory)).toEqual(["findMany"]);
    });

    it("never puts an address in the answer", async () => {
      const m = make({ servers, inventories: inv(), verdicts: [verdict("2", "a", "t1")] });
      expect(JSON.stringify(await m.svc.status("u1", "t1", NOW))).not.toContain("203.0.113");
    });
  });

  it("selects no secret column and its output carries no field it was not built from", async () => {
    const m = make({
      servers: [{ id: "hub", name: "h", status: "ONLINE", enrollToken: CANARY, dnsCredsEnc: CANARY } as never],
      inventories: [{ serverId: "hub", readAt: earlier, counts: { servers: 1 }, serverLinks: {}, snapshot: CANARY } as never],
      takeovers: [{ serverId: "hub", status: "VERIFIED", plan: CANARY, rollback: CANARY } as never],
      cleanups: [{ serverId: "hub", status: "READY", remnants: CANARY } as never],
      secretsGrant: { revokedAt: null, expiresAt: later, recipientKeyEnc: CANARY, recipientPublicKey: CANARY } as never,
      sshGrant: { runId: "r1" },
      sshTargets: [{ state: "ONLINE", probe: CANARY, hostKeyFp: CANARY } as never],
    });
    const v = await m.svc.status("u1", "t1", NOW);
    expect(JSON.stringify(v)).not.toContain(CANARY);
    const selected = (fn: jest.Mock) => Object.keys(fn.mock.calls[0][0].select);
    expect(selected(m.prisma.server.findMany)).toEqual(["id", "name", "status"]);
    expect(selected(m.prisma.coolifyInventory.findMany)).toEqual(["serverId", "teamId", "readAt", "counts", "serverLinks", "snapshot", "server"]);
    expect(selected(m.prisma.coolifyTakeover.findMany)).toEqual(["serverId", "status"]);
    expect(selected(m.prisma.coolifyCleanup.findMany)).toEqual(["serverId", "status", "failureCode", "remnants"]);
    expect(selected(m.prisma.coolifySshTarget.findMany)).toEqual(["state"]);
    for (const c of m.prisma.coolifyHostGrant.findFirst.mock.calls) {
      const sel = Object.keys(c[0].select);
      expect(sel).not.toContain("recipientKeyEnc");
      expect(sel).not.toContain("recipientPublicKey");
    }
  });
});

describe("CoolifyMoveService.status with the Coolify host in another team", () => {
  const servers = [
    { id: "northwind1", name: "northwind-1", status: "ONLINE" },
    { id: "northwind2", name: "northwind-2", status: "ONLINE" },
  ];
  const hostRead = (links: Record<string, unknown>) => ({ serverId: "hub", teamId: "simeray", readAt: earlier, counts: { servers: 24 }, serverLinks: links, server: { name: "Coolify Hub" } });

  it("knows this team's servers through the other team's read, and names the host with its own team", async () => {
    const m = make({ servers, otherTeams: ["simeray"], inventories: [hostRead({ c1: { teamId: "t1", serverId: "northwind1" }, c9: { teamId: "simeray", serverId: "x" } })] });
    const v = await m.svc.status("u1", "t1", NOW);
    expect(Object.fromEntries(v.servers.map((s) => [s.serverId, s.stage]))).toEqual({ northwind1: "takeover", northwind2: "not_coolify" });
    expect(v.hub).toMatchObject({ serverId: "hub", teamId: "simeray", name: "Coolify Hub", knownServers: 24 });
    expect(v.servers.some((s) => s.isCoolifyHub)).toBe(false);
    // the consent and the SSH install belong to the host's team
    for (const c of m.prisma.coolifyHostGrant.findFirst.mock.calls) expect(c[0].where).toMatchObject({ teamId: "simeray", serverId: "hub" });
  });

  it("an opt-in here that was never read (no Coolify on it) does not hide the real host", async () => {
    const m = make({
      servers,
      otherTeams: ["simeray"],
      inventories: [{ serverId: "northwind1", teamId: "t1", readAt: null, counts: null, serverLinks: {} }, hostRead({ c1: { teamId: "t1", serverId: "northwind1" } })],
    });
    const v = await m.svc.status("u1", "t1", NOW);
    expect(v.hub?.serverId).toBe("hub");
    expect(v.servers.find((s) => s.serverId === "northwind1")).toMatchObject({ isCoolifyHub: false, stage: "takeover" });
  });

  it("a read of another team that knows no server here is not this team's host", async () => {
    const m = make({ servers, otherTeams: ["simeray"], inventories: [hostRead({ c9: { teamId: "simeray", serverId: "x" } })] });
    const v = await m.svc.status("u1", "t1", NOW);
    expect(v.hub).toBeNull();
  });
});

describe("slimSshRun", () => {
  it("drops the probe facts (hashed host ids, fingerprints) and keeps names, states and fixed codes", () => {
    const run = {
      runId: "r1",
      inventoryServerId: "hub",
      teamId: "t1",
      expiresAt: "2026-11-27T00:00:00Z",
      finished: false,
      targets: [
        {
          id: "x",
          runId: "r1",
          coolifyServerUuid: "abc123",
          name: "web-1",
          state: "FAILED",
          code: "needs_root",
          tugraServerId: null,
          manualCommand: true,
          canRemove: false,
          probe: { machineIdHash: CANARY, dockerEngineId: CANARY, sshHostKeyFp: CANARY },
          updatedAt: "2026-11-26T00:00:00Z",
        },
      ],
    } as unknown as CoolifySshRunView;
    const slim = slimSshRun(run);
    expect(JSON.stringify(slim)).not.toContain(CANARY);
    expect(slim).toEqual({ runId: "r1", finished: false, expiresAt: "2026-11-27T00:00:00Z", targets: [{ name: "web-1", state: "FAILED", code: "needs_root", tugraServerId: null, manualCommand: true, canRemove: false }] });
  });
});

describe("CoolifyMoveService status reads", () => {
  it("takeoverStatus keeps only this server's inventory summary and secrets consent, through the role-checked services", async () => {
    const m = make();
    m.prisma.server.findUnique.mockResolvedValue({ teamId: "t1" });
    m.takeover.list.mockResolvedValue([{ serverId: "other", counts: {} }, { serverId: "s1", counts: { servers: 2 } }]);
    m.grants.list.mockResolvedValue([
      { id: "g1", serverId: "s1", kind: "secrets" },
      { id: "g2", serverId: "s1", kind: "ssh" },
      { id: "g3", serverId: "other", kind: "secrets" },
    ]);
    m.inplace.list.mockResolvedValue([{ id: "tk1" }]);
    const r = await m.svc.takeoverStatus("u1", "s1");
    expect(r).toEqual({ serverId: "s1", inventory: { serverId: "s1", counts: { servers: 2 } }, secretsGrants: [{ id: "g1", serverId: "s1", kind: "secrets" }], takeovers: [{ id: "tk1" }] });
    expect(m.takeover.list).toHaveBeenCalledWith("u1", "t1");
    expect(m.grants.list).toHaveBeenCalledWith("u1", "t1");
    expect(m.inplace.list).toHaveBeenCalledWith("u1", "s1");
  });

  it("an unknown server is not found, and nothing else is read", async () => {
    const m = make();
    m.prisma.server.findUnique.mockResolvedValue(null);
    await expect(m.svc.takeoverStatus("u1", "nope")).rejects.toBeInstanceOf(NotFoundException);
    expect(m.takeover.list).not.toHaveBeenCalled();
    expect(m.grants.list).not.toHaveBeenCalled();
  });

  it("a role failure inside a delegated service propagates", async () => {
    const m = make();
    m.prisma.server.findUnique.mockResolvedValue({ teamId: "t1" });
    m.takeover.list.mockRejectedValue(new ForbiddenException("insufficient role for this team"));
    await expect(m.svc.takeoverStatus("u1", "s1")).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("campaignStatus lists a team's campaigns or gets one", async () => {
    const m = make();
    m.campaigns.list.mockResolvedValue([{ id: "c1" }]);
    m.campaigns.get.mockResolvedValue({ id: "c1" });
    expect(await m.svc.campaignStatus("u1", "t1")).toEqual({ campaigns: [{ id: "c1" }] });
    expect(await m.svc.campaignStatus("u1", "t1", "c1")).toEqual({ campaign: { id: "c1" } });
    expect(m.campaigns.get).toHaveBeenCalledWith("u1", "c1");
  });

  it("envIntegrity reads one server (role-checked on its team) or every in-place server of a campaign, once each, and adds the counts up", async () => {
    const m = make();
    m.prisma.server.findUnique.mockResolvedValue({ teamId: "t1" });
    m.inplace.envIntegrity.mockImplementation(async (_u: string, serverId: string) => ({ serverId, takeoverId: `tk-${serverId}`, readAt: "x", apps: [], foreign: serverId === "s1" ? 2 : 1, other: 0, unreadable: serverId === "s2" ? 1 : 0 }));
    expect(await m.svc.envIntegrity("u1", { serverId: "s1" })).toMatchObject({ serverId: "s1", foreign: 2 });
    expect(m.access.requireRole).toHaveBeenCalledWith("u1", "t1", expect.anything());
    m.campaigns.get.mockResolvedValue({
      id: "c1",
      plan: [
        { kind: "in-place", targetServerId: "s1" },
        { kind: "in-place", targetServerId: "s2" },
        { kind: "in-place", targetServerId: "s2" },
        { kind: "other-server", targetServerId: "s3" },
        { kind: "in-place", targetServerId: "s4", skipped: true },
      ],
    });
    const r = (await m.svc.envIntegrity("u1", { campaignId: "c1" })) as { campaignId: string; servers: Array<{ serverId: string }>; foreign: number; unreadable: number };
    expect(r.campaignId).toBe("c1");
    expect(r.servers.map((s) => s.serverId)).toEqual(["s1", "s2"]);
    expect(r).toMatchObject({ foreign: 3, other: 0, unreadable: 1 });
  });

  it("an envIntegrity of a server of a team the caller cannot read is refused before anything is read", async () => {
    const m = make({ role: null });
    m.prisma.server.findUnique.mockResolvedValue({ teamId: "t1" });
    await expect(m.svc.envIntegrity("u1", { serverId: "s1" })).rejects.toBeInstanceOf(ForbiddenException);
    expect(m.inplace.envIntegrity).not.toHaveBeenCalled();
  });

  it("cleanupStatus returns the newest checklist or null", async () => {
    const m = make();
    expect(await m.svc.cleanupStatus("u1", "s1")).toEqual({ serverId: "s1", cleanup: null });
    m.cleanup.latest.mockResolvedValue({ id: "cl1", status: "READY" });
    expect(await m.svc.cleanupStatus("u1", "s1")).toEqual({ serverId: "s1", cleanup: { id: "cl1", status: "READY" } });
  });

  it("sshInstallStatus uses the newest run, or the named one, and returns the slim shape", async () => {
    const m = make();
    expect(await m.svc.sshInstallStatus("u1", "s1")).toEqual({ serverId: "s1", run: null });
    const view = { runId: "r1", finished: true, expiresAt: "x", targets: [{ name: "n", state: "ONLINE", code: null, tugraServerId: "t", manualCommand: false, canRemove: true, probe: { machineIdHash: CANARY } }] };
    m.ssh.getRun.mockResolvedValue(view);
    const r = await m.svc.sshInstallStatus("u1", "s1", "r1");
    expect(m.ssh.getRun).toHaveBeenCalledWith("u1", "s1", "r1");
    expect(JSON.stringify(r)).not.toContain(CANARY);
  });

  it("projectMoveStatus lists a project's moves, and a move of another project is not found", async () => {
    const m = make();
    m.moves.list.mockResolvedValue([{ id: "m1" }]);
    expect(await m.svc.projectMoveStatus("u1", "p1")).toEqual({ moves: [{ id: "m1" }] });
    m.moves.get.mockResolvedValue({ id: "m2", projectId: "p1" });
    expect(await m.svc.projectMoveStatus("u1", "p1", "m2")).toEqual({ move: { id: "m2", projectId: "p1" } });
    m.moves.get.mockResolvedValue({ id: "m3", projectId: "p2" });
    await expect(m.svc.projectMoveStatus("u1", "p1", "m3")).rejects.toBeInstanceOf(NotFoundException);
  });
});
