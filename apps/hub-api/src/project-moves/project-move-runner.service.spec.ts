import { ProjectMoveRunnerService, StepError } from "./project-move-runner.service";
import { VolumeCarryError } from "./project-move-volume-carry.service";
import { ImageCarryError } from "../image-carry/image-carry.service";
import { MoveAbort } from "../app-moves/app-move-runner.service";
import { parsePlan, type StoredPlan } from "./project-move-state";

const CANARY = "pw-canary-7c1e";
type Row = Record<string, unknown>;

interface World {
  move: Row;
  apps: Map<string, Row>;
  dbs: Map<string, Row>;
  links: Array<{ id: string; appId: string; databaseId: string; envVar: string }>;
  appMoves: Map<string, Row>;
  restores: Array<{ databaseId: string; status: string }>;
  calls: string[];
  audits: Array<{ action: string; meta?: Record<string, unknown> }>;
}

interface Opts {
  online?: boolean;
  storageUnreachable?: boolean;
  noStorage?: boolean;
  failProvision?: boolean;
  failBackup?: boolean;
  failRestore?: boolean;
  failCarry?: boolean;
  /** Extra volumes of the source database d1 (name and path). */
  extraVolumes?: Array<{ name: string; path: string }>;
  /** App id -> the phase the app move ends in (default COMPLETED). */
  appMovePhase?: Record<string, string>;
  /** Make the target app not run after the move, so the verification fails. */
  appStaysStopped?: boolean;
  items?: "linked" | "plain" | "config-only";
  cancel?: boolean;
  plan?: Partial<StoredPlan>;
  ownerId?: string | null;
  moveRow?: Row;
  /** The (local) image of the source database d1, of app a1, and of a compose member of app a2. */
  dbImage?: string;
  appImage?: string;
  a2Compose?: string;
  /** What the image carry does: ok (default), or a failure with this reason. */
  imageFail?: "id_mismatch" | "source_missing" | "agent_offline";
  /** Give the runner the app-move runner's pre-build step; this app id's build fails (out of memory). */
  prebuild?: { failApp?: string };
  /** The source database's backup settings. */
  dbBackups?: Row;
}

function make(o: Opts = {}) {
  const w: World = { move: {}, apps: new Map(), dbs: new Map(), links: [], appMoves: new Map(), restores: [], calls: [], audits: [] };
  const kind = o.items ?? "linked";
  w.apps.set("a1", { id: "a1", name: "web", status: "RUNNING", serverId: "s1", dbNetwork: kind === "linked", domain: "web.example.com", extraDomains: [], domains: [], image: o.appImage });
  w.apps.set("a2", { id: "a2", name: "worker", status: "RUNNING", serverId: "s1", dbNetwork: false, domain: null, extraDomains: [], domains: [], composeFile: o.a2Compose });
  w.dbs.set("d1", { id: "d1", name: "main", status: kind === "config-only" ? "NEW" : "RUNNING", serverId: "s1", volumes: o.extraVolumes ?? [], image: o.dbImage, ...(o.dbBackups ?? {}) });
  if (kind === "linked") w.links.push({ id: "l1", appId: "a1", databaseId: "d1", envVar: "DATABASE_URL" });

  const items = [
    { kind: "database", refId: "d1", name: "main", childId: null, phase: "pending", tempAddress: null },
    { kind: "application", refId: "a1", name: "web", childId: null, phase: "pending", tempAddress: null },
    { kind: "application", refId: "a2", name: "worker", childId: null, phase: "pending", tempAddress: null },
  ];
  const plan: StoredPlan = {
    v: 1,
    acks: {} as never,
    repointDns: false,
    confirmName: "proj",
    dbs: { d1: { stage: "pending", configOnly: kind === "config-only", oldName: "main" } },
    apps: { a1: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false }, a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false } },
    frozen: [],
    targetIp: "5.6.7.8",
    warnings: [],
    ...o.plan,
  };
  w.move = { id: "pm1", teamId: "t1", actorId: "u1", projectId: "p1", sourceServerId: "s1", targetServerId: "s2", phase: "QUEUED", plan, items, retainDays: 7, repointDns: false, archiveUntil: null, failureReason: null, cancelRequested: o.cancel === true, ownerId: o.ownerId ?? null, heartbeatAt: null, startedAt: null, finishedAt: null, createdAt: new Date(), ...o.moveRow };

  let seq = 0;
  const prisma = {
    projectMove: {
      findUnique: jest.fn(async () => ({ ...w.move })),
      update: jest.fn(async ({ data }: { data: Row }) => void Object.assign(w.move, data)),
      updateMany: jest.fn(async ({ where, data }: { where: { OR?: Array<{ ownerId: unknown }> }; data: Row }) => {
        const owner = w.move.ownerId;
        const ok = !where.OR || where.OR.some((c) => c.ownerId === owner);
        if (ok) Object.assign(w.move, data);
        return { count: ok ? 1 : 0 };
      }),
    },
    application: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (w.apps.get(where.id) ? { ...w.apps.get(where.id) } : null)),
      findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => w.apps.get(id)).filter(Boolean).map((r) => ({ ...r }))),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Row }) => void Object.assign(w.apps.get(where.id)!, data)),
    },
    appDatabaseLink: {
      findMany: jest.fn(async ({ where }: { where: { appId?: unknown; databaseId?: { in: string[] } } }) => {
        const appIds = where.appId && typeof where.appId === "object" ? (where.appId as { in: string[] }).in : where.appId ? [where.appId as string] : null;
        return w.links.filter((l) => (!appIds || appIds.includes(l.appId)) && (!where.databaseId || where.databaseId.in.includes(l.databaseId))).map((l) => ({ ...l }));
      }),
      count: jest.fn(async ({ where }: { where: { appId?: string; databaseId?: string } }) => w.links.filter((l) => (!where.appId || l.appId === where.appId) && (!where.databaseId || l.databaseId === where.databaseId)).length),
    },
    appMove: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (w.appMoves.get(where.id) ? { ...w.appMoves.get(where.id) } : null)),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Row }) => void Object.assign(w.appMoves.get(where.id) ?? {}, data)),
    },
    database: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (w.dbs.get(where.id) ? { ...w.dbs.get(where.id) } : null)),
      // the access check: every database keeps its backups in one S3 storage unless a test says it has none
      findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id, name: (w.dbs.get(id) as { name?: string } | undefined)?.name ?? id, backupDestinationId: o.noStorage ? null : "dest1" })),
      ),
    },
    backupDestination: { findMany: jest.fn(async () => [{ id: "dest1", type: "S3", s3Endpoint: "https://s3.example.test" }]) },
    restore: { findFirst: jest.fn(async ({ where }: { where: { databaseId: string; status: string } }) => w.restores.find((r) => r.databaseId === where.databaseId && r.status === where.status) ?? null) },
  };
  const audit = { log: jest.fn(async (a: { action: string; meta?: Row }) => void w.audits.push(a)) };
  const agentWs = {
    isOnline: jest.fn(() => o.online !== false),
    sendCommand: jest.fn(async (_server: string, script: string) =>
      // the proof that a writer / database is stopped (a second look after the stop); everything else is the storage reachability probe
      script.includes("TUGRA_VX_QUIESCED") ? { exitCode: 0, output: "TUGRA_VX_QUIESCED\n" } : { exitCode: 0, output: o.storageUnreachable ? "TUGRA_REACH 000" : "TUGRA_REACH 403" },
    ),
  };
  const apps = {
    stop: jest.fn(async (_u: string, id: string) => { w.calls.push(`app.stop:${id}`); w.apps.get(id)!.status = "STOPPED"; }),
    start: jest.fn(async (_u: string, id: string) => { w.calls.push(`app.start:${id}`); w.apps.get(id)!.status = "RUNNING"; }),
    deploy: jest.fn(async (_u: string, id: string) => { w.calls.push(`app.deploy:${id}`); w.apps.get(id)!.status = o.appStaysStopped ? "STOPPED" : "RUNNING"; }),
  };
  const links = {
    remove: jest.fn(async (_u: string, appId: string, linkId: string) => { w.calls.push(`link.remove:${appId}:${linkId}`); w.links = w.links.filter((l) => l.id !== linkId); }),
    create: jest.fn(async (_u: string, appId: string, i: { databaseId: string; envVar: string }) => {
      w.calls.push(`link.create:${appId}:${i.databaseId}:${i.envVar}`);
      w.links.push({ id: `l${++seq + 10}`, appId, databaseId: i.databaseId, envVar: i.envVar });
      w.apps.get(appId)!.dbNetwork = true;
    }),
  };
  const appMoves = {
    cancel: jest.fn(async (_u: string, appId: string, moveId: string) => void w.calls.push(`appmove.cancel:${appId}:${moveId}`)),
    start: jest.fn(async (_u: string, appId: string, i: { targetServerId: string; confirmName: string }) => {
      w.calls.push(`appmove.start:${appId}`);
      if (i.confirmName !== w.apps.get(appId)!.name) throw new Error("confirm");
      const phase = o.appMovePhase?.[appId] ?? "COMPLETED";
      const id = `mv-${appId}`;
      w.appMoves.set(id, { id, phase, plan: { domain: { to: `${appId}.sslip.io` } } });
      if (phase === "COMPLETED") w.apps.get(appId)!.serverId = i.targetServerId;
      return { moveId: id, phase: "QUEUED" };
    }),
  };
  const databases = {
    clone: jest.fn(async (_u: string, id: string, i: { name: string }) => {
      w.calls.push(`db.clone:${id}`);
      const nid = "d1copy";
      w.dbs.set(nid, { id: nid, name: i.name, status: "NEW", serverId: w.dbs.get(id)!.serverId, image: w.dbs.get(id)!.image });
      return { id: nid };
    }),
    moveToServer: jest.fn(async (_u: string, id: string, server: string) => { w.calls.push(`db.moveToServer:${id}:${server}`); w.dbs.get(id)!.serverId = server; }),
    provision: jest.fn(async (_u: string, id: string) => { w.calls.push(`db.provision:${id}`); const s = o.failProvision ? "FAILED" : "RUNNING"; w.dbs.get(id)!.status = s; return { status: s }; }),
    stop: jest.fn(async (_u: string, id: string) => { w.calls.push(`db.stop:${id}`); w.dbs.get(id)!.status = "STOPPED"; }),
    rename: jest.fn(async (_u: string, id: string, name: string) => { w.calls.push(`db.rename:${id}`); w.dbs.get(id)!.name = name; }),
    remove: jest.fn(async (_u: string, id: string) => { w.calls.push(`db.remove:${id}`); w.dbs.delete(id); }),
  };
  const backups = {
    setSchedule: jest.fn(async (_u: string, id: string, cfg: Row) => void w.calls.push(`schedule:${id}:${cfg.enabled ? `on:${cfg.cron ?? cfg.intervalHours}:${cfg.retention}:${cfg.destinationId}` : "off"}`)),
    setVerifySchedule: jest.fn(async (_u: string, id: string, cfg: Row) => void w.calls.push(`verify:${id}:${cfg.enabled ? `on:${cfg.cron}` : "off"}`)),
    backupNow: jest.fn(async (_u: string, id: string) => { w.calls.push(`backup:${id}`); return { id: "b1", status: o.failBackup ? "FAILED" : "SUCCESS" }; }),
    restoreTo: jest.fn(async (_u: string, src: string, _b: string, tgt: string) => {
      w.calls.push(`restore:${src}->${tgt}`);
      if (o.failRestore) throw new Error(`pg said ${CANARY}`);
      w.restores.push({ databaseId: tgt, status: "SUCCESS" });
    }),
  };
  const carry = { carry: jest.fn(async (i: { dstVolume: string }) => { w.calls.push(`carry:${i.dstVolume}`); if (o.failCarry) throw new VolumeCarryError("pack_failed"); }) };
  const images = {
    ensureOnTarget: jest.fn(async (i: { ref: string; srcServerId: string; dstServerId: string; onProgress?: (d: number, t: number) => void }) => {
      w.calls.push(`image.carry:${i.ref}:${i.srcServerId}->${i.dstServerId}`);
      i.onProgress?.(1, 1);
      if (o.imageFail) throw new ImageCarryError(o.imageFail, `worded reason for ${i.ref}`);
      return { transferred: true, imageId: "sha256:x", sizeBytes: 1 };
    }),
  };
  const lease = { bootId: "boot1" };
  const appMoveRunner = o.prebuild
    ? {
        stagePrebuild: jest.fn(async (appId: string) => {
          w.calls.push(`prebuild:${appId}`);
          if (o.prebuild?.failApp === appId) throw new MoveAbort("prebuild_failed", "PRECHECK", "the build ran out of memory on small (3.8 GB RAM) | nest build | signal SIGKILL");
          return "built" as const;
        }),
      }
    : undefined;
  const svc = new ProjectMoveRunnerService(prisma as never, audit as never, agentWs as never, apps as never, links as never, appMoves as never, databases as never, backups as never, lease as never, carry as never, images as never, appMoveRunner as never);
  svc.pollMs = 0;
  return { svc, w, prisma, apps, links, appMoves, databases, backups, agentWs, images };
}

