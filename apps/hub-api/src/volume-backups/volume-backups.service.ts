import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { isOffServerType } from "../backups/destination";
import { randomUUID } from "crypto";
import { z } from "zod";
import { Application, Prisma, VolumeBackup } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { assertDestinationUsable } from "../destinations/destination-use";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { loadProjectCtx } from "../common/resource-project";
import { assertNoActiveMove } from "../common/app-move-guard";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { appVolumeName } from "../deploy/deploy-script";
import { backupVolumesOf } from "./backup-volumes";
import { ComposeDumpSchema, ComposeDumpsSchema, composeDumpsProblem, parseComposeDumps, type ComposeDump } from "./compose-dumps";
import { composeProject } from "../deploy/compose-script";
import { backupHostOf, dataServerOf, heldFiles, requireDataServer } from "./data-server";
import { QUIESCE_STALE_MIN, VOLUME_BACKUP_QUIESCE, VOLUME_BUSY_EXIT, VOLUME_IN_USE_EXIT, buildComposeDumpRestoreScript, buildQuiesceStaleRecoverScript, buildVolumeDeleteScript, buildVolumeExportUrlScript, buildVolumeImportScript, buildVolumeRestoreScript, parseShareUrl, volumeQuiesceOf } from "./volume-backup-script";
import { VolumeBackupRunnerService, overwriteTarget } from "./volume-backup-runner.service";
import { VolumeBackupSchedulerService } from "./volume-backups.scheduler.service";
import { RestoreCommandsService, RestoreStillOutException } from "../backups/restore-commands.service";
import { BackupAlertsService } from "../backups/backup-alerts.service";
import { GIB, planRetention } from "../backups/retention";
import { nextRuns } from "../common/cron";
import type { VolumeBackupConfigInput, VolumeImportFromUrlInput, VolumePolicyInput } from "./dto";
import { APP_RESTART, appRestartOf } from "./app-restart";
import { SHARED_POOL, policyAlertId, poolBudgetGb, poolKeyOf } from "./policy";
import { RunProgressService, withProgress } from "../run-progress/run-progress.service";

export const VolumeBackupViewSchema = z.object({
  id: z.string(),
  volumeName: z.string(),
  status: z.string(),
  filename: z.string(),
  sizeBytes: z.string().nullable(),
  sizeNote: z.string().nullable(), // why sizeBytes is empty on a SUCCESS row (output_cut | unreadable | not_reported)
  destinationId: z.string().nullable(), // which destination stored it (null = local disk)
  destinationType: z.string().nullable(), // "S3" | "SFTP" | "LOCAL" | null — only an S3 one can export a migration URL
  hostServerId: z.string().nullable(), // LOCAL backups: the server whose disk holds the file; null = the app's own server
  onOtherServer: z.boolean(), // a LOCAL backup stranded on a previous server after an app move: it cannot be restored here
  createdBy: z.string(),
  createdAt: z.date(),
  completedAt: z.date().nullable(),
  // Run outcome. exitCode/durationMs are non-sensitive; errorTail (scrubbed command output) is WRITER-ONLY —
  // null for read-only members, exactly like Restore.errorTail.
  exitCode: z.number().nullable(),
  durationMs: z.number().nullable(),
  errorTail: z.string().nullable(),
  // A run that stops the app has a second result (all null when it stopped nothing, and on older rows).
  copyExitCode: z.number().nullable(), // how the copy, storing it included, ended
  appRestart: z.enum(APP_RESTART).nullable(), // are the containers it stopped up again
  restartTriedAt: z.date().nullable(), // when the hub tried once more to start them
  runServerId: z.string().nullable(), // the server they are on
});
export type VolumeBackupView = z.infer<typeof VolumeBackupViewSchema>;

export const VolumePolicyViewSchema = z.object({
  volumeName: z.string(),
  enabled: z.boolean(),
  intervalHours: z.number().nullable(),
  cron: z.string().nullable(),
  retention: z.number().nullable(),
  retentionDays: z.number().nullable(),
  maxSizeGb: z.number().nullable(),
});
export type VolumePolicyView = z.infer<typeof VolumePolicyViewSchema>;

