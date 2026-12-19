import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { ProjectMovesService } from "./project-moves.service";
import type { StoredPlan } from "./project-move-state";

type Row = Record<string, unknown>;

interface Opts {
  role?: string | null;
  online?: { s1?: boolean; s2?: boolean };
  targetTeam?: string;
  apps?: Row[];
  dbs?: Row[];
  links?: Array<{ appId: string; databaseId: string }>;
  preflight?: (appId: string) => string[];
  active?: boolean;
  move?: Row | null;
  dbRows?: Record<string, Row>;
  /** The project's environments (default one: e1). */
  envs?: string[];
  linkCounts?: Record<string, number>;
  due?: Row[];
  childActive?: boolean;
  /** An app's own preflight answer beyond the blocker codes (details, warnings, plan). */
  appResult?: (appId: string) => Row;
  /** The project-wide server and disk reads (absent: the service never asks). */
  preflights?: { hostFindings?: jest.Mock; measureVolumes?: jest.Mock };
  /** Backup destinations that encrypt (by id). */
  encryptingDestinations?: string[];
  /** What the probes of MySQL / MariaDB, MongoDB and Redis / KeyDB databases find (default: nothing). */
  otherDbs?: { blockers: Array<{ code: string; ref?: string }>; warnings: Array<{ code: string; ref?: string }> };
  /** What the image assessment answers (default: nothing local, never asked). */
  assess?: Array<{ ref: string; state: "present" | "carry" | "unavailable"; sizeBytes: number | null; reason?: string }>;
  /** What the databases' own preflight (extensions) answers; absent = the service runs without it. */
  dbPre?: { blockers: Array<{ code: string; ref?: string; codes?: string[] }>; warnings: Array<{ code: string; ref?: string }> };
}

function make(o: Opts = {}) {
  const created: Row[] = [];
  const audits: Array<{ action: string; meta?: Row }> = [];
  const projectRow = { id: "p1", name: "proj", teamId: "t1" };
  const apps = o.apps ?? [
    { id: "a1", name: "web", serverId: "s1", status: "RUNNING" },
    { id: "a2", name: "worker", serverId: "s1", status: "RUNNING" },
  ];
  const dbs = o.dbs ?? [{ id: "d1", name: "main", engine: "POSTGRES", serverId: "s1", status: "RUNNING", backupDestinationId: "dest", volumes: null, pitrEnabled: false }];
  const servers: Record<string, Row> = {
    s1: { id: "s1", name: "alpha", teamId: "t1", status: "ONLINE", publicIp: "1.1.1.1" },
    s2: { id: "s2", name: "beta", teamId: o.targetTeam ?? "t1", status: "ONLINE", publicIp: "2.2.2.2" },
  };
  const move: Row | null =
    o.move === undefined ? null : o.move && { id: "pm1", teamId: "t1", projectId: "p1", sourceServerId: "s1", targetServerId: "s2", phase: "COMPLETED", plan: {}, items: [], retainDays: 7, archiveUntil: new Date(), failureReason: null, createdAt: new Date(), finishedAt: null, actorId: "u1", ...o.move };
  const dbRows: Record<string, Row> = o.dbRows ?? {};
  const prisma = {
    project: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (where.id === "p1" ? projectRow : null)) },
    environment: { findMany: jest.fn(async () => (o.envs ?? ["e1"]).map((id) => ({ id }))) },
    application: { findMany: jest.fn(async () => apps) },
    database: {
      findMany: jest.fn(async () => dbs),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => dbRows[where.id] ?? null),
    },
    appDatabaseLink: {
      findMany: jest.fn(async () => o.links ?? []),
      count: jest.fn(async ({ where }: { where: { databaseId: string } }) => o.linkCounts?.[where.databaseId] ?? 0),
    },
    backupDestination: { findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.filter((id) => (o.encryptingDestinations ?? []).includes(id)).map((id) => ({ id }))) },
    server: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => servers[where.id] ?? null) },
    appMove: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => (o.childActive ? { id: "mv-a1" } : null)) },
    projectMove: {
      findFirst: jest.fn(async (_a?: unknown) => (o.active ? { id: "other" } : null)),
      findUnique: jest.fn(async () => (move ? { ...move } : null)),
      findMany: jest.fn(async ({ where }: { where: { phase?: unknown } }) => (where.phase === "COMPLETED" ? (o.due ?? []) : move ? [{ ...move }] : [])),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row = { id: "pmNEW", createdAt: new Date(), phase: "QUEUED", archiveUntil: null, failureReason: null, finishedAt: null, ...data };
        created.push(row);
        return row;
      }),
      update: jest.fn(async ({ data }: { data: Row }) => ({ ...Object.assign(move ?? {}, data) })),
      updateMany: jest.fn(async (_a?: unknown) => ({ count: 1 })),
    },
    $queryRaw: jest.fn(async () => []),
    $transaction: undefined as unknown as jest.Mock,
  };
  prisma.$transaction = jest.fn((cb: (tx: unknown) => unknown) => cb(prisma));
  const access = {
    teamRole: jest.fn(async () => (o.role === undefined ? "OWNER" : o.role)),
    requireProjectAccess: jest.fn(async () => undefined),
  };
  const audit = { log: jest.fn(async (a: { action: string; meta?: Row }) => void audits.push(a)) };
  const agentWs = { isOnline: jest.fn((id: string) => (id === "s1" ? o.online?.s1 : o.online?.s2) !== false) };
  const appMoves = {
    preflight: jest.fn(async (_u: string, appId: string) => ({ blockers: (o.preflight?.(appId) ?? []).map((code) => ({ code, message: "" })), ...(o.appResult?.(appId) ?? {}) })),
    purgeSource: jest.fn(async () => undefined),
  };
  const databases = { remove: jest.fn(async () => undefined) };
  const runner = { run: jest.fn(async () => undefined) };
  const images = { assess: jest.fn(async () => o.assess ?? []) };
  const preflights = o.preflights && { hostFindings: o.preflights.hostFindings ?? jest.fn(async () => []), measureVolumes: o.preflights.measureVolumes ?? jest.fn(async () => null) };
  const dbPre = { check: jest.fn(async () => o.dbPre ?? { blockers: [], warnings: [] }) };
  const otherDbs = { assess: jest.fn(async (_i: unknown) => o.otherDbs ?? { blockers: [], warnings: [] }) };
  const svc = new ProjectMovesService(prisma as never, access as never, audit as never, agentWs as never, appMoves as never, databases as never, runner as never, images as never, undefined, preflights as never, o.dbPre ? (dbPre as never) : undefined, otherDbs as never);
  return { preflights, dbPre, svc, prisma, access, audit, audits, agentWs, appMoves, databases, runner, images, created, move, otherDbs };
}

