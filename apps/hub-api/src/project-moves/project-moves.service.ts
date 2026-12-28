import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { Prisma, Role, type ProjectMove } from "@prisma/client";
import { rollbackReport, type ProjectMoveItemView, type ProjectMovePhase, type ProjectMoveView } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AppMovesService } from "../app-moves/app-moves.service";
import { DatabasesService } from "../databases/databases.service";
import { dbContainerName, dbExtraVolumeName, dbVolumeName, supportsBackup, type DbEngine } from "../databases/database-script";
import { CryptoService } from "../crypto/crypto.service";
import { envDbReferences, planProjectMove, resolveSource, type Plan, type PlanApp, type PlanDb, type PlanFinding, type PlanImage, type ProjectDiskInput } from "./project-move-plan";
import { MovePreflightService } from "../app-moves/move-preflight.service";
import { ImageCarryService, localImageRefsIn, type ImageAssessment } from "../image-carry/image-carry.service";
import { DbMovePreflightService } from "./db-move-preflight";
import type { DbPortInfo } from "./db-move-ports";
import { OtherDbPreflightService } from "./db-move-preflight-other";
import { ProjectMoveRunnerService } from "./project-move-runner.service";
import { hasUndoable, parseItems, parsePlan, type StoredPlan } from "./project-move-state";
import { NotificationsService } from "../notifications/notifications.service";
import { overlayDomains } from "./project-move-report";
import { downtimeOf } from "./project-move-downtime";
import { parseReport } from "../app-moves/move-domain-plan";
import { assertTakesApps } from "../test-runs/test-worker-role";
import type { AnnotateProjectMoveInput, PreviewProjectMoveInput, RollbackProjectMoveInput, StartProjectMoveInput } from "./dto";

const NON_TERMINAL = ["QUEUED", "PRECHECK", "MOVING", "VERIFYING", "CUTOVER", "ROLLING_BACK"];
const CANCELLABLE = ["QUEUED", "PRECHECK", "MOVING"];
/** A move that has stopped for good: the owner may mark it as dealt with. */
const FINISHED_PHASES = ["COMPLETED", "ROLLED_BACK", "FAILED"];
const PREFLIGHT_CONCURRENCY = 3;
/** What an app's own preflight says that the project preview passes on without it stopping the move. */
const APP_NOTICE_CODES: readonly string[] = ["running_image_carried", "image_will_be_built", "image_carried", "registry_unverified", "docker_version_skew"];
/** The safety copy of a project move is announced this long before it is removed (longer than an app move's 24 h, so this one comes first). */
const REMIND_BEFORE_MS = 48 * 3600_000;

export interface ProjectMovePreview extends Plan {
  projectName: string;
  targetServerId: string;
  /** The published host ports of the databases that move: conflicts on the target, a free port to suggest, what was chosen. */
  dbPorts: DbPortInfo[];
}

const conflict = (code: string, message: string, extra: Record<string, unknown> = {}) => new ConflictException({ statusCode: 409, message, code, ...extra });

/**
 * Move a project and everything under it (applications, databases, compose services, their volumes and domains) from one Tugra server to
 * another (lane H). Team OWNER only; every privileged step is audited. The preview changes nothing; start re-runs it and refuses when any
 * blocker is left. The work is the runner's; this service authorizes, plans, records and reports.
 */