const planOf = (w: World) => parsePlan(w.move.plan);
const order = (w: World, ...prefixes: string[]) => prefixes.map((p) => w.calls.findIndex((c) => c.startsWith(p)));
const increasing = (xs: number[]) => xs.every((x, i) => x >= 0 && (i === 0 || x > xs[i - 1]));
/** The calls happened in this order (each exact call found after the one before; other calls may sit between). */
const inOrder = (w: World, ...calls: string[]): boolean => {
  let at = -1;
  for (const c of calls) {
    at = w.calls.indexOf(c, at + 1);
    if (at < 0) return false;
  }
  return true;
};

describe("ProjectMoveRunnerService: the good path", () => {
  it("copies the database, freezes its writer, moves each app, relinks, redeploys and sets the old database aside", async () => {
    const { svc, w } = make();
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(increasing(order(w, "db.clone:d1", "db.moveToServer:d1copy:s2", "db.provision:d1copy", "app.stop:a1", "backup:d1", "restore:d1->d1copy", "link.remove:a1:l1", "appmove.start:a1", "link.create:a1:d1copy:DATABASE_URL", "app.deploy:a1", "appmove.start:a2", "db.stop:d1", "db.rename:d1"))).toBe(true);
    // the worker uses no database: no unlink, no extra deploy
    expect(w.calls.filter((c) => c.includes(":a2"))).toEqual(["appmove.start:a2"]);
    // the link now points at the copy, the old database is stopped and renamed, the copy runs on the target
    expect(w.links).toEqual([expect.objectContaining({ appId: "a1", databaseId: "d1copy", envVar: "DATABASE_URL" })]);
    expect(w.dbs.get("d1")).toMatchObject({ status: "STOPPED" });
    expect(String(w.dbs.get("d1")!.name)).toContain("before move");
    expect(w.dbs.get("d1copy")).toMatchObject({ serverId: "s2", status: "RUNNING", name: "main" });
    // safety copy window and report
    expect(w.move.archiveUntil).toBeInstanceOf(Date);
    expect(w.move.finishedAt).toBeInstanceOf(Date);
    const plan = planOf(w);
    expect(plan.report?.checks.every((c) => c.ok)).toBe(true);
    expect(plan.report?.dns).toEqual([{ hostname: "web.example.com", targetIp: "5.6.7.8", repointed: false }]);
    expect((w.move.items as Array<{ tempAddress: string; phase: string }>).map((i) => i.phase)).toEqual(["moved", "moved", "moved"]);
    expect((w.move.items as Array<{ tempAddress: string }>)[1].tempAddress).toBe("a1.sslip.io");
  });

  it("the app move is asked with the project's own options: target, acknowledgements, DNS flag, retention and the app's exact name", async () => {
    const { svc, appMoves } = make({ plan: { acks: { hostMounts: true } as never, repointDns: true } });
    await svc.run("pm1");
    // a1 is on the database network: the project move copied its databases first, so the app move keeps the network (an internal ack)
    expect(appMoves.start).toHaveBeenCalledWith("u1", "a1", { targetServerId: "s2", acknowledge: { hostMounts: true, dbNetworkCarried: true }, repointDns: false, archiveRetainDays: 7, confirmName: "web" }, { parentId: "pm1" });
    expect(appMoves.start).toHaveBeenCalledWith("u1", "a2", { targetServerId: "s2", acknowledge: { hostMounts: true }, repointDns: false, archiveRetainDays: 7, confirmName: "worker" }, { parentId: "pm1" });
  });

  it("an app keeps reaching its database by the connection string it already has: the copy keeps the source's login and names, the app keeps the database network", async () => {
    const { svc, w, databases } = make({});
    await svc.run("pm1");
    expect(databases.clone).toHaveBeenCalledWith("u1", "d1", expect.objectContaining({ sameLogin: true, keepNames: true }));
    expect(w.apps.get("a1")!.dbNetwork).toBe(true); // never switched off on the way
  });

  it("a project with a database never deployed moves its configuration only: no copy, backup or restore", async () => {
    const { svc, w } = make({ items: "config-only" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.calls).toContain("db.moveToServer:d1:s2");
    expect(w.calls.some((c) => c.startsWith("db.clone") || c.startsWith("backup") || c.startsWith("restore") || c.startsWith("db.stop"))).toBe(false);
    expect(w.dbs.get("d1")).toMatchObject({ serverId: "s2" });
  });

  it("a project with no database just moves its apps", async () => {
    const { svc, w } = make({ items: "plain", plan: { dbs: {} } });
    (w.move.items as unknown[]).splice(0, 1);
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.calls).toEqual(["appmove.start:a1", "appmove.start:a2"]);
  });

  it("the stored plan, the items and the audit trail never hold a credential or a value", async () => {
    const { svc, w } = make();
    await svc.run("pm1");
    expect(JSON.stringify([w.move.plan, w.move.items, w.audits])).not.toContain(CANARY);
    expect(w.audits.map((a) => a.action)).toEqual(expect.arrayContaining(["project.move.phase", "project.move.complete"]));
  });
});

describe("ProjectMoveRunnerService: failure before any app moved rolls back by itself", () => {
  const rolledBack = (w: World, code: string) => {
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe(code);
    // the original database was never stopped, renamed or removed; the copy is gone; the app is linked to the source database again and running
    expect(w.calls.some((c) => c === "db.stop:d1" || c === "db.rename:d1" || c === "db.remove:d1")).toBe(false);
    expect(w.dbs.has("d1copy")).toBe(false);
    expect(w.links).toEqual([expect.objectContaining({ appId: "a1", databaseId: "d1", envVar: "DATABASE_URL" })]);
    expect(w.apps.get("a1")).toMatchObject({ status: "RUNNING", serverId: "s1" });
  };

  it("the copy does not come up", async () => {
    const { svc, w } = make({ failProvision: true });
    await svc.run("pm1");
    rolledBack(w, "db_copy_failed");
    expect(w.calls.some((c) => c.startsWith("backup") || c.startsWith("appmove"))).toBe(false);
  });

  it("the backup fails after the writer was frozen: the writer is started again", async () => {
    const { svc, w } = make({ failBackup: true });
    await svc.run("pm1");
    rolledBack(w, "db_backup_failed");
    expect(w.calls).toContain("app.stop:a1");
    expect(w.calls).toContain("app.start:a1");
    expect(w.calls.some((c) => c.startsWith("appmove") || c.startsWith("restore"))).toBe(false);
  });

  it("the restore fails; the error text never reaches the row", async () => {
    const { svc, w } = make({ failRestore: true });
    await svc.run("pm1");
    rolledBack(w, "db_restore_failed");
    expect(JSON.stringify([w.move, w.audits])).not.toContain(CANARY);
    // the owner still learns which database and which step, in words that carry no secret
    expect((w.move.plan as { failureInfo?: unknown }).failureInfo).toEqual({ app: "main", detail: "restore: the restore could not run" });
  });

  it("the first app's move rolls back by itself: links go back to the source database and the copy is removed", async () => {
    const { svc, w } = make({ appMovePhase: { a1: "ROLLED_BACK" } });
    await svc.run("pm1");
    rolledBack(w, "app_move_rolled_back");
    expect(w.calls).not.toContain("appmove.start:a2");
  });

  it("a target that cannot reach the backup storage stops the move before anything is touched, and says which database and where", async () => {
    const { svc, w } = make({ storageUnreachable: true });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("access_check_failed");
    expect(w.calls).toEqual([]);
    expect((w.move.plan as { failureInfo?: { detail: string } }).failureInfo?.detail).toContain("s3.example.test");
  });

  it("a database without S3 backup storage stops the move up front", async () => {
    const { svc, w } = make({ noStorage: true });
    await svc.run("pm1");
    expect(w.move.failureReason).toBe("access_check_failed");
    expect(w.calls).toEqual([]);
  });

  it("an agent that is offline at the start rolls back with nothing touched", async () => {
    const { svc, w } = make({ online: false });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("agent_offline");
    expect(w.calls).toEqual([]);
  });

  it("a cancel before the first app moves rolls the move back", async () => {
    const { svc, w } = make({ cancel: true });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("cancelled");
    expect(w.calls).toEqual([]);
  });
});

