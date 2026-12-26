import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import type { Application, ObjectBackupPolicy, ObjectBackupRun } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService, canAccessResource, isScoped, type MembershipAccess } from "../common/team-access.service";
import { loadProjectCtx, loadProjectCtxMany } from "../common/resource-project";
import { assertDestinationUsable } from "../destinations/destination-use";
import { nextRuns } from "../common/cron";
import { BackupAlertsService } from "../backups/backup-alerts.service";
import { ObjectBackupRunnerService } from "./object-backup-runner.service";
import { ObjectBackupSchedulerService } from "./object-backups.scheduler.service";
import { minioServices, runsMinio } from "./minio-source";
import type {
  CreateObjectBackupInput,
  ObkPolicyView,
  ObkRunStats,
  ObkRunStatus,
  ObkRunView,
  ObkSourceBuckets,
  ObkSourceCandidate,
  RestoreObjectBackupInput,
  UpdateObjectBackupInput,
} from "./dto";
import { normalizePrefix } from "./dto";

type PolicyRow = ObjectBackupPolicy;

export function toRunView(r: ObjectBackupRun): ObkRunView {
  return {
    id: r.id,
    policyId: r.policyId,
    kind: r.kind === "RESTORE" ? "RESTORE" : "BACKUP",
    trigger: r.trigger === "manual" ? "manual" : "schedule",
    status: r.status as ObkRunStatus,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    stats: (r.stats ?? null) as ObkRunStats | null,
    error: r.error,
  };
}

/**
 * Object-storage backups: authorization, validation and the policy CRUD around the runner. Team-scoped: reads need membership of
 * the policy's team; every mutation needs `backups` on it. The source app must belong to a team the caller has `backups` on and the
 * destination goes through {@link assertDestinationUsable} (same team, or a team where the caller manages `integrations`). No method
 * here returns or logs a credential: the MinIO root credentials and the S3 keys are read inside the runner only.
 */