@Injectable()
export class ProjectMovesService {
  private readonly log = new Logger(ProjectMovesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly appMoves: AppMovesService,
    private readonly databases: DatabasesService,
    private readonly runner: ProjectMoveRunnerService,
    private readonly images: ImageCarryService,
    @Optional() private readonly crypto?: CryptoService,
    @Optional() private readonly preflights?: MovePreflightService,
    @Optional() private readonly dbPre?: DbMovePreflightService,
    @Optional() private readonly otherDbs?: OtherDbPreflightService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  /** An app's variable values (decrypted only to be searched, never kept); null when they cannot be read. */
  private envValues(envEnc: string | null): string[] | null {
    if (!envEnc) return [];
    if (!this.crypto) return null;
    try {
      const v: unknown = JSON.parse(this.crypto.decrypt(envEnc));
      return v && typeof v === "object" && !Array.isArray(v) ? Object.values(v).filter((x): x is string => typeof x === "string") : [];
    } catch {
      return null;
    }
  }

  // ───────────────────────────── authorization ─────────────────────────────

  private async loadProject(projectId: string) {
    const p = await this.prisma.project.findUnique({ where: { id: projectId }, select: { id: true, name: true, teamId: true } });
    if (!p) throw new NotFoundException("project not found");
    return p;
  }

  private async requireOwner(userId: string, teamId: string, projectId: string): Promise<void> {
    if ((await this.access.teamRole(userId, teamId)) !== Role.OWNER) throw new ForbiddenException("only a team owner can move a project");
    await this.access.requireProjectAccess(userId, teamId, projectId);
  }

  private async requireMember(userId: string, teamId: string, projectId: string): Promise<void> {
    if (!(await this.access.teamRole(userId, teamId))) throw new ForbiddenException("not a member of this team");
    await this.access.requireProjectAccess(userId, teamId, projectId);
  }

  // ───────────────────────────── preview ─────────────────────────────

  /** POST preview: read-only. Probes the agents through the apps' own preflights but changes nothing. */
  async preview(userId: string, input: PreviewProjectMoveInput): Promise<ProjectMovePreview> {
    const project = await this.loadProject(input.projectId);
    await this.requireOwner(userId, project.teamId, project.id);
    return this.compute(userId, project, input, false);
  }

  private async compute(userId: string, project: { id: string; name: string; teamId: string }, input: PreviewProjectMoveInput, fresh: boolean): Promise<ProjectMovePreview> {
    // A target in another team is "not found": no oracle for other teams' servers.
    const target = await this.prisma.server.findUnique({ where: { id: input.targetServerId }, include: { testWorker: true } });
    if (!target || target.teamId !== project.teamId) throw new NotFoundException("server not found");
    assertTakesApps(target);

    const envs = await this.prisma.environment.findMany({ where: { projectId: project.id }, select: { id: true } });
    const envIds = envs.map((e) => e.id);
    const [appRows, dbRows] = await Promise.all([
      this.prisma.application.findMany({ where: { environmentId: { in: envIds }, teamId: project.teamId, isPreview: false }, select: { id: true, name: true, serverId: true, status: true, image: true, composeFile: true, clusterId: true } }),
      this.prisma.database.findMany({
        where: { environmentId: { in: envIds }, teamId: project.teamId, temporary: false },
        select: { id: true, name: true, engine: true, serverId: true, status: true, backupDestinationId: true, volumes: true, pitrEnabled: true, image: true, hostPort: true },
      }),
    ]);
    const appIds = appRows.map((a) => a.id);
    const dbIds = dbRows.map((d) => d.id);
    const links = await this.prisma.appDatabaseLink.findMany({ where: { OR: [{ appId: { in: appIds } }, { databaseId: { in: dbIds } }] }, select: { appId: true, databaseId: true } });
    const apps: PlanApp[] = appRows.map((a) => ({ id: a.id, name: a.name, serverId: a.serverId, status: a.status, clusterId: a.clusterId, linkedDbIds: links.filter((l) => l.appId === a.id).map((l) => l.databaseId) }));
    const storageIds = dbRows.map((d) => d.backupDestinationId).filter((x): x is string => !!x);
    const storages = storageIds.length ? await this.prisma.backupDestination.findMany({ where: { id: { in: storageIds } }, select: { id: true, type: true } }) : [];
    const sftp = new Set(storages.filter((d) => d.type === "SFTP").map((d) => d.id));
    const dbs: PlanDb[] = dbRows.map((d) => ({
      id: d.id,
      name: d.name,
      engine: d.engine,
      serverId: d.serverId,
      status: d.status,
      backupDestinationId: d.backupDestinationId,
      ...(d.backupDestinationId && sftp.has(d.backupDestinationId) ? { sftpStorage: true } : {}),
      extraVolumes: Array.isArray(d.volumes) ? d.volumes.length : 0,
      pitrEnabled: d.pitrEnabled,
      outsideLinkedApps: links.filter((l) => l.databaseId === d.id && !appIds.includes(l.appId)).map((l) => l.appId),
    }));

    const source = resolveSource(input.sourceServerId, apps, dbs);
    const sourceServer = source.serverId ? await this.prisma.server.findUnique({ where: { id: source.serverId }, select: { id: true, teamId: true, status: true } }) : null;
    if (source.serverId && (!sourceServer || sourceServer.teamId !== project.teamId)) throw new NotFoundException("server not found");

    const active = await this.prisma.projectMove.findFirst({ where: { projectId: project.id, phase: { in: NON_TERMINAL } }, select: { id: true } });
    const activeMoves = await this.prisma.appMove.findMany({ where: { appId: { in: appIds }, phase: { notIn: ["COMPLETED", "ROLLED_BACK", "FAILED"] } }, select: { appId: true } });

    // a swarm service is scheduled by its cluster: it is not moved (the plan says so) and has no move preflight of its own
    const moving = apps.filter((a) => a.serverId === source.serverId && !a.clusterId);
    const appPreflight: Record<string, string[]> = {};
    const appFindings: Record<string, PlanFinding[]> = {};
    const appNotices: Record<string, PlanFinding[]> = {};
    const appBytes: Record<string, number> = {};
    // Each app's own move preflight (probes both agents; changes nothing), a few at a time.
    for (let i = 0; i < moving.length; i += PREFLIGHT_CONCURRENCY) {
      await Promise.all(
        moving.slice(i, i + PREFLIGHT_CONCURRENCY).map(async (a) => {
          if (!source.serverId || source.serverId === target.id) return;
          try {
            const r = await this.appMoves.preflight(userId, a.id, { targetServerId: target.id, acknowledge: input.acknowledge, probeLink: false }, { fresh });
            appPreflight[a.id] = r.blockers.map((b) => b.code);
            appFindings[a.id] = r.blockers.map((b) => ({ code: b.code, ...(b.details ? { details: b.details } : {}) }));
            appNotices[a.id] = (r.warnings ?? []).filter((w) => APP_NOTICE_CODES.includes(w.code)).map((w) => ({ code: w.code, ...(w.details ? { details: w.details } : {}) }));
            // what this app puts on the target: its volumes and the image that travels with it
            appBytes[a.id] = (r.plan?.totalBytes ?? 0) + (r.plan?.image?.mode === "carry" ? (r.plan.image.sizeBytes ?? 0) : 0);
          } catch (e) {
            if (e instanceof ForbiddenException) throw e;
            appPreflight[a.id] = ["preflight_unavailable"];
          }
        }),
      );
    }

    // The Tugra-owned local images the moving items run: asked of the agents (read-only) when both are reachable; the plan says what each needs.
    const images: PlanImage[] = [];
    const bothOnline = !!source.serverId && source.serverId !== target.id && this.agentWs.isOnline(source.serverId) && this.agentWs.isOnline(target.id);
    if (bothOnline) {
      const wanted: Array<{ itemName: string; refs: string[] }> = [
        ...dbRows.filter((d) => d.serverId === source.serverId && d.status !== "NEW").map((d) => ({ itemName: d.name, refs: localImageRefsIn(d.image) })),
        ...appRows.filter((a) => a.serverId === source.serverId && !a.clusterId).map((a) => ({ itemName: a.name, refs: localImageRefsIn(a.image, a.composeFile) })),
      ].filter((w) => w.refs.length > 0);
      const found = wanted.length ? new Map((await this.images.assess(source.serverId!, target.id, wanted.flatMap((w) => w.refs))).map((a) => [a.ref, a])) : new Map<string, ImageAssessment>();
      for (const w of wanted) {
        for (const ref of w.refs) {
          const a = found.get(ref);
          images.push({ itemName: w.itemName, state: a?.state ?? "unavailable", sizeBytes: a?.sizeBytes ?? null });
        }
      }
    }

    const plan = planProjectMove({
      sourceServerId: source.serverId,
      targetServerId: target.id,
      apps,
      dbs,
      agentOnline: { source: source.serverId ? this.agentWs.isOnline(source.serverId) : true, target: this.agentWs.isOnline(target.id) },
      serversReady: { source: sourceServer ? sourceServer.status === "ONLINE" : true, target: target.status === "ONLINE" },
      backupEngines: new Set(dbs.map((d) => d.engine).filter((e) => supportsBackup(e as DbEngine))),
      activeProjectMove: !!active,
      appPreflight,
      appFindings,
      appNotices,
      appsWithActiveMove: new Set(activeMoves.map((m) => m.appId)),
      images,
      ...(await this.serverAndDiskFacts({ sourceId: source.serverId, target, dbRows, moving, appBytes, images, bothOnline, fresh })),
    });
    if (source.several && !plan.blockers.some((b) => b.code === "items_on_several_servers")) plan.blockers.push({ code: "items_on_several_servers" });
    // what the databases need of the target that apps do not (extensions in the copy's image): project-moves/db-move-preflight.ts
    let dbPorts: DbPortInfo[] = [];
    if (this.dbPre && source.serverId && bothOnline) {
      const x = await this.dbPre.check({ dbs: dbRows.filter((d) => d.serverId === source.serverId), sourceServerId: source.serverId, targetServerId: target.id, appIds: moving.map((a) => a.id), choices: input.dbPorts });
      plan.blockers.push(...x.blockers);
      plan.warnings.push(...x.warnings);
      dbPorts = x.dbPorts;
    }
    // the apps' own connection strings (not links): every app of the team on the source server, the moving ones and the others
    if (source.serverId && source.serverId !== target.id) {
      const movingDbs = dbRows.filter((d) => d.serverId === source.serverId && d.status !== "NEW");
      if (movingDbs.length) {
        const aliases = await this.prisma.database.findMany({ where: { id: { in: movingDbs.map((d) => d.id) } }, select: { id: true, networkAliases: true } });
        const names = new Map(aliases.map((d) => [d.id, d.networkAliases ?? []]));
        const onServer = await this.prisma.application.findMany({ where: { serverId: source.serverId, teamId: project.teamId, isPreview: false }, select: { id: true, name: true, envEnc: true } });
        const srv = await this.prisma.server.findUnique({ where: { id: source.serverId }, select: { publicIp: true, publicIpv6: true } });
        const refs = envDbReferences({
          dbs: movingDbs.map((d) => ({ name: d.name, names: [dbContainerName({ id: d.id }), ...(names.get(d.id) ?? [])] })),
          apps: onServer.map((a) => ({ name: a.name, moving: appIds.includes(a.id), values: this.envValues(a.envEnc) })),
          sourceAddresses: [srv?.publicIp, srv?.publicIpv6].filter((x): x is string => !!x),
        });
        plan.blockers.push(...refs.blockers);
        plan.warnings.push(...refs.warnings);
      }
    }
    // MongoDB replica set, server versions, MySQL schemas and accounts: asked of each running source database (read-only)
    if (this.otherDbs && source.serverId && source.serverId !== target.id) {
      const extra = await this.otherDbs.assess({ databaseIds: dbIds, serverId: source.serverId, online: bothOnline, acknowledge: input.acknowledge, targetServerId: target.id });
      plan.blockers.push(...extra.blockers);
      plan.warnings.push(...extra.warnings);
    }
    return { ...plan, projectName: project.name, targetServerId: target.id, dbPorts };
  }

  /**
   * The project-wide checks the apps' own preflights cannot make: the servers' fitness when databases travel (or no app does), and everything
   * the project puts on the target against the target's free disk. Read-only; a failed read is reported as such, never as "fits".
   */
  private async serverAndDiskFacts(c: {
    sourceId: string | null;
    target: { id: string; name: string };
    dbRows: Array<{ id: string; name: string; serverId: string; status: string; volumes: unknown; backupDestinationId?: string | null }>;
    moving: PlanApp[];
    appBytes: Record<string, number>;
    images: PlanImage[];
    bothOnline: boolean;
    fresh: boolean;
  }): Promise<{ hostFindings?: Array<{ server: string; findings: PlanFinding[] }>; disk?: ProjectDiskInput | null }> {
    if (!this.preflights || !c.sourceId || c.sourceId === c.target.id || !c.bothOnline) return {};
    const [srcRow, dstRow] = await Promise.all([this.prisma.server.findUnique({ where: { id: c.sourceId } }), this.prisma.server.findUnique({ where: { id: c.target.id } })]);
    if (!srcRow || !dstRow) return {};
    const movingDbs = c.dbRows.filter((d) => d.serverId === c.sourceId && d.status !== "NEW");
    const out: { hostFindings?: Array<{ server: string; findings: PlanFinding[] }>; disk?: ProjectDiskInput | null } = {};
    // the apps' own preflights already read the servers; a database (or an empty app list) needs the same read once, with `gpg` for its backup
    // `gpg` only when a database's backup is actually encrypted (the destination says so); a plain backup never runs it
    const destIds = [...new Set(c.dbRows.filter((d) => movingDbs.includes(d)).map((d) => (d as { backupDestinationId?: string | null }).backupDestinationId).filter((x): x is string => !!x))];
    const encrypted = destIds.length ? (await this.prisma.backupDestination.findMany({ where: { id: { in: destIds }, encryptionEnabled: true }, select: { id: true } })).length > 0 : false;
    if (movingDbs.length || c.moving.length === 0) out.hostFindings = await this.preflights.hostFindings(srcRow, dstRow, encrypted ? ["gpg"] : [], { fresh: c.fresh });

    const dbVolumes = movingDbs.map((d) => ({
      db: d,
      names: [dbVolumeName(d), ...(Array.isArray(d.volumes) ? (d.volumes as Array<{ name?: unknown }>).filter((v) => typeof v?.name === "string").map((v) => dbExtraVolumeName(d, v.name as string)) : [])],
    }));
    const names = dbVolumes.flatMap((v) => v.names);
    const measured = await this.preflights.measureVolumes(srcRow, dstRow, names, { fresh: c.fresh });
    const items: number[] = c.moving.map((a) => c.appBytes[a.id] ?? 0);
    const unsized: string[] = [];
    if (!measured && (names.length || items.some((n) => n > 0))) {
      out.disk = { totalBytes: 0, largestBytes: 0, targetDockerFreeBytes: null, targetStagingFreeBytes: null, sameDevice: true, unsizedItems: ["servers"], server: dstRow.name };
      return out;
    }
    if (!measured) return out;
    for (const v of dbVolumes) {
      const sizes = v.names.map((n) => measured.sizes[n]);
      if (sizes.some((n) => n == null)) unsized.push(v.db.name);
      items.push(sizes.reduce<number>((a, n) => a + (n ?? 0), 0));
    }
    // a local image that travels with the move (not counted by an app's own preflight): its size, or unknown
    for (const img of c.images) if (img.state === "carry") (img.sizeBytes == null ? unsized.push(img.itemName) : items.push(img.sizeBytes));
    out.disk = {
      totalBytes: items.reduce((a, n) => a + n, 0),
      largestBytes: Math.max(0, ...items),
      targetDockerFreeBytes: measured.targetDockerFreeBytes,
      targetStagingFreeBytes: measured.targetStagingFreeBytes,
      sameDevice: measured.sameDevice,
      unsizedItems: unsized,
      server: dstRow.name,
    };
    return out;
  }

  // ───────────────────────────── start ─────────────────────────────

  async start(userId: string, input: StartProjectMoveInput): Promise<{ moveId: string; phase: "QUEUED" }> {
    const project = await this.loadProject(input.projectId);
    await this.requireOwner(userId, project.teamId, project.id);
    if (input.confirmName !== project.name) throw new BadRequestException({ statusCode: 400, message: "type the project's exact name to confirm the move", code: "confirm_name_mismatch" });
    const plan = await this.compute(userId, project, input, true);
    if (plan.blockers.length) throw conflict("preflight_failed", "the move cannot start: the preview has blockers", { blockers: plan.blockers });
    const target = await this.prisma.server.findUnique({ where: { id: input.targetServerId }, select: { publicIp: true } });

    const stored: StoredPlan = {
      v: 1,
      acks: input.acknowledge,
      repointDns: input.repointDns,
      confirmName: project.name,
      ...(input.warmBuild ? { warmBuild: true } : {}),
      dbs: Object.fromEntries(plan.items.filter((i) => i.kind === "database").map((i) => [i.refId, { stage: "pending" as const, configOnly: i.configOnly, oldName: i.name, ...portOf(plan.dbPorts, i.refId) }])),
      apps: Object.fromEntries(plan.items.filter((i) => i.kind === "application").map((i) => [i.refId, { stage: "pending" as const, links: [], hadDbNetwork: false, wasRunning: false }])),
      frozen: [],
      targetIp: target?.publicIp ?? null,
      warnings: plan.warnings.map((w) => (w.ref ? `${w.code}:${w.ref}` : w.code)),
    };
    const items: ProjectMoveItemView[] = plan.items.map((i) => ({ kind: i.kind, refId: i.refId, name: i.name, childId: null, phase: "pending", tempAddress: null }));

    const row: ProjectMove = await this.prisma.$transaction(
        async (tx) => {
          // One live move per project: the project row is the lock.
          await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${project.id} FOR UPDATE`;
          const busy = await tx.projectMove.findFirst({ where: { projectId: project.id, phase: { in: NON_TERMINAL } }, select: { id: true } });
          if (busy) throw conflict("project_move_active", "this project already has a move in progress");
          return tx.projectMove.create({
            data: {
              teamId: project.teamId,
              actorId: userId,
              projectId: project.id,
              sourceServerId: plan.sourceServerId!,
              targetServerId: plan.targetServerId,
              plan: stored as unknown as Prisma.InputJsonValue,
              items: items as unknown as Prisma.InputJsonValue,
              retainDays: input.retainDays,
              repointDns: input.repointDns,
            },
          });
        },
        { timeout: 15_000 },
      );
    await this.audit.log({
      actor: userId,
      action: "project.move.start",
      target: project.id,
      meta: { moveId: row.id, from: plan.sourceServerId, to: plan.targetServerId, applications: items.filter((i) => i.kind === "application").length, databases: items.filter((i) => i.kind === "database").length, retainDays: input.retainDays },
    });
    void this.runner.run(row.id).catch((e: unknown) => this.log.error(`project move run failed: ${e instanceof Error ? e.constructor.name : "unknown"}`));
    return { moveId: row.id, phase: "QUEUED" };
  }

  // ───────────────────────────── read ─────────────────────────────

  async get(userId: string, id: string): Promise<ProjectMoveView> {
    const row = await this.loadRow(id);
    await this.requireMember(userId, row.teamId, row.projectId);
    return this.withLiveDomains(this.toView(row), row);
  }

  async list(userId: string, projectId: string): Promise<ProjectMoveView[]> {
    const project = await this.loadProject(projectId);
    await this.requireMember(userId, project.teamId, project.id);
    const rows = await this.prisma.projectMove.findMany({ where: { projectId }, orderBy: { createdAt: "desc" }, take: 20 });
    return Promise.all(rows.map((r) => this.withLiveDomains(this.toView(r), r)));
  }

  /**
   * The names' state that keeps moving after the move (the certificates, followed for a day) and, for a move that ended badly, the names
   * that still point at the new server, read from the app moves. A name that cannot be read leaves the stored report as it is.
   */
  private async withLiveDomains(view: ProjectMoveView, row: ProjectMove): Promise<ProjectMoveView> {
    try {
      const plan = parsePlan(row.plan);
      const ids = Object.values(plan.apps).map((a) => a.moveId).filter((x): x is string => !!x);
      const undoIds = Object.values(plan.undo?.apps ?? {}).map((a) => a.moveId).filter((x): x is string => !!x);
      if (ids.length + undoIds.length === 0 || !["COMPLETED", "FAILED", "ROLLED_BACK"].includes(row.phase)) return view;
      const moves = await this.prisma.appMove.findMany({ where: { id: { in: [...ids, ...undoIds] } }, select: { id: true, domainsReport: true } });
      const reportOf = (set: string[]) => moves.filter((m) => set.includes(m.id)).map((m) => parseReport(m.domainsReport));
      const report = overlayDomains(view.report, reportOf(ids), plan.targetIp, reportOf(undoIds), Object.keys(plan.undo?.apps ?? {}).length > 0);
      return report ? { ...view, report } : view;
    } catch {
      return view;
    }
  }

  // ───────────────────────────── cancel and purge ─────────────────────────────

  /** Before any app has moved the move can be stopped (it rolls back by itself); afterwards it rolls forward or fails. */
  /**
   * The owner's record on a move in the project's history: a note (what was checked, what is left) and a "dealt with" mark. The mark is
   * for a finished move only (completed, rolled back or failed); a note may be written at any time. Nothing about the move itself changes.
   */
  async annotate(userId: string, id: string, input: AnnotateProjectMoveInput): Promise<ProjectMoveView> {
    const row = await this.loadRow(id);
    await this.requireOwner(userId, row.teamId, row.projectId);
    if (input.complete === true && !FINISHED_PHASES.includes(row.phase)) throw conflict("move_not_finished", "a move can be marked as dealt with only once it has finished");
    const data: Prisma.ProjectMoveUpdateInput = {};
    if (input.note !== undefined) data.note = input.note === null || input.note.trim() === "" ? null : input.note.trim();
    if (input.complete === true && !row.completedAt) {
      data.completedAt = new Date();
      data.completedBy = userId;
    }
    if (input.complete === false) {
      data.completedAt = null;
      data.completedBy = null;
    }
    const next = await this.prisma.projectMove.update({ where: { id }, data });
    await this.audit.log({ actor: userId, action: "project.move.annotate", target: row.projectId, meta: { moveId: id, ...(input.note !== undefined ? { note: data.note === null ? "cleared" : "set" } : {}), ...(input.complete !== undefined ? { complete: input.complete } : {}) } });
    return this.withLiveDomains(this.toView(next), next);
  }

  async cancel(userId: string, id: string): Promise<void> {
    const row = await this.loadRow(id);
    await this.requireOwner(userId, row.teamId, row.projectId);
    if (!CANCELLABLE.includes(row.phase)) throw conflict("move_not_cancellable", "this move can no longer be cancelled");
    const won = await this.prisma.projectMove.updateMany({ where: { id, phase: { in: CANCELLABLE } }, data: { cancelRequested: true } });
    if (won.count !== 1) throw conflict("move_not_cancellable", "this move can no longer be cancelled");
    await this.audit.log({ actor: userId, action: "project.move.cancel", target: row.projectId, meta: { moveId: id, phase: row.phase } });
  }

  /**
   * Undo a FAILED move (the owner's decision after a partial move). The project's name is typed; nothing else may be moving this project,
   * and none of the app moves the project move started may still be running (the undo would race them). The runner does the work and
   * says how it ended; pressing it again after a failed undo continues from where it stopped.
   */
  async rollback(userId: string, id: string, input: RollbackProjectMoveInput): Promise<{ moveId: string; phase: "ROLLING_BACK" }> {
    const row = await this.loadRow(id);
    await this.requireOwner(userId, row.teamId, row.projectId);
    const project = await this.loadProject(row.projectId);
    if (input.confirmName !== project.name) throw new BadRequestException({ statusCode: 400, message: "type the project's exact name to confirm", code: "confirm_name_mismatch" });
    if (row.phase !== "FAILED") throw conflict("move_not_rollbackable", "only a failed move can be undone");
    const plan = parsePlan(row.plan);
    if (plan.safetyPurged) throw conflict("move_not_rollbackable", "the safety copy was already removed");
    if (!hasUndoable(plan)) throw conflict("nothing_to_roll_back", "this move changed nothing that needs undoing");
    const other = await this.prisma.projectMove.findFirst({ where: { projectId: row.projectId, phase: { in: NON_TERMINAL }, NOT: { id } }, select: { id: true } });
    if (other) throw conflict("project_move_active", "this project already has a move in progress");
    const childIds = Object.values(plan.apps).map((a) => a.moveId).filter((x): x is string => !!x);
    const live = childIds.length ? await this.prisma.appMove.findFirst({ where: { id: { in: childIds }, phase: { notIn: ["COMPLETED", "ROLLED_BACK", "FAILED"] } }, select: { id: true } }) : null;
    if (live) throw conflict("child_move_active", "an app move of this project is still running");

    plan.ownerRollback = true;
    delete plan.undoUntil; // each press of Undo gets a fresh deadline (set by the runner before it stops anything); the stages already done are kept
    const won = await this.prisma.projectMove.updateMany({
      where: { id, phase: "FAILED" },
      // the owner's "dealt with" mark was about how the move had ended: an undo is a new outcome to look at (the note stays)
      data: { phase: "ROLLING_BACK", plan: plan as unknown as Prisma.InputJsonValue, finishedAt: null, ownerId: null, heartbeatAt: null, completedAt: null, completedBy: null },
    });
    if (won.count !== 1) throw conflict("move_not_rollbackable", "only a failed move can be undone");
    await this.audit.log({ actor: userId, action: "project.move.owner-rollback", target: row.projectId, meta: { moveId: id, failure: row.failureReason ?? null } });
    void this.runner.run(id).catch((e: unknown) => this.log.error(`project move undo failed: ${e instanceof Error ? e.constructor.name : "unknown"}`));
    return { moveId: id, phase: "ROLLING_BACK" };
  }

  /**
   * Remove the safety copy of a COMPLETED move now: the old databases that were set aside (only when stopped and used by nothing) and the
   * apps' archived source volumes. Returns how many databases were removed.
   */
  async purgeSafetyCopy(userId: string, id: string): Promise<{ removed: number; kept: number }> {
    const row = await this.loadRow(id);
    await this.requireOwner(userId, row.teamId, row.projectId);
    if (row.phase !== "COMPLETED") throw conflict("move_not_completed", "only a completed move has a safety copy");
    const plan = parsePlan(row.plan);
    if (plan.safetyPurged) throw conflict("nothing_to_purge", "the safety copy was already removed");
    const out = await this.purge(userId, row, plan, { automatic: false });
    await this.audit.log({ actor: userId, action: "project.move.purge", target: row.projectId, meta: { moveId: id, ...out } });
    return out;
  }

  /**
   * `automatic` is the timer's purge (this move's own deadline passed): it never disposes of the OLDER generation a child app move
   * replaced - that archive keeps its own, later deadline (see releasePriorArchives). The owner's explicit purge may.
   */
  private async purge(userId: string, row: ProjectMove, plan: StoredPlan, opts: { automatic: boolean }): Promise<{ removed: number; kept: number }> {
    let removed = 0;
    let kept = 0;
    for (const [sourceId, st] of Object.entries(plan.dbs)) {
      if (!st.setAside) continue;
      const db = await this.prisma.database.findUnique({ where: { id: sourceId }, select: { id: true, status: true } });
      if (!db) continue;
      const used = await this.prisma.appDatabaseLink.count({ where: { databaseId: sourceId } });
      if (db.status !== "STOPPED" || used > 0) {
        kept++;
        continue;
      }
      await this.databases.remove(userId, sourceId, { keepVolume: false });
      removed++;
    }
    for (const [appId, a] of Object.entries(plan.apps)) {
      if (!a.moveId) continue;
      await this.appMoves.purgeSource(userId, appId, a.moveId, { automatic: opts.automatic }).catch(() => undefined); // the app move's own archive; its sweeper retries
    }
    plan.safetyPurged = true;
    await this.prisma.projectMove.update({ where: { id: row.id }, data: { plan: plan as unknown as Prisma.InputJsonValue } });
    return { removed, kept };
  }

  /**
   * Hourly: tell the team, once, that a completed move's safety copy is removed within 48 h (`move_archive_expiring`). The copy is only
   * ever removed AFTER `archiveUntil` (purgeDue). The project move owns the policy of its app moves' archives: they never announce or
   * purge on their own. Returns the ids it announced.
   */
  async remindDue(now = new Date()): Promise<string[]> {
    if (!this.notifications) return [];
    // eligibility is decided IN THE DATABASE (so a page of rows is never crowded out by ones that cannot be announced)...
    const soon = await this.prisma.projectMove.findMany({
      where: { phase: "COMPLETED", reminderAt: null, archiveUntil: { gt: now, lte: new Date(now.getTime() + REMIND_BEFORE_MS) } },
      orderBy: { archiveUntil: "asc" },
      take: 50,
    });
    const done: string[] = [];
    for (const row of soon) {
      // ...and the announcement is CLAIMED atomically on its own column: of two sweeps over the same row, one wins and sends. The plan is
      // never rewritten here, so nothing can restore an older plan over a purge's `safetyPurged`.
      const won = await this.prisma.projectMove.updateMany({ where: { id: row.id, phase: "COMPLETED", reminderAt: null }, data: { reminderAt: now } });
      if (won.count !== 1 || !row.archiveUntil) continue;
      if (parsePlan(row.plan).safetyPurged) continue; // already removed: nothing to announce (the claim keeps it out of every later page)
      const project = await this.prisma.project.findUnique({ where: { id: row.projectId }, select: { name: true } });
      await this.notifications
        .fireForEvent(row.teamId, "move_archive_expiring", { kind: "project", projectId: row.projectId, name: project?.name ?? row.projectId, archiveUntil: row.archiveUntil.toISOString(), hours: Math.max(1, Math.round((row.archiveUntil.getTime() - now.getTime()) / 3600_000)) })
        .catch((e: unknown) => this.log.warn(`safety copy reminder failed: ${e instanceof Error ? e.constructor.name : "unknown"}`));
      done.push(row.id);
    }
    return done;
  }

  /** Hourly: remove the safety copy of moves whose retention has passed. Never touches a move whose owner is no longer an owner. */
  async purgeDue(now = new Date()): Promise<string[]> {
    const due = await this.prisma.projectMove.findMany({ where: { phase: "COMPLETED", archiveUntil: { lt: now } }, take: 50 });
    const done: string[] = [];
    for (const row of due) {
      const plan = parsePlan(row.plan);
      if (plan.safetyPurged) continue;
      if ((await this.access.teamRole(row.actorId, row.teamId)) !== Role.OWNER) continue;
      try {
        await this.purge(row.actorId, row, plan, { automatic: true });
        await this.audit.log({ actor: "system", action: "project.move.purge", target: row.projectId, meta: { moveId: row.id, due: true } });
        done.push(row.id);
      } catch (e) {
        this.log.warn(`safety copy purge failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
      }
    }
    return done;
  }

  // ───────────────────────────── view ─────────────────────────────

  private async loadRow(id: string): Promise<ProjectMove> {
    const row = await this.prisma.projectMove.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("move not found");
    return row;
  }

  toView(row: ProjectMove): ProjectMoveView {
    const plan = parsePlan(row.plan);
    const items = parseItems(row.items);
    // the measured outage is read from what was recorded as it happened (an undo still adds to it); a move with no report still shows it
    const downtime = downtimeOf(plan.downtime, (id) => items.find((i) => i.refId === id)?.name ?? id);
    const report = plan.report ? (downtime ? { ...plan.report, downtime } : plan.report) : downtime ? { checks: [], dns: [], warnings: [], downtime } : null;
    return {
      id: row.id,
      projectId: row.projectId,
      sourceServerId: row.sourceServerId,
      targetServerId: row.targetServerId,
      phase: row.phase as ProjectMovePhase,
      items: finalItems(row.phase, items),
      retainDays: row.retainDays,
      archiveUntil: row.archiveUntil?.toISOString() ?? null,
      failureCode: row.failureReason,
      failureDetail: plan.prebuildFailure ?? plan.failureInfo ?? null,
      report,
      rollbackAvailable: row.phase === "FAILED" && !plan.safetyPurged && hasUndoable(plan),
      rollback: row.phase === "FAILED" || row.phase === "ROLLING_BACK" ? rollbackReport(plan.rollbackRemaining ?? []) : null,
      note: row.note ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      finishedAt: row.finishedAt?.toISOString() ?? null,
    };
  }
}

/** The host port a database copy publishes, as the preview settled it (kept, chosen or none): stored with the database's stage. Absent when the database publishes none. */
const portOf = (ports: DbPortInfo[], id: string): { hostPort?: number | null; hostPortSrc?: number } => {
  const p = ports.find((x) => x.databaseId === id);
  return p ? { hostPort: p.final, hostPortSrc: p.port } : {};
};

/** After a move ended badly an item never reads as still in flight: a rolled-back move put everything back; a stopped one left the
 *  items that were not finished where they were. */
export function finalItems<T extends { phase: string }>(movePhase: string, items: T[]): T[] {
  if (movePhase === "ROLLED_BACK") return items.map((i) => ({ ...i, phase: "rolled_back" }));
  if (movePhase === "FAILED") return items.map((i) => (i.phase === "moved" ? i : { ...i, phase: "stopped" }));
  return items;
}