const PREVIEW = { projectId: "p1", targetServerId: "s2", acknowledge: {} } as never;
const START = { ...(PREVIEW as object), repointDns: false, retainDays: 7, confirmName: "proj" } as never;

const LOCAL = "localhost/tugra-exact/database-ckx1abc:0123456789ab";
const LOCAL_SVC = "localhost/tugra-exact/service-ckx2abc:aaaaaaaaaaaa";
const localDb = { id: "d1", name: "main", engine: "POSTGRES", serverId: "s1", status: "RUNNING", backupDestinationId: "dest", volumes: null, pitrEnabled: false, image: LOCAL };

describe("ProjectMovesService.preview: MySQL / MariaDB, MongoDB and Redis / KeyDB databases (rows 14 to 26)", () => {
  it("asks the probes about the running databases of the source server, with the owner's acknowledgements, and adds what they find", async () => {
    const t = make({ otherDbs: { blockers: [{ code: "db_replica_set", ref: "main" }], warnings: [{ code: "db_extra_schemas", ref: "main" }] } });
    const p = await t.svc.preview("u1", { ...(PREVIEW as object), acknowledge: { mongoReplicaSet: true } } as never);
    expect(t.otherDbs.assess).toHaveBeenCalledWith({ databaseIds: ["d1"], serverId: "s1", online: true, acknowledge: { mongoReplicaSet: true }, targetServerId: "s2" });
    expect(p.blockers).toContainEqual({ code: "db_replica_set", ref: "main" });
    expect(p.warnings).toContainEqual({ code: "db_extra_schemas", ref: "main" });
  });

  it("start refuses a move the probes block (a replica set nobody accepted), before anything is created", async () => {
    const t = make({ otherDbs: { blockers: [{ code: "db_replica_set", ref: "main" }], warnings: [] } });
    await expect(t.svc.start("u1", START)).rejects.toBeInstanceOf(ConflictException);
    expect(t.created).toEqual([]);
  });

  it("a warning they raise travels with the move into its report", async () => {
    const t = make({ otherDbs: { blockers: [], warnings: [{ code: "db_replica_set_single_node", ref: "main" }] } });
    await t.svc.start("u1", START);
    expect((t.created[0].plan as { warnings: string[] }).warnings).toContain("db_replica_set_single_node:main");
  });

  it("an offline agent is told to the probes (they send nothing), a move to the same server is not probed at all", async () => {
    const off = make({ online: { s2: false } });
    await off.svc.preview("u1", PREVIEW);
    expect(off.otherDbs.assess).toHaveBeenCalledWith(expect.objectContaining({ online: false }));
    const same = make();
    await same.svc.preview("u1", { ...(PREVIEW as object), targetServerId: "s1" } as never);
    expect(same.otherDbs.assess).not.toHaveBeenCalled();
  });
});

describe("ProjectMovesService.preview: local images", () => {
  it("a database on a local image the target lacks is a warning with its size, and the agents were asked read-only", async () => {
    const t = make({ dbs: [localDb], assess: [{ ref: LOCAL, state: "carry", sizeBytes: 3 * 1024 ** 3 }] });
    const p = await t.svc.preview("u1", PREVIEW);
    expect(p.blockers).toEqual([]);
    expect(p.warnings).toContainEqual({ code: "image_carried", ref: "main", bytes: 3 * 1024 ** 3 });
    expect(t.images.assess).toHaveBeenCalledWith("s1", "s2", [LOCAL]);
  });

  it("a compose app's members with local tags are looked at too, an image the source cannot read blocks with image_unavailable", async () => {
    const apps = [{ id: "a1", name: "stack", serverId: "s1", status: "RUNNING", image: null, composeFile: `services:\n  x:\n    image: ${LOCAL_SVC}\n` }];
    const t = make({ apps, dbs: [], assess: [{ ref: LOCAL_SVC, state: "unavailable", sizeBytes: null, reason: "source_missing" }] });
    const p = await t.svc.preview("u1", PREVIEW);
    expect(t.images.assess).toHaveBeenCalledWith("s1", "s2", [LOCAL_SVC]);
    expect(p.blockers).toEqual([{ code: "image_unavailable", ref: "stack" }]);
  });

  it("start refuses a move whose image is unavailable, before anything is created", async () => {
    const t = make({ dbs: [localDb], assess: [{ ref: LOCAL, state: "unavailable", sizeBytes: null, reason: "source_missing" }] });
    await expect(t.svc.start("u1", START)).rejects.toBeInstanceOf(ConflictException);
    expect(t.created).toEqual([]);
    expect(t.runner.run).not.toHaveBeenCalled();
  });

  it("a registry image, a database never deployed and an offline agent never ask the agents for an image", async () => {
    const reg = make({ dbs: [{ ...localDb, image: "postgres:16" }] });
    await reg.svc.preview("u1", PREVIEW);
    expect(reg.images.assess).not.toHaveBeenCalled();
    const fresh = make({ dbs: [{ ...localDb, status: "NEW" }] });
    await fresh.svc.preview("u1", PREVIEW);
    expect(fresh.images.assess).not.toHaveBeenCalled();
    const off = make({ dbs: [localDb], online: { s2: false } });
    expect((await off.svc.preview("u1", PREVIEW)).blockers.map((b) => b.code)).toEqual(["agent_offline_target"]);
    expect(off.images.assess).not.toHaveBeenCalled();
  });

  it("the stored plan keeps the warning as a code and a name, never a ref's bytes or an id", async () => {
    const t = make({ dbs: [localDb], assess: [{ ref: LOCAL, state: "carry", sizeBytes: 5 }] });
    await t.svc.start("u1", START);
    expect((t.created[0].plan as StoredPlan).warnings).toContain("image_carried:main");
  });
});