// GET apps/:appId/volume-backups/config — the app-wide schedule + retention, its per-volume policies, and the
// storage meter per size pool. No secrets. (Deliberately NOT folded into the huge Application view.)
export const VolumeBackupConfigViewSchema = z.object({
  enabled: z.boolean(),
  intervalHours: z.number().nullable(),
  cron: z.string().nullable(),
  retention: z.number(),
  retentionDays: z.number().nullable(),
  maxSizeGb: z.number().nullable(),
  /** "stop": the containers that mount a volume are stopped until its backup is stored; "snapshot": only for a copy on the server's disk. */
  quiesce: z.enum(VOLUME_BACKUP_QUIESCE),
  destinationId: z.string().nullable(),
  // null = the implicit server-disk path (unencrypted); else whether the chosen destination encrypts.
  destinationEncrypted: z.boolean().nullable(),
  policies: z.array(VolumePolicyViewSchema),
  // A compose app's database dumps (empty for any other app): see compose-dumps.ts.
  composeDumps: z.array(ComposeDumpSchema),
  usage: z.array(
    z.object({
      pool: z.string(), // "app" (the shared pool) or a volume name that has its own size budget
      volume: z.string().nullable(), // null = the shared app pool; else the volume that owns this pool (disambiguates a volume named "app")
      usedBytes: z.string(),
      backupCount: z.number(),
      unknownSizeCount: z.number(),
      budgetGb: z.number().nullable(),
      overBudget: z.boolean(),
    }),
  ),
  nextRun: z.string().nullable(), // next cron fire (ISO); null for an interval schedule
});
export type VolumeBackupConfigView = z.infer<typeof VolumeBackupConfigViewSchema>;

/** A LOCAL backup file on another server than the app's data: left behind by an app move, or taken before the app's data was elsewhere. */
function onOtherServer(b: { hostServerId?: string | null }, app: Application): boolean {
  return backupHostOf(b, app) !== (dataServerOf(app) ?? app.serverId);
}

/** The host's lock was held: nothing was stopped or overwritten. */
function volumeBusy(): ConflictException {
  return new ConflictException({ statusCode: 409, message: "a backup, restore or import is running on this volume: nothing was changed; try again when it has finished", code: "volume_busy" });
}

/** Swarm starts a stopped task again at once, so the owner stops a clustered app before its volume is overwritten. */
function volumeInUse(): ConflictException {
  return new ConflictException({ statusCode: 409, message: "the app is running on this volume in the cluster: nothing was changed. Stop the app, do it again, then start the app", code: "volume_in_use" });
}