@Injectable()
export class ObjectBackupsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly runner: ObjectBackupRunnerService,
    private readonly scheduler: ObjectBackupSchedulerService,
    private readonly alerts: BackupAlertsService,
  ) {}

  // ───────────────────────────── authorization ─────────────────────────────

  private async loadPolicy(id: string): Promise<PolicyRow> {
    const p = await this.prisma.objectBackupPolicy.findUnique({ where: { id } });
    if (!p) throw new NotFoundException("object backup not found");
    return p;
  }

  private async authorizeRead(userId: string, id: string): Promise<{ p: PolicyRow; canWrite: boolean }> {
    const p = await this.loadPolicy(id);
    const member = await this.access.membershipAccess(userId, p.teamId);
    if (!member) throw new ForbiddenException("not a member of this team");
    if (!(await this.reachable([p], new Map([[p.teamId, member]]))).length) throw new ForbiddenException("no access to this resource");
    const perms = await this.access.membershipPermissions(userId, p.teamId);
    return { p, canWrite: !!perms?.has("backups") };
  }

  /** The policies of the apps the caller may open. One whose app is gone is the team's: a member who reaches only some projects does not see it. */
  private async reachable(rows: PolicyRow[], access: ReadonlyMap<string, MembershipAccess>): Promise<PolicyRow[]> {
    if (rows.every((r) => access.has(r.teamId) && !isScoped(access.get(r.teamId)))) return rows;
    const apps = await this.prisma.application.findMany({ where: { id: { in: rows.map((r) => r.appId).filter((x): x is string => !!x) } }, select: { id: true, environmentId: true } });
    const ctx = await loadProjectCtxMany(this.prisma, apps.map((a) => a.environmentId));
    const projectOf = new Map(apps.map((a) => [a.id, ctx.get(a.environmentId)?.projectId ?? null]));
    return rows.filter((r) => {
      const m = access.get(r.teamId);
      if (!m) return false;
      return !isScoped(m) || (!!r.appId && projectOf.has(r.appId) && canAccessResource(m, r.appId, projectOf.get(r.appId) ?? null));
    });
  }

  private async authorizeWrite(userId: string, id: string): Promise<PolicyRow> {
    const p = await this.loadPolicy(id);
    await this.access.requirePermission(userId, p.teamId, "backups");
    return p;
  }

  /** The source app, readable AND writable by the caller (`backups` on its team + per-resource scoping). */
  private async requireApp(userId: string, appId: string): Promise<Application> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException("app not found");
    await this.access.requirePermission(userId, app.teamId, "backups");
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
    return app;
  }

  /** The destination must be usable by the caller for this team, an S3 one, encrypted, and not hold the policy's own target bucket. */
  private async checkDestination(userId: string, teamId: string, destinationId: string, targetBucket: string): Promise<void> {
    await assertDestinationUsable(this.prisma, this.access, userId, destinationId, teamId);
    const d = await this.prisma.backupDestination.findUnique({ where: { id: destinationId }, select: { type: true, s3Bucket: true, s3Endpoint: true, encryptionEnabled: true, encryptionKey: true } });
    if (!d) throw new BadRequestException("backup destination not found in this team");
    if (d.type !== "S3" || !d.s3Endpoint) throw new BadRequestException("object backups need an S3 backup destination");
    if (!d.encryptionEnabled || !d.encryptionKey) throw new BadRequestException("the backup destination must have encryption enabled: object backups are encrypted with its key");
    if (d.s3Bucket === targetBucket) throw new BadRequestException("the target bucket must be a separate bucket from the destination's own bucket");
  }

  // ───────────────────────────── views ─────────────────────────────

  private async toViews(rows: PolicyRow[], perms: (teamId: string) => boolean): Promise<ObkPolicyView[]> {
    if (rows.length === 0) return [];
    const [servers, apps, dests, runs] = await Promise.all([
      this.prisma.server.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.serverId))] } }, select: { id: true, name: true } }),
      this.prisma.application.findMany({ where: { id: { in: rows.map((r) => r.appId).filter((x): x is string => !!x) } }, select: { id: true, name: true } }),
      this.prisma.backupDestination.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.destinationId))] } }, select: { id: true, name: true } }),
      Promise.all(rows.map((r) => this.prisma.objectBackupRun.findFirst({ where: { policyId: r.id }, orderBy: { startedAt: "desc" } }))),
    ]);
    const sn = new Map(servers.map((s) => [s.id, s.name]));
    const an = new Map(apps.map((a) => [a.id, a.name]));
    const dn = new Map(dests.map((d) => [d.id, d.name]));
    return rows.map((r, i) => ({
      id: r.id,
      name: r.name,
      teamId: r.teamId,
      serverId: r.serverId,
      serverName: sn.get(r.serverId) ?? null,
      appId: r.appId,
      appName: r.appId ? (an.get(r.appId) ?? null) : null,
      sourceService: r.sourceService,
      sourcePort: r.sourcePort,
      buckets: r.buckets,
      destinationId: r.destinationId,
      destinationName: dn.get(r.destinationId) ?? null,
      targetBucket: r.targetBucket,
      targetPrefix: r.targetPrefix,
      cron: r.cron,
      nextRun: r.enabled ? (nextRuns(r.cron, 1)[0]?.toISOString() ?? null) : null,
      enabled: r.enabled,
      uploadLimitMiBps: r.uploadLimitMiBps,
      lastRunAt: r.lastRunAt,
      lastStatus: (r.lastStatus as ObkRunStatus | null) ?? null,
      latestRun: runs[i] ? toRunView(runs[i]!) : null,
      canWrite: perms(r.teamId),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  // ───────────────────────────── CRUD ─────────────────────────────

  async list(userId: string, teamId?: string): Promise<ObkPolicyView[]> {
    const perms = await this.access.permissionsByTeam(userId);
    if (teamId && !perms.has(teamId)) throw new ForbiddenException("not a member of this team");
    const teams = teamId ? [teamId] : [...perms.keys()];
    const rows = await this.prisma.objectBackupPolicy.findMany({ where: { teamId: { in: teams } }, orderBy: { createdAt: "desc" } });
    return this.toViews(await this.reachable(rows, await this.access.accessByTeam(userId)), (t) => !!perms.get(t)?.has("backups"));
  }

  async get(userId: string, id: string): Promise<ObkPolicyView> {
    const { p, canWrite } = await this.authorizeRead(userId, id);
    return (await this.toViews([p], () => canWrite))[0];
  }

  async create(userId: string, input: CreateObjectBackupInput): Promise<ObkPolicyView> {
    const app = await this.requireApp(userId, input.appId);
    if (app.clusterId) throw new BadRequestException("object backups run against a single-server MinIO app (not a swarm service)");
    if (!runsMinio(app)) throw new BadRequestException("this app does not run MinIO");
    const services = minioServices(app);
    if (input.sourceService && app.source === "COMPOSE" && services.length > 0 && !services.includes(input.sourceService)) throw new BadRequestException("unknown MinIO service of this app");
    await this.checkDestination(userId, app.teamId, input.destinationId, input.targetBucket);
    const server = await this.prisma.server.findUnique({ where: { id: app.serverId }, select: { id: true, name: true } });
    if (!server) throw new NotFoundException("server not found");
    const prefix = input.targetPrefix ?? normalizePrefix(`${app.teamId}/${server.name.replace(/[^A-Za-z0-9._-]+/g, "-")}`) ?? "";
    const row = await this.prisma.objectBackupPolicy.create({
      data: {
        teamId: app.teamId,
        createdById: userId,
        name: input.name,
        serverId: app.serverId,
        appId: app.id,
        sourceService: input.sourceService ?? null,
        sourcePort: input.sourcePort,
        buckets: input.buckets,
        destinationId: input.destinationId,
        targetBucket: input.targetBucket,
        targetPrefix: prefix,
        cron: input.cron,
        enabled: input.enabled,
        uploadLimitMiBps: input.uploadLimitMiBps,
      },
    });
    await this.alerts.onScheduleChanged("object", row.id).catch(() => undefined);
    await this.scheduler.sync(row).catch(() => undefined);
    await this.audit.log({ actor: userId, action: "object_backup.create", target: row.id, meta: { name: row.name, appId: app.id, destinationId: row.destinationId, targetBucket: row.targetBucket } });
    return (await this.toViews([row], () => true))[0];
  }

  async update(userId: string, id: string, input: UpdateObjectBackupInput): Promise<ObkPolicyView> {
    const cur = await this.authorizeWrite(userId, id);
    const destinationId = input.destinationId ?? cur.destinationId;
    const targetBucket = input.targetBucket ?? cur.targetBucket;
    if (input.destinationId !== undefined || input.targetBucket !== undefined) await this.checkDestination(userId, cur.teamId, destinationId, targetBucket);
    const row = await this.prisma.objectBackupPolicy.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.sourceService !== undefined ? { sourceService: input.sourceService } : {}),
        ...(input.sourcePort !== undefined ? { sourcePort: input.sourcePort } : {}),
        ...(input.buckets !== undefined ? { buckets: input.buckets } : {}),
        ...(input.destinationId !== undefined ? { destinationId: input.destinationId } : {}),
        ...(input.targetBucket !== undefined ? { targetBucket: input.targetBucket } : {}),
        ...(input.targetPrefix !== undefined ? { targetPrefix: input.targetPrefix } : {}),
        ...(input.cron !== undefined ? { cron: input.cron } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.uploadLimitMiBps !== undefined ? { uploadLimitMiBps: input.uploadLimitMiBps } : {}),
      },
    });
    if (input.enabled !== undefined || input.cron !== undefined) await this.alerts.onScheduleChanged("object", row.id).catch(() => undefined);
    await this.scheduler.sync(row).catch(() => undefined);
    await this.audit.log({ actor: userId, action: "object_backup.update", target: id, meta: { fields: Object.keys(input) } });
    return (await this.toViews([row], () => true))[0];
  }

  async remove(userId: string, id: string): Promise<void> {
    const p = await this.authorizeWrite(userId, id);
    const running = await this.prisma.objectBackupRun.findMany({ where: { policyId: id, status: "RUNNING" }, select: { id: true } });
    await this.scheduler.unschedule(id).catch(() => undefined);
    for (const r of running) await this.runner.cleanup(p.serverId, r.id);
    await this.prisma.objectBackupPolicy.delete({ where: { id } });
    await this.audit.log({ actor: userId, action: "object_backup.delete", target: id, meta: { name: p.name } });
  }

  // ───────────────────────────── runs ─────────────────────────────

  async runNow(userId: string, id: string): Promise<ObkRunView> {
    const p = await this.authorizeWrite(userId, id);
    const run = await this.runner.start(p.id, "manual", userId);
    return toRunView(run);
  }

  async listRuns(userId: string, id: string): Promise<ObkRunView[]> {
    await this.authorizeRead(userId, id);
    const rows = await this.prisma.objectBackupRun.findMany({ where: { policyId: id }, orderBy: { startedAt: "desc" }, take: 60 });
    return rows.map(toRunView);
  }

  async getRun(userId: string, id: string, runId: string): Promise<ObkRunView> {
    await this.authorizeRead(userId, id);
    const r = await this.prisma.objectBackupRun.findFirst({ where: { id: runId, policyId: id } });
    if (!r) throw new NotFoundException("run not found");
    return toRunView(r);
  }

  /**
   * Restore one backed-up bucket (or only the keys under a prefix) into a bucket of the SAME MinIO, decrypting on the fly. Existing
   * objects are skipped unless `overwrite` is set explicitly; the page asks the operator to type the target bucket name (`confirm`).
   */
  async restore(userId: string, id: string, input: RestoreObjectBackupInput): Promise<ObkRunView> {
    const p = await this.authorizeWrite(userId, id);
    if (input.confirm !== input.targetBucket) throw new BadRequestException("the confirmation does not match the target bucket name");
    if (p.buckets.length > 0 && !p.buckets.includes(input.bucket)) throw new BadRequestException("this bucket is not part of the policy");
    const run = await this.runner.start(p.id, "manual", userId, { bucket: input.bucket, targetBucket: input.targetBucket, prefix: input.prefix ?? "", overwrite: input.overwrite });
    return toRunView(run);
  }

  // ───────────────────────────── source discovery ─────────────────────────────

  /** MinIO apps in the teams where the caller may create policies (names only, no credential). */
  async candidates(userId: string, teamId?: string): Promise<ObkSourceCandidate[]> {
    const perms = await this.access.permissionsByTeam(userId);
    const teams = [...perms.entries()].filter(([t, set]) => set.has("backups") && (!teamId || t === teamId)).map(([t]) => t);
    if (teams.length === 0) return [];
    const apps = await this.prisma.application.findMany({
      where: { teamId: { in: teams }, clusterId: null },
      select: { id: true, name: true, teamId: true, serverId: true, source: true, image: true, composeFile: true, composeAdopt: true },
    });
    const hits = apps.filter((a) => runsMinio(a));
    const servers = await this.prisma.server.findMany({ where: { id: { in: [...new Set(hits.map((a) => a.serverId))] } }, select: { id: true, name: true } });
    const sn = new Map(servers.map((s) => [s.id, s.name]));
    return hits.map((a) => ({ appId: a.id, teamId: a.teamId, appName: a.name, serverId: a.serverId, serverName: sn.get(a.serverId) ?? null, source: a.source, services: minioServices(a) }));
  }

  /** List the buckets the app's MinIO holds (runs a short probe on the app's server; nothing is stored). */
  async sourceBuckets(userId: string, appId: string, port: number, service: string | null): Promise<ObkSourceBuckets> {
    const app = await this.requireApp(userId, appId);
    if (!runsMinio(app)) throw new BadRequestException("this app does not run MinIO");
    return this.runner.listSourceBuckets(app, port, service);
  }
}