describe("ProjectMovesService.preview", () => {
  it("only a team owner may preview: an admin, a member or a stranger is refused before anything is read", async () => {
    for (const role of ["ADMIN", "VIEWER", null]) {
      const t = make({ role });
      await expect(t.svc.preview("u1", PREVIEW)).rejects.toBeInstanceOf(ForbiddenException);
      expect(t.appMoves.preflight).not.toHaveBeenCalled();
    }
  });

  it("an unknown project is 404; a target server of another team is 404 (no oracle)", async () => {
    await expect(make().svc.preview("u1", { ...(PREVIEW as object), projectId: "nope" } as never)).rejects.toBeInstanceOf(NotFoundException);
    await expect(make({ targetTeam: "t9" }).svc.preview("u1", PREVIEW)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("a clean project previews with no blocker: databases first, each app's own preflight asked with the owner's acknowledgements and no link probe", async () => {
    const t = make();
    const p = await t.svc.preview("u1", { ...(PREVIEW as object), acknowledge: { hostMounts: true } } as never);
    expect(p.blockers).toEqual([]);
    expect(p.sourceServerId).toBe("s1");
    expect(p.items.map((i) => i.name)).toEqual(["main", "web", "worker"]);
    expect(t.appMoves.preflight).toHaveBeenCalledTimes(2);
    expect(t.appMoves.preflight).toHaveBeenCalledWith("u1", "a1", { targetServerId: "s2", acknowledge: { hostMounts: true }, probeLink: false }, { fresh: false });
  });

  it("offline agents, a database without an S3 destination and an app preflight blocker are all reported at once", async () => {
    const t = make({
      online: { s2: false },
      dbs: [{ id: "d1", name: "main", engine: "POSTGRES", serverId: "s1", status: "RUNNING", backupDestinationId: null, volumes: null, pitrEnabled: false }],
      preflight: (id) => (id === "a1" ? ["db_links_exist", "target_volume_exists"] : []),
    });
    const p = await t.svc.preview("u1", PREVIEW);
    expect(p.blockers.map((b) => b.code).sort()).toEqual(["agent_offline_target", "app_preflight_failed", "db_needs_s3_destination"]);
    expect(p.blockers.find((b) => b.code === "app_preflight_failed")).toMatchObject({ ref: "web", codes: ["target_volume_exists"] });
  });

  it("items on several servers need the source named", async () => {
    const apps = [{ id: "a1", name: "web", serverId: "s1", status: "RUNNING" }, { id: "a2", name: "worker", serverId: "s3", status: "RUNNING" }];
    expect((await make({ apps, dbs: [] }).svc.preview("u1", PREVIEW)).blockers.map((b) => b.code)).toContain("items_on_several_servers");
    const named = await make({ apps, dbs: [] }).svc.preview("u1", { ...(PREVIEW as object), sourceServerId: "s1" } as never);
    expect(named.items.map((i) => i.name)).toEqual(["web"]);
    expect(named.warnings).toContainEqual({ code: "items_left_behind" });
  });

  it("an app outside the project linked to a project database blocks it", async () => {
    const t = make({ links: [{ appId: "outside", databaseId: "d1" }] });
    expect((await t.svc.preview("u1", PREVIEW)).blockers).toEqual([{ code: "db_linked_outside", ref: "main" }]);
  });

  it("a move already running on the project is reported", async () => {
    expect((await make({ active: true }).svc.preview("u1", PREVIEW)).blockers.map((b) => b.code)).toContain("project_move_active");
  });
});

describe("ProjectMovesService.start", () => {
  it("needs the owner and the project's exact name", async () => {
    await expect(make({ role: "ADMIN" }).svc.start("u1", START)).rejects.toBeInstanceOf(ForbiddenException);
    const t = make();
    await expect(t.svc.start("u1", { ...(START as object), confirmName: "wrong" } as never)).rejects.toBeInstanceOf(BadRequestException);
    expect(t.created).toEqual([]);
    expect(t.runner.run).not.toHaveBeenCalled();
  });

  it("any blocker refuses the start with the list, and nothing is created or run", async () => {
    const t = make({ online: { s1: false } });
    await expect(t.svc.start("u1", START)).rejects.toMatchObject({ response: expect.objectContaining({ code: "preflight_failed", blockers: [expect.objectContaining({ code: "agent_offline_source" })] }) });
    expect(t.created).toEqual([]);
    expect(t.runner.run).not.toHaveBeenCalled();
  });

  it("creates the move with its items and stored stages, audits it and hands it to the runner", async () => {
    const t = make({ links: [{ appId: "a1", databaseId: "d1" }] });
    const out = await t.svc.start("u1", { ...(START as object), repointDns: true, retainDays: 14, acknowledge: { hostMounts: true } } as never);
    expect(out).toEqual({ moveId: "pmNEW", phase: "QUEUED" });
    const row = t.created[0] as { plan: StoredPlan; items: Array<{ kind: string; name: string; phase: string }>; retainDays: number; repointDns: boolean; sourceServerId: string; targetServerId: string; actorId: string };
    expect(row).toMatchObject({ sourceServerId: "s1", targetServerId: "s2", actorId: "u1", retainDays: 14, repointDns: true });
    expect(row.items.map((i) => `${i.kind}:${i.name}:${i.phase}`)).toEqual(["database:main:pending", "application:web:pending", "application:worker:pending"]);
    expect(row.plan.dbs.d1).toEqual({ stage: "pending", configOnly: false, oldName: "main" });
    expect(row.plan.apps.a1.stage).toBe("pending");
    expect(row.plan).toMatchObject({ acks: { hostMounts: true }, repointDns: true, targetIp: "2.2.2.2", frozen: [] });
    expect(row.plan.warnings).toContain("app_redeploy_after_relink:web");
    expect(t.audits.find((a) => a.action === "project.move.start")?.meta).toMatchObject({ moveId: "pmNEW", from: "s1", to: "s2", applications: 2, databases: 1, retainDays: 14 });
    expect(t.runner.run).toHaveBeenCalledWith("pmNEW");
    expect(t.prisma.$queryRaw).toHaveBeenCalled(); // the project row is locked for the check-and-insert
  });

  it("two starts at once: the one that finds a live move gets 409 project_move_active", async () => {
    const t = make();
    t.prisma.projectMove.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "racing" });
    await expect(t.svc.start("u1", START)).rejects.toMatchObject({ response: expect.objectContaining({ code: "project_move_active" }) });
    expect(t.created).toEqual([]);
    expect(t.runner.run).not.toHaveBeenCalled();
  });
});

describe("ProjectMovesService.cancel", () => {
  it("owner only, and only while nothing has been cut over", async () => {
    await expect(make({ role: "ADMIN", move: { phase: "MOVING" } }).svc.cancel("u1", "pm1")).rejects.toBeInstanceOf(ForbiddenException);
    const t = make({ move: { phase: "MOVING" } });
    await t.svc.cancel("u1", "pm1");
    expect(t.prisma.projectMove.updateMany).toHaveBeenCalledWith({ where: { id: "pm1", phase: { in: ["QUEUED", "PRECHECK", "MOVING"] } }, data: { cancelRequested: true } });
    expect(t.audits.map((a) => a.action)).toContain("project.move.cancel");
    for (const phase of ["VERIFYING", "CUTOVER", "COMPLETED", "FAILED", "ROLLING_BACK"]) {
      await expect(make({ move: { phase } }).svc.cancel("u1", "pm1")).rejects.toMatchObject({ response: expect.objectContaining({ code: "move_not_cancellable" }) });
    }
  });

  it("losing the race with the phase change is a 409", async () => {
    const t = make({ move: { phase: "MOVING" } });
    t.prisma.projectMove.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(t.svc.cancel("u1", "pm1")).rejects.toBeInstanceOf(ConflictException);
  });
});

describe("ProjectMovesService.annotate (the owner's note and 'dealt with' mark in the move history)", () => {
  it("owner only; a note may be written on any move, the mark only on a finished one", async () => {
    await expect(make({ role: "ADMIN", move: { phase: "COMPLETED" } }).svc.annotate("u1", "pm1", { note: "x" })).rejects.toBeInstanceOf(ForbiddenException);
    const moving = make({ move: { phase: "MOVING" } });
    expect((await moving.svc.annotate("u1", "pm1", { note: "  waiting for DNS  " })).note).toBe("waiting for DNS");
    for (const phase of ["QUEUED", "MOVING", "CUTOVER", "ROLLING_BACK"]) {
      const t = make({ move: { phase } });
      await expect(t.svc.annotate("u1", "pm1", { complete: true })).rejects.toMatchObject({ response: expect.objectContaining({ code: "move_not_finished" }) });
      expect(t.prisma.projectMove.update).not.toHaveBeenCalled();
    }
  });

  it("marks a finished move once (the first mark's time is kept), clears the mark and the note, and says so in the audit", async () => {
    for (const phase of ["COMPLETED", "ROLLED_BACK", "FAILED"]) {
      const t = make({ move: { phase } });
      const v = await t.svc.annotate("u1", "pm1", { complete: true, note: "checked the shop" });
      expect(v).toMatchObject({ note: "checked the shop", completedAt: expect.any(String) });
      const first = v.completedAt;
      expect((await t.svc.annotate("u1", "pm1", { complete: true })).completedAt).toBe(first);
      const cleared = await t.svc.annotate("u1", "pm1", { complete: false, note: "" });
      expect(cleared).toMatchObject({ note: null, completedAt: null });
      expect(t.audits.filter((a) => a.action === "project.move.annotate").map((a) => a.meta)).toEqual([
        { moveId: "pm1", note: "set", complete: true },
        { moveId: "pm1", complete: true },
        { moveId: "pm1", note: "cleared", complete: false },
      ]);
    }
  });
});

describe("ProjectMovesService.purgeSafetyCopy", () => {
  const plan = (over: Partial<StoredPlan> = {}): StoredPlan => ({
    v: 1, acks: {} as never, repointDns: false, confirmName: "proj", frozen: [], targetIp: null, warnings: [],
    dbs: { d1: { stage: "source_stopped", configOnly: false, oldName: "main", targetDbId: "d1copy", setAside: true }, d2: { stage: "source_stopped", configOnly: false, oldName: "cache", targetDbId: "d2copy", setAside: true } },
    apps: { a1: { stage: "redeployed", moveId: "mv1", links: [], hadDbNetwork: false, wasRunning: true } },
    ...over,
  });

  it("owner only, and only a completed move", async () => {
    await expect(make({ role: "ADMIN", move: { plan: plan() } }).svc.purgeSafetyCopy("u1", "pm1")).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make({ move: { phase: "MOVING", plan: plan() } }).svc.purgeSafetyCopy("u1", "pm1")).rejects.toMatchObject({ response: expect.objectContaining({ code: "move_not_completed" }) });
    await expect(make({ move: { plan: plan({ safetyPurged: true }) } }).svc.purgeSafetyCopy("u1", "pm1")).rejects.toMatchObject({ response: expect.objectContaining({ code: "nothing_to_purge" }) });
  });

  it("removes a stopped, unused old database; keeps one that is running or still linked; asks the app move to drop its archive", async () => {
    const t = make({ move: { plan: plan() }, dbRows: { d1: { id: "d1", status: "STOPPED" }, d2: { id: "d2", status: "STOPPED" } }, linkCounts: { d2: 1 } });
    expect(await t.svc.purgeSafetyCopy("u1", "pm1")).toEqual({ removed: 1, kept: 1 });
    expect(t.databases.remove).toHaveBeenCalledTimes(1);
    expect(t.databases.remove).toHaveBeenCalledWith("u1", "d1", { keepVolume: false });
    expect(t.appMoves.purgeSource).toHaveBeenCalledWith("u1", "a1", "mv1", { automatic: false }); // the owner's own request
    expect(t.audits.find((a) => a.action === "project.move.purge")?.meta).toMatchObject({ removed: 1, kept: 1 });
    const stored = t.prisma.projectMove.update.mock.calls[0][0].data.plan as StoredPlan;
    expect(stored.safetyPurged).toBe(true);
  });

  it("never removes a database that is not stopped, whatever the plan says", async () => {
    const t = make({ move: { plan: plan() }, dbRows: { d1: { id: "d1", status: "RUNNING" }, d2: { id: "d2", status: "FAILED" } } });
    expect(await t.svc.purgeSafetyCopy("u1", "pm1")).toEqual({ removed: 0, kept: 2 });
    expect(t.databases.remove).not.toHaveBeenCalled();
  });

  it("a database that was not set aside (a config-only one) is never touched", async () => {
    const t = make({ move: { plan: plan({ dbs: { d1: { stage: "source_stopped", configOnly: true, oldName: "main", targetDbId: "d1" } } }) }, dbRows: { d1: { id: "d1", status: "STOPPED" } } });
    expect(await t.svc.purgeSafetyCopy("u1", "pm1")).toEqual({ removed: 0, kept: 0 });
    expect(t.databases.remove).not.toHaveBeenCalled();
  });
});

