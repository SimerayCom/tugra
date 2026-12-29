import { DeadlinePassedError } from "../backups/backup-runner.service";
import { FenceError } from "./db-fence-other";
import { ProjectMoveRunnerService, StepError } from "./project-move-runner.service";
import { VolumeCarryError } from "./project-move-volume-carry.service";
import { ImageCarryError } from "../image-carry/image-carry.service";
import { MoveAbort } from "../app-moves/app-move-runner.service";
import { parsePlan, type StoredPlan } from "./project-move-state";
import { DbMoveService } from "./db-move.service";
import { DbMoveFailure } from "./db-consistency-run";
import type { ProjectMoveConsistencyDb } from "@tugra/shared";

const CANARY = "pw-canary-7c1e";
/** What the comparison of a cluster with one small database answers when nothing differs. */
const hexOf = (x: string): string => Buffer.from(x, "utf8").toString("hex");
const ALIKE_DBS = [{ database: "app", state: "ok" as const, tablesFull: 1, tablesSampled: 0, rows: 3, tables: [] }];
type Row = Record<string, unknown>;

interface World {
  /** The fake server's transfer byte counter (see the TUGRA_XFER_BYTES answer). */
  xferNow?: number;
  move: Row;
  apps: Map<string, Row>;
  dbs: Map<string, Row>;
  links: Array<{ id: string; appId: string; databaseId: string; envVar: string; dbIndex?: number }>;
  appMoves: Map<string, Row>;
  deployLooks: Record<string, number>;
  restores: Array<{ databaseId: string; status: string; errorTail?: string }>;
  calls: string[];
  /** The published host port each database had when it was started. */
  provisionedPort: Map<string, unknown>;
  /** Every start of a database with the published port it had then, in order. */
  portsAt: Array<[string, unknown]>;
  /** What the stored plan said about the copy's writable state at the moment the copy was opened to its clients (its fence lifted). */
  writableAtOpen?: boolean;
  audits: Array<{ action: string; meta?: Record<string, unknown> }>;
  /** What `docker inspect` says about each database container (the instance a stop was proven for); a test changes it to model a restart. */
  ci: Record<string, { id: string; startedAt: string; finishedAt: string }>;
  /** A database container whose name contains this is not found stopped by the second look (its stop cannot be proven). */
  failQuiesce?: string;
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
  items?: "linked" | "plain" | "config-only" | "dbonly";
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
  prebuild?: { failApp?: string; cancelApp?: string; /** The pre-build carries its image to the target in two parts (a source-built image). */ carry?: boolean };
  /** Give the runner the app-move runner too (the deferred domain work of a writer's move), and what each child move recorded of its own stop and serve. */
  appRunner?: boolean;
  /** The redeploy of a frozen writer answers a QUEUED deployment; it then ends as `ends` after `polls` looks (or never), and the app runs afterwards unless `running` is false. */
  queuedDeploy?: { ends: "SUCCESS" | "FAILED" | "never"; polls?: number; running?: boolean };
  childTimes?: Record<string, { sourceStoppedAt?: string; targetServedAt?: string }>;
  /** The source database's backup settings. */
  dbBackups?: Row;
  /** Run the runner with the database extras (point-in-time recovery on the copy), and how those steps behave. */
  extras?: { enableFails?: string; baseFails?: boolean; noCapability?: boolean; /** What the comparison of the two clusters answers (default: nothing differs); an Error is thrown as the comparison's own failure. */ consistency?: () => ProjectMoveConsistencyDb[] | Error;
    /** The extensions the source's main database has (name version schema), and how creating them on the copy goes. */
    exts?: string[];
    createExt?: { exitCode: number; output: string };
    /** The cluster's roles per server (login included), and what applying the stored globals answers. */
    roles?: (serverId: string) => string[];
    /** A role whose facts differ on the target (the copy): which of attributes, memberships, password, settings. */
    roleDiffers?: Record<string, "attributes" | "memberships" | "password" | "settings">;
    globals?: { exitCode: number; output: string };
    /** The fence script of this side fails (exit 6). */
    fenceFails?: "source" | "target";
    /** The source's fence no longer holds when it is checked again (right before the copy opens, and before the cutover). */
    holdsFails?: boolean | "cutover";
    /** `databases.rename` fails (the step that sets the source aside). */
    renameFails?: boolean;
    /** Moving a never-deployed database to another server clears its port and THEN fails (the window between the two writes of the real one). */
    moveFailsAfterClearing?: boolean;
    /** The dump and the restore take this long (ms) and the byte counter reads these values, one per look. */
    slow?: { ms: number; bytes: number[] };
  };
  /** The write fence of the source database: raised ok, refused, or lapsed (it was up, the server says it no longer is). */
  fence?: "ok" | "fail" | "lapsed" | "lost" | "lost_later" | "fail_after_prepare" | "until_stopped";
  /** The dump and the restore run for a while (they are asked about their bytes meanwhile); the dump's errorTail when it fails. */
  slowTransfer?: boolean;
  backupErrorTail?: string;
  restoreErrorTail?: string;
  /** Give the runner the step that makes a replica-set member's copy a standalone. */
  copyPrep?: boolean;
  /** What the check of the provisioned copy's real server version answers (null = it can take the data). */
  copyVersion?: string | null;
  /** What the comparison of the restored copy with the source finds (absent = the engine has no such check). */
  consistency?: "ok" | "estimated" | "mismatch" | "unavailable" | "throws";
  /** The variable NAMES of an app: `nth` counts the reads of that app (0 = before the move, 1 = after). Gives the apps service its envKeyNames. */
  envKeys?: (appId: string, nth: number) => string[] | null;
  /** App-scoped log drains, uptime monitors (the runner's verification looks them up). */
  logDrains?: Array<{ appId: string; serverId: string }>;
  monitors?: Array<{ appId: string; target: string }>;
}