@Injectable()
export class VolumeBackupsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly runner: VolumeBackupRunnerService,
    private readonly scheduler: VolumeBackupSchedulerService,
    private readonly alerts: BackupAlertsService,
    @Optional() private readonly commands?: RestoreCommandsService,
    @Optional() private readonly runs?: RunProgressService,
  ) {}

  /** Send a script that overwrites `target`; it stays on the "in flight" list until the agent has said how it ended, across a restart of the hub too. */
  private overwrite(app: Application, serverId: string, target: string, audit: { actor: string; action: string; meta: Record<string, unknown> }, command: string, timeoutMs: number) {
    if (!this.commands) return this.agentWs.sendCommand(serverId, command, "backup", timeoutMs);
    const item = { id: target, label: `${app.name}:${target}`, serverIds: [serverId], teamId: app.teamId };
    return this.commands.run({ serverId, item, audit: { ...audit, failed: `${audit.action}_failed`, target: app.id } }, command, timeoutMs);
  }

  /** The restore or import of one volume as a followed run: one line, there after a reload too. */
  private recorded(kind: string, userId: string, app: Application, volumeName: string, work: () => Promise<void>): Promise<void> {
    return withProgress(this.runs, { kind, userId, teamId: app.teamId, items: [{ id: volumeName, name: volumeName }] }, (run) => {
      run.start(volumeName);
      return work();
    });
  }

  async backupNow(userId: string, appId: string): Promise<VolumeBackupView[]> {
    const app = await this.requireWrite(userId, appId);
    const rows = await this.runner.runBackup(appId, userId);
    return this.toViews(rows, true, app); // requireWrite above → the caller is a writer
  }

  async list(userId: string, appId: string): Promise<VolumeBackupView[]> {
    const app = await this.require(userId, appId);
    const rows = await this.prisma.volumeBackup.findMany({
      where: { appId },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    // errorTail is command output → writers only (same gate as requireWrite).
    const perms = await this.access.membershipPermissions(userId, app.teamId);
    return this.toViews(rows, perms?.has("backups") ?? false, app);
  }

  /** Project rows to views, resolving each backup's destination TYPE (so the UI can offer export
   *  only for S3-stored backups) with a single batched lookup (no per-row query, no cred decrypt). */
  private async toViews(rows: VolumeBackup[], canWrite: boolean, app: Application): Promise<VolumeBackupView[]> {
    const ids = [...new Set(rows.map((r) => r.destinationId).filter((x): x is string => !!x))];
    const dests = ids.length
      ? await this.prisma.backupDestination.findMany({ where: { id: { in: ids } }, select: { id: true, type: true } })
      : [];
    const typeById = new Map(dests.map((d) => [d.id, d.type]));
    return rows.map((b) => this.view(b, b.destinationId ? typeById.get(b.destinationId) ?? null : null, canWrite, app));
  }

  async restore(userId: string, appId: string, backupId: string): Promise<void> {
    const app = await this.requireWrite(userId, appId);
    await assertNoActiveMove(this.prisma, appId); // a move is copying these volumes: a restore would race the copy
    const backup = await this.prisma.volumeBackup.findFirst({ where: { id: backupId, appId } });
    if (!backup) throw new NotFoundException("backup not found");
    // The volume the data goes back into: a compose app's own named volume (its real docker name) and nothing else; a plain app's
    // declared volume, named as before (also one it no longer declares, as before).
    const item = backupVolumesOf(app, { composeOptIn: "all" }).find((v) => v.name === backup.volumeName);
    const target = item?.dockerName || (app.source === "COMPOSE" ? null : appVolumeName(app, backup.volumeName));
    if (!target && !item?.dump) throw new NotFoundException("this backup's volume is not one of the app's volumes any more");
    const home = requireDataServer(app); // another server has no such volume, or an old copy of it
    // One restore or import per volume at a time (two concurrent wipe+extracts corrupt each other), and no backup of it meanwhile.
    await this.recorded("volume.restore", userId, app, backup.volumeName, () => this.runner.whileOverwriting(home, overwriteTarget(appId, item ?? { name: backup.volumeName, dockerName: target as string }), app, async () => {
      // Read from the backup's OWN destination, not the app's current one.
      const dest = await this.runner.destinationSpecById(backup.destinationId);
      // A LOCAL file lives on the disk of the server that ran the backup; after an app move that is no longer this
      // app's server, so the file cannot be read here (an S3 or SFTP backup is unaffected).
      if (!isOffServerType(dest.type) && onOtherServer(backup, app)) {
        throw new ConflictException({ statusCode: 409, message: `this local backup was made on another server (${backupHostOf(backup, app)}) and is not on the server that holds this app's data`, code: "backup_on_other_server" });
      }
      // Backups of a clustered app used to be made on the app's own server, where the volume could be empty: such a copy would wipe the data.
      if (app.clusterId && !item?.dump && backup.emptyVolume == null && !heldFiles(backup)) {
        throw new ConflictException({ statusCode: 409, message: "this backup holds no files: it was made before Tugra looked for the server that holds this app's data. Nothing was changed; choose another backup", code: "backup_empty" });
      }
      const restoreId = randomUUID().replace(/-/g, "");
      const rbVolume = `tugra_restore_rb_${restoreId}`;
      // Scale the timeout with the backup size (min 10 min, +1 min / 100 MB) so a large restore — which now
      // also snapshots the live volume — is not SIGKILLed mid-extract. The agent uses this same value as
      // its kill timer.
      const timeoutMs = 600_000 + Math.ceil(Number(backup.sizeBytes ?? 0) / (100 * 1024 * 1024)) * 60_000;
      let r: { exitCode: number; output: string };
      try {
        r = await this.overwrite(
          app,
          home,
          overwriteTarget(appId, item ?? { name: backup.volumeName, dockerName: target as string }),
          { actor: userId, action: "app.volume_restore", meta: { backupId, restoreId, rbVolume } },
          item?.dump
            ? buildComposeDumpRestoreScript(app.id, backup.volumeName, composeProject(app), item.dump, backup.filename, dest)
            : buildVolumeRestoreScript(app.id, backup.volumeName, target as string, backup.filename, dest, restoreId, { stopContainers: !app.clusterId }),
          timeoutMs,
        );
      } catch (e) {
        // Agent offline / hub timeout / disconnect: the outcome is unknown and is NOT a success. A timeout
        // after dispatch may have left the volume mid-restore (the snapshot volume survives for recovery).
        // One that may still be running is not a failure: RestoreCommandsService records how it ended once the agent is back.
        if (!(e instanceof RestoreStillOutException)) {
          await this.audit.log({ actor: userId, action: "app.volume_restore_failed", target: appId, meta: { backupId, restoreId, rbVolume, error: "dispatch" } });
        }
        // The containers the restore stopped are started again by the stale scan, never at once: the restore may still be running (a hub
        // timeout, a dropped connection), and it keeps its marker fresh while it does. One scan after the stale age, best-effort; every
        // later backup or restore of the volume runs it too.
        if (!item?.dump && target && !app.clusterId) {
          const later = setTimeout(() => void this.agentWs.sendCommand(home, buildQuiesceStaleRecoverScript(target), "backup", 120_000).catch(() => undefined), (QUIESCE_STALE_MIN + 5) * 60_000);
          later.unref?.();
        }
        throw e;
      }
      // A failed restore must NEVER be recorded as success. The script exits 0 ONLY from its success branch
      // (every failure exits 70/71/72, or is SIGKILLed to a non-zero code), so the hub keys off the EXIT
      // CODE — not an end-of-output marker the agent's output cap could truncate away.
      if (r.exitCode !== 0) {
        await this.audit.log({ actor: userId, action: "app.volume_restore_failed", target: appId, meta: { backupId, restoreId, rbVolume, exitCode: r.exitCode } });
        if (r.exitCode === VOLUME_BUSY_EXIT) throw volumeBusy();
        if (r.exitCode === VOLUME_IN_USE_EXIT) throw volumeInUse();
        // 75 = restored, but a container stopped for it did not start again (its id stays recorded for the next run to retry)
        if (r.exitCode === 75) throw new BadGatewayException("the volume was restored, but a container of the app that was stopped for it did not start again; start or redeploy the app");
        // 5 + marker = the gpg preflight stopped it before anything was touched (no snapshot volume exists).
        if (r.exitCode === 5 && r.output.includes("TUGRA_GPG_MISSING")) {
          throw new BadGatewayException("volume restore failed: gpg is not installed on the host (install gnupg); the existing volume data was untouched");
        }
        // 72 = aborted before the wipe; 71 = rolled back from the snapshot — both leave the old data intact.
        // Any other code (70 rollback-also-failed, -1/137 SIGKILL, unexpected) means the outcome is uncertain.
        const preserved = r.exitCode === 71 || r.exitCode === 72;
        // 70 = the overwrite and its rollback both failed: the app's containers that use the volume were left stopped on purpose
        if (r.exitCode === 70) {
          throw new BadGatewayException(`volume restore failed and the outcome is uncertain: it could not roll back, so the app's containers that use the volume were left stopped. Recover the volume from docker volume ${rbVolume}, then start the app`);
        }
        throw new BadGatewayException(
          preserved
            ? "volume restore failed; the existing volume data was preserved"
            : `volume restore failed and the outcome is uncertain — the volume may be partially restored; recover from docker volume ${rbVolume} if it is present`,
        );
      }
      await this.audit.log({ actor: userId, action: "app.volume_restore", target: appId, meta: { backupId } });
    }));
  }

  /**
   * Produce a short-lived presigned download URL for an S3 volume backup, so it can be fed to
   * import-from-URL on another server (migration). S3-only — a LOCAL-disk backup has no presignable
   * object. The URL grants time-limited download of the backup data → it is returned to the caller
   * but NEVER logged/audited.
   */
  async exportUrl(userId: string, appId: string, backupId: string, expireHours: number): Promise<{ url: string; expiresAt: Date }> {
    const app = await this.requireWrite(userId, appId);
    const backup = await this.prisma.volumeBackup.findFirst({ where: { id: backupId, appId } });
    if (!backup) throw new NotFoundException("backup not found");
    // Read from the backup's OWN destination, not the app's current one.
    const dest = await this.runner.destinationSpecById(backup.destinationId);
    if (dest.type !== "S3") throw new BadRequestException("a migration URL needs an S3 backup destination");
    const r = await this.agentWs.sendCommand(
      app.serverId,
      buildVolumeExportUrlScript(app.id, backup.volumeName, backup.filename, dest, `${expireHours}h`),
      "backup",
      60_000,
    );
    if (r.exitCode !== 0) throw new BadGatewayException("could not generate a migration URL");
    const url = parseShareUrl(r.output);
    if (!url) throw new BadGatewayException("could not generate a migration URL");
    // Audit the action but NEVER the URL (it grants time-limited download of the backup data).
    await this.audit.log({ actor: userId, action: "app.volume_export", target: appId, meta: { backupId, expireHours } });
    return { url, expiresAt: new Date(Date.now() + expireHours * 3600_000) };
  }

  /**
   * Import an app volume's data from an external tar(.gz) URL (migrator data-pull).
   * OVERWRITES the target volume. The volume must be one the app declares (no writing to an
   * arbitrary docker volume). The agent fetches the URL on the target server (no hub proxying).
   * `opts.timeoutMs` lets the migration ingest scale the restore window to the artifact size (default 5 min).
   */
  async importFromUrl(userId: string, appId: string, input: VolumeImportFromUrlInput, opts: { timeoutMs?: number; maxDecodedBytes?: number } = {}): Promise<void> {
    const app = await this.requireWrite(userId, appId);
    await this.recorded("volume.import", userId, app, input.volumeName, async () => {
      const res = await this.importFromUrlDetailed(userId, appId, input, opts);
      if (res.exitCode === VOLUME_BUSY_EXIT) throw volumeBusy();
      if (res.exitCode === VOLUME_IN_USE_EXIT) throw volumeInUse();
      if (!res.ok) throw new BadGatewayException("volume import failed");
    });
  }

  /**
   * Same as {@link importFromUrl} but RETURNS the outcome instead of throwing on a non-zero exit, so the
   * migration ingest can record a useful (capped) failure reason on its data task rather than a bare
   * "volume import failed". The caller MUST scrub the returned `tail` before persisting it anywhere the
   * untrusted source host can read (it may echo the signed URL curl printed on error).
   */
  async importFromUrlDetailed(
    userId: string,
    appId: string,
    input: VolumeImportFromUrlInput,
    opts: { timeoutMs?: number; maxDecodedBytes?: number } = {},
  ): Promise<{ ok: boolean; exitCode: number; tail: string }> {
    const app = await this.requireWrite(userId, appId);
    await assertNoActiveMove(this.prisma, appId); // the import overwrites a volume a move may be copying
    // only one of the app's own volumes (a compose app's named volumes included, never an external one): no arbitrary-volume write
    const target = backupVolumesOf(app, { composeOptIn: "all" }).find((v) => v.name === input.volumeName && !v.dump);
    if (!target) throw new BadRequestException("unknown volume for this app");
    const home = requireDataServer(app);
    const r = await this.runner.whileOverwriting(home, target.dockerName, app, () => this.overwrite(
      app,
      home,
      target.dockerName,
      { actor: userId, action: "app.volume_import", meta: { volumeName: input.volumeName } },
      buildVolumeImportScript(target.dockerName, input.url, randomUUID().replace(/-/g, ""), {
        encrypted: input.encrypted,
        key: input.encryptionKey ?? "",
        gzip: input.gzip,
        refuseInUse: !!app.clusterId,
        maxDecodedBytes: opts.maxDecodedBytes, // untrusted-tarball decoded cap (migration ingest only)
      }),
      opts.timeoutMs ?? 300_000,
    ));
    // sendCommand resolves even on a non-zero exit (it only rejects on agent offline/timeout). A failed
    // import must NOT be reported as success — the script stages to a temp file so the volume is untouched
    // on a fetch/decode failure (see buildVolumeImportScript); surface the failure so the caller/UI learns.
    if (r.exitCode !== 0) {
      await this.audit.log({ actor: userId, action: "app.volume_import_failed", target: appId, meta: { volumeName: input.volumeName } });
      return { ok: false, exitCode: r.exitCode, tail: (r.output ?? "").slice(0, 2000) };
    }
    await this.audit.log({ actor: userId, action: "app.volume_import", target: appId, meta: { volumeName: input.volumeName } });
    return { ok: true, exitCode: 0, tail: "" };
  }

  async remove(userId: string, appId: string, backupId: string): Promise<void> {
    const app = await this.requireWrite(userId, appId);
    const backup = await this.prisma.volumeBackup.findFirst({ where: { id: backupId, appId } });
    if (!backup) throw new NotFoundException("backup not found");
    // Delete from the backup's OWN destination, not the app's current one.
    const dest = await this.runner.destinationSpecById(backup.destinationId);
    await this.agentWs
      .sendCommand(backupHostOf(backup, app), buildVolumeDeleteScript(app.id, backup.volumeName, backup.filename, dest), "backup")
      .catch(() => undefined);
    await this.prisma.volumeBackup.delete({ where: { id: backup.id } });
    await this.audit.log({ actor: userId, action: "app.volume_backup.remove", target: appId });
  }

  async setSchedule(userId: string, appId: string, cfg: VolumeBackupConfigInput): Promise<Application> {
    const cur = await this.requireWrite(userId, appId);
    // The destination must be the app's team's, or one of a team the caller manages (a foreign destination id alone would store
    // this team's data in another team's bucket).
    if (cfg.destinationId) await assertDestinationUsable(this.prisma, this.access, userId, cfg.destinationId, cur.teamId);
    // cron / retentionDays / maxSizeGb: absent leaves the stored value, null clears it. intervalHours keeps its
    // historical "absent = cleared" semantics. A cron wins over the interval.
    const cron = cfg.cron !== undefined ? cfg.cron : cur.volumeBackupCron;
    const intervalHours = cfg.intervalHours ?? null;
    if (cfg.enabled && !cron && !intervalHours) {
      throw new BadRequestException("an enabled schedule needs intervalHours or cron");
    }
    const app = await this.prisma.application.update({
      where: { id: appId },
      data: {
        volumeBackupEnabled: cfg.enabled,
        volumeBackupIntervalHours: intervalHours,
        ...(cfg.cron !== undefined ? { volumeBackupCron: cfg.cron } : {}),
        volumeBackupRetention: cfg.retention ?? undefined,
        ...(cfg.retentionDays !== undefined ? { volumeBackupRetentionDays: cfg.retentionDays } : {}),
        ...(cfg.maxSizeGb !== undefined ? { volumeBackupMaxSizeGb: cfg.maxSizeGb } : {}),
        ...(cfg.destinationId !== undefined ? { volumeBackupDestinationId: cfg.destinationId || null } : {}),
        ...(cfg.quiesce !== undefined ? { volumeBackupQuiesce: cfg.quiesce } : {}),
      },
    });
    if (app.volumeBackupEnabled && app.volumeBackupCron) {
      await this.scheduler.scheduleCron(appId, app.volumeBackupCron);
    } else if (app.volumeBackupEnabled && app.volumeBackupIntervalHours) {
      await this.scheduler.schedule(appId, app.volumeBackupIntervalHours * 3600);
    } else {
      await this.scheduler.unschedule(appId);
    }
    // Per-volume jobs follow the app's enabled flag and their own policy rows.
    await this.scheduler.syncPolicyJobs(appId);
    // Re-arm the missing-backup watchdog from now + clear stale alerts (see BackupAlertsService.onScheduleChanged).
    await this.alerts.onScheduleChanged("volume", appId);
    await this.audit.log({ actor: userId, action: "app.volume_backup.schedule", target: appId });
    return app;
  }

  /** The app-wide schedule/retention, per-volume policies and per-pool storage usage (read access). */
  async getConfig(userId: string, appId: string): Promise<VolumeBackupConfigView> {
    const app = await this.require(userId, appId);
    const policies = await this.prisma.volumeBackupPolicy.findMany({ where: { appId }, orderBy: { volumeName: "asc" } });
    const declared = new Set(backupVolumesOf(app, { composeOptIn: "all" }).map((v) => v.name));
    const rows = (await this.prisma.volumeBackup.findMany({ where: { appId, status: "SUCCESS" }, orderBy: { createdAt: "desc" } })).filter((b) => declared.has(b.volumeName));
    const polBy = new Map(policies.map((p) => [p.volumeName, p]));
    const pools = new Map<string, typeof rows>([[SHARED_POOL, []]]);
    for (const p of policies) if (p.maxSizeGb != null && declared.has(p.volumeName)) pools.set(p.volumeName, []);
    for (const b of rows) {
      pools.get(poolKeyOf(polBy, b.volumeName))!.push(b);
    }
    const usage = [...pools].map(([pool, rs]) => {
      const gb = poolBudgetGb(pool, app.volumeBackupMaxSizeGb, polBy);
      const plan = planRetention(
        rs.map((b) => ({ id: b.id, series: b.volumeName, createdAt: b.createdAt, sizeBytes: b.sizeBytes })),
        { keep: app.volumeBackupRetention, maxAgeDays: app.volumeBackupRetentionDays, maxBytes: gb != null ? BigInt(gb) * GIB : null },
        Date.now(),
        (series) => ({ keep: polBy.get(series)?.retention ?? app.volumeBackupRetention, maxAgeDays: polBy.get(series)?.retentionDays ?? app.volumeBackupRetentionDays }),
      );
      const used = rs.reduce((n, b) => n + (b.sizeBytes ?? 0n), 0n);
      return {
        pool: pool === SHARED_POOL ? "app" : pool,
        volume: pool === SHARED_POOL ? null : pool,
        usedBytes: used.toString(),
        backupCount: rs.length,
        unknownSizeCount: rs.filter((b) => b.sizeBytes == null).length,
        budgetGb: gb,
        overBudget: plan.overBudget,
      };
    });
    let destinationEncrypted: boolean | null = null;
    if (app.volumeBackupDestinationId) {
      const d = await this.prisma.backupDestination.findUnique({ where: { id: app.volumeBackupDestinationId }, select: { encryptionEnabled: true } });
      destinationEncrypted = d ? d.encryptionEnabled : null;
    }
    return {
      enabled: app.volumeBackupEnabled,
      intervalHours: app.volumeBackupIntervalHours,
      cron: app.volumeBackupCron,
      retention: app.volumeBackupRetention,
      retentionDays: app.volumeBackupRetentionDays,
      maxSizeGb: app.volumeBackupMaxSizeGb,
      quiesce: volumeQuiesceOf(app.volumeBackupQuiesce),
      destinationId: app.volumeBackupDestinationId,
      destinationEncrypted,
      policies: policies.map((p) => this.policyView(p)),
      composeDumps: app.source === "COMPOSE" ? parseComposeDumps(app.composeDumps) : [],
      usage,
      nextRun: app.volumeBackupCron ? (nextRuns(app.volumeBackupCron, 1)[0]?.toISOString() ?? null) : null,
    };
  }

  /**
   * Store a compose app's database dumps (an empty list turns them off). The commands run inside the app's containers, so this
   * takes the app's configuration right as well as the backups right; each service must be one the compose file declares. The
   * audit names the services only: a command line may carry a password.
   */
  async setComposeDumps(userId: string, appId: string, dumps: ComposeDump[]): Promise<ComposeDump[]> {
    const app = await this.requireWrite(userId, appId);
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    if (app.source !== "COMPOSE") throw new BadRequestException("database dumps are for a compose app; a plain app's database is a managed database");
    const list = ComposeDumpsSchema.parse(dumps);
    const problem = composeDumpsProblem(list, app.composeFile);
    if (problem) throw new BadRequestException(problem);
    await this.prisma.application.update({ where: { id: appId }, data: { composeDumps: list as unknown as Prisma.InputJsonValue } });
    await this.audit.log({ actor: userId, action: "app.compose_dumps", target: appId, meta: { services: list.map((d) => d.service) } });
    return list;
  }

  /** Create/replace the per-volume policy. Absent fields mean "inherit the app's" (stored null). */
  async putPolicy(userId: string, appId: string, volumeName: string, input: VolumePolicyInput): Promise<VolumePolicyView> {
    const app = await this.requireWrite(userId, appId);
    if (!backupVolumesOf(app, { composeOptIn: "all" }).some((v) => v.name === volumeName)) throw new NotFoundException("unknown volume for this app");
    const data = {
      enabled: input.enabled,
      intervalHours: input.intervalHours ?? null,
      cron: input.cron ?? null,
      retention: input.retention ?? null,
      retentionDays: input.retentionDays ?? null,
      maxSizeGb: input.maxSizeGb ?? null,
    };
    const row = await this.prisma.volumeBackupPolicy.upsert({
      where: { appId_volumeName: { appId, volumeName } },
      create: { appId, volumeName, ...data },
      update: data,
    });
    await this.scheduler.syncPolicyJobs(appId);
    await this.alerts.onScheduleChanged("volume", policyAlertId(appId, volumeName));
    await this.audit.log({ actor: userId, action: "app.volume_backup.policy", target: appId, meta: { volumeName } });
    return this.policyView(row);
  }

  /** Remove the per-volume policy (the volume reverts to the app's schedule + retention). */
  async deletePolicy(userId: string, appId: string, volumeName: string): Promise<void> {
    await this.requireWrite(userId, appId);
    const row = await this.prisma.volumeBackupPolicy.findUnique({ where: { appId_volumeName: { appId, volumeName } } });
    if (!row) throw new NotFoundException("no policy for this volume");
    await this.prisma.volumeBackupPolicy.delete({ where: { id: row.id } });
    await this.scheduler.unschedulePolicy(row.id);
    await this.scheduler.syncPolicyJobs(appId);
    await this.alerts.onScheduleChanged("volume", policyAlertId(appId, volumeName));
    await this.audit.log({ actor: userId, action: "app.volume_backup.policy", target: appId, meta: { volumeName, removed: true } });
  }

  private policyView(p: { volumeName: string; enabled: boolean; intervalHours: number | null; cron: string | null; retention: number | null; retentionDays: number | null; maxSizeGb: number | null }): VolumePolicyView {
    return {
      volumeName: p.volumeName,
      enabled: p.enabled,
      intervalHours: p.intervalHours,
      cron: p.cron,
      retention: p.retention,
      retentionDays: p.retentionDays,
      maxSizeGb: p.maxSizeGb,
    };
  }

  private view(b: VolumeBackup, destinationType: string | null, canWrite: boolean, app: Application): VolumeBackupView {
    const elsewhere = !isOffServerType(destinationType) && onOtherServer(b, app);
    return {
      id: b.id,
      volumeName: b.volumeName,
      status: b.status,
      filename: b.filename,
      sizeBytes: b.sizeBytes != null ? b.sizeBytes.toString() : null,
      sizeNote: b.sizeNote,
      destinationId: b.destinationId,
      destinationType,
      hostServerId: b.hostServerId ?? (elsewhere ? app.serverId : null),
      onOtherServer: elsewhere,
      createdBy: b.createdBy,
      createdAt: b.createdAt,
      completedAt: b.completedAt,
      exitCode: b.exitCode,
      durationMs: b.durationMs,
      errorTail: canWrite ? b.errorTail : null,
      copyExitCode: b.copyExitCode ?? null,
      appRestart: appRestartOf(b.appRestart),
      restartTriedAt: b.restartTriedAt ?? null,
      runServerId: b.runServerId ?? null,
    };
  }

  private async require(userId: string, appId: string): Promise<Application> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException("app not found");
    if (!(await this.access.teamRole(userId, app.teamId))) throw new ForbiddenException("not a member of this team");
    // Per-resource scoping: a restricted member can't read volume backups of an app they can't access.
    await this.access.requireResourceAccess(userId, app.teamId, {
      resourceId: app.id,
      resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId),
    });
    return app;
  }

  private async requireWrite(userId: string, appId: string): Promise<Application> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException("app not found");
    await this.access.requirePermission(userId, app.teamId, "backups");
    return app;
  }
}