describe("ProjectMovesService.purgeDue", () => {
  it("the timer's purge is AUTOMATIC: it asks the app moves to drop their archives without disposing of an older generation before its own deadline", async () => {
    const due = [{ id: "pm1", teamId: "t1", actorId: "u1", projectId: "p1", plan: { v: 1, dbs: {}, apps: { a1: { stage: "redeployed", moveId: "mv1", links: [], hadDbNetwork: false, wasRunning: true } } } }];
    const t = make({ due, move: { plan: {} } });
    expect(await t.svc.purgeDue()).toEqual(["pm1"]);
    expect(t.appMoves.purgeSource).toHaveBeenCalledWith("u1", "a1", "mv1", { automatic: true });
  });

  it("removes the safety copy of moves past their retention, once, and only when the actor is still an owner", async () => {
    const due = [
      { id: "pm1", teamId: "t1", actorId: "u1", projectId: "p1", plan: { v: 1, dbs: { d1: { stage: "source_stopped", configOnly: false, oldName: "main", targetDbId: "c", setAside: true } }, apps: {} } },
      { id: "pm2", teamId: "t1", actorId: "u1", projectId: "p1", plan: { v: 1, safetyPurged: true, dbs: {}, apps: {} } },
    ];
    const t = make({ due, move: { plan: {} }, dbRows: { d1: { id: "d1", status: "STOPPED" } } });
    expect(await t.svc.purgeDue()).toEqual(["pm1"]);
    expect(t.databases.remove).toHaveBeenCalledWith("u1", "d1", { keepVolume: false });

    const gone = make({ due, role: "ADMIN", dbRows: { d1: { id: "d1", status: "STOPPED" } } });
    expect(await gone.svc.purgeDue()).toEqual([]);
    expect(gone.databases.remove).not.toHaveBeenCalled();
  });
});