function make(o: Opts = {}) {
  const w: World = { move: {}, apps: new Map(), dbs: new Map(), links: [], appMoves: new Map(), deployLooks: {}, restores: [], calls: [], provisionedPort: new Map(), portsAt: [], audits: [], ci: {} };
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
  if (kind === "dbonly") items.splice(1, 2);
  const plan: StoredPlan = {
    v: 1,
    acks: {} as never,
    repointDns: false,
    confirmName: "proj",
    dbs: { d1: { stage: "pending", configOnly: kind === "config-only", oldName: "main" } },
    apps: kind === "dbonly" ? {} : { a1: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false }, a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false } },
    frozen: [],
    targetIp: "5.6.7.8",
    warnings: [],
    ...o.plan,
  };
  w.move = { id: "pm1", teamId: "t1", actorId: "u1", projectId: "p1", sourceServerId: "s1", targetServerId: "s2", phase: "QUEUED", plan, items, retainDays: 7, repointDns: false, archiveUntil: null, failureReason: null, cancelRequested: o.cancel === true, ownerId: o.ownerId ?? null, heartbeatAt: null, startedAt: null, finishedAt: null, createdAt: new Date(), ...o.moveRow };

  let seq = 0;
  const reads = new Map<string, number>();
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
      count: jest.fn(async ({ where }: { where: { appId?: string | { notIn: string[] }; databaseId?: string; app?: { status: string } } }) =>
        w.links.filter(
          (l) =>
            (!where.appId || (typeof where.appId === "string" ? l.appId === where.appId : !where.appId.notIn.includes(l.appId))) &&
            (!where.databaseId || l.databaseId === where.databaseId) &&
            (!where.app || (w.apps.get(l.appId) as { status?: string } | undefined)?.status === where.app.status),
        ).length,
      ),
    },
    appMove: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (w.appMoves.get(where.id) ? { ...w.appMoves.get(where.id) } : null)),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Row }) => void Object.assign(w.appMoves.get(where.id) ?? {}, data)),
      findMany: jest.fn(async () => [...w.appMoves.values()].map((m) => ({ ...m }))),
    },
    database: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (w.dbs.get(where.id) ? { ...w.dbs.get(where.id) } : null)),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Row }) => void Object.assign(w.dbs.get(where.id)!, data)),
      // the access check: every database keeps its backups in one S3 storage unless a test says it has none
      findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id, name: (w.dbs.get(id) as { name?: string } | undefined)?.name ?? id, backupDestinationId: o.noStorage ? null : "dest1" })),
      ),
    },
    backupDestination: { findMany: jest.fn(async () => [{ id: "dest1", type: "S3", s3Endpoint: "https://s3.example.test" }]) },
    backup: { findUnique: jest.fn(async () => ({ filename: "f.dump.gz", destinationId: "dest1", databaseId: "d1", sizeBytes: BigInt(1000) })) },
    restore: { findFirst: jest.fn(async ({ where }: { where: { databaseId: string; status?: string } }) => w.restores.find((r) => r.databaseId === where.databaseId && (where.status === undefined || r.status === where.status)) ?? null) },
    ...(o.queuedDeploy
      ? {
          deployment: {
            findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
              const appId = where.id.replace("dep-", "");
              const q = o.queuedDeploy!;
              const looks = (w.deployLooks[where.id] = (w.deployLooks[where.id] ?? 0) + 1);
              if (q.ends === "never" || looks <= (q.polls ?? 2)) return { id: where.id, status: looks === 1 ? "QUEUED" : "RUNNING" };
              if (q.ends === "SUCCESS" && !w.calls.includes(`deployment.success:${appId}`)) {
                w.calls.push(`deployment.success:${appId}`);
                if (q.running !== false) w.apps.get(appId)!.status = "RUNNING";
              }
              return { id: where.id, status: q.ends };
            }),
          },
        }
      : {}),
    ...(o.logDrains ? { logDrain: { findMany: jest.fn(async () => o.logDrains) } } : {}),
    ...(o.monitors ? { monitor: { findMany: jest.fn(async () => o.monitors) } } : {}),
  };
  const audit = { log: jest.fn(async (a: { action: string; meta?: Row }) => void w.audits.push(a)) };
  const agentWs = {
    isOnline: jest.fn(() => o.online !== false),
    sendCommand: jest.fn(async (serverId: string, cmd: string) => {
      if (cmd.includes("TUGRA_CI")) {
        const id = /tugra_db_([A-Za-z0-9]+)/.exec(cmd)?.[1] ?? "";
        const row = w.dbs.get(id);
        if (!row) return { exitCode: 0, output: "TUGRA_CI none\n" };
        const c = (w.ci[id] ??= { id: `cid-${id}`, startedAt: "2026-12-09T10:00:00Z", finishedAt: "2026-12-09T11:00:00Z" });
        const running = row.status === "RUNNING";
        return { exitCode: 0, output: `TUGRA_CI ${c.id} ${running} ${c.startedAt} ${running ? "0001-01-01T00:00:00Z" : c.finishedAt}\n` };
      }
      if (w.failQuiesce && cmd.includes("TUGRA_VX_QUIESCED") && cmd.includes(w.failQuiesce)) return { exitCode: 1, output: "TUGRA_VX_RUNNING\n" };
      // the proof that a writer / database is stopped (a second look after the stop)
      if (cmd.includes("TUGRA_VX_QUIESCED")) return { exitCode: 0, output: "TUGRA_VX_QUIESCED\n" };
      if (cmd.includes("TUGRA_FENCE_HOLDS")) {
        w.calls.push(`holds:${serverId}`);
        const nth = w.calls.filter((c) => c === "holds:s1").length;
        if (serverId === "s1" && (o.extras?.holdsFails === true || (o.extras?.holdsFails === "cutover" && nth >= 2))) return { exitCode: 9, output: `TUGRA_FENCE_SOCKET 40 ${CANARY}` };
        return { exitCode: 0, output: "TUGRA_FENCE_HOLDS\n" };
      }
      if (cmd.includes("tugra-move-fence")) {
        const un = cmd.includes("TUGRA_UNFENCED");
        w.calls.push(`${un ? "unfence" : "fence"}:${serverId}`);
        if (un && serverId === "s2" && w.writableAtOpen === undefined) w.writableAtOpen = parsePlan(w.move.plan).dbs.d1?.targetWritable === true;
        if (!un && ((o.extras?.fenceFails === "source" && serverId === "s1") || (o.extras?.fenceFails === "target" && serverId === "s2"))) return { exitCode: 6, output: `TUGRA_FENCE_BUSY 2 ${CANARY}` };
        return { exitCode: 0, output: un ? "TUGRA_UNFENCED\n" : "TUGRA_FENCED\n" };
      }
      if (cmd.includes("TUGRA_MAIN_SIZE")) return { exitCode: 0, output: "TUGRA_MAIN_SIZE 1000" };
      if (cmd.includes("TUGRA_XFER_BYTES") && o.slowTransfer) return { exitCode: 0, output: `TUGRA_XFER_BYTES ${cmd.includes("d1") ? 4_200_000 : 0}\n` };
      // ONE counter on the server, read by two watchers: the step's progress probe (xfer-progress.ts, `__sum`) moves it to its next
      // value; the runner's display probe (db-transfer-progress.ts) only reads it. A read never takes a value away from the other watcher.
      if (cmd.includes("TUGRA_XFER_BYTES") && cmd.includes("__sum")) {
        w.xferNow = o.extras?.slow?.bytes.shift() ?? w.xferNow ?? 0;
        return { exitCode: 0, output: `TUGRA_XFER_BYTES ${w.xferNow}` };
      }
      if (cmd.includes("TUGRA_XFER_BYTES")) return { exitCode: 0, output: `TUGRA_XFER_BYTES ${w.xferNow ?? 0}` };
      if (cmd.includes("TUGRA_RD ")) {
        const names = o.extras?.roles?.(serverId) ?? [];
        const digest = (role: string, what: string): string => (serverId === "s2" && o.extras?.roleDiffers?.[role] === what ? "b" : "a").repeat(32);
        return { exitCode: 0, output: `${names.map((r) => `TUGRA_RD ${hexOf(r)} ${digest(r, "attributes")} ${digest(r, "memberships")} ${digest(r, "password")} ${digest(r, "settings")}`).join("\n")}\nTUGRA_RDS ${names.length}\n` };
      }
      if (cmd.includes("TUGRA_ROLE ")) {
        const names = o.extras?.roles?.(serverId) ?? [];
        return { exitCode: 0, output: `${names.map((r) => `TUGRA_ROLE ${hexOf(r)}`).join("\n")}\nTUGRA_ROLES ${names.length}\n` };
      }
      if (cmd.includes("TUGRA_GLOBALS")) {
        w.calls.push(`globals:${serverId}`);
        return o.extras?.globals ?? { exitCode: 0, output: "TUGRA_GLOBALS errors=0" };
      }
      if (cmd.includes("pg_available_extensions")) {
        w.calls.push(`ext.create:${serverId}`);
        return o.extras?.createExt ?? { exitCode: 0, output: "TUGRA_EXT_READY 1" };
      }
      // the inspect protocol (database list, one database's catalog), as far as the extension step reads it: one database "app" with the extensions the test names
      if (cmd.includes("TUGRA_DBTOTAL")) return { exitCode: 0, output: `TUGRA_DBTOTAL 1\nTUGRA_D ${hexOf("app")} 1 0\nTUGRA_END 1\n` };
      if (cmd.includes("TUGRA_C ")) {
        const xs = (o.extras?.exts ?? []).map((e) => e.split(" "));
        return { exitCode: 0, output: `TUGRA_C ${"a".repeat(32)}\n${xs.map(([n, v, sc]) => `TUGRA_X ${hexOf(n)} ${hexOf(v)} ${hexOf(sc)}`).join("\n")}\nTUGRA_END ${xs.length + 1}\n` };
      }
      return { exitCode: 0, output: o.storageUnreachable ? "TUGRA_REACH 000" : "TUGRA_REACH 403" };
    }),
    isCapabilityGranted: jest.fn(async () => !o.extras?.noCapability),
  };
  const apps = {
    stop: jest.fn(async (_u: string, id: string) => { w.calls.push(`app.stop:${id}`); w.apps.get(id)!.status = "STOPPED"; }),
    start: jest.fn(async (_u: string, id: string) => { w.calls.push(`app.start:${id}`); w.apps.get(id)!.status = "RUNNING"; }),
    deploy: jest.fn(async (_u: string, id: string) => {
      w.calls.push(`app.deploy:${id}`);
      if (o.queuedDeploy) {
        w.apps.get(id)!.status = "STOPPED"; // queued: nothing runs yet
        return { id: `dep-${id}`, status: "QUEUED" };
      }
      w.apps.get(id)!.status = o.appStaysStopped ? "STOPPED" : "RUNNING";
      return undefined;
    }),
    ...(o.envKeys
      ? {
          envKeyNames: jest.fn(async (id: string) => {
            const nth = reads.get(id) ?? 0;
            reads.set(id, nth + 1);
            return o.envKeys!(id, nth);
          }),
        }
      : {}),
  };
  const links = {
    remove: jest.fn(async (_u: string, appId: string, linkId: string) => { w.calls.push(`link.remove:${appId}:${linkId}`); w.links = w.links.filter((l) => l.id !== linkId); }),
    create: jest.fn(async (_u: string, appId: string, i: { databaseId: string; envVar: string; dbIndex?: number }) => {
      w.calls.push(`link.create:${appId}:${i.databaseId}:${i.envVar}`);
      w.links.push({ id: `l${++seq + 10}`, appId, databaseId: i.databaseId, envVar: i.envVar, ...(i.dbIndex ? { dbIndex: i.dbIndex } : {}) });
      w.apps.get(appId)!.dbNetwork = true;
    }),
  };
  const appMoves = {
    cancel: jest.fn(async (_u: string, appId: string, moveId: string) => void w.calls.push(`appmove.cancel:${appId}:${moveId}`)),
    start: jest.fn(async (_u: string, appId: string, i: { targetServerId: string; confirmName: string }, _opts?: { parentId?: string; deferDomains?: boolean }) => {
      w.calls.push(`appmove.start:${appId}`);
      if (i.confirmName !== w.apps.get(appId)!.name) throw new Error("confirm");
      const phase = o.appMovePhase?.[appId] ?? "COMPLETED";
      const id = `mv-${appId}`;
      w.appMoves.set(id, { id, phase, plan: { domain: { to: `${appId}.sslip.io` }, ...(o.childTimes?.[appId] ?? {}) } });
      if (phase === "COMPLETED") w.apps.get(appId)!.serverId = i.targetServerId;
      return { moveId: id, phase: "QUEUED" };
    }),
  };
  const databases = {
    clone: jest.fn(async (_u: string, id: string, i: { name: string }) => {
      w.calls.push(`db.clone:${id}`);
      const nid = "d1copy";
      w.dbs.set(nid, { id: nid, name: i.name, status: "NEW", serverId: w.dbs.get(id)!.serverId, image: w.dbs.get(id)!.image, engine: w.dbs.get(id)!.engine });
      return { id: nid };
    }),
    // moving a database to another server clears its published port, as the real one does
    moveToServer: jest.fn(async (_u: string, id: string, server: string) => { w.calls.push(`db.moveToServer:${id}:${server}`); w.dbs.get(id)!.serverId = server; w.dbs.get(id)!.hostPort = null; if (o.extras?.moveFailsAfterClearing && server === "s2") throw new Error("the hub failed after the row moved"); }),
    provision: jest.fn(async (_u: string, id: string) => { w.calls.push(`db.provision:${id}`); w.provisionedPort.set(id, w.dbs.get(id)!.hostPort); w.portsAt.push([id, w.dbs.get(id)!.hostPort]); const s = o.failProvision ? "FAILED" : "RUNNING"; w.dbs.get(id)!.status = s; return { status: s }; }),
    stop: jest.fn(async (_u: string, id: string) => { w.calls.push(`db.stop:${id}`); w.dbs.get(id)!.status = "STOPPED"; }),
    rename: jest.fn(async (_u: string, id: string, name: string) => { w.calls.push(`db.rename:${id}`); if (o.extras?.renameFails && name.includes("before move")) throw new Error("rename failed"); w.dbs.get(id)!.name = name; }),
    remove: jest.fn(async (_u: string, id: string) => { w.calls.push(`db.remove:${id}`); w.dbs.delete(id); }),
  };
  const backups = {
    setSchedule: jest.fn(async (_u: string, id: string, cfg: Row) => {
      w.calls.push(`schedule:${id}:${cfg.enabled ? `on:${cfg.cron ?? cfg.intervalHours}:${cfg.retention}:${cfg.destinationId}` : "off"}`);
      const r = w.dbs.get(id);
      if (r) Object.assign(r, { backupEnabled: cfg.enabled, ...(cfg.enabled ? { backupCron: cfg.cron ?? null, backupIntervalHours: cfg.intervalHours ?? null, backupRetention: cfg.retention, backupDestinationId: cfg.destinationId ?? null } : {}) });
    }),
    setVerifySchedule: jest.fn(async (_u: string, id: string, cfg: Row) => {
      w.calls.push(`verify:${id}:${cfg.enabled ? `on:${cfg.cron}` : "off"}`);
      const r = w.dbs.get(id);
      if (r) Object.assign(r, { verifyEnabled: cfg.enabled, ...(cfg.enabled ? { verifyCron: cfg.cron ?? null, verifyIntervalHours: cfg.intervalHours ?? null } : {}) });
    }),
    baseBackupNow: jest.fn(async (_u: string, id: string) => { w.calls.push(`basebackup:${id}`); return { status: o.extras?.baseFails ? "FAILED" : "SUCCESS" }; }),
    setBaseBackupSchedule: jest.fn(async (_u: string, id: string, cfg: Row) => {
      w.calls.push(`basesched:${id}:${cfg.enabled ? `on:${cfg.cron ?? cfg.intervalHours}` : "off"}`);
      const r = w.dbs.get(id);
      if (r) Object.assign(r, { baseBackupEnabled: cfg.enabled, ...(cfg.enabled ? { baseBackupCron: cfg.cron ?? null, baseBackupIntervalHours: cfg.intervalHours ?? null } : {}) });
    }),
    backupNow: jest.fn(async (_u: string, id: string) => {
      w.calls.push(`backup:${id}`);
      if (o.extras?.slow) await new Promise((r) => setTimeout(r, o.extras!.slow!.ms));
      if (o.slowTransfer) {
        await new Promise((r) => setTimeout(r, 60));
        w.calls.push(`during-backup:${JSON.stringify(((w.move.items as Array<{ refId: string; bytes?: unknown }>).find((i) => i.refId === id) ?? {}).bytes ?? null)}`);
      }
      return { id: "b1", status: o.failBackup ? "FAILED" : "SUCCESS", errorTail: o.backupErrorTail } as { id: string; status: string; errorTail?: string };
    }),
    restoreTo: jest.fn(async (_u: string, src: string, _b: string, tgt: string) => {
      w.calls.push(`restore:${src}->${tgt}`);
      if (o.extras?.slow) await new Promise((r) => setTimeout(r, o.extras!.slow!.ms));
      if (o.slowTransfer) {
        await new Promise((r) => setTimeout(r, 60));
        w.calls.push(`during-restore:${JSON.stringify(((w.move.items as Array<{ refId: string; bytes?: unknown }>).find((i) => i.refId === src) ?? {}).bytes ?? null)}`);
      }
      if (o.failRestore) {
        w.restores.push({ databaseId: tgt, status: "FAILED", errorTail: o.restoreErrorTail });
        throw new Error(`pg said ${CANARY}`);
      }
      w.restores.push({ databaseId: tgt, status: "SUCCESS" });
    }),
  };
  const carry = { carry: jest.fn(async (i: { dstVolume: string }) => { w.calls.push(`carry:${i.dstVolume}`); if (o.failCarry) throw new VolumeCarryError("pack_failed"); }) };
  const images = {
    ensureOnTarget: jest.fn(async (i: { ref: string; srcServerId: string; dstServerId: string; onProgress?: (d: number, t: number, b: number) => void }) => {
      w.calls.push(`image.carry:${i.ref}:${i.srcServerId}->${i.dstServerId}`);
      // a real part takes seconds to cross: the runner has written the first part's progress before the second arrives
      i.onProgress?.(1, 2, 500);
      await new Promise((r) => setTimeout(r, 0));
      i.onProgress?.(2, 2, 1000);
      if (o.imageFail) throw new ImageCarryError(o.imageFail, `worded reason for ${i.ref}`);
      return { transferred: true, imageId: "sha256:x", sizeBytes: 1 };
    }),
  };
  const lease = { bootId: "boot1" };
  const appMoveRunner = o.prebuild || o.appRunner
    ? {
        startWarmBuild: jest.fn((m: { id: string }) => void w.calls.push(`warm:${m.id}:${w.move.phase}`)),
        finishDeferredDomains: jest.fn(async (moveId: string, opts?: { notServing?: boolean }) => void w.calls.push(`domains:${moveId}${opts?.notServing ? ":notserving" : ""}`)),
        stagePrebuild: jest.fn(async (appId: string, _src: string, _dst: string, _staging: string, _idx: number, onStaged?: (tags: string[]) => Promise<void> | void, onCarry?: (d: number, t: number, b: number) => void) => {
          w.calls.push(`prebuild:${appId}`);
          // what the screen reads while this app's image is being made, and then while it travels
          const shown = () => JSON.stringify(parsePlan(w.move.plan).apps[appId]?.progress ?? null);
          w.calls.push(`prebuild.progress:${appId}:${shown()}`);
          if (o.prebuild?.carry) {
            onCarry?.(1, 2, 500);
            await new Promise((r) => setTimeout(r, 0));
            await new Promise((r) => setTimeout(r, 0));
            w.calls.push(`prebuild.carrying:${appId}:${shown()}`);
            onCarry?.(2, 2, 1000);
          }
          if (o.prebuild?.cancelApp === appId) {
            w.move.cancelRequested = true;
            throw new MoveAbort("cancelled", "PRECHECK");
          }
          if (o.prebuild?.failApp === appId) throw new MoveAbort("prebuild_failed", "PRECHECK", "the build ran out of memory on small (3.8 GB RAM) | nest build | signal SIGKILL");
          await onStaged?.([`localhost/tugra-exact/app-${appId}:aaaaaaaaaaaa`]); // the tag staging put on the target
          return "built" as const;
        }),
        // the tags staging created on the target: removed (and only those) when the project move is rolled back
        dropStagedCarry: jest.fn(async (dstServerId: string, tags: string[]) => void w.calls.push(`dropcarry:${dstServerId}:${tags.join(",")}`)),
      }
    : undefined;
  const pitr = {
    enable: jest.fn(async (_u: string, id: string) => {
      w.calls.push(`pitr.enable:${id}`);
      if (o.extras?.enableFails) throw new Error(o.extras.enableFails);
      Object.assign(w.dbs.get(id)!, { pitrEnabled: true, pitrEnabledAt: new Date() });
    }),
  };
  const dbx = o.extras ? new DbMoveService(prisma as never, audit as never, agentWs as never, pitr as never, backups as never, { toSpec: (row: { id: string }) => ({ id: row.id, engine: "POSTGRES", credentials: { username: "tugra", password: CANARY, database: "app" } }), destinationSpecById: async () => ({ type: "S3", s3: { endpoint: "https://s3.example.test", bucket: "b", region: "r", accessKey: "a", secretKey: "s", prefix: null }, encryption: { enabled: false, key: "" } }) } as never, databases as never) : undefined;
  const summary = { objects: 3, exactObjects: o.consistency === "estimated" ? 2 : 3, estimatedObjects: o.consistency === "estimated" ? 1 : 0, rows: 120, schemaChecked: true, usersChecked: true, users: 2, definersRewritten: 1 };
  const otherConsistency = o.consistency
    ? {
        check: jest.fn(async (src: string, dst: string) => {
          w.calls.push(`consistency:${src}->${dst}`);
          if (o.consistency === "throws") throw new Error(`boom ${CANARY}`);
          const bad = o.consistency === "mismatch";
          const gone = o.consistency === "unavailable";
          return {
            ok: !bad && !gone,
            countsOk: !bad && !gone,
            schemaOk: !gone,
            usersOk: !gone,
            unavailable: gone,
            summary,
            mismatches: bad ? ["table orders: 12 rows on the source, 11 on the copy"] : gone ? ["the copy could not be read, so the copy could not be checked"] : [],
          };
        }),
      }
    : undefined;
  const otherCopy = o.copyPrep || o.copyVersion !== undefined
    ? {
        standaloneCopy: jest.fn(async (_u: string, id: string) => void w.calls.push(`copy.standalone:${id}`)),
        checkTargetVersion: jest.fn(async (src: string, id: string) => {
          w.calls.push(`copy.version:${src}->${id}`);
          return o.copyVersion ?? null;
        }),
      }
    : undefined;
  let verifies = 0;
  const otherFence = o.fence
    ? {
        covers: () => true,
        prepare: jest.fn(async (id: string) => {
          w.calls.push(`fence.prepare:${id}`);
          if (o.fence === "fail") throw new FenceError("pause");
          return { engine: "MYSQL", on: false, intent: true, prev: { ro: "0", sro: "0", ev: "ON" } };
        }),
        raise: jest.fn(async (id: string) => {
          // r2 H3: what the raise will change is stored on the move BEFORE the raise goes out
          const stored = JSON.stringify(w.move.plan).includes('"intent":true');
          w.calls.push(`fence.raise:${id}`);
          w.calls.push(stored ? `intent.stored:${id}` : `intent.MISSING:${id}`);
          if (o.fence === "fail_after_prepare") throw new FenceError("pause");
          return { engine: "MYSQL", on: true, intent: true, prev: { ro: "0", sro: "0", ev: "ON" } };
        }),
        verify: jest.fn(async (id: string) => {
          w.calls.push(`fence.verify:${id}`);
          verifies += 1;
          if (o.fence === "lapsed") return verifies > 1;
          if (o.fence === "lost") return false;
          if (o.fence === "lost_later") return verifies <= 1;
          // a stopped server holds no fence: once the copy has been stopped the live check can no longer say yes
          if (o.fence === "until_stopped") return !w.calls.includes(`db.stop:${id}`);
          return true;
        }),
        keep: jest.fn(() => () => undefined),
        release: jest.fn(async (id: string, st: { on: boolean; intent?: boolean }) => {
          w.calls.push(`fence.release:${id}`);
          st.on = false;
          st.intent = false;
          return true;
        }),
      }
    : undefined;
  const svc = new ProjectMoveRunnerService(prisma as never, audit as never, agentWs as never, apps as never, links as never, appMoves as never, databases as never, backups as never, lease as never, carry as never, images as never, appMoveRunner as never, dbx, otherConsistency as never, otherCopy as never, otherFence as never);
  svc.pollMs = 0;
  if (dbx) {
    // the comparison's own protocol is tested against a real Postgres (pg-inspect-script.pg.spec.ts); the runner is tested with its answer
    dbx.checkConsistency = async (_d, source, copy) => {
      w.calls.push(`inspect:${source.serverId}`, `inspect:${copy.serverId}`);
      const r = o.extras?.consistency?.() ?? ALIKE_DBS;
      if (r instanceof Error) throw r;
      return r;
    };
  }
  if (dbx) dbx.progressEveryMs = 5;
  svc.xferPollMs = 10;
  return { svc, w, prisma, apps, links, appMoves, databases, backups, agentWs, images, pitr, otherConsistency, otherFence };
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
  it("the builds the owner asked for start when the whole project has moved, and none starts otherwise", async () => {
    const { svc, w, appMoves } = make({ appRunner: true, plan: { warmBuild: true } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(appMoves.start.mock.calls[0][2]).toMatchObject({ warmBuild: true });
    const warm = w.calls.filter((c) => c.startsWith("warm:"));
    expect(warm.length).toBeGreaterThan(0);
    expect(warm.every((c) => c.endsWith(":COMPLETED"))).toBe(true);
    const plain = make({ appRunner: true });
    await plain.svc.run("pm1");
    expect(plain.w.calls.filter((c) => c.startsWith("warm:"))).toEqual([]);
  });

  it("row R10: an app whose link names a Redis logical database (redis://…/3) is linked to the copy with the same number", async () => {
    const { svc, w } = make();
    w.links[0].dbIndex = 3;
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.links).toEqual([expect.objectContaining({ appId: "a1", databaseId: "d1copy", envVar: "DATABASE_URL", dbIndex: 3 })]);
    // a link without a number stays without one
    const plain = make();
    await plain.svc.run("pm1");
    expect(plain.w.links[0]).not.toHaveProperty("dbIndex");
  });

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

  it("the data restore of a move carries the accounts, grants and ACL users", async () => {
    const { svc, w, backups } = make();
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(backups.restoreTo).toHaveBeenCalledTimes(1);
    expect(backups.restoreTo.mock.calls[0]).toEqual(["u1", "d1", "b1", "d1copy", { carry: true, mapOrphanDefiners: false, deadlineAt: expect.any(Number) }]);
  });

  it("the report carries what each app's own move proved for its names, and a failed repoint the owner asked for completes the move as ACTION REQUIRED, not FAILED", async () => {
    const proof = { v: 1, updatedAt: "2026-12-12T10:00:00.000Z", domains: [{ hostname: "web.example.com", dns: { outcome: "repointed", records: [{ type: "A", name: "web.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: true, ttl: 1 }], proxied: true }, cert: { state: "pending", attempts: 0, attemptTimes: [], nextAttemptAt: null, lastCheckedAt: null } }] };
    const ok = make({ plan: { repointDns: true } });
    ok.appMoves.start.mockImplementation(async (_u: string, appId: string) => {
      const id = `mv-${appId}`;
      ok.w.appMoves.set(id, { id, phase: "COMPLETED", plan: {}, domainsReport: appId === "a1" ? proof : null });
      ok.w.apps.get(appId)!.serverId = "s2";
      return { moveId: id, phase: "QUEUED" };
    });
    await ok.svc.run("pm1");
    expect(ok.w.move.phase).toBe("COMPLETED");
    expect(planOf(ok.w).report?.dns[0]).toMatchObject({ hostname: "web.example.com", repointed: true, outcome: "repointed", records: [{ proxied: true }], cert: { state: "pending" } });

    const bad = make({ plan: { repointDns: true } });
    const failed = { ...proof, domains: [{ hostname: "web.example.com", dns: { outcome: "failed", reason: "provider_error", records: [], proxied: null } }] };
    bad.appMoves.start.mockImplementation(async (_u: string, appId: string) => {
      const id = `mv-${appId}`;
      bad.w.appMoves.set(id, { id, phase: "COMPLETED", plan: {}, domainsReport: appId === "a1" ? failed : null });
      bad.w.apps.get(appId)!.serverId = "s2";
      return { moveId: id, phase: "QUEUED" };
    });
    bad.w.move.repointDns = true;
    await bad.svc.run("pm1");
    // item 8: the data and the apps are on the new server: the move COMPLETES with explicit open work, it is not FAILED (that would hide the DNS list)
    expect(bad.w.move.phase).toBe("COMPLETED");
    expect(planOf(bad.w).report?.actionRequired).toBe(true);
    expect(planOf(bad.w).report?.checks.filter((c) => !c.ok)).toEqual([{ code: "dns_repointed", itemRef: "a1", name: "web.example.com", ok: false, advisory: true }]);
    expect(planOf(bad.w).report?.dns[0]).toMatchObject({ outcome: "failed", repointed: false });
  });

  it("the app move is asked with the project's own options: target, acknowledgements, DNS flag, retention and the app's exact name", async () => {
    const { svc, appMoves } = make({ plan: { acks: { hostMounts: true } as never, repointDns: true } });
    await svc.run("pm1");
    // a1 is on the database network: the project move copied its databases first, so the app move keeps the network (an internal ack)
    expect(appMoves.start).toHaveBeenCalledWith("u1", "a1", { targetServerId: "s2", acknowledge: { hostMounts: true, dbNetworkCarried: true }, repointDns: false, archiveRetainDays: 7, confirmName: "web" }, { parentId: "pm1", deferDomains: true }); // a1 is a writer the project froze: its domain work waits for the redeploy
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

describe("ProjectMoveRunnerService: measured downtime (matrix row 98)", () => {
  const T0 = Date.parse("2026-12-15T10:00:00.000Z");
  /** A clock the test moves: each stop, app move, deploy and start takes the stated time. */
  const timed = (o: Parameters<typeof make>[0], took: { stop?: number; appMove?: number; deploy?: number; start?: number }) => {
    const m = make(o);
    let clock = T0;
    (m.svc as unknown as { now: () => Date }).now = () => new Date(clock);
    const wrap = (fn: jest.Mock, ms: number | undefined) => {
      const orig = fn.getMockImplementation()!;
      fn.mockImplementation(async (...a: unknown[]) => {
        clock += ms ?? 0;
        return orig(...a);
      });
    };
    wrap(m.apps.stop, took.stop);
    wrap(m.apps.deploy, took.deploy);
    wrap(m.apps.start, took.start);
    wrap(m.appMoves.start, took.appMove);
    return m;
  };
  const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();

  it("records, as it happens, when the writer stopped and when it served again on the target, and reports the seconds per app and for the move; an app that never stopped has no entry", async () => {
    const { svc, w } = timed({}, { stop: 5_000, appMove: 30_000, deploy: 12_000 });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    const plan = planOf(w);
    expect(plan.downtime?.apps).toEqual({ a1: { stoppedAt: iso(5), servedAt: iso(47) } });
    expect(plan.downtime?.freezeStartedAt).toBe(iso(0));
    expect(plan.downtime?.freezeEndedAt).toBe(iso(47));
    expect(plan.report?.downtime).toEqual({
      apps: [{ itemRef: "a1", name: "web", stoppedAt: iso(5), servedAt: iso(47), seconds: 42 }],
      totalSeconds: 42,
      databaseFreeze: { startedAt: iso(0), endedAt: iso(47), seconds: 47 },
    });
  });

  it("a rollback records when the stopped writer ran again on the source", async () => {
    const { svc, w } = timed({ failBackup: true }, { stop: 5_000, start: 7_000 });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    const plan = planOf(w);
    expect(plan.downtime?.apps).toEqual({ a1: { stoppedAt: iso(5), servedAt: iso(12) } });
    expect(plan.downtime?.freezeEndedAt).toBe(iso(12));
  });

  // the freeze deadline is judged on the real clock, so it is not set on the test's own: a fixed date would make this test fail once it has passed
  it("the stored timestamps survive a restart: an app already stopped keeps its first stop, and a served one is not stamped again", async () => {
    const { svc, w } = timed({ plan: { frozen: ["a1"], freezeUntil: new Date(Date.now() + 21_600_000).toISOString(), downtime: { freezeStartedAt: iso(-100), apps: { a1: { stoppedAt: iso(-90) } } } } }, { appMove: 30_000, deploy: 12_000 });
    w.apps.get("a1")!.status = "STOPPED";
    await svc.run("pm1");
    expect(planOf(w).downtime?.apps.a1).toEqual({ stoppedAt: iso(-90), servedAt: iso(42) });
    expect(planOf(w).downtime?.freezeStartedAt).toBe(iso(-100));
    expect(planOf(w).downtime?.freezeEndedAt).toBe(iso(42));
  });

  it("a move that stops no app and copies no database has no downtime in its report", async () => {
    const { svc, w } = timed({ items: "plain", plan: { dbs: {} } }, {});
    (w.move.items as unknown[]).splice(0, 1);
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(planOf(w).downtime).toBeUndefined();
    expect(planOf(w).report?.downtime).toBeUndefined();
  });
});

describe("ProjectMoveRunnerService: writers' domain work and every running app's downtime (evening review)", () => {
  it("an app the project froze has its domain work deferred (its own move would record it as stopped), and runs it after its redeploy; an app the project did not freeze does not", async () => {
    const { svc, w, appMoves } = make({ appRunner: true });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    const optsOf = (appId: string) => appMoves.start.mock.calls.find((c) => c[1] === appId)![3];
    expect(optsOf("a1")).toEqual({ parentId: "pm1", deferDomains: true });
    expect(optsOf("a2")).toEqual({ parentId: "pm1" });
    // after a1's redeploy on the target, before the app counts as redeployed; never for the worker
    expect(inOrder(w, "app.stop:a1", "appmove.start:a1", "app.deploy:a1", "domains:mv-a1")).toBe(true);
    expect(w.calls.filter((c) => c.startsWith("domains:"))).toEqual(["domains:mv-a1"]);
  });

  it("a redeploy that comes back QUEUED is waited for: the writer's domain work starts only after the deployment succeeded and the app runs", async () => {
    const { svc, w } = make({ appRunner: true, queuedDeploy: { ends: "SUCCESS", polls: 3 } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(inOrder(w, "app.deploy:a1", "deployment.success:a1", "domains:mv-a1")).toBe(true);
    expect(w.calls).not.toContain("domains:mv-a1:notserving");
  });

  it("a redeploy that never gets there within the time given, one that failed, and one that succeeded but left the app stopped: the writer counts as not serving (fail closed)", async () => {
    for (const q of [{ ends: "never" as const }, { ends: "FAILED" as const, polls: 1 }, { ends: "SUCCESS" as const, polls: 1, running: false }]) {
      const { svc, w } = make({ appRunner: true, queuedDeploy: q });
      svc.writerServeWaitMs = 40; // the move's own time is hours; the test gives it a moment
      await svc.run("pm1");
      expect(w.calls).toContain("domains:mv-a1:notserving");
      expect(w.calls).not.toContain("domains:mv-a1");
    }
  });

  it("a running app that uses no copied database is stopped by its own move: its stop and serve times (stored by that move) are in the downtime", async () => {
    const { svc, w } = make({ appRunner: true, childTimes: { a2: { sourceStoppedAt: "2026-12-15T10:00:03.000Z", targetServedAt: "2026-12-15T10:00:40.000Z" } } });
    await svc.run("pm1");
    const plan = planOf(w);
    expect(plan.downtime?.apps.a2).toEqual({ stoppedAt: "2026-12-15T10:00:03.000Z", servedAt: "2026-12-15T10:00:40.000Z" });
    const a2 = plan.report?.downtime?.apps.find((x) => x.itemRef === "a2");
    expect(a2).toMatchObject({ name: "worker", seconds: 37 });
    expect(plan.report?.downtime?.apps.map((x) => x.itemRef).sort()).toEqual(["a1", "a2"]);
  });

  it("an app that was not running has no downtime entry", async () => {
    const { svc, w } = make({ appRunner: true });
    w.apps.get("a2")!.status = "STOPPED";
    await svc.run("pm1");
    expect(planOf(w).downtime?.apps.a2).toBeUndefined();
  });
});

describe("ProjectMoveRunnerService: the restored copy is compared with the source before any app moves (row 20)", () => {
  it("a copy that holds what the source holds goes on; the report carries what was compared, with the large tables labelled estimated", async () => {
    const { svc, w } = make({ consistency: "estimated" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    // after the restore, before the first app is touched
    expect(increasing(order(w, "restore:d1->d1copy", "consistency:d1->d1copy", "link.remove:a1", "appmove.start:a1"))).toBe(true);
    const checks = planOf(w).report!.checks.filter((c) => c.code.startsWith("db_") && c.itemRef === "d1");
    expect(checks.filter((c) => ["db_counts_match", "db_schema_match", "db_users_match"].includes(c.code)).map((c) => [c.code, c.ok])).toEqual([["db_counts_match", true], ["db_schema_match", true], ["db_users_match", true]]);
    expect(checks.find((c) => c.code === "db_counts_match")!.consistency).toMatchObject({ objects: 3, exactObjects: 2, estimatedObjects: 1, rows: 120, definersRewritten: 1 });
  });

  it("a copy that lost rows ends the move here: nothing moved, everything put back, and the failure says which table", async () => {
    const { svc, w } = make({ consistency: "mismatch" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_data_mismatch");
    expect(w.calls.some((c) => c.startsWith("appmove") || c === "db.stop:d1" || c === "db.rename:d1")).toBe(false);
    expect(w.dbs.has("d1copy")).toBe(false);
    expect(w.apps.get("a1")).toMatchObject({ status: "RUNNING", serverId: "s1" });
    expect((w.move.plan as { failureInfo?: unknown }).failureInfo).toEqual({ app: "main", detail: "check: table orders: 12 rows on the source, 11 on the copy" });
  });

  it("a check that could not read a database fails the move the same way, never a silent pass", async () => {
    const { svc, w } = make({ consistency: "unavailable" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_data_mismatch");
  });

  it("an engine the check does not cover (it answers nothing) moves as before", async () => {
    const { svc, w, otherConsistency } = make({ consistency: "ok" });
    otherConsistency!.check.mockResolvedValueOnce(null as never);
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(planOf(w).report!.checks.some((c) => c.code === "db_counts_match")).toBe(false);
  });

  it("what is stored and audited carries counts and names only", async () => {
    const { svc, w } = make({ consistency: "estimated" });
    await svc.run("pm1");
    expect(JSON.stringify([w.move.plan, w.move.items, w.audits])).not.toContain(CANARY);
  });
});

describe("ProjectMoveRunnerService: a replica-set member's copy is a standalone (row 19)", () => {
  it("the copy's config is made standalone right after it is created, before it is moved to the target and started", async () => {
    const { svc, w } = make({ copyPrep: true });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(increasing(order(w, "db.clone:d1", "copy.standalone:d1copy", "db.moveToServer:d1copy:s2", "db.provision:d1copy", "restore:d1->d1copy"))).toBe(true);
  });

  it("a move resumed after the copy was created (before it ever started) still gets the standalone config", async () => {
    const { svc, w } = make({ copyPrep: true, plan: { dbs: { d1: { stage: "created", configOnly: false, oldName: "main", targetDbId: "d1copy" } } } });
    w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "NEW", serverId: "s1" });
    w.move.phase = "MOVING";
    await svc.run("pm1");
    expect(increasing(order(w, "copy.standalone:d1copy", "db.moveToServer:d1copy:s2", "db.provision:d1copy", "copy.version:d1->d1copy", "backup:d1"))).toBe(true);
  });

  it("the REAL server of the provisioned copy is asked its version before anything is backed up or restored; a copy that cannot be shown fit ends the move there", async () => {
    const ok = make({ copyPrep: true });
    await ok.svc.run("pm1");
    expect(increasing(order(ok.w, "db.provision:d1copy", "copy.version:d1->d1copy", "backup:d1", "restore:d1->d1copy"))).toBe(true);
    const bad = make({ copyPrep: true, copyVersion: "fcv_unknown" });
    await bad.svc.run("pm1");
    expect(bad.w.move.phase).toBe("ROLLED_BACK");
    expect(bad.w.move.failureReason).toBe("db_version_blocked");
    expect(bad.w.calls.some((c) => c.startsWith("backup") || c.startsWith("restore") || c.startsWith("appmove"))).toBe(false);
    expect((bad.w.move.plan as { failureInfo?: unknown }).failureInfo).toEqual({ app: "main", detail: "version: fcv_unknown" });
  });

  it("a config that cannot be changed fails the copy step like any copy that does not come up", async () => {
    const { svc, w } = make({ copyPrep: true });
    (svc as unknown as { otherCopy: { standaloneCopy: jest.Mock } }).otherCopy.standaloneCopy.mockRejectedValueOnce(new Error("no"));
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_copy_failed");
  });
});

describe("ProjectMoveRunnerService: a big database over a slow link (row 15)", () => {
  const during = (w: World, what: "backup" | "restore") => JSON.parse(w.calls.find((c) => c.startsWith(`during-${what}:`))!.slice(`during-${what}:`.length));

  it("shows the bytes the dump and then the restore have moved, as bytes, and nothing once each is over", async () => {
    const { svc, w, agentWs } = make({ slowTransfer: true });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(during(w, "backup")).toEqual({ stage: "backup", done: 4_200_000 });
    expect(during(w, "restore")).toEqual({ stage: "restore", done: 4_200_000 });
    // the dump is counted on the source server, the restore on the target
    const asked = agentWs.sendCommand.mock.calls.filter((c) => String(c[1]).includes("tugra-xfer")).map((c) => c[0]);
    expect(asked).toContain("s1");
    expect(asked).toContain("s2");
    // never a percentage, never left behind
    expect(JSON.stringify(w.move.items)).not.toContain("percent");
    expect((w.move.items as Array<{ bytes?: unknown }>).every((i) => i.bytes === undefined)).toBe(true);
    expect(planOf(w).dbs.d1.transfer).toBeUndefined();
  });

  it("a dump the watcher stopped for a stall fails the move with that reason in words", async () => {
    const { svc, w } = make({ failBackup: true, backupErrorTail: "mysqldump: Got errno 32\nTUGRA_STALLED: no data moved for 900s\nTerminated" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_backup_failed");
    expect((w.move.plan as { failureInfo?: unknown }).failureInfo).toEqual({ app: "main", detail: "backup: stalled, no data moved for 900s", reason: { kind: "stalled", idleSec: 900 } });
  });

  it("so does a restore", async () => {
    const { svc, w } = make({ failRestore: true, restoreErrorTail: "TUGRA_STALLED: no data moved for 900s" });
    await svc.run("pm1");
    expect(w.move.failureReason).toBe("db_restore_failed");
    expect((w.move.plan as { failureInfo?: unknown }).failureInfo).toEqual({ app: "main", detail: "restore: stalled, no data moved for 900s", reason: { kind: "stalled", idleSec: 900 } });
    expect(JSON.stringify([w.move.plan, w.audits])).not.toContain(CANARY);
  });

  it("any other failure keeps its own words", async () => {
    const { svc, w } = make({ failBackup: true, backupErrorTail: "mysqldump: Got error: 1045: Access denied" });
    await svc.run("pm1");
    expect((w.move.plan as { failureInfo?: { detail: string } }).failureInfo!.detail).toBe("backup: mysqldump: Got error: 1045: Access denied");
  });
});

describe("ProjectMoveRunnerService: the source database is fenced against writes while its data is read and compared", () => {
  it("is raised after the apps are frozen and before the dump, held through the comparison and every app's move, and gone with the stopped source", async () => {
    const { svc, w } = make({ fence: "ok", consistency: "ok" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(increasing(order(w, "app.stop:a1", "fence.raise:d1", "backup:d1", "restore:d1->d1copy", "consistency:d1->d1copy", "appmove.start:a1", "db.stop:d1"))).toBe(true);
    expect(w.calls).not.toContain("fence.release:d1"); // a stopped server holds no fence
    expect(planOf(w).dbs.d1.engineFence).toBeUndefined();
  });

  it("a fence that cannot be raised stops the move before anything is copied, with the reason's code", async () => {
    const { svc, w } = make({ fence: "fail" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_fence_failed");
    expect(w.calls.some((c) => c.startsWith("backup") || c.startsWith("restore") || c.startsWith("appmove"))).toBe(false);
    expect((w.move.plan as { failureInfo?: unknown }).failureInfo).toEqual({ app: "main", detail: "fence: pause" });
  });

  it("a rollback lifts the source's fence first, before anything else is put back", async () => {
    const { svc, w } = make({ fence: "ok", consistency: "mismatch" });
    await svc.run("pm1");
    expect(w.move.failureReason).toBe("db_data_mismatch");
    expect(w.calls).toContain("fence.release:d1");
    expect(increasing(order(w, "fence.raise:d1", "fence.release:d1", "db.remove:d1copy"))).toBe(true);
  });

  it("a fence that is lost after the dump (a Redis pause that lapsed during a restart) means the data is read again, under a new fence", async () => {
    const { svc, w } = make({
      fence: "lapsed",
      plan: { dbs: { d1: { stage: "backed_up", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0", engineFence: { engine: "REDIS", on: true, renewedAt: 1 } } } },
    });
    w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    w.move.phase = "MOVING";
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(increasing(order(w, "fence.verify:d1", "fence.raise:d1", "backup:d1", "restore:d1->d1copy"))).toBe(true);
  });

  it("r2 H3: what the raise will replace is stored on the move BEFORE the raise goes out", async () => {
    const { svc, w } = make({ fence: "ok", consistency: "ok" });
    await svc.run("pm1");
    expect(increasing(order(w, "fence.prepare:d1", "fence.raise:d1"))).toBe(true);
    expect(w.calls).toContain("intent.stored:d1");
    expect(w.calls).not.toContain("intent.MISSING:d1");
  });

  it("r2 H3: a raise that fails half-way is still released by the rollback (the stored intent is enough)", async () => {
    const { svc, w } = make({ fence: "fail_after_prepare" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_fence_failed");
    expect(w.calls).toContain("fence.release:d1");
    expect(increasing(order(w, "fence.raise:d1", "fence.release:d1", "db.remove:d1copy"))).toBe(true);
    expect(planOf(w).dbs.d1.engineFence).toBeUndefined();
  });

  it("r2 H1: a fence lost while the data was copied stops the move before any app moves (never certified on the old read)", async () => {
    const { svc, w } = make({ fence: "lost", consistency: "ok" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_fence_lost");
    expect(w.calls.some((c) => c.startsWith("appmove.start") || c === "db.stop:d1" || c.startsWith("db.rename"))).toBe(false);
    expect(w.calls).toContain("fence.release:d1");
    expect((w.move.plan as { failureInfo?: { detail: string } }).failureInfo?.detail).toContain("no longer locked");
  });

  it("r2 H1: a fence lost after the copy was compared still stops the next app's move", async () => {
    const { svc, w } = make({ fence: "lost_later", consistency: "ok" });
    await svc.run("pm1");
    expect(w.move.failureReason).toBe("db_fence_lost");
    expect(w.calls.some((c) => c.startsWith("appmove.start"))).toBe(false);
    expect(w.calls).toContain("restore:d1->d1copy"); // the data had been copied; the cutover is what did not happen
  });

  it("a fence that held all along keeps the dump that was taken under it", async () => {
    const { svc, w } = make({
      fence: "ok",
      plan: { dbs: { d1: { stage: "backed_up", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0", engineFence: { engine: "MYSQL", on: true } } } },
    });
    w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    w.move.phase = "MOVING";
    await svc.run("pm1");
    expect(w.calls.filter((c) => c.startsWith("backup:") || c.startsWith("fence.raise"))).toEqual([]);
    expect(w.calls).toContain("restore:d1->d1copy");
  });
});

describe("ProjectMoveRunnerService: an automatic rollback never overwrites a source it cannot prove untouched (M1 r3 Highs)", () => {
  const fwd = (o: Partial<Parameters<typeof make>[0]> = {}) => {
    const t = make({
      fence: "ok",
      consistency: "ok",
      plan: {
        frozen: ["a1", "a2"],
        dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0", targetWritable: true, engineFence: { engine: "MYSQL", on: true, prev: { ro: "0", sro: "0", ev: "ON" } } } },
      },
      moveRow: { phase: "ROLLING_BACK", failureReason: "app_move_failed" },
      ...o,
    });
    Object.assign(t.w.dbs.get("d1")!, { engine: "MYSQL" });
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2", engine: "MYSQL", hostPort: 3307 });
    t.w.apps.get("a1")!.status = "STOPPED";
    t.w.apps.get("a2")!.status = "STOPPED";
    return t;
  };
  const detail = (w: World) => (w.move.plan as { failureInfo?: { detail: string } }).failureInfo?.detail ?? "";
  const restoredOver = (w: World) => w.calls.some((c) => c.startsWith("restore:d1copy->d1"));

  it("an opened copy (even one clients could reach) that proves, fenced, to hold exactly what the source holds is removed while still fenced; the source is never overwritten", async () => {
    const { svc, w } = fwd();
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(increasing(order(w, "fence.raise:d1copy", "consistency:d1->d1copy", "consistency:d1copy->d1", "fence.verify:d1copy", "db.remove:d1copy"))).toBe(true);
    expect(w.calls).not.toContain("backup:d1copy");
    expect(restoredOver(w)).toBe(false);
    expect(w.calls).toContain("fence.release:d1");
  });

  it("a copy that differs, that can only be compared by estimate, or that cannot be compared: another engine's source is NOT overwritten (its lock would have to be lifted for the restore); both stay and the move says why", async () => {
    for (const consistency of ["mismatch", "estimated", "unavailable", "throws"] as const) {
      const { svc, w } = fwd({ consistency });
      await svc.run("pm1");
      expect(w.move.phase).not.toBe("ROLLED_BACK");
      expect(detail(w)).toContain("both databases were kept");
      expect(w.calls).not.toContain("backup:d1copy");
      expect(restoredOver(w)).toBe(false);
      expect(w.dbs.has("d1copy")).toBe(true);
    }
  });

  it("a MongoDB or Redis / KeyDB copy is never discarded on a match (MongoDB's comparison does not cover users and roles; Redis / KeyDB's time-to-live comparison is a sum per class, so a moved deadline can hide in it): both stay", async () => {
    for (const engine of ["MONGO", "REDIS", "KEYDB"]) {
      const { svc, w } = fwd();
      Object.assign(w.dbs.get("d1")!, { engine });
      Object.assign(w.dbs.get("d1copy")!, { engine });
      await svc.run("pm1");
      expect(detail(w)).toContain("both databases were kept");
      expect(w.calls).not.toContain("db.remove:d1copy");
    }
  });

  it("a copy whose fence cannot be raised is no proof either", async () => {
    const { svc, w } = fwd({ fence: "fail_after_prepare" });
    await svc.run("pm1");
    expect(detail(w)).toContain("both databases were kept");
    expect(w.dbs.has("d1copy")).toBe(true);
  });
});

describe("ProjectMoveRunnerService: the owner's undo fences in reverse", () => {
  const undoWorld = (o: Partial<Parameters<typeof make>[0]> = {}) => {
    const t = make({
      fence: "ok",
      plan: {
        ownerRollback: true,
        frozen: ["a1", "a2"],
        dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0", engineFence: { engine: "MYSQL", on: true, prev: { ro: "0", sro: "0", ev: "ON" } } } },
        apps: {
          a1: { stage: "redeployed", moveId: "mv-a1", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true },
          a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false },
        },
      },
      moveRow: { phase: "ROLLING_BACK", failureReason: "app_move_failed" },
      ...o,
    });
    t.w.apps.get("a1")!.serverId = "s2";
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    t.w.links.length = 0;
    t.w.links.push({ id: "l9", appId: "a1", databaseId: "d1copy", envVar: "DATABASE_URL" });
    t.w.appMoves.set("mv-a1", { id: "mv-a1", phase: "COMPLETED", plan: {} });
    return t;
  };

  it("fences the COPY while its data is read, and makes the source writable again before it is restored into", async () => {
    const { svc, w } = undoWorld();
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(increasing(order(w, "fence.raise:d1copy", "backup:d1copy", "fence.release:d1", "restore:d1copy->d1"))).toBe(true);
  });

  it("r2 H1 + H4: the restored original is compared with the copy BEFORE the copy goes, and the copy's fence is still valid when it goes", async () => {
    const { svc, w } = undoWorld({ consistency: "ok" });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(increasing(order(w, "fence.raise:d1copy", "backup:d1copy", "restore:d1copy->d1", "consistency:d1copy->d1", "fence.verify:d1copy", "db.remove:d1copy"))).toBe(true);
    expect(w.calls).toContain("intent.stored:d1copy");
  });

  it("r2 H4: a restore that does not match the copy stops the undo with the copy intact", async () => {
    const { svc, w } = undoWorld({ consistency: "mismatch" });
    await svc.run("pm1");
    expect(w.calls).toContain("consistency:d1copy->d1");
    expect(w.calls).not.toContain("db.remove:d1copy");
    expect(w.dbs.has("d1copy")).toBe(true);
    expect((w.move.plan as { failureInfo?: { detail: string } }).failureInfo?.detail).toMatch(/^undo: /);
  });

  it("r2 H1: a copy whose fence is gone by the time it would be removed is kept (it may hold writes the original lacks)", async () => {
    const { svc, w } = undoWorld({ fence: "lost", consistency: "ok" });
    await svc.run("pm1");
    expect(w.calls).not.toContain("db.remove:d1copy");
    expect(w.dbs.has("d1copy")).toBe(true);
    expect((w.move.plan as { failureInfo?: { detail: string } }).failureInfo?.detail).toContain("it was kept");
  });
});

describe("r3: an undo that stopped the fenced copy to carry its extra volumes back can still remove it", () => {
  const undoVols = (o: Partial<Parameters<typeof make>[0]> = {}) => {
    const t = make({
      fence: "until_stopped",
      extraVolumes: VOLS,
      plan: {
        ownerRollback: true,
        frozen: ["a1", "a2"],
        dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0" } },
        apps: {
          a1: { stage: "redeployed", moveId: "mv-a1", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true },
          a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false },
        },
      },
      moveRow: { phase: "ROLLING_BACK", failureReason: "app_move_failed" },
      consistency: "ok",
      ...o,
    });
    t.w.apps.get("a1")!.serverId = "s2";
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2" });
    t.w.links.length = 0;
    t.w.links.push({ id: "l9", appId: "a1", databaseId: "d1copy", envVar: "DATABASE_URL" });
    t.w.appMoves.set("mv-a1", { id: "mv-a1", phase: "COMPLETED", plan: {} });
    return t;
  };

  it("the fence is proven live right BEFORE the copy is stopped; the confirmed stop is what lets the copy go (a stopped server holds no fence)", async () => {
    const { svc, w } = undoVols();
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(increasing(order(w, "fence.raise:d1copy", "fence.verify:d1copy", "db.stop:d1copy", "carry:tugra_dbv_d1_ext", "db.remove:d1copy"))).toBe(true);
    expect(planOf(w).undo?.dbs.d1.copyStopped).toContain("cid-d1copy");
  });

  it("a carry that fails after the copy was stopped is resumed: the persisted stop, not a live check, lets the copy go", async () => {
    const t = undoVols();
    const { VolumeCarryError: E } = await import("./project-move-volume-carry.service");
    (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry.mockRejectedValueOnce(new E("pack_failed"));
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(planOf(t.w).undo?.dbs.d1.copyStopped).toContain("cid-d1copy");
    expect(t.w.calls.some((c) => c.startsWith("db.remove"))).toBe(false);
    t.w.move.phase = "ROLLING_BACK";
    t.w.move.ownerId = null;
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(t.w.calls).toContain("db.remove:d1copy");
  });

  it("a copy whose fence was already gone when the undo came to stop it is not stopped for the carry and is kept", async () => {
    const { svc, w } = undoVols({ fence: "lost" });
    await svc.run("pm1");
    expect(w.calls).not.toContain("db.stop:d1copy");
    expect(w.calls).not.toContain("db.remove:d1copy");
    expect(w.dbs.has("d1copy")).toBe(true);
    expect((w.move.plan as { failureInfo?: { detail: string } }).failureInfo?.detail).toContain("it was kept");
  });

  const restartedBetween = (w: World, id: string) => {
    // the copy is started again, takes writes, and is stopped again between two attempts: a different run of the same container
    w.ci[id] = { ...(w.ci[id] ?? { id: `cid-${id}` }), startedAt: "2026-12-09T12:00:00Z", finishedAt: "2026-12-09T12:30:00Z" };
    w.dbs.get(id)!.status = "STOPPED";
  };

  it("r3 H: the stop it proved is the stop of THAT run of the container: a copy that ran again and was stopped again between attempts is kept", async () => {
    const t = undoVols();
    const { VolumeCarryError: E } = await import("./project-move-volume-carry.service");
    (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry.mockRejectedValueOnce(new E("pack_failed"));
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(planOf(t.w).undo?.dbs.d1.copyStopped).toContain("cid-d1copy");
    restartedBetween(t.w, "d1copy");
    t.w.move.phase = "ROLLING_BACK";
    t.w.move.ownerId = null;
    await t.svc.run("pm1");
    expect(t.w.calls).not.toContain("db.remove:d1copy");
    expect(t.w.dbs.has("d1copy")).toBe(true);
    expect(t.w.move.phase).toBe("FAILED");
  });

  it("r3 H: a stop intent is not promoted to a proven stop when the copy ran again after the intent was written", async () => {
    const t = undoVols();
    t.w.failQuiesce = "tugra_db_d1copy"; // the stop is acknowledged but cannot be confirmed: the intent stays, the stop is not proven
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(planOf(t.w).undo?.dbs.d1.copyStopIntent).toContain("cid-d1copy");
    expect(planOf(t.w).undo?.dbs.d1.copyStopped).toBeFalsy();
    t.w.failQuiesce = undefined;
    restartedBetween(t.w, "d1copy");
    t.w.move.phase = "ROLLING_BACK";
    t.w.move.ownerId = null;
    await t.svc.run("pm1");
    expect(planOf(t.w).undo?.dbs.d1.copyStopped).toBeFalsy();
    expect(t.w.calls).not.toContain("db.remove:d1copy");
    expect(t.w.dbs.has("d1copy")).toBe(true);
  });

  it("r3 H: a stop intent of the same run of the container is finished: the confirmed stop is then the proof", async () => {
    const t = undoVols();
    t.w.failQuiesce = "tugra_db_d1copy";
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    t.w.failQuiesce = undefined; // nothing ran in between: the same run of the container, stopped
    t.w.move.phase = "ROLLING_BACK";
    t.w.move.ownerId = null;
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(t.w.calls).toContain("db.remove:d1copy");
  });

  it("r3 H: a copy that ran again is stopped again only after its fence is proven live again, and then goes", async () => {
    const t = undoVols({ fence: "ok" });
    const { VolumeCarryError: E } = await import("./project-move-volume-carry.service");
    (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry.mockRejectedValueOnce(new E("pack_failed"));
    await t.svc.run("pm1");
    const first = planOf(t.w).undo?.dbs.d1.copyStopped;
    expect(first).toBeTruthy();
    t.w.dbs.get("d1copy")!.status = "RUNNING";
    t.w.ci.d1copy = { id: "cid-d1copy", startedAt: "2026-12-09T12:00:00Z", finishedAt: "2026-12-09T12:30:00Z" };
    t.w.move.phase = "ROLLING_BACK";
    t.w.move.ownerId = null;
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(t.w.calls).toContain("db.remove:d1copy");
    expect(planOf(t.w).undo?.dbs.d1.copyStopped).not.toBe(first);
  });

  it("a copy that was stopped and then started again is checked live again before it goes", async () => {
    const t = undoVols();
    const { VolumeCarryError: E } = await import("./project-move-volume-carry.service");
    (t.svc as unknown as { carry: { carry: jest.Mock } }).carry.carry.mockRejectedValueOnce(new E("pack_failed"));
    await t.svc.run("pm1");
    expect(planOf(t.w).undo?.dbs.d1.copyStopped).toContain("cid-d1copy");
    t.w.dbs.get("d1copy")!.status = "RUNNING"; // someone started it
    t.w.move.phase = "ROLLING_BACK";
    t.w.move.ownerId = null;
    await t.svc.run("pm1");
    expect(t.w.calls).not.toContain("db.remove:d1copy");
    expect(t.w.dbs.has("d1copy")).toBe(true);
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
      return undefined;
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
    const t = partial();
    const { svc, w } = t;
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("rolled_back_by_owner");
    expect(inOrder(w, "app.stop:a1", "link.remove:a1:l9", "backup:d1copy", "restore:d1copy->d1", "appmove.start:a1", "link.create:a1:d1:DATABASE_URL", "app.deploy:a1", "app.start:a2", "db.remove:d1copy")).toBe(true);
    // the way back is a restore of a move too: objects the copy now has under another definer load into the source as the forward ones did
    expect(t.backups.restoreTo.mock.calls.at(-1)).toEqual(["u1", "d1copy", "b1", "d1", { carry: true, mapOrphanDefiners: false, deadlineAt: expect.any(Number) }]);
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

  const imageProgress = (prisma: { projectMove: { update: jest.Mock } }, kind: string) =>
    prisma.projectMove.update.mock.calls
      .flatMap((c) => ((c[0] as { data: { items?: Array<{ kind: string; progress?: { step: string } }> } }).data.items ?? []).filter((i) => i.kind === kind && i.progress?.step === "image"))
      .map((i) => i.progress as { step: string; bytes: number; total: number | null; parts: { done: number; total: number }; startedAt: string });

  it("while an app's image travels its item says how many parts and bytes have moved, and when the carry began; nothing is left after it", async () => {
    const { svc, w, prisma } = make({ items: "plain", plan: { dbs: {} }, appImage: APPREF });
    (w.move.items as unknown[]).splice(0, 1);
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    const seen = imageProgress(prisma as never, "application");
    expect(seen.map((p) => [p.parts.done, p.parts.total, p.bytes])).toEqual(expect.arrayContaining([[1, 2, 500], [2, 2, 1000]]));
    expect(seen.every((p) => p.total === null && !Number.isNaN(Date.parse(p.startedAt)))).toBe(true);
    expect((w.move.items as Array<{ progress?: unknown }>).every((i) => i.progress === undefined)).toBe(true);
    expect(planOf(w).apps.a1.progress).toBeUndefined();
  });

  it("a database's image shows the same progress on the database's item", async () => {
    const { svc, w, prisma } = make({ dbImage: DBREF });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(imageProgress(prisma as never, "database").map((p) => p.parts.done)).toEqual(expect.arrayContaining([1, 2]));
    expect(planOf(w).dbs.d1.progress).toBeUndefined();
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

  it("while an app's image is made the screen names that step, then the carry's parts, and nothing once it is done", async () => {
    const { svc, w } = make({ prebuild: { carry: true } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    const at = (prefix: string) => w.calls.find((c) => c.startsWith(prefix)) ?? "";
    expect(JSON.parse(at("prebuild.progress:a1:").slice("prebuild.progress:a1:".length))).toMatchObject({ step: "build", bytes: 0, total: null, startedAt: expect.any(String) });
    expect(JSON.parse(at("prebuild.carrying:a1:").slice("prebuild.carrying:a1:".length))).toMatchObject({ step: "image", bytes: 500, parts: { done: 1, total: 2 } });
    // the next app starts with its own build step: the first app's progress was cleared, not left behind
    expect(JSON.parse(at("prebuild.progress:a2:").slice("prebuild.progress:a2:".length))).toMatchObject({ step: "build" });
    expect(planOf(w).apps.a1.progress).toBeUndefined();
  });

  it("after a hub restart, a progress the stored view still shows is gone once the plan no longer has it (no frozen 'making the image')", () => {
    const { svc } = make({ prebuild: {} });
    const stale = { step: "build" as const, bytes: 0, total: null, startedAt: "2026-12-20T01:00:00.000Z" };
    const items = [
      { kind: "application" as const, refId: "a1", name: "web", childId: null, phase: "pending" as const, tempAddress: null, progress: stale },
      { kind: "database" as const, refId: "d1", name: "db", childId: null, phase: "pending" as const, tempAddress: null, progress: { step: "image" as const, bytes: 1, total: null }, bytes: { stage: "backup" as const, done: 9 } },
    ];
    const plan = { apps: { a1: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: true } }, dbs: { d1: { stage: "pending" } } };
    const out = (svc as unknown as { refreshItems: (i: unknown, p: unknown) => Array<Record<string, unknown>> }).refreshItems(items, plan);
    expect(out[0].progress).toBeUndefined();
    expect(out[1].progress).toBeUndefined();
    expect(out[1].bytes).toBeUndefined();
    // what the plan does hold is shown
    plan.apps.a1 = { ...plan.apps.a1, progress: stale } as never;
    expect((svc as unknown as { refreshItems: (i: unknown, p: unknown) => Array<Record<string, unknown>> }).refreshItems(items, plan)[0].progress).toEqual(stale);
  });

  it("a cancel while an app's image waits for a cleanup ends the move as cancelled, not as a failed build", async () => {
    const { svc, w } = make({ prebuild: { cancelApp: "a1" } });
    await svc.run("pm1");
    expect(w.move.failureReason).toBe("cancelled");
    expect(planOf(w).prebuildFailure).toBeUndefined();
    expect(w.audits.some((a) => a.action === "project.move.prebuild-failed")).toBe(false);
    expect([...w.apps.values()].every((a) => a.status === "RUNNING" && a.serverId === "s1")).toBe(true);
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

  it("a move that fails after staging takes off the tags its staging created (those, not the app's whole namespace)", async () => {
    const { svc, w } = make({ prebuild: { failApp: "a2" } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect((planOf(w) as unknown as { stagedCarry?: unknown }).stagedCarry).toEqual({ a1: ["localhost/tugra-exact/app-a1:aaaaaaaaaaaa"] });
    expect(w.calls.filter((c) => c.startsWith("dropcarry:"))).toEqual(["dropcarry:s2:localhost/tugra-exact/app-a1:aaaaaaaaaaaa"]);
  });
});


describe("ProjectMoveRunnerService: the copy takes over the backups", () => {
  it("gives the copy the source's schedule and drill, then turns the set-aside source's off (its backups stay)", async () => {
    const { svc, w } = make({ dbBackups: { backupEnabled: true, backupCron: "0 3 * * *", backupRetention: 30, backupDestinationId: "dest1", verifyEnabled: true, verifyCron: "0 5 * * 0" } });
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

describe("ProjectMoveRunnerService: point-in-time recovery follows a Postgres copy", () => {
  const withPitr = { engine: "POSTGRES", pitrEnabled: true, pitrEnabledAt: new Date(), backupDestinationId: "dest1", baseBackupEnabled: true, baseBackupCron: "0 4 * * *", baseBackupIntervalHours: null };

  it("switches recovery on for the copy right after the restore, before an app is connected, then anchors it with a base backup and carries the schedule", async () => {
    const { svc, w } = make({ dbBackups: withPitr, extras: {} });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(inOrder(w, "restore:d1->d1copy", "pitr.enable:d1copy", "link.remove:a1:l1", "appmove.start:a1", "link.create:a1:d1copy:DATABASE_URL", "app.deploy:a1", "basebackup:d1copy", "basesched:d1copy:on:0 4 * * *", "basesched:d1:off", "db.stop:d1")).toBe(true);
    // the copy archives into the source's storage under its own id: a new prefix, never the source's
    expect(w.dbs.get("d1copy")).toMatchObject({ backupDestinationId: "dest1", pitrEnabled: true });
    expect(planOf(w).report?.pitr).toEqual([{ itemRef: "d1", name: "main", state: "active", baseBackup: "taken", baseSchedule: "carried" }]);
    expect(w.audits.some((a) => a.action === "project.move.pitr" && a.meta?.state === "active")).toBe(true);
  });

  it("a recovery that cannot be switched on does not fail the move: the report says why and no base backup is tried", async () => {
    const { svc, w } = make({ dbBackups: withPitr, extras: { enableFails: `PITR could not be enabled (verify): archiving never started ${CANARY}` } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.calls.some((c) => c.startsWith("basebackup:"))).toBe(false);
    const p = planOf(w).report?.pitr?.[0];
    expect(p).toMatchObject({ state: "not_enabled", reason: "enable_failed", baseBackup: "skipped", baseSchedule: "not_set" });
    expect(JSON.stringify(planOf(w))).not.toContain(CANARY);
  });

  it("a missing capability on the target is said as such (what to grant), not tried", async () => {
    const { svc, w, pitr } = make({ dbBackups: withPitr, extras: { noCapability: true } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(pitr.enable).not.toHaveBeenCalled();
    expect(planOf(w).report?.pitr?.[0]).toMatchObject({ state: "not_enabled", reason: "capability_missing", detail: "database" });
  });

  it("a failed base backup is reported, the schedule is still carried", async () => {
    const { svc, w } = make({ dbBackups: withPitr, extras: { baseFails: true } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(planOf(w).report?.pitr?.[0]).toMatchObject({ state: "active", baseBackup: "failed", baseSchedule: "carried" });
  });

  it("a source without recovery gets none: no enable, no base backup, nothing in the report", async () => {
    const { svc, w, pitr } = make({ dbBackups: { engine: "POSTGRES" }, extras: {} });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(pitr.enable).not.toHaveBeenCalled();
    expect(w.calls.some((c) => c.startsWith("basebackup:") || c.startsWith("basesched:"))).toBe(false);
    expect(planOf(w).report?.pitr).toBeUndefined();
  });

  it("a restart after the restore does not enable twice or take a second base backup", async () => {
    const { svc, w, pitr } = make({ dbBackups: withPitr, extras: {} });
    await svc.run("pm1");
    // the same plan run again (a hub restart replays the loops from the stored stages)
    (w.move as { phase: string }).phase = "MOVING";
    (w.move as { ownerId: string | null }).ownerId = null;
    await svc.run("pm1");
    expect(pitr.enable).toHaveBeenCalledTimes(1);
    expect(w.calls.filter((c) => c.startsWith("basebackup:")).length).toBe(1);
  });
});

describe("ProjectMoveRunnerService: the copy is compared with its source before anything is cut over", () => {
  const pg = { engine: "POSTGRES" };
  const differs = (over: Partial<ProjectMoveConsistencyDb> = {}): ProjectMoveConsistencyDb[] => [{ database: "app", state: "data_differs", tablesFull: 1, tablesSampled: 0, rows: 120, tables: [{ table: "public.orders", kind: "count", source: "120", copy: "119", sampled: false }], ...over }];

  it("a matching copy passes: the comparison sits in the report as a green check, per database, and the move continues", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: {} });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    // the comparison happens after the restore and before the first app is touched
    expect(inOrder(w, "restore:d1->d1copy", "inspect:s1", "link.remove:a1:l1", "appmove.start:a1")).toBe(true);
    expect(w.calls.filter((c) => c.startsWith("inspect:"))).toEqual(["inspect:s1", "inspect:s2"]);
    const r = planOf(w).report!;
    expect(r.checks).toContainEqual({ code: "db_consistent", itemRef: "d1", name: "main", ok: true });
    expect(r.consistency).toEqual([{ itemRef: "d1", name: "main", databases: ALIKE_DBS }]);
  });

  it("a copy with different data stops the move BEFORE any app moves: the move rolls back, the source stays authoritative, the words say which table", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { consistency: () => differs() } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_consistency_failed");
    expect(w.calls.some((c) => c.startsWith("appmove.start") || c.startsWith("link.remove"))).toBe(false);
    expect(w.dbs.has("d1copy")).toBe(false); // the copy was removed, the source untouched
    expect(w.dbs.get("d1")).toMatchObject({ status: "RUNNING" });
    const plan = planOf(w);
    expect(plan.failureInfo).toEqual({ app: "main", detail: expect.stringContaining("public.orders rows 120 vs 119") });
    // the report of the move that stopped carries what differed
    expect(plan.report?.checks).toEqual([{ code: "db_consistent", itemRef: "d1", name: "main", ok: false }]);
    expect(plan.report?.consistency?.[0].databases[0]).toMatchObject({ database: "app", state: "data_differs", tables: [{ table: "public.orders", kind: "count", source: "120", copy: "119", sampled: false }] });
  });

  it("a different schema stops the move too", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { consistency: () => differs({ state: "schema_differs", tables: [] }) } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(planOf(w).failureInfo?.detail).toContain("the schema differs");
  });

  it("a cluster that cannot be read stops the move with the reason (never a silent pass)", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { consistency: () => new DbMoveFailure("db_consistency_failed", "the tables of \"app\" could not be read: the reply was cut off by the agent's output limit") } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_consistency_failed");
    expect(planOf(w).failureInfo?.detail).toContain("could not be read");
  });

  it("a database row that vanishes during the move fails the comparison (it is not 'nothing to compare')", async () => {
    const { svc, w, prisma } = make({ dbBackups: pg, extras: {} });
    const real = prisma.database.findUnique;
    let calls = 0;
    (prisma.database as { findUnique: unknown }).findUnique = jest.fn(async (a: { where: { id: string } }) => (a.where.id === "d1copy" && ++calls > 2 && w.calls.includes("restore:d1->d1copy") ? null : real(a as never)));
    // the comparison step reads both rows; the copy's row is gone by then
    (svc as unknown as { dbx: { checkConsistency: unknown } }).dbx.checkConsistency = jest.fn();
    await svc.run("pm1");
    expect(w.move.phase).not.toBe("COMPLETED");
  });

  it("point-in-time recovery is switched on only after the comparison passed", async () => {
    const withPitr = { engine: "POSTGRES", pitrEnabled: true, pitrEnabledAt: new Date(), backupDestinationId: "dest1" };
    const ok = make({ dbBackups: withPitr, extras: {} });
    await ok.svc.run("pm1");
    expect(inOrder(ok.w, "inspect:s2", "pitr.enable:d1copy")).toBe(true);
    const bad = make({ dbBackups: withPitr, extras: { consistency: () => differs() } });
    await bad.svc.run("pm1");
    expect(bad.w.calls.some((c) => c.startsWith("pitr.enable"))).toBe(false);
  });
});

describe("ProjectMoveRunnerService: a Postgres copy has the source's extensions before its data comes", () => {
  const pg = { engine: "POSTGRES" };
  it("creates them on the target's copy before the restore", async () => {
    const { svc, w, agentWs } = make({ dbBackups: pg, extras: { exts: ["vector 0.7.0 public"] } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(inOrder(w, "db.provision:d1copy", "ext.create:s2", "restore:d1->d1copy")).toBe(true);
    const script = String(agentWs.sendCommand.mock.calls.find((c) => String(c[1]).includes("pg_available_extensions"))?.[1]);
    expect(script).toContain("'vector'");
    expect(JSON.stringify([planOf(w), w.audits])).not.toContain(CANARY); // the password rides in the script's docker env only, never in what is stored
  });

  it("an extension the new image lacks stops the move before the restore, with its name; the source is untouched", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { exts: ["vector 0.7.0 public"], createExt: { exitCode: 6, output: "TUGRA_EXT_MISSING vector" } } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_extension_failed");
    expect(planOf(w).failureInfo).toEqual({ app: "main", detail: "the extension vector is not available in the new database's image" });
    expect(w.calls.some((c) => c.startsWith("restore:") || c.startsWith("appmove.start"))).toBe(false);
    expect(w.dbs.get("d1")).toMatchObject({ status: "RUNNING" });
  });

  it("a create that fails says which extension; a source that cannot be read stops too", async () => {
    const a = make({ dbBackups: pg, extras: { exts: ["postgis 3.4 public"], createExt: { exitCode: 7, output: "TUGRA_EXT_FAILED postgis" } } });
    await a.svc.run("pm1");
    expect(planOf(a.w).failureInfo?.detail).toBe("the extension postgis could not be created on the new database");
  });

  it("a database with no extension beyond plpgsql makes no create call", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: {} });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.calls.some((c) => c.startsWith("ext.create"))).toBe(false);
  });
});

describe("ProjectMoveRunnerService: the cluster's roles travel with the copy", () => {
  const pg = { engine: "POSTGRES" };
  const both = (serverId: string) => (serverId === "s2" ? ["tugra", "app_user", "reader"] : ["tugra", "app_user", "reader"]);

  it("applies the stored roles on the target BEFORE the restore, checks after it that both clusters hold the same roles, and says so in the report", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { roles: both } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    // the roles come BEFORE the restore: a database object that names a role (a policy, a grant) needs it to exist
    expect(inOrder(w, "globals:s2", "restore:d1->d1copy")).toBe(true);
    expect(planOf(w).report?.roles).toEqual([{ itemRef: "d1", name: "main", state: "applied", missing: [], errors: 0 }]);
  });

  it("a role the copy does not have stops the move BEFORE any app moves, and names it (an application login that lacks what it had would fail after the cutover)", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { roles: (s) => (s === "s2" ? ["tugra", "reader"] : ["tugra", "app_user", "reader"]) } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_consistency_failed");
    expect(planOf(w).failureInfo?.detail).toContain("app_user");
    expect(w.calls.some((c) => c.startsWith("appmove.start"))).toBe(false);
  });

  it("a role that is there with other attributes, memberships, password or settings stops the move too, and says which", async () => {
    for (const what of ["attributes", "memberships", "password", "settings"] as const) {
      const { svc, w } = make({ dbBackups: pg, extras: { roles: both, roleDiffers: { app_user: what } } });
      await svc.run("pm1");
      expect(w.move.phase).toBe("ROLLED_BACK");
      expect(w.move.failureReason).toBe("db_consistency_failed");
      expect(planOf(w).failureInfo?.detail).toContain(`app_user: ${what}`);
      expect(w.calls.some((c) => c.startsWith("appmove.start"))).toBe(false);
    }
  });

  it("roles that were never replayed (the backup holds no globals) are not 'applied': the move stops instead of passing on the names alone", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { roles: both, globals: { exitCode: 0, output: "TUGRA_GLOBALS none" } } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_consistency_failed");
    expect(planOf(w).failureInfo?.detail).toContain("did not arrive");
  });

  it("statements that failed while every role still arrived intact are counted but do not stop the move", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { roles: both, globals: { exitCode: 0, output: "TUGRA_GLOBALS errors=2" } } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(planOf(w).report?.roles?.[0]).toMatchObject({ state: "applied", errors: 2 });
  });

  it("a cluster with no role besides the login has nothing to carry or say", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { roles: () => ["tugra"] } });
    await svc.run("pm1");
    expect(w.calls.some((c) => c.startsWith("globals:"))).toBe(false);
    expect(planOf(w).report?.roles).toBeUndefined();
  });
});

describe("ProjectMoveRunnerService: a database's published host port is settled by the owner, never dropped silently", () => {
  const withPort = (hostPort: number | null | undefined, extra: Partial<StoredPlan["dbs"][string]> = {}) => ({ dbs: { d1: { stage: "pending" as const, configOnly: false, oldName: "main", ...(hostPort === undefined ? {} : { hostPort, hostPortSrc: 5432 }), ...extra } } });
  const src = { hostPort: 5432 };

  it("the copy is started with the port the plan settled: kept, another one, or none", async () => {
    for (const [settled, want] of [[5432, 5432], [20001, 20001], [null, null]] as const) {
      const { svc, w } = make({ dbBackups: src, plan: withPort(settled), extras: {} });
      await svc.run("pm1");
      expect(w.move.phase).toBe("COMPLETED");
      expect(w.provisionedPort.get("d1copy")).toBe(want);
    }
  });

  it("the port is written after the database was moved (which clears it) and before it starts", async () => {
    const { svc, w } = make({ dbBackups: src, plan: withPort(5432), extras: {} });
    await svc.run("pm1");
    expect(inOrder(w, "db.moveToServer:d1copy:s2", "db.provision:d1copy")).toBe(true);
    expect(w.dbs.get("d1copy")!.hostPort).toBe(5432);
  });

  it("a database that publishes no port gets none written", async () => {
    const { svc, w, prisma } = make({ plan: withPort(undefined), extras: {} });
    await svc.run("pm1");
    expect(w.provisionedPort.get("d1copy")).toBeNull();
    expect((prisma.database.update as jest.Mock).mock.calls.some((c) => "hostPort" in (c[0] as { data: Row }).data)).toBe(false);
  });

  it("a never-deployed database keeps its port through the move, and gets it back when the move is undone", async () => {
    const { svc, w } = make({ items: "config-only", dbBackups: src, plan: withPort(20002, { configOnly: true }), extras: {} });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.dbs.get("d1")!.hostPort).toBe(20002);
    // an app of the move fails and rolls back: the row goes back to the source server with its own port
    const bad = make({ items: "config-only", dbBackups: src, plan: withPort(20002, { configOnly: true }), appMovePhase: { a1: "FAILED" }, extras: {} });
    await bad.svc.run("pm1");
    expect(bad.w.move.phase).toBe("ROLLED_BACK");
    expect(bad.w.dbs.get("d1")).toMatchObject({ serverId: "s1", hostPort: 5432 });
  });
});

describe("ProjectMoveRunnerService: a dump and a restore show how many bytes have moved", () => {
  const seen = (prisma: { projectMove: { update: jest.Mock } }) =>
    prisma.projectMove.update.mock.calls
      .flatMap((c) => ((c[0] as { data: { items?: Array<{ kind: string; phase: string; progress?: unknown }> } }).data.items ?? []).filter((i) => i.kind === "database" && i.progress))
      .map((i) => ({ phase: i.phase, progress: i.progress }));

  it("while the dump runs the item says bytes so far (no total, so no percentage); while the restore runs it adds the stored size", async () => {
    const { svc, w, prisma } = make({ dbBackups: { engine: "POSTGRES" }, extras: { slow: { ms: 60, bytes: [100, 250, 250, 400, 700, 900] } } });
    // the runner's own display watcher polls far more often than the step's progress watcher: both read the same counter on the server,
    // so neither may take a reading away from the other (a busy CI runner made this order happen by chance)
    svc.xferPollMs = 1;
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    const s = seen(prisma as never);
    expect(s.filter((x) => x.phase === "backing_up").map((x) => x.progress)[0]).toEqual({ step: "backup", bytes: 100, total: null });
    const restoring = s.filter((x) => x.phase === "restoring").map((x) => x.progress as { step: string; bytes: number; total: number | null });
    expect(restoring.length).toBeGreaterThan(0);
    expect(restoring.every((p) => p.step === "restore" && p.total === 1000 && (p as { scope?: string }).scope === "main_database")).toBe(true);
    // bytes only grow, and never past the total
    const bytes = restoring.map((p) => p.bytes);
    expect([...bytes].sort((a, b) => a - b)).toEqual(bytes);
    expect(Math.max(...bytes)).toBeLessThanOrEqual(1000);
  });

  it("nothing is left on the item after the step, and the stored plan carries no progress", async () => {
    const { svc, w } = make({ dbBackups: { engine: "POSTGRES" }, extras: { slow: { ms: 30, bytes: [10, 20, 30] } } });
    await svc.run("pm1");
    expect(planOf(w).dbs.d1.progress).toBeUndefined();
    expect((w.move.items as Array<{ progress?: unknown }>).every((i) => i.progress === undefined)).toBe(true);
  });

  it("the byte counter is asked of the server that runs the step: the source for the dump, the target for the restore", async () => {
    const { svc, agentWs } = make({ dbBackups: { engine: "POSTGRES" }, extras: { slow: { ms: 40, bytes: [1, 2, 3, 4, 5, 6, 7, 8] } } });
    await svc.run("pm1");
    const asked = (agentWs.sendCommand as jest.Mock).mock.calls.filter((c) => String(c[1]).includes("TUGRA_XFER_BYTES")).map((c) => c[0]);
    expect(asked).toContain("s1");
    expect(asked).toContain("s2");
  });

  it("without the database extras the runner takes no look at all", async () => {
    const { svc, agentWs } = make({ dbBackups: { engine: "POSTGRES" } });
    await svc.run("pm1");
    expect((agentWs.sendCommand as jest.Mock).mock.calls.some((c) => String(c[1]).includes("TUGRA_XFER_BYTES"))).toBe(false);
  });
});

describe("ProjectMoveRunnerService: a Postgres with an extra volume is compared while both clusters still run", () => {
  it("the comparison and the roles come right after the restore, BEFORE the source is stopped for its volumes; recovery follows the volumes", async () => {
    const withPitr = { engine: "POSTGRES", pitrEnabled: true, pitrEnabledAt: new Date(), backupDestinationId: "dest1" };
    const { svc, w } = make({ dbBackups: withPitr, extraVolumes: [{ name: "wal", path: "/wal" }], extras: {} });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(inOrder(w, "restore:d1->d1copy", "inspect:s1", "inspect:s2", "db.stop:d1", "carry:tugra_dbv_d1copy_wal", "db.provision:d1copy", "pitr.enable:d1copy")).toBe(true);
    expect(planOf(w).report?.checks).toContainEqual({ code: "db_consistent", itemRef: "d1", name: "main", ok: true });
  });
});

describe("ProjectMoveRunnerService: no client can write to the source, or reach an unverified copy", () => {
  const pg = { engine: "POSTGRES" };

  it("the copy is fenced the moment it runs, the source before its final dump, the copy opens only after the comparison passed, and the source stays fenced through cutover", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: {} });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(inOrder(w, "db.provision:d1copy", "fence:s2", "app.stop:a1", "fence:s1", "backup:d1", "restore:d1->d1copy", "inspect:s1", "unfence:s2", "link.remove:a1:l1", "appmove.start:a1", "db.stop:d1")).toBe(true);
    // the source is never opened again by a move that completed: it is the set-aside safety copy, and it refuses writers
    expect(w.calls.filter((c) => c === "unfence:s1")).toEqual([]);
    expect(w.calls.filter((c) => c === "fence:s1")).toHaveLength(1);
    expect(planOf(w).dbs.d1.fence).toEqual({ source: "on", target: "off" });
  });

  it("a fence that does not hold stops the move BEFORE the dump, says why (without the password), and the rollback lifts what was raised", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { fenceFails: "source" } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_fence_failed");
    expect(w.calls.some((c) => c.startsWith("backup:") || c.startsWith("restore:") || c.startsWith("appmove.start"))).toBe(false);
    expect(planOf(w).failureInfo?.detail).toContain("could not be fenced");
    expect(JSON.stringify(planOf(w))).not.toContain(CANARY);
    // the source was marked pending before the script ran, so the rollback lifts it (and the copy's)
    expect(w.calls).toContain("unfence:s1");
    expect(w.dbs.has("d1copy")).toBe(false);
  });

  it("a copy whose fence does not hold ends the move before anything is stopped or dumped", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { fenceFails: "target" } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_fence_failed");
    expect(w.calls.some((c) => c.startsWith("app.stop") || c.startsWith("backup:"))).toBe(false);
  });

  it("a comparison that fails rolls back with the source's fence lifted (nothing is left refusing its clients)", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { consistency: () => new DbMoveFailure("db_consistency_failed", "public.orders rows 120 vs 119") } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(inOrder(w, "fence:s1", "inspect:s1", "unfence:s1", "db.remove:d1copy")).toBe(true);
    expect(planOf(w).dbs.d1.fence?.source).toBe("off");
  });
});

describe("ProjectMoveRunnerService: a rollback gives the source its backup jobs back", () => {
  const jobs = { engine: "POSTGRES", backupEnabled: true, backupCron: "0 3 * * *", backupRetention: 30, backupDestinationId: "dest1", verifyEnabled: true, verifyCron: "0 5 * * 0", baseBackupEnabled: false };

  it("the handover switches the source's jobs off only after the copy holds them, and says so in the report", async () => {
    const { svc, w } = make({ dbBackups: jobs, extras: {} });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(inOrder(w, "schedule:d1copy:on:0 3 * * *:30:dest1", "verify:d1copy:on:0 5 * * 0", "schedule:d1:off", "verify:d1:off", "db.stop:d1")).toBe(true);
    expect(planOf(w).report?.jobs).toEqual([{ itemRef: "d1", name: "main", state: "moved", reasons: [] }]);
  });

  it("a job the copy does not end up holding keeps the source's jobs ON, and the report says which", async () => {
    const { svc, w } = make({ dbBackups: { ...jobs, baseBackupEnabled: true, baseBackupCron: "0 4 * * *", pitrEnabled: true, pitrEnabledAt: new Date() }, extras: { enableFails: "archiving never started" } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.calls.some((c) => c === "schedule:d1:off" || c === "verify:d1:off" || c === "basesched:d1:off")).toBe(false);
    expect(w.dbs.get("d1")).toMatchObject({ backupEnabled: true, verifyEnabled: true, baseBackupEnabled: true });
    expect(planOf(w).report?.jobs).toEqual([{ itemRef: "d1", name: "main", state: "kept_on_source", reasons: ["base_not_set"] }]);
  });

  /** The move ended FAILED after the source's jobs were handed over and the database was set aside; the owner presses "undo". */
  function afterHandOver() {
    const t = make({
      dbBackups: jobs,
      extras: {},
      plan: {
        ownerRollback: true,
        frozen: ["a1", "a2"],
        dbs: {
          d1: {
            stage: "source_stopped", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0", setAside: true,
            fence: { source: "on", target: "off" },
            jobs: { backup: { enabled: true, intervalHours: null, cron: "0 3 * * *", retention: 30, retentionDays: null, maxSizeGb: null, destinationId: "dest1" }, verify: { on: true, enabled: true, intervalHours: null, cron: "0 5 * * 0" }, base: { enabled: false, intervalHours: null, cron: null } },
            post: { jobsHandOver: { moved: true, reasons: [] } },
          },
        },
        apps: {
          a1: { stage: "redeployed", moveId: "mv-a1", links: [{ envVar: "DATABASE_URL", databaseId: "d1" }], hadDbNetwork: true, wasRunning: true },
          a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false },
        },
      },
      moveRow: { phase: "ROLLING_BACK", failureReason: "app_move_failed" },
    });
    const { w } = t;
    w.apps.get("a1")!.serverId = "s2";
    w.apps.get("a2")!.status = "STOPPED";
    // what the handover left behind: the source is stopped, renamed, its jobs off; the copy runs and holds them
    Object.assign(w.dbs.get("d1")!, { status: "STOPPED", name: "main (before move pm1)", backupEnabled: false, verifyEnabled: false });
    w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2", engine: "POSTGRES" });
    w.links.length = 0;
    w.links.push({ id: "l9", appId: "a1", databaseId: "d1copy", envVar: "DATABASE_URL" });
    w.appMoves.set("mv-a1", { id: "mv-a1", phase: "COMPLETED", plan: {} });
    return t;
  }

  it("the owner's undo starts the source, lifts its fence and puts its backup schedule and drill back as they were, before the copy goes", async () => {
    const { svc, w } = afterHandOver();
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(inOrder(w, "unfence:s1", "schedule:d1:on:0 3 * * *:30:dest1", "db.remove:d1copy")).toBe(true);
    expect(w.calls).toContain("verify:d1:on:0 5 * * 0");
    expect(w.dbs.get("d1")).toMatchObject({ status: "RUNNING", name: "main", backupEnabled: true, backupCron: "0 3 * * *", verifyEnabled: true });
    expect(planOf(w).dbs.d1.fence?.source).toBe("off");
  });

  it("an undo that cannot put the jobs back FAILS (rollback_incomplete) and keeps the copy: it never ends done with the source unprotected", async () => {
    const t = afterHandOver();
    t.backups.setSchedule.mockImplementation(async () => { throw new Error("scheduler down"); });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(t.w.move.failureReason).toBe("rollback_incomplete");
    expect(t.w.dbs.has("d1copy")).toBe(true);
  });

  it("a project with only a database does not read as 'nothing moved' once the database was set aside: a failure then leaves the copy, never removes the only running database", async () => {
    const { svc, w } = make({ items: "dbonly", dbBackups: jobs, extras: { renameFails: true } });
    await svc.run("pm1");
    // the source was stopped and its jobs handed over, then setting it aside failed: the copy is the live database now
    expect(w.move.phase).toBe("FAILED");
    expect(w.dbs.has("d1copy")).toBe(true);
    expect(w.calls).not.toContain("db.remove:d1copy");
  });
});

describe("ProjectMoveRunnerService: a never-deployed database keeps its server and port through a failure at any point", () => {
  it("the intent is stored before the row moves: a failure after the move cleared the port is rolled back to the old server and the old port", async () => {
    const { svc, w } = make({ items: "config-only", dbBackups: { hostPort: 5432 }, plan: { dbs: { d1: { stage: "pending", configOnly: true, oldName: "main", hostPort: 20002, hostPortSrc: 5432 } } }, extras: { moveFailsAfterClearing: true } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.dbs.get("d1")).toMatchObject({ serverId: "s1", hostPort: 5432 });
  });

  it("a retry after a restart finds the row already on the target and only writes the port", async () => {
    const { svc, w, databases } = make({ items: "config-only", dbBackups: { hostPort: 5432 }, plan: { dbs: { d1: { stage: "pending", configOnly: true, oldName: "main", targetDbId: "d1", hostPort: 20002, hostPortSrc: 5432 } } }, extras: {} });
    w.dbs.get("d1")!.serverId = "s2";
    w.dbs.get("d1")!.hostPort = null;
    await svc.run("pm1");
    expect(databases.moveToServer).not.toHaveBeenCalledWith("u1", "d1", "s2");
    expect(w.dbs.get("d1")).toMatchObject({ serverId: "s2", hostPort: 20002 });
  });
});

describe("ProjectMoveRunnerService: a copy is never opened before it is fenced and proven, and never discarded once it may hold commits", () => {
  const pg = { engine: "POSTGRES" };
  const withPort = { dbs: { d1: { stage: "pending" as const, configOnly: false, oldName: "main", hostPort: 5432, hostPortSrc: 5432 } } };

  it("the copy starts without a published port; the port is written, with the container recreated, after the comparison and while the fence still holds, then the fence is lifted", async () => {
    const { svc, w } = make({ dbBackups: { ...pg, hostPort: 5432 }, plan: withPort, extras: {} });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.portsAt.filter(([id]) => id === "d1copy").map(([, p]) => p)).toEqual([null, 5432]);
    expect(inOrder(w, "db.provision:d1copy", "fence:s2", "fence:s1", "restore:d1->d1copy", "inspect:s1", "holds:s1", "db.provision:d1copy", "unfence:s2")).toBe(true);
  });

  it("the copy is recorded as writable BEFORE its fence is lifted (a crash right after the lifting still finds it)", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: {} });
    await svc.run("pm1");
    expect(w.writableAtOpen).toBe(true);
  });

  it("the source's fence is checked live right before the copy opens: one that no longer holds ends the move with the copy never opened, and nothing to carry back", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { holdsFails: true } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("db_fence_failed");
    expect(planOf(w).failureInfo?.detail).toContain("no longer holds");
    expect(JSON.stringify(planOf(w))).not.toContain(CANARY);
    expect(w.writableAtOpen).toBeUndefined();
    expect(planOf(w).dbs.d1.targetWritable).toBeUndefined();
    expect(w.calls).not.toContain("restore:d1copy->d1");
    expect(w.calls).toContain("unfence:s1");
  });

  it("and again before the cutover: a source that is no longer fenced is not set aside (the move ends FAILED, the source stays as it is)", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { holdsFails: "cutover" } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("FAILED");
    expect(w.move.failureReason).toBe("db_fence_failed");
    expect(w.calls).not.toContain("db.stop:d1");
    expect(w.calls).not.toContain("db.remove:d1copy");
  });

  it("a rollback after the copy was opened carries its data back first: the copy is fenced again, backed up and restored over the source, then the source is released, the apps start and the copy goes", async () => {
    const { svc, w } = make({ dbBackups: pg, appMovePhase: { a1: "ROLLED_BACK" }, extras: {} });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(planOf(w).dbs.d1.targetWritable).toBe(true);
    expect(inOrder(w, "unfence:s2", "fence:s2", "backup:d1copy", "restore:d1copy->d1", "unfence:s1", "app.start:a1", "db.remove:d1copy")).toBe(true);
  });

  it("the source runs again with its fence lifted BEFORE any frozen app starts (an app started against a fenced database fails at its first connection)", async () => {
    const { svc, w } = make({ dbBackups: pg, appMovePhase: { a1: "ROLLED_BACK" }, extras: {} });
    await svc.run("pm1");
    const first = w.calls.indexOf("app.start:a1");
    expect(first).toBeGreaterThan(w.calls.lastIndexOf("unfence:s1") - 1);
    expect(w.calls.indexOf("unfence:s1")).toBeLessThan(first);
  });

  it("a rollback that cannot carry the copy's data back ends FAILED (rollback_incomplete) with the copy KEPT and the apps still frozen", async () => {
    const t = make({ dbBackups: pg, appMovePhase: { a1: "ROLLED_BACK" }, extras: {} });
    t.backups.restoreTo.mockImplementation(async (_u: string, src: string, _b: string, tgt: string) => {
      t.w.calls.push(`restore:${src}->${tgt}`);
      if (src === "d1copy") throw new Error("the source refused it");
      t.w.restores.push({ databaseId: tgt, status: "SUCCESS" });
    });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("FAILED");
    expect(t.w.move.failureReason).toBe("rollback_incomplete");
    expect(t.w.calls).not.toContain("db.remove:d1copy");
    expect(t.w.calls).not.toContain("app.start:a1");
    expect(t.w.calls).not.toContain("unfence:s1");
  });

  it("a rollback of a move whose copy was never opened carries nothing back", async () => {
    const { svc, w } = make({ dbBackups: pg, extras: { consistency: () => new DbMoveFailure("db_consistency_failed", "public.orders rows 120 vs 119") } });
    await svc.run("pm1");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.calls).not.toContain("restore:d1copy->d1");
    expect(w.calls.filter((c) => c === "fence:s2")).toHaveLength(1);
  });

  it("the owner's undo carries the copy back when the copy was opened even if no app was linked to it (a client of its published port may have committed)", async () => {
    const t = make({
      dbBackups: pg,
      extras: {},
      plan: {
        ownerRollback: true,
        frozen: [],
        dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0", targetWritable: true, fence: { source: "on", target: "off" }, post: {} } },
        apps: { a1: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false }, a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false } },
      },
      moveRow: { phase: "ROLLING_BACK", failureReason: "app_move_failed" },
    });
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2", engine: "POSTGRES" });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(inOrder(t.w, "fence:s2", "backup:d1copy", "restore:d1copy->d1", "unfence:s1", "db.remove:d1copy")).toBe(true);
  });

  it("an undo of a copy that was never opened and has no linked app carries nothing back", async () => {
    const t = make({
      dbBackups: pg,
      extras: {},
      plan: {
        ownerRollback: true,
        frozen: [],
        dbs: { d1: { stage: "restored", configOnly: false, oldName: "main", targetDbId: "d1copy", backupId: "b0", fence: { source: "on", target: "on" }, post: {} } },
        apps: { a1: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false }, a2: { stage: "pending", links: [], hadDbNetwork: false, wasRunning: false } },
      },
      moveRow: { phase: "ROLLING_BACK", failureReason: "app_move_failed" },
    });
    t.w.dbs.set("d1copy", { id: "d1copy", name: "main", status: "RUNNING", serverId: "s2", engine: "POSTGRES" });
    await t.svc.run("pm1");
    expect(t.w.move.phase).toBe("ROLLED_BACK");
    expect(t.w.calls).not.toContain("restore:d1copy->d1");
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

  it("the dump and the restore are handed that same absolute deadline, so they stop themselves on the host instead of running on after the hub gave up", async () => {
    const t = make();
    t.svc.freezeBudgetMs = 60_000;
    await t.svc.run("pm1");
    const until = new Date(planOf(t.w).freezeUntil!).getTime();
    expect((t.backups.backupNow.mock.calls[0] as unknown[])[2]).toEqual({ deadlineAt: until });
    expect((t.backups.restoreTo.mock.calls[0] as unknown[])[4]).toMatchObject({ deadlineAt: until, carry: true });
  });

  it("a dump refused because the deadline had passed (DeadlinePassedError) ends the move as a timeout, like the hub's own timer", async () => {
    const t = make();
    t.svc.freezeBudgetMs = 60_000;
    t.backups.backupNow.mockImplementation(async () => {
      throw new DeadlinePassedError();
    });
    await t.svc.run("pm1");
    expect(t.w.move.failureReason).toBe("timeout");
  });

  it("a backup that fails for a reason a wait could heal is NOT tried again once the freeze deadline has passed: the move rolls back with `timeout`", async () => {
    const t = make();
    t.svc.freezeBudgetMs = 60_000;
    // the clock passes the freeze deadline DURING the first backup (not before it, whatever the machine's speed)
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const clock = jest.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    t.backups.backupNow.mockImplementation(async (_u: string, id: string) => {
      t.w.calls.push(`backup:${id}`);
      offset += 120_000;
      return { id: "b1", status: "FAILED", errorTail: "curl: (28) Operation timed out" };
    });
    try {
      await t.svc.run("pm1");
    } finally {
      clock.mockRestore();
    }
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
    const back = (t.appMoves.start.mock.calls as unknown as Array<[string, string, { targetServerId: string; acknowledge: object }, { parentId?: string }]>).find((c) => c[2].targetServerId === "s1");
    // nobody can tick a box here: what the way there left behind on the source must not stop the way back
    expect(back?.[2].acknowledge).toMatchObject({ externalVolumes: true, hostMounts: true });
    // r3 H4: the undo names the forward move it reverses, so its DNS step restores that move's ledger and no other
    expect(back?.[3]).toEqual({ parentId: "pm1", undoOf: "mv-a1" });
    const forward = (t.appMoves.start.mock.calls as unknown as Array<[string, string, { targetServerId: string }, { parentId?: string; undoOf?: string }]>).filter((c) => c[2].targetServerId !== "s1");
    expect(forward.every((c) => c[3]?.undoOf === undefined)).toBe(true);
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

describe("ProjectMoveRunnerService: what the apps carry along is checked in the report", () => {
  const same = (id: string) => (id === "a1" ? ["DATABASE_URL", "SECRET_KEY", "PORT"] : ["QUEUE_URL"]);

  it("the variables are fingerprinted before the first link is touched (names and count only) and compared after the move", async () => {
    const { svc, w } = make({ envKeys: (id) => same(id) });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    const stored = planOf(w).apps.a1 as unknown as { env?: { count: number; hash: string } };
    expect(stored.env).toEqual({ count: 3, hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const check = planOf(w).report!.checks.find((c) => c.code === "env_integrity" && c.itemRef === "a1");
    expect(check).toMatchObject({ ok: true, detail: { before: 3, after: 3 } });
    // the stored plan holds no variable name (the link's own variable name was already there) and no value
    expect(JSON.stringify(w.move.plan)).not.toMatch(/SECRET_KEY|"PORT"/);
  });

  it("a variable that is gone after the move ends the move FAILED (verify_failed) and the report says how many were lost", async () => {
    const { svc, w } = make({ envKeys: (id, nth) => (id === "a1" && nth > 0 ? ["DATABASE_URL", "PORT"] : same(id)) });
    await svc.run("pm1");
    expect(w.move.phase).toBe("FAILED");
    expect(w.move.failureReason).toBe("verify_failed");
    expect(planOf(w).report!.checks.find((c) => c.code === "env_integrity" && c.itemRef === "a1")).toMatchObject({ ok: false, detail: { before: 3, after: 2 } });
  });

  it("variables that cannot be read leave no env line and never fail the move", async () => {
    const { svc, w } = make({ envKeys: () => null });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(planOf(w).report!.checks.some((c) => c.code === "env_integrity")).toBe(false);
  });

  it("an apps service without the variable reader (an older hub piece) leaves the move as it was", async () => {
    const { svc, w } = make();
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    expect(planOf(w).report!.checks.some((c) => c.code === "env_integrity")).toBe(false);
  });

  it("log drains that did not follow the app and a monitor that names the old address are said in the report but do not fail the move", async () => {
    const { svc, w } = make({
      logDrains: [{ appId: "a1", serverId: "s2" }, { appId: "a1", serverId: "s1" }],
      monitors: [{ appId: "a1", target: "https://web.old.example.net" }],
    });
    await svc.run("pm1");
    expect(w.move.phase).toBe("COMPLETED");
    const checks = planOf(w).report!.checks;
    expect(checks.find((c) => c.code === "log_drains_moved")).toMatchObject({ itemRef: "a1", ok: false, blocking: false, detail: { before: 2, after: 1 } });
    expect(checks.find((c) => c.code === "monitor_target")).toMatchObject({ itemRef: "a1", ok: false, blocking: false });
  });

  it("drains and the monitor on the target are green", async () => {
    const { svc, w } = make({ logDrains: [{ appId: "a1", serverId: "s2" }], monitors: [{ appId: "a1", target: "https://web.example.com" }] });
    await svc.run("pm1");
    const checks = planOf(w).report!.checks;
    expect(checks.find((c) => c.code === "log_drains_moved")).toMatchObject({ ok: true });
    expect(checks.find((c) => c.code === "monitor_target")).toMatchObject({ ok: true });
  });
});