describe("ProjectMoveRunnerService: unlinking is recorded before it starts, so a half-done unlink is always undone", () => {
  /** The app has two links to the database; the second removal fails. */
  function twoLinks(o: Opts = {}) {
    const t = make(o);
    t.w.links.push({ id: "l2", appId: "a1", databaseId: "d1", envVar: "READ_URL" });
    return t;
  }

  it("the links, the network flag and the stage are stored BEFORE the first link is removed", async () => {
    const t = twoLinks();
    let seen: StoredPlan | null = null;
    const real = t.links.remove.getMockImplementation()!;
    t.links.remove.mockImplementation(async (u: string, appId: string, linkId: string) => {
      seen ??= JSON.parse(JSON.stringify(planOf(t.w))) as StoredPlan;
      return real(u, appId, linkId);
    });
    await t.svc.run("pm1");
    expect(seen!.apps.a1).toMatchObject({ stage: "unlinking", hadDbNetwork: true, links: [{ envVar: "DATABASE_URL", databaseId: "d1" }, { envVar: "READ_URL", databaseId: "d1" }] });
  });

  it("the second removal throws: the first removed link and the network flag are put back, the move ends ROLLED_BACK", async () => {
    const t = twoLinks();
    const real = t.links.remove.getMockImplementation()!;
    t.links.remove.mockImplementation(async (u: string, appId: string, linkId: string) => {
      if (linkId === "l2") throw new Error("db hiccup");
      return real(u, appId, linkId);
    });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(t.w.links.map((l) => `${l.databaseId}:${l.envVar}`).sort()).toEqual(["d1:DATABASE_URL", "d1:READ_URL"]);
    expect(t.w.apps.get("a1")).toMatchObject({ dbNetwork: true, serverId: "s1", status: "RUNNING" });
    expect(t.w.dbs.has("d1copy")).toBe(false);
    expect(t.w.calls.some((c) => c === "db.stop:d1" || c === "db.remove:d1")).toBe(false);
  });

  it("a hub restart half-way through the removals continues with what is left, never re-reading the links as 'the' list", async () => {
    const t = twoLinks({
      plan: {
        dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy" } },
        apps: { a1: { stage: "unlinking", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }, { envVar: "READ_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true }, a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false } },
        frozen: ["a1"],
      },
    });
    t.w.links = t.w.links.filter((l) => l.id !== "l1"); // the first removal already happened before the crash
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    t.w.restores.push({ databaseId: "d1copy", status: "SUCCESS" });
    t.w.move.phase = "MOVING";
    await t.svc.run("pm1");
    expect(t.w.calls.filter((c) => c.startsWith("link.remove"))).toEqual(["link.remove:a1:l2"]);
    expect(t.w.move.phase).toBe("COMPLETED");
    expect(t.w.links.map((l) => `${l.databaseId}:${l.envVar}`).sort()).toEqual(["d1copy:DATABASE_URL", "d1copy:READ_URL"]);
  });

  it("a crash during the removals then a failure: rollback covers an app in the unlinking stage", async () => {
    const t = twoLinks({
      plan: {
        dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy" } },
        apps: { a1: { stage: "unlinking", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }, { envVar: "READ_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true }, a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false } },
        frozen: ["a1"],
      },
    });
    t.w.links = [];
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    t.w.move.phase = "ROLLING_BACK";
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(t.w.links.map((l) => l.envVar).sort()).toEqual(["DATABASE_URL", "READ_URL"]);
    expect(t.w.links.every((l) => l.databaseId === "d1")).toBe(true);
  });
});

describe("ProjectMoveRunnerService: a child app move that is still running is never rolled back under", () => {
  /** The first app's move stays active and the 12 hour deadline passes. */
  function stuck() {
    const t = make({ appMovePhase: { a1: "TRANSFERRING" } });
    const real = Date.now.bind(Date);
    let started = false;
    const start = t.appMoves.start.getMockImplementation()!;
    t.appMoves.start.mockImplementation(async (...a: Parameters<typeof start>) => {
      started = true;
      return start(...a);
    });
    let ticks = 0;
    jest.spyOn(Date, "now").mockImplementation(() => real() + (started ? ++ticks * 13 * 3600_000 : 0)); // every look at the clock after the start is 13 hours later
    return t;
  }
  afterEach(() => jest.restoreAllMocks());

  it("a timeout while the app move is active ends FAILED(timeout): the database copy and the links stay, the child is asked to cancel", async () => {
    const t = stuck();
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(t.w.move.failureReason).toBe("timeout");
    expect(t.w.calls).toContain("appmove.cancel:a1:mv-a1");
    expect(t.w.calls.some((c) => c.startsWith("db.remove") || c === "db.stop:d1" || c === "db.rename:d1")).toBe(false);
    expect(t.w.dbs.has("d1copy")).toBe(true);
    expect(t.w.calls.some((c) => c.startsWith("link.create"))).toBe(false); // nothing is relinked behind a running child either
    expect(t.w.audits.find((a) => a.action === "project.move.fail")?.meta).toMatchObject({ code: "timeout", childActive: true });
  });

  it("a rollback that finds a child move still active refuses to remove anything and ends FAILED(rollback_incomplete)", async () => {
    const t = make({
      plan: {
        dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy" } },
        apps: { a1: { stage: "moving", moveId: "mv-a1", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true }, a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false } },
      },
    });
    t.w.appMoves.set("mv-a1", { id: "mv-a1", phase: "TRANSFERRING", plan: {} });
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    t.w.move.phase = "ROLLING_BACK";
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(t.w.move.failureReason).toBe("rollback_incomplete");
    expect(t.w.dbs.has("d1copy")).toBe(true);
    expect(t.w.calls.some((c) => c.startsWith("db.remove"))).toBe(false);
  });

  it("a child that already ended (ROLLED_BACK) does not stop the normal rollback", async () => {
    const t = make({ appMovePhase: { a1: "ROLLED_BACK" } });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(t.w.calls.some((c) => c.startsWith("appmove.cancel"))).toBe(false);
  });
});

describe("ProjectMoveRunnerService: failure after an app moved is never undone on its own", () => {
  it("the second app's move fails: the move ends FAILED, nothing is removed, relinked or restarted behind the owner's back", async () => {
    const { svc, w } = make({ appMovePhase: { a2: "FAILED" } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("FAILED");
    expect(w.move.failureReason).toBe("app_move_failed");
    expect(w.calls.some((c) => c === "db.remove:d1copy" || c === "db.stop:d1" || c === "db.rename:d1")).toBe(false);
    expect(w.apps.get("a1")).toMatchObject({ serverId: "s2" });
    expect(w.links).toEqual([expect.objectContaining({ databaseId: "d1copy" })]); // a1 stays linked to the copy
    expect(w.dbs.has("d1copy")).toBe(true);
    const items = w.move.items as Array<{ name: string; phase: string }>;
    expect(items.find((i) => i.name === "web")?.phase).toBe("moved");
    expect(items.find((i) => i.name === "worker")?.phase).toBe("moving");
  });

  it("a cancel that arrives after an app moved is ignored: the move completes", async () => {
    const { svc, w, apps } = make();
    // cancel is requested once the first app has moved
    apps.deploy.mockImplementationOnce(async (_u: string, id: string) => {
      w.calls.push(`app.deploy:${id}`);
      w.apps.get(id)!.status = "RUNNING";
      w.move.cancelRequested = true;
    });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
  });

  it("a verification that finds an app not running ends FAILED (verify_failed) with the report saying which", async () => {
    const { svc, w } = make({ appStaysStopped: true });
    await svc.run("pm1");
    expect(w.move.phase).toBe("FAILED");
    expect(w.move.failureReason).toBe("verify_failed");
    const report = planOf(w).report!;
    expect(report.checks.filter((c) => !c.ok).map((c) => `${c.code}:${c.name}`)).toEqual(["app_running:web"]);
    expect(w.calls.some((c) => c.startsWith("db.remove"))).toBe(false);
  });
});

describe("ProjectMoveRunnerService: resuming after a restart does only what is left", () => {
  it("a database copy that was created and is already running is reused, not made again", async () => {
    const { svc, w } = make({ plan: { dbs: { d1: { stage: "created", configOnly: false, oldName: "main", targetDbId: "d1copy" } } } });
    w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    w.move.phase = "MOVING";
    await svc.run("pm1");
    expect(w.calls.filter((c) => c.startsWith("db.clone") || c.startsWith("db.provision"))).toEqual([]);
    expect(w.move.phase).toBe("COMPLETED");
  });

  it("an app move already started is waited for, not started twice; an app already moved is not moved again", async () => {
    const { svc, w } = make({
      items: "plain",
      plan: { dbs: {}, apps: { a1: { stage: "moving", moveId: "mv-a1", links: [], hadDbNetwork: false, wasRunning: true }, a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false } } },
    });
    (w.move.items as unknown[]).splice(0, 1);
    w.appMoves.set("mv-a1", { id: "mv-a1", phase: "COMPLETED", plan: {} });
    w.apps.get("a1")!.serverId = "s2";
    w.move.phase = "MOVING";
    await svc.run("pm1");
    expect(w.calls).toEqual(["appmove.start:a2"]);
    expect(w.move.phase).toBe("COMPLETED");
  });

  it("a move another process owns is left alone", async () => {
    const { svc, w } = make({ ownerId: "other-boot" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("QUEUED");
    expect(w.calls).toEqual([]);
  });

  it("a finished move is not driven again", async () => {
    const { svc, w } = make({ moveRow: { phase: "COMPLETED" } });
    await svc.run("pm1");
    expect(w.calls).toEqual([]);
  });
});

describe("StepError", () => {
  it("carries only a fixed code", () => {
    expect(new StepError("db_copy_failed").message).toBe("db_copy_failed");
  });
});

describe("ProjectMoveRunnerService: a database's extra volumes travel with it", () => {
  it("stops both sides, copies each volume under the copy's own name, starts the copy again, then moves the apps", async () => {
    const { svc, w } = make({ extraVolumes: VOLS });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(inOrder(w, "restore:d1->d1copy", "db.stop:d1", "db.stop:d1copy", "carry:tugra_dbv_d1copy_ext", "carry:tugra_dbv_d1copy_wal", "db.provision:d1copy", "appmove.start:a1")).toBe(true);
    // the provision that follows the carry is the second one (the first made the copy)
    expect(w.calls.filter((c) => c === "db.provision:d1copy")).toHaveLength(2);
    expect(planOf(w).dbs.d1.volumesDone).toEqual(["ext", "wal"]);
    expect(w.dbs.get("d1copy")).toMatchObject({ status: "RUNNING" });
  });
  it("a database with no extra volumes is not stopped early and nothing is carried", async () => {
    const { svc, w } = make();
    await svc.run("pm1");
    expect(w.calls.some((c) => c.startsWith("carry:"))).toBe(false);
    expect(w.calls.filter((c) => c === "db.stop:d1")).toHaveLength(1); // only the set-aside at the end
  });
  it("a restart in the middle copies only the volumes that are left", async () => {
    const { svc, w } = make({ extraVolumes: VOLS, plan: { dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", sourceStopped: true, volumesDone: ["ext"] } }, frozen: [] } });
    w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "STOPPED", serverId: "s2" });
    w.move.phase = "MOVING";
    await svc.run("pm1");
    expect(w.calls.filter((c) => c.startsWith("carry:"))).toEqual(["carry:tugra_dbv_d1copy_wal"]);
    expect(w.calls).not.toContain("db.stop:d1copy"); // it was already stopped
  });
  it("a volume that cannot be carried rolls the move back by itself: the source database runs again, the copy is removed, no app moved", async () => {
    const { svc, w } = make({ extraVolumes: VOLS, failCarry: true });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_volume_failed");
    expect(inOrder(w, "db.stop:d1", "db.provision:d1", "db.remove:d1copy")).toBe(true);
    expect(w.calls.some((c) => c.startsWith("appmove.start"))).toBe(false);
    expect(w.dbs.get("d1")).toMatchObject({ status: "RUNNING" });
    expect(w.apps.get("a1")).toMatchObject({ status: "RUNNING", serverId: "s1" });
  });
  it("an agent that goes away during the copy is an agent failure, not a volume failure", async () => {
    const { svc, w } = make({ extraVolumes: VOLS });
    const { VolumeCarryError: E } = await import("./project-move-volume-carry.service");
    // the agent never comes back (a one-off drop is waited out and continued: see "an agent that drops mid-move")
    (svc as unknown as { carry: { carry: jest.Mock } }).carry.carry.mockRejectedValue(new E("agent_offline"));
    await svc.run("pm1");
    expect(w.move.failureReason).toBe("agent_offline");
  });
});

const VOLS = [{ name: "ext", path: "/ext" }, { name: "wal", path: "/wal" }];

describe("ProjectMoveRunnerService: the owner's undo of a partly moved project", () => {
  /** a1 (with its database) moved to s2 and runs on the copy; a2 never moved; the move ended FAILED and the owner asked to undo it. */
  function partial(extra: Partial<Opts> = {}) {
    const t = make({
      ...extra,
      plan: {
        ownerRollback: true,
        frozen: ["a1", "a2"],
        dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0" } },
        apps: {
          a1: { stage: "redeployed", moveId: "mv-a1", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true },
          a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false },
          ...(extra.plan?.apps ?? {}),
        },
        ...(extra.plan ?? {}),
      },
      moveRow: { phase: "ROLLING_BACK", failureReason: "app_move_failed", ...(extra.moveRow ?? {}) },
    });
    const { w } = t;
    w.apps.get("a1")!.serverId = "s2";
    w.apps.get("a1")!.status = "RUNNING";
    w.apps.get("a2")!.status = "STOPPED";
    w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    w.links.length = 0;
    w.links.push({ id: "l9", appId: "a1", databaseId: "d1copy", envVar: "DATABASE_URL" });
    w.appMoves.set("mv-a1", { id: "mv-a1", phase: "COMPLETED", plan: {} });
    return t;
  }

  it("stops the app, brings the database up to date on the source, moves the app back, links it to the source again, starts the rest and removes the copy last", async () => {
    const { svc, w } = partial();
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("rolled_back_by_owner");
    expect(inOrder(w, "app.stop:a1", "link.remove:a1:l9", "backup:d1copy", "restore:d1copy->d1", "appmove.start:a1", "link.create:a1:d1:DATABASE_URL", "app.deploy:a1", "app.start:a2", "db.remove:d1copy")).toBe(true);
    // the app is back on the source, linked to the SOURCE database, which runs and has its own name; the copy is gone
    expect(w.apps.get("a1")).toMatchObject({ serverId: "s1", status: "RUNNING" });
    expect(w.links).toEqual([expect.objectContaining({ appId: "a1", databaseId: "d1", envVar: "DATABASE_URL" })]);
    expect(w.dbs.has("d1copy")).toBe(false);
    expect(w.dbs.get("d1")).toMatchObject({ status: "RUNNING", serverId: "s1" });
    // the app that never moved is just started again
    expect(w.apps.get("a2")).toMatchObject({ status: "RUNNING", serverId: "s1" });
    // the app move that brings the app back targets the SOURCE, with the app's exact name
    expect(w.calls).toContain("appmove.start:a1");
    expect(planOf(w).undo?.apps.a1.stage).toBe("done");
    expect(planOf(w).undo?.dbs.d1.stage).toBe("copy_removed");
  });

  it("the extra volumes of a database an app wrote to are carried back with both databases stopped, before the source runs again and before the copy goes", async () => {
    const { svc, w } = partial({ extraVolumes: VOLS });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.calls.filter((c) => c.startsWith("carry:"))).toEqual(["carry:tugra_dbv_d1_ext", "carry:tugra_dbv_d1_wal"]);
    expect(inOrder(w, "restore:d1copy->d1", "db.stop:d1", "db.stop:d1copy", "carry:tugra_dbv_d1_ext", "carry:tugra_dbv_d1_wal", "db.provision:d1", "db.remove:d1copy")).toBe(true);
    expect(w.dbs.get("d1")).toMatchObject({ status: "RUNNING" });
    expect(planOf(w).undo?.dbs.d1.volumesBack).toEqual(["ext", "wal"]);
  });

  it("nothing is carried back when no app wrote to the copy", async () => {
    const t = partial({ extraVolumes: VOLS, plan: { apps: { a1: { stage: "moved", moveId: "mv-a1", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true } } } as never });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(t.w.calls.some((c) => c.startsWith("carry:"))).toBe(false);
  });

  it("a carry that fails leaves the undo FAILED with the copy kept; pressing it again carries only the volumes not yet back", async () => {
    const t = partial({ extraVolumes: VOLS });
    const { VolumeCarryError: E } = await import("./project-move-volume-carry.service");
    (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry.mockImplementationOnce(async () => void 0).mockRejectedValueOnce(new E("pack_failed"));
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(t.w.move.failureReason).toBe("rollback_incomplete");
    expect(t.w.calls.some((c) => c.startsWith("db.remove"))).toBe(false);
    expect(planOf(t.w).undo?.dbs.d1.volumesBack).toEqual(["ext"]);
    t.w.move.phase = "ROLLING_BACK";
    t.w.move.ownerId = null;
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    const carried = (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry.mock.calls.map((c) => c[0].dstVolume);
    expect(carried).toEqual(["tugra_dbv_d1_ext", "tugra_dbv_d1_wal", "tugra_dbv_d1_wal"]);
  });

  it("an agent that is offline during the carry back leaves it FAILED so the owner can press it again", async () => {
    const t = partial({ extraVolumes: VOLS });
    const { VolumeCarryError: E } = await import("./project-move-volume-carry.service");
    (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry.mockRejectedValue(new E("agent_offline")); // never back
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(t.w.move.failureReason).toBe("rollback_incomplete");
  });

  it("the audit trail says the owner undid it; the plan holds no value", async () => {
    const { svc, w } = partial();
    await svc.run("pm1");
    expect(w.audits.some((a) => a.action === "project.move.rolled_back" && a.meta?.byOwner === true)).toBe(true);
    expect(JSON.stringify(w.move.plan) + JSON.stringify(w.audits)).not.toContain(CANARY);
  });

  it("a source database that was set aside is started again and gets its old name back", async () => {
    const t = partial({ plan: { dbs: { d1: { stage: "source_stopped", configOnly: false, oldName: "main", targetDbId: "d1copy", setAside: true } } } as never });
    t.w.dbs.get("d1")!.status = "STOPPED";
    t.w.dbs.get("d1")!.name = "main (before move abc123)";
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(inOrder(t.w, "db.provision:d1", "backup:d1copy", "restore:d1copy->d1", "db.rename:d1")).toBe(true);
    expect(t.w.dbs.get("d1")).toMatchObject({ status: "RUNNING", name: "main" });
  });

  it("when no app ever wrote to the copy nothing is copied back: the source simply keeps its data", async () => {
    const t = partial({ plan: { apps: { a1: { stage: "moved", moveId: "mv-a1", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true } } } as never });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(t.w.calls.some((c) => c.startsWith("backup:") || c.startsWith("restore:"))).toBe(false);
  });

  it("a database copy is not removed while an app that moved is still away from the source", async () => {
    const t = partial({ moveRow: {} });
    t.appMoves.start.mockImplementationOnce(async (_u: string, appId: string) => {
      t.w.calls.push(`appmove.start:${appId}`);
      t.w.appMoves.set("mv-a1", { id: "mv-a1", phase: "ROLLED_BACK", plan: {} });
      return { moveId: "mv-a1", phase: "QUEUED" };
    });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(t.w.move.failureReason).toBe("rollback_incomplete");
    expect(t.w.calls.some((c) => c.startsWith("db.remove"))).toBe(false);
    expect(t.w.apps.get("a1")).toMatchObject({ serverId: "s2" });
  });

  it("pressing it again after a failed step continues from the stored stages: the app is not stopped or moved twice", async () => {
    const t = partial();
    t.backups.restoreTo.mockRejectedValueOnce(new Error(`pg said ${CANARY}`));
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(t.w.move.failureReason).toBe("rollback_incomplete");
    const stopsBefore = t.w.calls.filter((c) => c === "app.stop:a1").length;
    // the owner presses it again: the same state the service writes
    t.w.move.phase = "ROLLING_BACK";
    t.w.move.ownerId = null;
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(t.w.calls.filter((c) => c === "app.stop:a1").length).toBe(stopsBefore);
    expect(t.w.calls.filter((c) => c === "appmove.start:a1")).toHaveLength(1);
    expect(JSON.stringify(t.w.move.plan) + JSON.stringify(t.w.audits)).not.toContain(CANARY);
  });

  it("an agent that goes away leaves it FAILED as an agent failure so the owner can press it again", async () => {
    const { AgentOfflineException } = await import("../agent-gateway/agent-offline.exception");
    const t = partial();
    t.appMoves.start.mockRejectedValue(new AgentOfflineException("s2")); // never back (a one-off drop is waited out: see "an agent that drops mid-move")
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(t.w.move.failureReason).toBe("rollback_incomplete");
  });
});


describe("ProjectMoveRunnerService: Tugra-owned local images travel before anything starts on the target", () => {
  const DBREF = "localhost/tugra-exact/database-ckx1abc:0123456789ab";
  const APPREF = "localhost/tugra-exact/app-ckx3abc:bbbbbbbbbbbb";
  const SVCREF = "localhost/tugra-exact/service-ckx2abc:aaaaaaaaaaaa";

  it("the database's image is carried after the copy is pointed at the target and BEFORE it is provisioned there", async () => {
    const { svc, w } = make({ dbImage: DBREF });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(inOrder(w, "db.clone:d1", "db.moveToServer:d1copy:s2", `image.carry:${DBREF}:s1->s2`, "db.provision:d1copy")).toBe(true);
    expect(w.calls.filter((c) => c.startsWith("image.carry"))).toEqual([`image.carry:${DBREF}:s1->s2`]);
  });

  it("an app's image and a compose member's image are carried before that app's move starts", async () => {
    const { svc, w } = make({ items: "plain", plan: { dbs: {} }, appImage: APPREF, a2Compose: `services:\n  m:\n    image: ${SVCREF}\n    # not this: redis:7\n` });
    (w.move.items as unknown[]).splice(0, 1);
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.calls).toEqual([`image.carry:${APPREF}:s1->s2`, "appmove.start:a1", `image.carry:${SVCREF}:s1->s2`, "appmove.start:a2"]);
  });

  it("a registry image is never carried", async () => {
    const { svc, w } = make({ dbImage: "postgres:16", appImage: "ghcr.io/x/y:1" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.calls.some((c) => c.startsWith("image.carry"))).toBe(false);
  });

  it("an image that cannot be carried ends the move ROLLED_BACK with image_carry_failed, the reason audited, the database copy removed and the source untouched", async () => {
    const { svc, w } = make({ dbImage: DBREF, imageFail: "id_mismatch" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("image_carry_failed");
    expect(w.calls.some((c) => c.startsWith("db.provision:d1copy"))).toBe(false);
    expect(w.dbs.has("d1copy")).toBe(false);
    expect(w.calls.some((c) => c === "db.stop:d1" || c === "db.rename:d1" || c === "db.remove:d1" || c.startsWith("appmove"))).toBe(false);
    expect(w.audits.find((a) => a.action === "project.move.image-carry-failed")?.meta).toMatchObject({ reason: "id_mismatch", image: DBREF });
  });

  it("an agent that goes offline during the carry is reported as agent_offline", async () => {
    const { svc, w } = make({ dbImage: DBREF, imageFail: "agent_offline" });
    await svc.run("pm1");
    expect(w.move.failureReason).toBe("agent_offline");
  });

  it("an app's image that cannot be carried stops that app before its move starts (the links are put back)", async () => {
    const { svc, w } = make({ appImage: APPREF, imageFail: "source_missing" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("image_carry_failed");
    expect(w.calls.some((c) => c.startsWith("appmove.start"))).toBe(false);
    expect(w.links).toEqual([expect.objectContaining({ appId: "a1", databaseId: "d1", envVar: "DATABASE_URL" })]);
  });
});


describe("ProjectMoveRunnerService: every app's image is built before anything stops", () => {
  it("builds each app first, then copies and moves (the good path)", async () => {
    const { svc, w } = make({ prebuild: {} });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(inOrder(w, "prebuild:a1", "prebuild:a2", "db.clone:d1", "app.stop:a1", "appmove.start:a1", "appmove.start:a2")).toBe(true);
    expect(planOf(w).prebuilt).toBe(true);
  });

  it("a build that fails ends the move before any copy or stop, with the app and the reason on the move", async () => {
    const { svc, w } = make({ prebuild: { failApp: "a2" } });
    await svc.run("pm1");
    expect(w.move.failureReason).toBe("prebuild_failed");
    // nothing was stopped, copied or moved: every app keeps serving on the source
    expect(w.calls.filter((c) => /^(app\.stop|db\.clone|appmove\.start|backup)/.test(c))).toEqual([]);
    expect([...w.apps.values()].every((a) => a.status === "RUNNING" && a.serverId === "s1")).toBe(true);
    expect(planOf(w).prebuildFailure).toEqual({ app: "worker", detail: expect.stringContaining("ran out of memory") });
    expect(w.audits.some((a) => a.action === "project.move.prebuild-failed")).toBe(true);
  });
});


describe("ProjectMoveRunnerService: the copy takes over the backups", () => {
  it("gives the copy the source's schedule and drill, then turns the set-aside source's off (its backups stay)", async () => {
    const { svc, w } = make({ dbBackups: { backupEnabled: true, backupCron: "0 3 * * *", backupRetention: 30, backupDestinationId: "dest1", verifyCron: "0 5 * * 0" } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(inOrder(w, "schedule:d1copy:on:0 3 * * *:30:dest1", "verify:d1copy:on:0 5 * * 0", "schedule:d1:off", "verify:d1:off", "db.stop:d1")).toBe(true);
  });
  it("a source with no schedule leaves both alone", async () => {
    const { svc, w } = make();
    await svc.run("pm1");
    expect(w.calls.filter((c) => c.startsWith("schedule:") || c.startsWith("verify:"))).toEqual([]);
  });
});

describe("ProjectMoveRunnerService: the backup storage (rows 34 and 35)", () => {
  const storage = (t: ReturnType<typeof make>) => {
    (t.svc as unknown as { prisma: { backupDestination: { findMany: jest.Mock } } }).prisma.backupDestination.findMany.mockResolvedValue([{ id: "dest1", name: "offsite", type: "S3", s3Endpoint: "https://s3.example.test" }]);
    (t.svc as unknown as { prisma: { database: { findUnique: jest.Mock } } }).prisma.database.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => (t.w.dbs.get(where.id) ? { ...t.w.dbs.get(where.id), backupDestinationId: "dest1" } : null));
  };
  const failing = (t: ReturnType<typeof make>, tails: string[]) => {
    let n = 0;
    t.backups.backupNow.mockImplementation(async (_u: string, id: string) => {
      t.w.calls.push(`backup:${id}`);
      const tail = tails[n++];
      return tail === undefined ? { id: "b1", status: "SUCCESS" } : { id: "b1", status: "FAILED", errorTail: tail };
    });
  };
  const backups = (w: World) => w.calls.filter((c) => c === "backup:d1").length;

  it("a storage that is FULL stops the move at once with the storage named (no retry can help), and the move rolls back with the writers started again", async () => {
    const t = make();
    storage(t);
    failing(t, Array(5).fill("An error occurred (QuotaExceeded) when calling the PutObject operation: storage quota exceeded"));
    await t.svc.run("pm1");
    expect(t.w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "storage_quota" });
    expect(backups(t.w)).toBe(1);
    const info = (t.w.move.plan as { failureInfo?: { app: string; detail: string } }).failureInfo!;
    expect(info.app).toBe("main");
    expect(info.detail).toContain('"offsite" (s3.example.test)');
    expect(info.detail).toMatch(/full or over its quota/);
    expect(t.w.calls).toContain("app.start:a1");
  });

  it("a storage that REFUSES the upload (access denied) is named as such, not reported as a generic backup failure", async () => {
    const t = make();
    storage(t);
    failing(t, ["An error occurred (AccessDenied) when calling the PutObject operation: Access Denied"]);
    await t.svc.run("pm1");
    expect(t.w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "storage_refused" });
    expect((t.w.move.plan as { failureInfo?: { detail: string } }).failureInfo!.detail).toContain('"offsite"');
  });

  it("an upload that is cut or times out is tried again (a fresh dump, a growing pause) and the move goes on when it gets through", async () => {
    const t = make();
    storage(t);
    failing(t, ["curl: (28) Operation timed out after 900000 milliseconds", "curl: (6) Could not resolve host: s3.example.test"]);
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("COMPLETED");
    expect(backups(t.w)).toBe(3);
  });

  it("an upload that never gets through ends with a clear storage_timeout naming the storage after the tries", async () => {
    const t = make();
    storage(t);
    failing(t, Array(5).fill("curl: (28) Operation timed out"));
    await t.svc.run("pm1");
    expect(t.w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "storage_timeout" });
    expect(backups(t.w)).toBe(3);
    expect((t.w.move.plan as { failureInfo?: { detail: string } }).failureInfo!.detail).toMatch(/"offsite" \(s3.example.test\).*3 tries/);
  });

  it("the storage's own output never reaches the plan (only fixed words and the storage's name)", async () => {
    const t = make();
    storage(t);
    failing(t, [`QuotaExceeded ${CANARY}`]);
    await t.svc.run("pm1");
    expect(JSON.stringify([t.w.move, t.w.audits])).not.toContain(CANARY);
  });
});

describe("ProjectMoveRunnerService: an agent that drops mid-move (rows 82 and 84)", () => {
  /** The agents are gone from `drop()` on and are back `ms` later. */
  function flaky(t: ReturnType<typeof make>, ms: number) {
    let down = false;
    t.agentWs.isOnline.mockImplementation(() => !down);
    return () => {
      down = true;
      setTimeout(() => (down = false), ms);
    };
  }

  it("a backup that loses its agent is run again once the agent is back: the move is not rolled back and ends COMPLETED", async () => {
    const t = make();
    const { AgentOfflineException } = await import("../agent-gateway/agent-offline.exception");
    const drop = flaky(t, 10);
    t.svc.agentWaitMs = 2000;
    let n = 0;
    t.backups.backupNow.mockImplementation(async (_u: string, id: string) => {
      t.w.calls.push(`backup:${id}`);
      if (n++ === 0) {
        drop();
        throw new AgentOfflineException();
      }
      return { id: "b1", status: "SUCCESS" };
    });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("COMPLETED");
    expect(t.w.calls.filter((c) => c === "backup:d1")).toHaveLength(2);
    expect(t.w.audits.map((a) => a.action)).toContain("project.move.agent-wait");
  });

  it("the TARGET rebooting during an image carry is waited for and the carry goes on (the image is on the target once, the move completes)", async () => {
    const DB = "localhost/tugra-exact/database-ckx1abc:0123456789ab";
    const t = make({ dbImage: DB });
    const drop = flaky(t, 10);
    t.svc.agentWaitMs = 2000;
    const { ImageCarryError: E } = await import("../image-carry/image-carry.service");
    let n = 0;
    t.images.ensureOnTarget.mockImplementation(async (i: { ref: string }) => {
      t.w.calls.push(`image.carry:${i.ref}`);
      if (n++ === 0) {
        drop();
        throw new E("agent_offline", "target rebooting");
      }
      return { transferred: true, imageId: "sha256:x", sizeBytes: 1 };
    });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("COMPLETED");
    expect(t.w.calls.filter((c) => c.startsWith("image.carry:"))).toHaveLength(2);
  });

  it("agents that stay away end the wait (bounded) and the move fails or rolls back exactly as before, with the reason agent_offline", async () => {
    const t = make();
    const { AgentOfflineException } = await import("../agent-gateway/agent-offline.exception");
    let down = false;
    t.agentWs.isOnline.mockImplementation(() => !down);
    t.svc.agentWaitMs = 30;
    t.backups.backupNow.mockImplementation(async () => {
      down = true;
      throw new AgentOfflineException();
    });
    const t0 = Date.now();
    await t.svc.run("pm1");
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(t.w.move.failureReason).toBe("agent_offline");
    expect(["ROLLED_BACK", "FAILED"]).toContain(t.w.move.phase);
  });

  it("a flapping agent is not waited for for ever: after a few drops in one run the move gives up", async () => {
    const t = make();
    const { AgentOfflineException } = await import("../agent-gateway/agent-offline.exception");
    t.backups.backupNow.mockImplementation(async () => {
      throw new AgentOfflineException(); // agents report online again at once, and the step fails again
    });
    await t.svc.run("pm1");
    expect(t.backups.backupNow.mock.calls.length).toBeLessThanOrEqual(7);
    expect(t.w.move.failureReason).toBe("agent_offline");
  });

  it("a move that never left PRECHECK does not wait: an agent that is offline at the start still fails at once", async () => {
    const t = make({ online: false });
    t.svc.agentWaitMs = 60_000;
    const t0 = Date.now();
    await t.svc.run("pm1");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(t.w.move.failureReason).toBe("agent_offline");
  });

  it("an agent that drops during the ROLLBACK is waited for too, and the rollback finishes (it is idempotent) instead of ending rollback_incomplete", async () => {
    const t = make({ failBackup: true });
    const { AgentOfflineException } = await import("../agent-gateway/agent-offline.exception");
    const drop = flaky(t, 10);
    t.svc.agentWaitMs = 2000;
    let n = 0;
    t.databases.remove.mockImplementation(async (_u: string, id: string) => {
      t.w.calls.push(`db.remove:${id}`);
      if (n++ === 0) {
        drop();
        throw new AgentOfflineException();
      }
      t.w.dbs.delete(id);
    });
    await t.svc.run("pm1");
    expect(t.w.move).toMatchObject({ phase: "ROLLED_BACK" });
    expect(t.w.dbs.has("d1copy")).toBe(false);
  });
});

describe("ProjectMoveRunnerService: a rollback that does not finish says what is left and how to finish it (rows 90 and 91)", () => {
  it("a rollback step that fails ends FAILED rollback_incomplete with the exact list: the database copy that is still on the new server", async () => {
    const t = make({ failBackup: true });
    t.databases.remove.mockRejectedValue(new Error("docker said no"));
    await t.svc.run("pm1");
    expect(t.w.move).toMatchObject({ phase: "FAILED", failureReason: "rollback_incomplete" });
    const left = (t.w.move.plan as { rollbackRemaining?: unknown[] }).rollbackRemaining;
    expect(left).toEqual([{ kind: "db_copy", server: "s2", name: "main" }]);
  });

  it("the view carries the list and the owner's steps generated from it", async () => {
    const t = make({ failBackup: true });
    t.databases.remove.mockRejectedValue(new Error("x"));
    await t.svc.run("pm1");
    const { ProjectMovesService } = await import("./project-moves.service");
    const v = (Object.create(ProjectMovesService.prototype) as InstanceType<typeof ProjectMovesService>).toView({ ...t.w.move, createdAt: new Date() } as never);
    expect(v.rollback).toEqual({ remaining: [{ kind: "db_copy", server: "s2", name: "main" }], steps: [{ code: "db_copy", server: "s2", name: "main", command: "" }] });
    expect(JSON.stringify(v.rollback)).not.toContain("docker said no");
  });

  it("a partly moved project (an app is on the new server) lists where each app is, the old database that is set aside and the links to put back", async () => {
    const t = make({
      plan: {
        frozen: ["a1"],
        dbs: { d1: { stage: "source_stopped", configOnly: false, oldName: "main", targetDbId: "d1copy", setAside: true } },
        apps: {
          a1: { stage: "redeployed", moveId: "mv-a1", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true },
          a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false },
        },
      },
      moveRow: { phase: "MOVING" },
    });
    t.w.apps.get("a1")!.serverId = "s2";
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    t.w.dbs.get("d1")!.status = "STOPPED";
    t.w.dbs.get("d1")!.name = "main-old";
    t.w.appMoves.set("mv-a1", { id: "mv-a1", phase: "COMPLETED", plan: {} });
    t.apps.start.mockImplementation(async () => {
      throw new Error("boom");
    });
    // the next step of the move fails for good after an app moved
    t.databases.stop.mockRejectedValue(new Error("boom"));
    (t.w.move.plan as { dbs: Record<string, { stage: string }> }).dbs.d1.stage = "restored";
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    const left = (t.w.move.plan as { rollbackRemaining?: { kind: string }[] }).rollbackRemaining!;
    expect(left.map((i) => i.kind)).toEqual(expect.arrayContaining(["app_not_moved_back", "db_copy", "db_source"]));
    expect(left).toContainEqual({ kind: "app_not_moved_back", server: "s2", name: "web" });
  });

  it("a rollback that completes leaves no list behind", async () => {
    const t = make({ failBackup: true });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect((t.w.move.plan as { rollbackRemaining?: unknown }).rollbackRemaining).toBeUndefined();
  });
});

describe("ProjectMoveRunnerService: the write fence of the source (finding 3)", () => {
  const stopped = (t: ReturnType<typeof make>) => t.w.apps.get("a1")!.status === "STOPPED";

  it("a database that cannot be reached when it is stopped is NOT recorded as stopped, and its extra volumes are never copied", async () => {
    const t = make({ extraVolumes: VOLS });
    const { AgentOfflineException } = await import("../agent-gateway/agent-offline.exception");
    t.svc.agentWaitMs = 20;
    t.databases.stop.mockImplementation(async (_u: string, id: string) => {
      t.w.calls.push(`db.stop:${id}`);
      if (id === "d1") throw new AgentOfflineException(); // the transport failed: nothing was stopped, nothing may be recorded
      t.w.dbs.get(id)!.status = "STOPPED";
    });
    await t.svc.run("pm1");
    expect(t.w.calls.some((c) => c.startsWith("carry:"))).toBe(false);
    expect(t.w.dbs.get("d1")!.status).toBe("RUNNING");
    expect(t.databases.stop).toHaveBeenCalledWith("u1", "d1", { graceSec: 60 }); // the strict form: a delivery failure is an error
    expect(t.w.move.failureReason).toBe("agent_offline");
  });

  it("a database whose stop was acknowledged but whose container is still running is not trusted: freeze_failed, nothing copied", async () => {
    const t = make({ extraVolumes: VOLS });
    t.agentWs.sendCommand.mockImplementation(async (_s: string, script: string) =>
      script.includes("tugra_db_d1$") ? { exitCode: 0, output: "" } : script.includes("TUGRA_VX_QUIESCED") ? { exitCode: 0, output: "TUGRA_VX_QUIESCED\n" } : { exitCode: 0, output: "TUGRA_REACH 403" },
    );
    await t.svc.run("pm1");
    expect(t.w.calls.some((c) => c.startsWith("carry:"))).toBe(false);
    expect(t.w.move.failureReason).toBe("freeze_failed");
    expect((t.w.move.plan as { failureInfo?: { detail: string } }).failureInfo!.detail).toContain("could not be proven stopped");
  });

  it("the old database is only set aside (renamed, recorded) after its stop was PROVEN", async () => {
    const t = make();
    t.agentWs.sendCommand.mockImplementation(async (_s: string, script: string) =>
      script.includes("tugra_db_d1$") ? { exitCode: 0, output: "" } : script.includes("TUGRA_VX_QUIESCED") ? { exitCode: 0, output: "TUGRA_VX_QUIESCED\n" } : { exitCode: 0, output: "TUGRA_REACH 403" },
    );
    await t.svc.run("pm1");
    expect(t.w.calls).not.toContain("db.rename:d1");
    expect((t.w.move.plan as { dbs: Record<string, { setAside?: boolean }> }).dbs.d1.setAside).toBeFalsy();
  });

  it("a writer that was frozen on an earlier pass but runs AGAIN (rebooted, restart policy) is stopped again, and the data copied before is taken again", async () => {
    const t = make({
      plan: {
        frozen: ["a1"],
        dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0" } },
      },
      moveRow: { phase: "MOVING" },
    });
    t.w.apps.get("a1")!.status = "STOPPED";
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    let looks = 0;
    t.agentWs.sendCommand.mockImplementation(async (_s: string, script: string) => {
      if (script.includes("tugra_a1")) return looks++ === 0 ? { exitCode: 1, output: "TUGRA_VX_RUNNING\n" } : { exitCode: 0, output: "TUGRA_VX_QUIESCED\n" };
      return script.includes("TUGRA_VX_QUIESCED") ? { exitCode: 0, output: "TUGRA_VX_QUIESCED\n" } : { exitCode: 0, output: "TUGRA_REACH 403" };
    });
    await t.svc.run("pm1");
    expect(t.w.calls).toContain("app.stop:a1"); // stopped again
    const iStop = t.w.calls.indexOf("app.stop:a1");
    expect(t.w.calls.indexOf("backup:d1")).toBeGreaterThan(iStop); // the old backup was NOT trusted: a new one is taken
    expect(t.w.calls.indexOf("restore:d1->d1copy")).toBeGreaterThan(t.w.calls.indexOf("backup:d1"));
    expect(t.w.calls.indexOf("appmove.start:a1")).toBeGreaterThan(t.w.calls.indexOf("restore:d1->d1copy"));
    void stopped;
  });

  it("a frozen writer that is still stopped on a later pass is left alone (no second stop, no second backup)", async () => {
    const t = make({
      plan: { frozen: ["a1"], dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0" } } },
      moveRow: { phase: "MOVING" },
    });
    t.w.apps.get("a1")!.status = "STOPPED";
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    await t.svc.run("pm1");
    expect(t.w.calls).not.toContain("app.stop:a1");
    expect(t.w.calls).not.toContain("backup:d1");
  });

  it("a writer that cannot be stopped again ends the move (freeze_failed) before anything more is copied", async () => {
    const t = make({ plan: { frozen: ["a1"], dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0" } } }, moveRow: { phase: "MOVING" } });
    t.w.apps.get("a1")!.status = "STOPPED";
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    t.agentWs.sendCommand.mockImplementation(async (_s: string, script: string) => (script.includes("tugra_a1") ? { exitCode: 1, output: "TUGRA_VX_RUNNING\n" } : { exitCode: 0, output: "TUGRA_VX_QUIESCED\n" }));
    await t.svc.run("pm1");
    expect(t.w.move.failureReason).toBe("freeze_failed");
    expect(t.w.calls.some((c) => c.startsWith("appmove.start"))).toBe(false);
  });
});

describe("ProjectMoveRunnerService: a destructive step is never replayed with an unknown outcome (finding 4)", () => {
  const carryCalls = (t: ReturnType<typeof make>) => (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry.mock.calls.map((c) => c[0] as { opId: string; idx: number; onApplied?: () => Promise<void> });

  it("a volume carry is an operation: its id is written to the plan BEFORE the first dispatch and dropped once the result is recorded", async () => {
    const t = make({ extraVolumes: VOLS });
    const carry = (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry;
    const seen: Array<Record<string, string> | undefined> = [];
    carry.mockImplementation(async (i: { dstVolume: string; opId: string; onApplied?: () => Promise<void> }) => {
      t.w.calls.push(`carry:${i.dstVolume}`);
      seen.push({ ...(planOf(t.w).carryOps ?? {}) }); // what the plan said at the moment the carry was dispatched
      await i.onApplied?.();
    });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("COMPLETED");
    expect(seen).toHaveLength(2);
    expect(Object.keys(seen[0]!)).toHaveLength(1);
    expect(Object.values(seen[0]!)[0]).toMatch(/^[0-9a-f]{10}$/);
    expect(planOf(t.w).carryOps ?? {}).toEqual({}); // recorded: nothing is in flight any more
  });

  it("the apply took effect but the agent dropped before the answer: the replay carries the SAME operation id (so the target recognises it), and the volume is recorded once", async () => {
    const t = make({ extraVolumes: VOLS });
    const { VolumeCarryError: E } = await import("./project-move-volume-carry.service");
    const carry = (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry;
    let n = 0;
    carry.mockImplementation(async (i: { dstVolume: string; onApplied?: () => Promise<void> }) => {
      t.w.calls.push(`carry:${i.dstVolume}`);
      if (n++ === 0) throw new E("agent_offline"); // sent, took effect, the answer was lost
      await i.onApplied?.();
    });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("COMPLETED");
    const calls = carryCalls(t);
    expect(calls[0].opId).toBe(calls[1].opId);
    expect(calls[0].idx).toBe(calls[1].idx);
    expect(calls[2].opId).not.toBe(calls[0].opId); // the next volume is another operation
  });

  it("an apply of unknown outcome (apply_unknown) is NOT replayed: the move stops with db_volume_failed and the carry was called once", async () => {
    const t = make({ extraVolumes: VOLS });
    const { VolumeCarryError: E } = await import("./project-move-volume-carry.service");
    (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry.mockRejectedValue(new E("apply_unknown"));
    await t.svc.run("pm1");
    expect(carryCalls(t)).toHaveLength(1);
    expect(t.w.move.failureReason).toBe("db_volume_failed");
  });

  it("an earlier apply of the same operation that is still running (apply_busy) is waited for like a dropped agent, then continued", async () => {
    const t = make({ extraVolumes: VOLS });
    const { VolumeCarryError: E } = await import("./project-move-volume-carry.service");
    const carry = (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry;
    let n = 0;
    carry.mockImplementation(async (i: { dstVolume: string; onApplied?: () => Promise<void> }) => {
      t.w.calls.push(`carry:${i.dstVolume}`);
      if (n++ === 0) throw new E("apply_busy");
      await i.onApplied?.();
    });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("COMPLETED");
  });

  describe("the database restore", () => {
    const backedUp = (extra: Partial<Opts> = {}) => {
      const t = make({
        ...extra,
        plan: { frozen: ["a1"], dbs: { d1: { stage: "backed_up", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0", restoreSince: "2026-12-08T10:00:00.000Z" } } },
        moveRow: { phase: "MOVING" },
      });
      t.w.apps.get("a1")!.status = "STOPPED";
      t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
      return t;
    };

    it("a restore that already took effect (the hub died before the stage was saved) is NOT submitted again", async () => {
      const t = backedUp();
      t.w.restores.push({ databaseId: "d1copy", status: "SUCCESS" });
      await t.svc.run("pm1");
      expect(t.backups.restoreTo).not.toHaveBeenCalled();
      expect(planOf(t.w).dbs.d1.stage).toBe("source_stopped");
      expect(t.w.move.phase).toBe("COMPLETED");
    });

    it("the operation is recorded BEFORE the restore is dispatched, and a restore that finds nothing is run once", async () => {
      const t = make();
      let seenSince: unknown;
      t.backups.restoreTo.mockImplementation(async (_u: string, src: string, _b: string, tgt: string) => {
        seenSince = planOf(t.w).dbs.d1.restoreSince;
        t.w.calls.push(`restore:${src}->${tgt}`);
        t.w.restores.push({ databaseId: tgt, status: "SUCCESS" });
      });
      await t.svc.run("pm1");
      expect(seenSince).toEqual(expect.stringMatching(/^2026|^20/)); // an ISO time, already stored
      expect(t.backups.restoreTo).toHaveBeenCalledTimes(1);
    });

    it("a restore command that may still be running on the host (the agent dropped under it) is waited for, bounded, and then NOT run on top of it", async () => {
      const t = backedUp();
      t.svc.agentWaitMs = 25;
      t.agentWs.sendCommand.mockImplementation(async (_s: string, script: string) => (script.includes("docker exec") ? { exitCode: 1, output: "TUGRA_VX_RUNNING\n" } : { exitCode: 0, output: "TUGRA_VX_QUIESCED\n" }));
      await t.svc.run("pm1");
      expect(t.backups.restoreTo).not.toHaveBeenCalled();
      expect(t.w.move.failureReason).toBe("db_restore_failed");
    });

    it("once the host is quiet, an unfinished restore (a FAILED row, no success) is run again", async () => {
      const t = backedUp();
      let probes = 0;
      t.agentWs.sendCommand.mockImplementation(async (_s: string, script: string) => (script.includes("docker exec") && probes++ < 2 ? { exitCode: 1, output: "TUGRA_VX_RUNNING\n" } : { exitCode: 0, output: "TUGRA_VX_QUIESCED\n" }));
      await t.svc.run("pm1");
      expect(probes).toBeGreaterThanOrEqual(3);
      expect(t.backups.restoreTo).toHaveBeenCalledTimes(1);
    });

    it("the undo reuses the backup it already took and looks for its restore before running it again", async () => {
      const t = make({
        plan: {
          ownerRollback: true,
          frozen: ["a1"],
          dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0" } },
          apps: { a1: { stage: "redeployed", moveId: "mv-a1", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true }, a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false } },
          undo: { apps: {}, dbs: { d1: { stage: "pending", backupId: "b-undo", restoreSince: "2026-12-08T11:00:00.000Z" } } },
        },
        moveRow: { phase: "ROLLING_BACK", failureReason: "app_move_failed" },
      });
      t.w.apps.get("a1")!.serverId = "s2";
      t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
      t.w.links.length = 0;
      t.w.links.push({ id: "l9", appId: "a1", databaseId: "d1copy", envVar: "DATABASE_URL" });
      t.w.appMoves.set("mv-a1", { id: "mv-a1", phase: "COMPLETED", plan: {} });
      t.w.restores.push({ databaseId: "d1", status: "SUCCESS" }); // the restore back into the source already happened
      await t.svc.run("pm1");
      expect(t.backups.backupNow).not.toHaveBeenCalled(); // "b-undo" is reused
      expect(t.backups.restoreTo).not.toHaveBeenCalled(); // and nothing is restored over the restored source
      expect(t.w.move.phase).toBe("ROLLED_BACK");
    });
  });
});

describe("ProjectMoveRunnerService: one absolute freeze deadline and the project owns its apps' archives (findings 6 and 7)", () => {
  it("the writers' freeze gets ONE absolute deadline when the copy begins, kept in the plan", async () => {
    const t = make();
    t.svc.freezeBudgetMs = 60_000;
    const before = Date.now();
    await t.svc.run("pm1");
    const until = new Date(planOf(t.w).freezeUntil!).getTime();
    expect(until).toBeGreaterThanOrEqual(before + 60_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("a backup that fails for a reason a wait could heal is NOT tried again once the freeze deadline has passed: the move rolls back with `timeout`", async () => {
    const t = make();
    t.svc.freezeBudgetMs = 5;
    t.backups.backupNow.mockImplementation(async (_u: string, id: string) => {
      t.w.calls.push(`backup:${id}`);
      await new Promise((r) => setTimeout(r, 20));
      return { id: "b1", status: "FAILED", errorTail: "curl: (28) Operation timed out" };
    });
    await t.svc.run("pm1");
    expect(t.w.calls.filter((c) => c === "backup:d1")).toHaveLength(1);
    expect(t.w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "timeout" });
    expect(t.w.calls).toContain("app.start:a1"); // the writers run again
  });

  it("a backup that is still running when the deadline comes (the command's own timer is 24 h) is given up on: the writers are not held for it", async () => {
    const t = make();
    t.svc.freezeBudgetMs = 30;
    t.backups.backupNow.mockImplementation(() => new Promise(() => undefined));
    const t0 = Date.now();
    await t.svc.run("pm1");
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(t.w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "timeout" });
    expect(t.w.calls).toContain("app.start:a1");
  });

  it("waiting for a dropped agent never outlasts the freeze deadline either", async () => {
    const t = make();
    const { AgentOfflineException } = await import("../agent-gateway/agent-offline.exception");
    let down = false;
    t.agentWs.isOnline.mockImplementation(() => !down);
    t.svc.agentWaitMs = 60_000; // would wait a minute...
    t.svc.freezeBudgetMs = 30; // ...but the freeze is over in 30 ms
    t.backups.backupNow.mockImplementation(async () => {
      down = true;
      throw new AgentOfflineException();
    });
    const t0 = Date.now();
    await t.svc.run("pm1");
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(t.w.move.failureReason).toBe("agent_offline");
  });

  it("every volume carry is handed the freeze deadline, so none of its parts can run past it", async () => {
    const t = make({ extraVolumes: VOLS });
    const carry = (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry;
    await t.svc.run("pm1");
    const calls = carry.mock.calls.map((c) => c[0] as { deadlineMs?: number });
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.deadlineMs === new Date(planOf(t.w).freezeUntil!).getTime())).toBe(true);
  });

  it("every app move the project starts is created AS the project's child (in the same insert, not marked afterwards)", async () => {
    const t = make();
    await t.svc.run("pm1");
    const calls = t.appMoves.start.mock.calls as unknown as Array<[string, string, unknown, { parentId?: string }]>;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.every((c) => c[3]?.parentId === "pm1")).toBe(true);
  });

  it("the owner's undo creates its moves back as the project's children too", async () => {
    const t = make({
      plan: {
        ownerRollback: true,
        frozen: ["a1"],
        dbs: {},
        apps: { a1: { stage: "redeployed", moveId: "mv-a1", links: [], hadDbNetwork: false, wasRunning: true }, a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false } },
      },
      moveRow: { phase: "ROLLING_BACK", failureReason: "app_move_failed" },
    });
    t.w.apps.get("a1")!.serverId = "s2";
    t.w.appMoves.set("mv-a1", { id: "mv-a1", phase: "COMPLETED", plan: {} });
    await t.svc.run("pm1");
    const back = (t.appMoves.start.mock.calls as unknown as Array<[string, string, { targetServerId: string }, { parentId?: string }]>).find((c) => c[2].targetServerId === "s1");
    expect(back?.[3]).toEqual({ parentId: "pm1" });
  });
});

describe("ProjectMoveRunnerService: the owner's undo has its own deadline (finding: undo inherits the expired freeze)", () => {
  const undoable = (extra: Partial<Opts> = {}) => {
    const t = make({
      ...extra,
      plan: {
        ownerRollback: true,
        frozen: ["a1", "a2"],
        // the forward copy's freeze ended long ago
        freezeUntil: "2026-01-01T00:00:00.000Z",
        dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0" } },
        apps: {
          a1: { stage: "redeployed", moveId: "mv-a1", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true },
          a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false },
        },
      },
      moveRow: { phase: "ROLLING_BACK", failureReason: "app_move_failed" },
    });
    t.w.apps.get("a1")!.serverId = "s2";
    t.w.apps.get("a2")!.status = "STOPPED";
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    t.w.links.length = 0;
    t.w.links.push({ id: "l9", appId: "a1", databaseId: "d1copy", envVar: "DATABASE_URL" });
    t.w.appMoves.set("mv-a1", { id: "mv-a1", phase: "COMPLETED", plan: {} });
    return t;
  };

  it("sets its own absolute deadline BEFORE it stops anything, and never uses the forward copy's (long past) one for the volume carry back", async () => {
    const t = undoable({ extraVolumes: VOLS });
    let atFirstStop: string | undefined;
    t.apps.stop.mockImplementation(async (_u: string, id: string) => {
      atFirstStop ??= planOf(t.w).undoUntil;
      t.w.calls.push(`app.stop:${id}`);
      t.w.apps.get(id)!.status = "STOPPED";
    });
    const carry = (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry;
    await t.svc.run("pm1");
    expect(atFirstStop).toEqual(expect.stringMatching(/^20\d\d-/));
    expect(new Date(atFirstStop!).getTime()).toBeGreaterThan(Date.now());
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    const calls = carry.mock.calls.map((c) => c[0] as { deadlineMs?: number });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.deadlineMs === new Date(atFirstStop!).getTime())).toBe(true); // the undo's, not the expired 2026-01-01 one
  });

  it("when the undo's own deadline passes it stops at a stage boundary as rollback_incomplete (the writers are listed as still down) and pressing Undo again gets a fresh deadline and finishes", async () => {
    const t = undoable();
    t.svc.undoBudgetMs = 1;
    t.apps.stop.mockImplementation(async (_u: string, id: string) => {
      t.w.calls.push(`app.stop:${id}`);
      t.w.apps.get(id)!.status = "STOPPED";
      await new Promise((r) => setTimeout(r, 5)); // the stop takes longer than the whole budget
    });
    await t.svc.run("pm1");
    expect(t.w.move).toMatchObject({ phase: "FAILED", failureReason: "rollback_incomplete" });
    expect(t.w.calls.some((c) => c.startsWith("appmove.start"))).toBe(false); // nothing further was started past the deadline
    // the owner presses Undo again (what ProjectMovesService.rollback does): a fresh deadline, the stages kept
    t.svc.undoBudgetMs = 6 * 3600_000;
    const plan = planOf(t.w);
    delete plan.undoUntil;
    Object.assign(t.w.move, { phase: "ROLLING_BACK", ownerId: null, plan });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
  });

  it("a restore into the original database that is still running when the undo's deadline comes is given up on (the writers are not held for it)", async () => {
    const t = undoable();
    t.svc.undoBudgetMs = 40;
    t.backups.restoreTo.mockImplementation(() => new Promise(() => undefined));
    // an app wrote to the copy: the source has to be brought up to date from it
    (planOf(t.w) as { apps: Record<string, { stage: string }> }).apps.a1.stage = "redeployed";
    const t0 = Date.now();
    await t.svc.run("pm1");
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(t.w.move).toMatchObject({ phase: "FAILED", failureReason: "rollback_incomplete" });
  });
});

describe("ProjectMoveRunnerService: a restore or a copy cannot outrun the freeze deadline (finding 6)", () => {
  it("a database restore that is still running when the freeze deadline comes is given up on: the move rolls back with `timeout`", async () => {
    const t = make({
      plan: { frozen: ["a1"], dbs: { d1: { stage: "backed_up", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0" } } },
      moveRow: { phase: "MOVING" },
    });
    t.w.apps.get("a1")!.status = "STOPPED";
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    t.svc.freezeBudgetMs = 40;
    t.backups.restoreTo.mockImplementation(() => new Promise(() => undefined));
    const t0 = Date.now();
    await t.svc.run("pm1");
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(t.w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "timeout" });
  });
});