describe("reads", () => {
  it("a member with access to the project sees the move; a stranger does not; the view carries the report and a fixed failure code, nothing else", async () => {
    const t = make({ role: "VIEWER", move: { phase: "FAILED", failureReason: "app_move_failed", plan: { report: { checks: [], dns: [], warnings: [] }, secretish: "x" } } });
    const v = await t.svc.get("u1", "pm1");
    expect(v).toMatchObject({ phase: "FAILED", failureCode: "app_move_failed", report: { checks: [], dns: [], warnings: [] } });
    expect(JSON.stringify(v)).not.toContain("secretish");
    await expect(make({ role: null, move: {} }).svc.get("u1", "pm1")).rejects.toBeInstanceOf(ForbiddenException);
    expect((await t.svc.list("u1", "p1")).length).toBe(1);
  });
  it("the view takes the certificate state fresh from the app moves, and a rolled-back move names the names still pointing at the new server", async () => {
    const T = "2026-12-12T10:00:00.000Z";
    const plan = { v: 1, targetIp: "5.6.7.8", apps: { a1: { stage: "redeployed", moveId: "mv-a1", links: [], hadDbNetwork: false, wasRunning: true } }, dbs: {}, frozen: [], warnings: [], report: { checks: [], dns: [{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: true, cert: { state: "pending", attempts: 1, attemptTimes: [T], nextAttemptAt: T, lastCheckedAt: T } }], warnings: [] } };
    const live = { v: 1, updatedAt: T, domains: [{ hostname: "web.example.com", cert: { state: "issued", attempts: 2, attemptTimes: [T], nextAttemptAt: null, lastCheckedAt: T } }] };
    const t = make({ role: "VIEWER", move: { phase: "COMPLETED", plan } });
    t.prisma.appMove.findMany.mockResolvedValue([{ id: "mv-a1", domainsReport: live }] as never);
    expect((await t.svc.get("u1", "pm1")).report!.dns[0].cert!.state).toBe("issued");
    expect((await t.svc.list("u1", "p1"))[0].report!.dns[0].cert!.state).toBe("issued");

    const rolled = make({ role: "VIEWER", move: { phase: "ROLLED_BACK", plan: { ...plan, report: undefined } } });
    const rec = { type: "A", name: "web.example.com", oldValue: "5.6.7.8", newValue: "1.2.3.4", proxied: false, ttl: 300 };
    rolled.prisma.appMove.findMany.mockResolvedValue([{ id: "mv-a1", domainsReport: { v: 1, updatedAt: T, domains: [{ hostname: "web.example.com", early: true, dns: { outcome: "points_at_target", records: [rec], proxied: false } }] } }] as never);
    expect((await rolled.svc.get("u1", "pm1")).report!.dns).toEqual([expect.objectContaining({ hostname: "web.example.com", outcome: "points_at_target", records: [rec], repointed: false })]);

    // item 8: after the owner's undo the instructions come from the reverse moves and say which way they point
    const T2 = "2026-12-12T11:00:00.000Z";
    const forwardRec = { type: "A", name: "web.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: null, ttl: null };
    const reverseRec = { type: "A", name: "web.example.com", oldValue: "5.6.7.8", newValue: "1.2.3.4", proxied: null, ttl: null };
    const undone = make({ role: "VIEWER", move: { phase: "ROLLED_BACK", plan: { ...plan, undo: { apps: { a1: { stage: "done", moveId: "mv-undo-a1" } }, dbs: {} }, report: { ...plan.report, dns: [{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: false, outcome: "manual", records: [forwardRec] }] } } } });
    undone.prisma.appMove.findMany.mockResolvedValue([
      { id: "mv-a1", domainsReport: { v: 1, updatedAt: T2, domains: [{ hostname: "web.example.com", dns: { outcome: "manual", records: [forwardRec], proxied: null } }] } },
      { id: "mv-undo-a1", domainsReport: { v: 1, updatedAt: T2, domains: [{ hostname: "web.example.com", dns: { outcome: "manual", reason: "no_provider", records: [reverseRec], proxied: null } }] } },
    ] as never);
    const u = (await undone.svc.get("u1", "pm1")).report!;
    expect(u.dns).toEqual([expect.objectContaining({ hostname: "web.example.com", direction: "reverse", records: [reverseRec] })]);

    // a move that cannot be read leaves the stored report as it is
    const broken = make({ role: "VIEWER", move: { phase: "COMPLETED", plan } });
    broken.prisma.appMove.findMany.mockRejectedValue(new Error("db down") as never);
    expect((await broken.svc.get("u1", "pm1")).report!.dns[0].cert!.state).toBe("pending");
  });
  it("an unknown move is 404", async () => {
    await expect(make({ move: null }).svc.get("u1", "nope")).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("ProjectMovesService.rollback (the owner's undo of a failed move)", () => {
  const moved = { a1: { stage: "redeployed", moveId: "mv-a1", links: [], hadDbNetwork: false, wasRunning: true } };
  const failed = (over: Row = {}) => ({ phase: "FAILED", failureReason: "partial_move", plan: { v: 1, apps: moved, dbs: {}, frozen: [], warnings: [] }, ...over });
  const NAME = { confirmName: "proj" };

  it("owner only: an admin, a member or a stranger is refused before anything is read or changed", async () => {
    for (const role of ["ADMIN", "VIEWER", null]) {
      const t = make({ role, move: failed() });
      await expect(t.svc.rollback("u1", "pm1", NAME)).rejects.toBeInstanceOf(ForbiddenException);
      expect(t.prisma.projectMove.updateMany).not.toHaveBeenCalled();
      expect(t.runner.run).not.toHaveBeenCalled();
    }
  });
  it("needs the project's exact name", async () => {
    const t = make({ move: failed() });
    await expect(t.svc.rollback("u1", "pm1", { confirmName: "PROJ" })).rejects.toBeInstanceOf(BadRequestException);
    expect(t.runner.run).not.toHaveBeenCalled();
  });
  it("only a FAILED move can be undone: a running, completed or already rolled back one is a 409", async () => {
    for (const phase of ["MOVING", "COMPLETED", "ROLLED_BACK", "ROLLING_BACK", "CUTOVER"]) {
      const t = make({ move: failed({ phase }) });
      await expect(t.svc.rollback("u1", "pm1", NAME)).rejects.toMatchObject({ response: { code: "move_not_rollbackable" } });
      expect(t.prisma.projectMove.updateMany).not.toHaveBeenCalled();
    }
  });
  it("a move that changed nothing has nothing to undo, and a move whose safety copy was removed cannot be undone", async () => {
    const none = make({ move: failed({ plan: { v: 1, apps: { a1: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false } }, dbs: {}, frozen: [], warnings: [] } }) });
    await expect(none.svc.rollback("u1", "pm1", NAME)).rejects.toMatchObject({ response: { code: "nothing_to_roll_back" } });
    const purged = make({ move: failed({ plan: { v: 1, apps: moved, dbs: {}, frozen: [], warnings: [], safetyPurged: true } }) });
    await expect(purged.svc.rollback("u1", "pm1", NAME)).rejects.toMatchObject({ response: { code: "move_not_rollbackable" } });
  });
  it("is refused while another move of the project runs or one of the project move's app moves is still running", async () => {
    const busy = make({ move: failed(), active: true });
    await expect(busy.svc.rollback("u1", "pm1", NAME)).rejects.toMatchObject({ response: { code: "project_move_active" } });
    const child = make({ move: failed(), childActive: true });
    await expect(child.svc.rollback("u1", "pm1", NAME)).rejects.toMatchObject({ response: { code: "child_move_active" } });
    expect(child.runner.run).not.toHaveBeenCalled();
  });
  it("every press of Undo starts with a FRESH deadline: the one a former undo set is cleared (the stages already done are kept)", async () => {
    const t = make({ move: failed({ plan: { v: 1, apps: moved, dbs: {}, frozen: [], warnings: [], undoUntil: "2026-01-01T00:00:00.000Z", undo: { apps: { a1: { stage: "stopped" } }, dbs: {} } } }) });
    await t.svc.rollback("u1", "pm1", NAME);
    const plan = (t.prisma.projectMove.updateMany.mock.calls[0][0] as { data: { plan: Row } }).data.plan;
    expect(plan.undoUntil).toBeUndefined();
    expect(plan.undo).toEqual({ apps: { a1: { stage: "stopped" } }, dbs: {} });
  });
  it("hands the undo to the runner: FAILED becomes ROLLING_BACK only from FAILED, the plan carries the owner's request, and it is audited", async () => {
    const t = make({ move: failed() });
    expect(await t.svc.rollback("u1", "pm1", NAME)).toEqual({ moveId: "pm1", phase: "ROLLING_BACK" });
    const call = t.prisma.projectMove.updateMany.mock.calls[0][0] as { where: Row; data: { phase: string; plan: { ownerRollback: boolean }; ownerId: null } };
    expect(call.where).toEqual({ id: "pm1", phase: "FAILED" });
    expect(call.data).toMatchObject({ phase: "ROLLING_BACK", ownerId: null });
    // an undo is a new outcome: the owner's earlier "dealt with" mark no longer stands (the note is left as written)
    expect(call.data).toMatchObject({ completedAt: null, completedBy: null });
    expect(call.data).not.toHaveProperty("note");
    expect(call.data.plan.ownerRollback).toBe(true);
    expect(t.runner.run).toHaveBeenCalledWith("pm1");
    expect(t.audits.find((a) => a.action === "project.move.owner-rollback")).toMatchObject({ meta: { moveId: "pm1", failure: "partial_move" } });
  });
  it("losing the race with another change of phase is a 409 and the runner is not started", async () => {
    const t = make({ move: failed() });
    t.prisma.projectMove.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(t.svc.rollback("u1", "pm1", NAME)).rejects.toBeInstanceOf(ConflictException);
    expect(t.runner.run).not.toHaveBeenCalled();
  });
  it("the view says the undo is available only for a FAILED move that changed something", async () => {
    expect((await make({ move: failed() }).svc.get("u1", "pm1")).rollbackAvailable).toBe(true);
    expect((await make({ move: failed({ phase: "COMPLETED" }) }).svc.get("u1", "pm1")).rollbackAvailable).toBe(false);
    expect((await make({ move: failed({ plan: { v: 1, apps: {}, dbs: {}, frozen: [], warnings: [] } }) }).svc.get("u1", "pm1")).rollbackAvailable).toBe(false);
  });
});


describe("ProjectMovesService.preview: the fit checks of the project", () => {
  const GiB = 1024 ** 3;
  const ok = (sizes: Record<string, number | null>, dockerFree = 1000 * GiB) => jest.fn(async () => ({ sizes, targetDockerFreeBytes: dockerFree, targetStagingFreeBytes: dockerFree, sameDevice: false }));

  it("an app's blockers reach the plan with their details (a preview deployment is listed with its pull requests)", async () => {
    const t = make({
      dbs: [],
      preflight: (id) => (id === "a1" ? ["previews_exist"] : []),
      appResult: (id) => (id === "a1" ? { blockers: [{ code: "previews_exist", message: "", details: { prs: [4, 9], count: 2 } }] } : {}),
    });
    const p = await t.svc.preview("u1", PREVIEW);
    expect(p.blockers).toEqual([{ code: "app_preflight_failed", ref: "web", codes: ["previews_exist"], items: [{ code: "previews_exist", details: { prs: [4, 9], count: 2 } }] }]);
  });

  it("row 54: a swarm service of the project is not moved, gets no move preflight and is named in the warnings", async () => {
    const apps = [
      { id: "a1", name: "web", serverId: "s1", status: "RUNNING", clusterId: null },
      { id: "a2", name: "svc", serverId: "s1", status: "RUNNING", clusterId: "cl1" },
    ];
    const t = make({ apps, dbs: [] });
    const p = await t.svc.preview("u1", PREVIEW);
    expect(p.items.map((i) => i.name)).toEqual(["web"]);
    expect(p.warnings).toContainEqual({ code: "swarm_service_not_moved", ref: "svc" });
    expect(t.appMoves.preflight).toHaveBeenCalledTimes(1);
  });

  it("what an app's preflight notes (an image built again) is passed on; other warnings stay with the app", async () => {
    const t = make({ dbs: [], appResult: (id) => (id === "a1" ? { warnings: [{ code: "image_will_be_built", details: { reason: "not_running" } }, { code: "history_splits" }] } : {}) });
    const p = await t.svc.preview("u1", PREVIEW);
    expect(p.warnings).toContainEqual({ code: "app_notice", ref: "web", items: [{ code: "image_will_be_built", details: { reason: "not_running" } }] });
  });

  it("row 30: the databases' data and the apps' volumes and images are added up against the target's free disk", async () => {
    const measureVolumes = ok({ tugra_dbv_d1: 40 * GiB }, 60 * GiB);
    const t = make({
      preflights: { measureVolumes },
      appResult: () => ({ plan: { totalBytes: 5 * GiB, image: { mode: "carry", sizeBytes: 5 * GiB } } }),
    });
    const p = await t.svc.preview("u1", PREVIEW);
    expect(measureVolumes).toHaveBeenCalledWith(expect.objectContaining({ id: "s1" }), expect.objectContaining({ id: "s2" }), ["tugra_dbv_d1"], { fresh: false });
    // 40 (db) + 2 x 10 (two apps: volumes + image) = 60 GiB on a 60 GiB disk: short by the margin
    expect(p.blockers).toEqual([expect.objectContaining({ code: "target_disk_insufficient", ref: "beta", details: expect.objectContaining({ area: "docker", freeBytes: 60 * GiB }) })]);
    const roomy = make({ preflights: { measureVolumes: ok({ tugra_dbv_d1: 40 * GiB }) }, appResult: () => ({ plan: { totalBytes: 5 * GiB, image: { mode: "carry", sizeBytes: 5 * GiB } } }) });
    expect((await roomy.svc.preview("u1", PREVIEW)).blockers).toEqual([]);
  });

  it("a database volume whose size could not be read, or servers that could not be probed, are target_disk_unknown", async () => {
    const unread = make({ preflights: { measureVolumes: ok({ tugra_dbv_d1: null }) } });
    expect((await unread.svc.preview("u1", PREVIEW)).blockers).toEqual([{ code: "target_disk_unknown", ref: "beta", details: { items: ["main"] } }]);
    const failed = make({ preflights: { measureVolumes: jest.fn(async () => null) } });
    expect((await failed.svc.preview("u1", PREVIEW)).blockers).toEqual([{ code: "target_disk_unknown", ref: "beta", details: { items: ["servers"] } }]);
  });

  it("the extra volumes of a database and the local images that travel count too", async () => {
    const db = { id: "d1", name: "main", engine: "POSTGRES", serverId: "s1", status: "RUNNING", backupDestinationId: "dest", volumes: [{ name: "wal", path: "/w" }], pitrEnabled: false, image: LOCAL };
    const measureVolumes = ok({ tugra_dbv_d1: GiB, tugra_dbv_d1_wal: GiB });
    const t = make({ dbs: [db], apps: [], preflights: { measureVolumes }, assess: [{ ref: LOCAL, state: "carry", sizeBytes: 3 * GiB }] });
    await t.svc.preview("u1", PREVIEW);
    expect(measureVolumes).toHaveBeenCalledWith(expect.anything(), expect.anything(), ["tugra_dbv_d1", "tugra_dbv_d1_wal"], { fresh: false });
  });

  it("databases need the servers checked once, with gpg only when a backup destination encrypts; the findings block per server name", async () => {
    const hostFindings = jest.fn(async () => [{ server: "beta", findings: [{ code: "no_tool", details: { server: "beta", side: "target", tools: ["gpg"] } }] }]);
    const t = make({ preflights: { hostFindings, measureVolumes: ok({ tugra_dbv_d1: 0 }) }, encryptingDestinations: ["dest"] });
    const p = await t.svc.preview("u1", PREVIEW);
    expect(hostFindings).toHaveBeenCalledWith(expect.objectContaining({ id: "s1" }), expect.objectContaining({ id: "s2" }), ["gpg"], { fresh: false });
    expect(p.blockers).toEqual([{ code: "host_check_failed", ref: "beta", items: [{ code: "no_tool", details: { server: "beta", side: "target", tools: ["gpg"] } }] }]);
  });

  it("a plain (unencrypted) backup never runs gpg: it is not asked for", async () => {
    const hostFindings = jest.fn(async () => []);
    await make({ preflights: { hostFindings, measureVolumes: ok({ tugra_dbv_d1: 0 }) } }).svc.preview("u1", PREVIEW);
    expect(hostFindings).toHaveBeenCalledWith(expect.anything(), expect.anything(), [], { fresh: false });
  });

  it("the start reads every host anew (fresh), a preview may reuse what was just read", async () => {
    const hostFindings = jest.fn(async () => []);
    const measureVolumes = ok({ tugra_dbv_d1: 0 });
    const t = make({ preflights: { hostFindings, measureVolumes } });
    await t.svc.preview("u1", PREVIEW);
    expect(t.appMoves.preflight).toHaveBeenLastCalledWith("u1", expect.any(String), expect.anything(), { fresh: false });
    expect(measureVolumes).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.anything(), { fresh: false });
    await t.svc.start("u1", START);
    expect(t.appMoves.preflight).toHaveBeenLastCalledWith("u1", expect.any(String), expect.anything(), { fresh: true });
    expect(measureVolumes).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.anything(), { fresh: true });
    expect(hostFindings).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.anything(), { fresh: true });
  });

  it("a swarm service's local image is not assessed: it is not moved, so it cannot block the project", async () => {
    const apps = [
      { id: "a1", name: "web", serverId: "s1", status: "RUNNING", clusterId: null, image: null, composeFile: null },
      { id: "a2", name: "svc", serverId: "s1", status: "RUNNING", clusterId: "cl1", image: LOCAL_SVC, composeFile: null },
    ];
    const t = make({ apps, dbs: [], assess: [] });
    await t.svc.preview("u1", PREVIEW);
    expect(t.images.assess).not.toHaveBeenCalled();
  });

  it("a project with apps only leaves the host checks to the apps' own preflights", async () => {
    const hostFindings = jest.fn(async () => []);
    await make({ dbs: [], preflights: { hostFindings, measureVolumes: ok({}) } }).svc.preview("u1", PREVIEW);
    expect(hostFindings).not.toHaveBeenCalled();
  });

  it("an offline agent is left to its own blocker: no server or disk read is made", async () => {
    const hostFindings = jest.fn(async () => []);
    const measureVolumes = ok({});
    const p = await make({ online: { s2: false }, preflights: { hostFindings, measureVolumes } }).svc.preview("u1", PREVIEW);
    expect(hostFindings).not.toHaveBeenCalled();
    expect(measureVolumes).not.toHaveBeenCalled();
    expect(p.blockers.map((b) => b.code)).toContain("agent_offline_target");
  });
});

describe("ProjectMovesService.preview: the databases' own preflight", () => {
  it("an extension the target's image lacks blocks the preview and the start, naming the database and the extension", async () => {
    const t = make({ dbPre: { blockers: [{ code: "db_extension_unavailable", ref: "main", codes: ["vector"] }], warnings: [] } });
    const p = await t.svc.preview("u1", { projectId: "p1", targetServerId: "s2", acknowledge: {} } as never);
    expect(p.blockers).toContainEqual({ code: "db_extension_unavailable", ref: "main", codes: ["vector"] });
    expect(t.dbPre.check).toHaveBeenCalledWith(expect.objectContaining({ sourceServerId: "s1", targetServerId: "s2", dbs: [expect.objectContaining({ id: "d1", name: "main", engine: "POSTGRES" })] }));
    await expect(t.svc.start("u1", { projectId: "p1", targetServerId: "s2", acknowledge: {}, repointDns: false, retainDays: 7, confirmName: "proj" } as never)).rejects.toBeInstanceOf(ConflictException);
    expect(t.created).toEqual([]);
  });

  it("a warning from it reaches the preview and the stored plan; with an agent offline the databases are not asked", async () => {
    const t = make({ dbPre: { blockers: [], warnings: [{ code: "db_extensions_unverified", ref: "main" }] } });
    expect((await t.svc.preview("u1", { projectId: "p1", targetServerId: "s2", acknowledge: {} } as never)).warnings).toContainEqual({ code: "db_extensions_unverified", ref: "main" });
    const off = make({ online: { s2: false }, dbPre: { blockers: [], warnings: [] } });
    await off.svc.preview("u1", { projectId: "p1", targetServerId: "s2", acknowledge: {} } as never);
    expect(off.dbPre.check).not.toHaveBeenCalled();
  });
});

describe("ProjectMovesService: what a project move takes along (environments, previews, replicas)", () => {
  it("every environment of the project moves together: apps and databases are read across all of them, never one environment only", async () => {
    const t = make({ envs: ["e-prod", "e-staging", "e-dev"] });
    await t.svc.preview("u1", PREVIEW);
    const appWhere = (t.prisma.application.findMany as jest.Mock).mock.calls[0][0].where;
    expect(appWhere.environmentId).toEqual({ in: ["e-prod", "e-staging", "e-dev"] });
    expect(appWhere.teamId).toBe("t1");
    expect((t.prisma.database.findMany as jest.Mock).mock.calls[0][0].where.environmentId).toEqual({ in: ["e-prod", "e-staging", "e-dev"] });
    expect((t.prisma.environment.findMany as jest.Mock).mock.calls[0][0].where).toEqual({ projectId: "p1" });
  });

  it("the plan lists the apps and databases of every environment as items, in one move", async () => {
    const apps = [
      { id: "a-prod", name: "web-prod", serverId: "s1", status: "RUNNING" },
      { id: "a-stg", name: "web-staging", serverId: "s1", status: "RUNNING" },
    ];
    const t = make({ envs: ["e-prod", "e-staging"], apps });
    const p = await t.svc.preview("u1", PREVIEW);
    expect(p.items.filter((i) => i.kind === "application").map((i) => i.name)).toEqual(["web-prod", "web-staging"]);
  });

  it("a preview deployment is never an item of its own (it follows its parent): the query excludes them, and a parent that still has previews is refused with a named blocker", async () => {
    const t = make({ preflight: (id) => (id === "a1" ? ["previews_exist"] : []) });
    const p = await t.svc.preview("u1", PREVIEW);
    expect((t.prisma.application.findMany as jest.Mock).mock.calls[0][0].where.isPreview).toBe(false);
    expect(p.blockers).toContainEqual({ code: "app_preflight_failed", ref: "web", codes: ["previews_exist"], items: [{ code: "previews_exist" }] });
    await expect(t.svc.start("u1", START)).rejects.toBeInstanceOf(ConflictException);
    expect(t.created).toEqual([]);
  });

  it("an app scaled over a swarm cluster (several replicas) is refused by name, never moved as one replica", async () => {
    const t = make({ preflight: (id) => (id === "a2" ? ["cluster_app"] : []) });
    const p = await t.svc.preview("u1", PREVIEW);
    expect(p.blockers).toContainEqual({ code: "app_preflight_failed", ref: "worker", codes: ["cluster_app"], items: [{ code: "cluster_app" }] });
    await expect(t.svc.start("u1", START)).rejects.toBeInstanceOf(ConflictException);
    expect(t.runner.run).not.toHaveBeenCalled();
  });
});
