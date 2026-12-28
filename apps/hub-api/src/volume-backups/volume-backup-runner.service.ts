import { ConflictException, Injectable, Logger, Optional } from "@nestjs/common";
import { destinationSecrets } from "../backups/destination";
import { Application, VolumeBackup } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { NotificationsService } from "../notifications/notifications.service";
import { backupVolumesOf, composeOptInOf, type BackupVolume } from "./backup-volumes";
import { composeProject } from "../deploy/compose-script";
import { LOCAL_DEST, isOffServerType, objectKey, type DestinationSpec } from "../backups/destination";
import { resolveDestinationSpec } from "../backups/destination-resolver";
import { gpgMissingTail, scrubRunOutput } from "../backups/backup-script";
import { newSizeNonce, resolveRunSize, type ResolvedSize } from "../backups/backup-size";
import { GIB, MIGRATION_SNAPSHOT_PREFIX, planRetention, type RetentionRow } from "../backups/retention";
import { restartAfterRecovery, restartAfterSuccess, type AppRestart } from "./app-restart";
import { SHARED_POOL, isCarvedOut, policyAlertId, poolBudgetGb, poolKeyOf } from "./policy";
import { BackupAlertsService } from "../backups/backup-alerts.service";
import { sweepVolumeParts } from "../backups/sftp-parts";
import { InFlightRegistry } from "../in-flight/in-flight.registry";
import { AppMoveInProgressException, findActiveMove } from "../common/app-move-guard";
import { NO_DATA_SERVER, backupHostOf, backupHostStamp, dataServerOf, heldFiles, requireDataServer } from "./data-server";
import {
  DATA_GONE_EXITS,
  buildComposeDumpScript,
  buildQuiesceRecoverScript,
  buildVolumeBackupScript,
  buildVolumeDeleteScript,
  dumpBackupFilename,
  NOTHING_STOPPED_EXITS,
  VOLUME_BUSY_EXIT,
  VOLUME_LOCK_UNAVAILABLE_EXIT,
  VOLUME_MISSING_EXIT,
  parseQuiesce,
  parseVolumeEmpty,
  VOL_BACKUP_DIR,
  VOLUME_NO_SPACE_EXIT,
  LOCAL_COPY_RESERVE_KB,
  volumeQuiesceOf,
  type VolumeBackupQuiesce,
  volumeBackupFilename,
  volumeBackupPath,
} from "./volume-backup-script";

/** The agent kills a volume's backup script after this. It must stay well under QUIESCE_STALE_MIN: a marker older than that is taken for a
 *  run that is over, and its containers are started (a live run's would be started mid-copy). The spec holds the two together. */
export const BACKUP_TIMEOUT_MS = 300_000;

/** What a backup or restore that met another one on the same volume says (the host's lock, see volumeLockLines). */
export const VOLUME_BUSY_BACKUP = "a restore or import is running on this volume: it was not backed up; run the backup again when the restore has finished";

/** The same for a backup that stops the app: it is alone on the volume and on the containers that use it. */
export const VOLUME_BUSY_STOP_BACKUP = "another backup, a restore or an import is running on this volume or on a container that uses it: the app was not stopped and nothing was backed up; run the backup again when that has finished";
/** What a backup that stops the app says on a server where the volume cannot be locked. */
export const VOLUME_LOCK_UNAVAILABLE_BACKUP = "this server cannot lock the volume (flock is missing or did not work), so a backup that stops the app is not safe here: the app was not stopped and nothing was backed up. Update the agent, or turn off \"Stop the app while a volume is copied\"";

/** What a backup says that found no room for the local copy of the volume (the script's own figures, see localCopyLines). */
export function volumeNoSpaceText(output: string): string {
  const m = /TUGRA_VOLUME_NO_SPACE need_kb=(\d+) free_kb=(\d+)/.exec(output);
  const gb = (kb: number): string => (kb / 1024 / 1024).toFixed(1);
  const why = m ? `it needs ${gb(Number(m[1]) + LOCAL_COPY_RESERVE_KB)} GB and ${gb(Number(m[2]))} GB is free` : "the free space could not be read";
  return `not enough free disk space on the server for a local copy of this volume (${why}): the app was not stopped and nothing was backed up. Free some space, or turn off "Start it again before the upload"`;
}

/** How this app's volumes are copied. Swarm replaces a stopped task at once, and the old container started again afterwards would write next to the new one. */
const quiesceOf = (app: Pick<Application, "clusterId" | "volumeBackupQuiesce">): VolumeBackupQuiesce => (app.clusterId ? "none" : volumeQuiesceOf(app.volumeBackupQuiesce));

/** What a restore of this item overwrites: the docker volume, or the dump's database. */
export function overwriteTarget(appId: string, v: { name: string; dockerName: string; dump?: unknown }): string {
  return v.dump ? `dump:${appId}:${v.name}` : v.dockerName;
}

class NoDataServerError extends Error {}

/** The part of a row that says what became of the containers a run stopped (see app-restart.ts). */
type RestartFields = { runId?: string | null; runServerId?: string | null; runVolume?: string | null; copyExitCode?: number | null; appRestart?: AppRestart | null };
const NOTHING_STOPPED: RestartFields = { runId: null, runServerId: null, runVolume: null, appRestart: null };

@Injectable()
export class VolumeBackupRunnerService {
  private readonly logger = new Logger(VolumeBackupRunnerService.name);

  // What this hub is overwriting now (restore, import), by server and docker volume (or dump). The host's lock is what keeps a backup and a
  // restore apart; this answers before anything is sent, and stands in on a host without flock.
  private readonly overwriting = new Set<string>();

  /** Run `fn` as the only restore or import of `target` (of `app`) on the server, and not while an update runs. */
  async whileOverwriting<T>(serverId: string, target: string, app: Pick<Application, "name" | "teamId">, fn: () => Promise<T>): Promise<T> {
    const key = `${serverId}:${target}`;
    if (this.overwriting.has(key)) throw new ConflictException("a restore is already running for this volume");
    this.overwriting.add(key);
    try {
      return await (this.inFlight ? this.inFlight.overwriting({ id: target, label: `${app.name}:${target}`, serverIds: [serverId], teamId: app.teamId }, fn) : fn());
    } finally {
      this.overwriting.delete(key);
    }
  }

  // The apps this hub is stopping for a backup now, with the end of the last run that waits for it. The host's lock keeps such runs apart and
  // refuses the second one; two schedules of one app that fall on the same minute are no failure, so here the second one waits.
  private readonly stopping = new Map<string, Promise<void>>();

  /** Run `fn` when no other backup that stops this app runs. A scheduled run waits; for a person the answer is that one is running. */
  private async whileStopping<T>(key: string, actor: string, fn: (waited: boolean) => Promise<T>): Promise<T> {
    const before = this.stopping.get(key);
    if (before && actor !== "scheduler") throw new ConflictException({ statusCode: 409, message: "a backup of this app that stops it is running: back up again when it has finished", code: "volume_backup_running" });
    let done!: () => void;
    const mine = new Promise<void>((r) => (done = r));
    const tail = (before ?? Promise.resolve()).then(() => mine);
    this.stopping.set(key, tail);
    try {
      await before;
      return await fn(!!before);
    } finally {
      done();
      if (this.stopping.get(key) === tail) this.stopping.delete(key);
    }
  }

  private isOverwriting(app: Pick<Application, "id" | "serverId" | "clusterId" | "constraintServerId">, v: BackupVolume): boolean {
    return this.overwriting.has(`${dataServerOf(app)}:${overwriteTarget(app.id, v)}`);
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly agentWs: AgentWsServer,
    private readonly notifications: NotificationsService,
    private readonly alerts: BackupAlertsService,
    @Optional() private readonly inFlight?: InFlightRegistry,
  ) {}

  /**
   * The volumes this app's backups cover now: a plain app's declared volumes; a compose app's database dumps plus the named volumes the
   * owner opted into (an enabled per-volume policy, see composeOptInOf), so an upgrade never starts copying volumes nobody chose.
   */
  async volumesOf(app: Application): Promise<BackupVolume[]> {
    const rows = app.source === "COMPOSE" ? await this.prisma.volumeBackupPolicy.findMany({ where: { appId: app.id } }) : [];
    return backupVolumesOf(app, { composeOptIn: composeOptInOf(rows) });
  }

  /** Every volume a backup could cover (a compose app's whole choice list included): what a policy may name, and what old backups are kept for. */
  candidatesOf(app: Application): BackupVolume[] {
    return backupVolumesOf(app, { composeOptIn: "all" });
  }

  async destinationSpec(app: Application): Promise<DestinationSpec> {
    return this.destinationSpecById(app.volumeBackupDestinationId);
  }

  async destinationSpecById(destinationId: string | null): Promise<DestinationSpec> {
    return resolveDestinationSpec(this.prisma, this.crypto, destinationId);
  }

  /**
   * Back up the app's named volumes, then prune to retention. No `opts` backs up ALL volumes (manual "Back up
   * now"). `only` restricts to those volume names (a per-volume policy job); `excludePolicied` skips volumes
   * carved out of the app-wide job (disabled or running their own schedule).
   */
  async runBackup(
    appId: string,
    actor = "scheduler",
    opts?: { only?: string[]; excludePolicied?: boolean },
  ): Promise<VolumeBackup[]> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) throw new Error("app not found");
    if (quiesceOf(app) === "none") return this.backupVolumes(app, actor, opts);
    return this.whileStopping(app.id, actor, async (waited) => {
      // the settings, or the app itself, can have changed while this run waited
      const now = waited ? await this.prisma.application.findUnique({ where: { id: appId } }) : app;
      return now ? this.backupVolumes(now, actor, opts) : [];
    });
  }

  private async backupVolumes(app: Application, actor: string, opts?: { only?: string[]; excludePolicied?: boolean }): Promise<VolumeBackup[]> {
    const appId = app.id;
    // An app move is copying these volumes: a backup now would tar a half-moved volume. The schedule just skips
    // this tick (the next one runs normally); a manual run is told why.
    if (await findActiveMove(this.prisma, appId)) {
      if (actor === "scheduler") return [];
      throw new AppMoveInProgressException();
    }
    let vols = await this.volumesOf(app);
    if (opts?.only) vols = vols.filter((v) => opts.only!.includes(v.name));
    if (opts?.excludePolicied) {
      const carved = new Set(
        (await this.prisma.volumeBackupPolicy.findMany({ where: { appId } })).filter(isCarvedOut).map((p) => p.volumeName),
      );
      vols = vols.filter((v) => !carved.has(v.name));
    }
    // A volume being restored is left out of a scheduled run (the next tick takes it); a manual run is told why before anything starts.
    const busy = vols.filter((v) => this.isOverwriting(app, v));
    if (busy.length && actor !== "scheduler") throw new ConflictException({ statusCode: 409, message: `a restore is running on ${busy.map((v) => v.name).join(", ")}: back up again when it has finished`, code: "volume_restore_running" });
    vols = vols.filter((v) => !busy.includes(v));
    // The volumes are on the disk of one server. A clustered app without a recorded one is not guessed at: a manual run is told, a scheduled one fails.
    if (vols.length && actor !== "scheduler") requireDataServer(app);
    const home = dataServerOf(app);
    const quiesce = quiesceOf(app);
    // A per-volume run keys its alert state on app+volume so two jobs of one app can never flap a shared key.
    const alertId = opts?.only && opts.only.length === 1 ? policyAlertId(app.id, opts.only[0]) : app.id;
    // A destination that cannot be resolved (encryption key missing/unreadable) fails closed. A manual run is told
    // why (a typed 422); a scheduled one has no caller, so it is recorded as a FAILED row per volume (against the
    // implicit LOCAL path, no key involved) and goes through the normal failure alert instead of dying silently.
    let dest: DestinationSpec;
    let destError: string | null = null;
    try {
      dest = await this.destinationSpec(app);
    } catch (e) {
      if (actor !== "scheduler") throw e;
      destError = e instanceof Error ? e.message : String(e);
      dest = LOCAL_DEST;
      this.logger.warn(`scheduled volume backup of app ${app.id} cannot resolve its destination: ${destError}`);
    }
    const out: VolumeBackup[] = [];
    // Aggregate the run so a single notification reports the whole app's backup (one fire per runBackup,
    // not one per volume). Any per-volume failure downgrades the run to failed (conservative).
    let anyFail = false;
    const failedVols: string[] = [];
    const downVols: string[] = []; // the volumes for whose copy the app was stopped and is not known to be up again
    let totalSize = 0n;
    // Everything the run was handed that must never reach the persisted/notified output.
    const secrets = destinationSecrets(dest);

    for (const v of vols) {
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const filename = v.dump ? dumpBackupFilename(ts, dest) : volumeBackupFilename(ts, dest);
      const path = volumeBackupPath(app.id, v.name, filename);
      const key = dest.type === "S3" && dest.s3 ? objectKey(dest.s3, `${app.id}/${v.name}`, filename) : null;
      const sizeNonce = newSizeNonce();
      // written down before anything is sent: a hub or a connection that goes away leaves the containers of this very run to be looked after
      const stops = quiesce !== "none" && !v.dump && !destError && !!home;
      const row = await this.prisma.volumeBackup.create({
        data: {
          ...(stops ? { runId: sizeNonce, runServerId: home, runVolume: v.dockerName, appRestart: "WAITING" satisfies AppRestart } : {}),
          appId: app.id,
          volumeName: v.name,
          status: "RUNNING",
          filename,
          path,
          destinationId: app.volumeBackupDestinationId,
          objectKey: key,
          createdBy: actor,
          ...backupHostStamp(isOffServerType(dest.type), home ?? app.serverId, app),
        },
      });
      const startedAt = Date.now();
      let sent = false;
      try {
        if (destError) throw new Error(destError);
        if (!home) throw new NoDataServerError(NO_DATA_SERVER);
        // a restore that started while an earlier volume of this run was copied
        if (this.isOverwriting(app, v)) throw new Error(VOLUME_BUSY_BACKUP);
        const expectFiles = !v.dump && (await this.hadFiles(app.id, v.name));
        sent = true;
        const r = await this.agentWs.sendCommand(
          home,
          v.dump
            ? buildComposeDumpScript(app.id, v.name, composeProject(app), v.dump, filename, dest, sizeNonce)
            : buildVolumeBackupScript(app.id, v.name, v.dockerName, filename, dest, sizeNonce, quiesce, expectFiles),
          "backup",
          BACKUP_TIMEOUT_MS,
        );
        const ok = r.exitCode === 0;
        // the run's own size record, else the stored object measured again; a size that cannot be had says why on the row
        const size: ResolvedSize = ok
          ? await resolveRunSize(r.output, {
              nsId: `${app.id}/${v.name}`,
              filename,
              dest,
              nonce: sizeNonce,
              cluster: false,
              localRoot: VOL_BACKUP_DIR,
              run: (script) => this.agentWs.sendCommand(home, script, "backup", 120_000),
            })
          : { sizeBytes: null, sizeNote: null };
        const sz = size.sizeBytes;
        if (ok) {
          if (sz != null) totalSize += sz;
        } else {
          anyFail = true;
          failedVols.push(v.name);
        }
        const restart: RestartFields = v.dump ? {} : await this.restartResult(home, v.dockerName, stops ? sizeNonce : null, r);
        if (restart.appRestart === "DOWN" || restart.appRestart === "WAITING") downVols.push(v.name);
        const completedAt = new Date();
        await this.prisma.volumeBackup.update({
          where: { id: row.id },
          data: {
            status: ok ? "SUCCESS" : "FAILED",
            sizeBytes: sz,
            sizeNote: size.sizeNote,
            ...(ok && !v.dump ? { emptyVolume: parseVolumeEmpty(r.output) } : {}),
            exitCode: r.exitCode,
            errorTail: ok ? null : r.exitCode === VOLUME_BUSY_EXIT ? (quiesce === "none" || v.dump ? VOLUME_BUSY_BACKUP : VOLUME_BUSY_STOP_BACKUP) : r.exitCode === VOLUME_LOCK_UNAVAILABLE_EXIT && !v.dump ? VOLUME_LOCK_UNAVAILABLE_BACKUP : r.exitCode === VOLUME_NO_SPACE_EXIT ? volumeNoSpaceText(r.output) : gpgMissingTail(r.output, r.exitCode, dest.encryption.enabled, secrets) ?? scrubRunOutput(r.output, secrets),
            durationMs: completedAt.getTime() - startedAt,
            completedAt,
            ...restart,
          },
        });
      } catch (e) {
        anyFail = true;
        failedVols.push(v.name);
        const restart: RestartFields = !stops ? {} : sent ? { appRestart: await this.recoverQuiesce(home!, v.dockerName, sizeNonce) } : NOTHING_STOPPED;
        if (restart.appRestart === "DOWN" || restart.appRestart === "WAITING") downVols.push(v.name);
        const completedAt = new Date();
        await this.prisma.volumeBackup.update({
          where: { id: row.id },
          data: {
            status: "FAILED",
            ...(e instanceof NoDataServerError ? { exitCode: VOLUME_MISSING_EXIT } : {}),
            errorTail: scrubRunOutput(e instanceof Error ? e.message : String(e), secrets),
            durationMs: completedAt.getTime() - startedAt,
            completedAt,
            ...restart,
          },
        });
      }
      out.push((await this.prisma.volumeBackup.findUnique({ where: { id: row.id } }))!);
    }

    await this.prune(app);
    // maxRunMs: a safety copy's rows are swept here too, and its runs last longer than BACKUP_TIMEOUT_MS
    void sweepVolumeParts(this.prisma, { agentWs: this.agentWs, serverId: home ?? app.serverId, spec: (id) => this.destinationSpecById(id), maxRunMs: 6 * BACKUP_TIMEOUT_MS }, app.id);
    await this.audit.log({ actor, action: "app.volume_backup", target: app.id });
    if (vols.length) {
      const ctx = {
        appId: app.id,
        appName: app.name,
        volumes: String(vols.length),
        destType: dest.type,
        bucket: dest.type === "S3" && dest.s3 ? dest.s3.bucket : "",
        // BigInt totalSize → string before the queue's JSON payload (JSON.stringify throws on a raw BigInt).
        // Size is dropped from a failed run (a partial sum would misrepresent it); failedVolumes is empty on
        // success (the template drops empty fields).
        sizeBytes: anyFail ? "" : totalSize.toString(),
        failedVolumes: failedVols.join(", "),
        notStarted: downVols.join(", "),
      };
      if (anyFail) {
        // Throttled: first failure, then at most daily while it keeps failing; recovery is announced on the
        // next fully-successful run. Every failed row is still recorded regardless.
        if (await this.alerts.shouldNotifyFailure("volume", alertId)) {
          await this.notifications.fireForEvent(app.teamId, "volume_backup_failed", ctx).catch(() => undefined);
        }
      } else {
        await this.notifications.fireForEvent(app.teamId, "volume_backup_success", ctx).catch(() => undefined);
        await this.alerts.recover("volume", alertId, app.teamId, { appId: app.id, appName: app.name }).catch(() => undefined);
      }
    }
    return out;
  }

  /**
   * Prune the WHOLE app (whichever run triggered it) by keep-N, age and total size, via the shared planner.
   * Per-volume policies override keep/age per volume; a volume whose policy sets its own `maxSizeGb` is its own
   * size pool, every other volume shares the app pool. The newest SUCCESS of each volume is never removed.
   */
  /**
   * How the app came out of a run that answered, apart from how the copy did. `runId`: the run stops containers (null: it copies the live
   * volume). Every run also starts what an earlier, killed run on the volume left stopped, and says so per run: the rows of those runs are
   * settled here. One of them that is still down and has no row (a restore, a deleted backup) is kept on this row, whose own containers are up.
   */
  private async restartResult(serverId: string, dockerVolume: string, runId: string | null, r: { exitCode: number; output: string }): Promise<RestartFields> {
    const said = parseQuiesce(r.output);
    const own: RestartFields = {};
    if (runId) {
      own.copyExitCode = said.copyExitCode;
      own.appRestart = r.exitCode === 0 ? restartAfterSuccess(said) : NOTHING_STOPPED_EXITS.includes(r.exitCode) && !said.stopped ? null : await this.recoverQuiesce(serverId, dockerVolume, runId, r.output);
      if (own.appRestart === null) Object.assign(own, NOTHING_STOPPED);
    }
    for (const [other, up] of said.recovered) {
      if (other === runId) continue;
      const appRestart: AppRestart = up ? "STARTED" : "DOWN";
      const known = await this.prisma.volumeBackup.updateMany({ where: { runId: other, runServerId: serverId }, data: { appRestart } });
      if (!up && known.count === 0 && own.appRestart !== "DOWN" && own.appRestart !== "WAITING") Object.assign(own, { runId: other, runServerId: serverId, runVolume: dockerVolume, appRestart });
    }
    return own;
  }

  /**
   * After a failed run that stops containers ("stop", "snapshot"): start the ones it stopped, if it could not itself (the agent killed it at the timeout, on
   * a cancel or a restart). Reads the run's marker on the host; nothing to do when the run cleaned up. Never throws: on a server that cannot
   * be reached now, or where the volume is in use, they stay WAITING (VolumeAppRestartService looks after them when the agent is back, and
   * the next run recovers before it stops anything). `output`: what the run said; not given: it did not answer, so nobody knows what it did.
   */
  private async recoverQuiesce(serverId: string, dockerVolume: string, runId: string, output?: string): Promise<AppRestart | null> {
    const r = await this.agentWs.sendCommand(serverId, buildQuiesceRecoverScript(dockerVolume, runId), "backup", 120_000).catch(() => null);
    if (!r || r.exitCode !== 0) return "WAITING";
    const state = restartAfterRecovery(parseQuiesce(output ?? ""), parseQuiesce(r.output), runId);
    return output === undefined && state === null ? "CLOSED" : state;
  }

  /** Does an earlier backup of this volume hold files? */
  private async hadFiles(appId: string, volumeName: string): Promise<boolean> {
    return (await this.prisma.volumeBackup.findMany({ where: { appId, volumeName, status: "SUCCESS" }, select: { emptyVolume: true, sizeBytes: true, filename: true } })).some(heldFiles);
  }

  /** The volumes whose data was not there at their last backup: their earlier backups may be the only copy left. */
  private async lostData(appId: string, rows: Pick<VolumeBackup, "volumeName" | "createdAt">[]): Promise<Set<string>> {
    const gone = await this.prisma.volumeBackup.findMany({ where: { appId, status: "FAILED", exitCode: { in: [...DATA_GONE_EXITS] } }, select: { volumeName: true, createdAt: true, exitCode: true } });
    const newest = new Map<string, Date>();
    for (const b of rows) if (!newest.has(b.volumeName)) newest.set(b.volumeName, b.createdAt); // newest first
    return new Set(gone.filter((g) => DATA_GONE_EXITS.includes(g.exitCode ?? 0) && newest.has(g.volumeName) && g.createdAt > newest.get(g.volumeName)!).map((g) => g.volumeName));
  }

  async prune(app: Application): Promise<void> {
    const declared = new Set(this.candidatesOf(app).map((v) => v.name));
    const rows = (
      await this.prisma.volumeBackup.findMany({ where: { appId: app.id, status: "SUCCESS", NOT: { createdBy: { startsWith: MIGRATION_SNAPSHOT_PREFIX } } }, orderBy: { createdAt: "desc" } })
    ).filter((b) => declared.has(b.volumeName));
    if (!rows.length) return;
    const policies = new Map((await this.prisma.volumeBackupPolicy.findMany({ where: { appId: app.id } })).map((p) => [p.volumeName, p]));
    const pools = new Map<string, typeof rows>();
    for (const b of rows) {
      const k = poolKeyOf(policies, b.volumeName);
      pools.set(k, [...(pools.get(k) ?? []), b]);
    }
    const byId = new Map(rows.map((b) => [b.id, b]));
    const lost = await this.lostData(app.id, rows);
    for (const [pool, poolRows] of pools) {
      const gb = poolBudgetGb(pool, app.volumeBackupMaxSizeGb, policies);
      const plan = planRetention(
        poolRows.map<RetentionRow>((b) => ({ id: b.id, series: b.volumeName, createdAt: b.createdAt, sizeBytes: b.sizeBytes })),
        { keep: app.volumeBackupRetention, maxAgeDays: app.volumeBackupRetentionDays, maxBytes: gb != null ? BigInt(gb) * GIB : null },
        Date.now(),
        (series) => {
          const p = policies.get(series);
          return { keep: p?.retention ?? app.volumeBackupRetention, maxAgeDays: p?.retentionDays ?? app.volumeBackupRetentionDays };
        },
      );
      if (plan.overBudget) this.logger.warn(`volume backups of app ${app.id} (${pool === SHARED_POOL ? "app" : `volume ${pool}`}) exceed the ${gb} GiB budget with only protected backups left`);
      for (const { id } of plan.remove) {
        const b = byId.get(id)!;
        if (lost.has(b.volumeName)) continue;
        // Each stale backup may live in its own destination — delete from it. A destination that cannot be
        // resolved (e.g. its key is gone) leaves the row + object alone rather than orphaning silently.
        let spec: DestinationSpec;
        try {
          spec = await this.destinationSpecById(b.destinationId);
        } catch (e) {
          this.logger.warn(`prune skipped backup ${b.id}: ${e instanceof Error ? e.message : e}`);
          continue;
        }
        await this.agentWs
          .sendCommand(backupHostOf(b, app), buildVolumeDeleteScript(app.id, b.volumeName, b.filename, spec), "backup")
          .catch(() => undefined);
        await this.prisma.volumeBackup.delete({ where: { id: b.id } });
      }
    }
  }
}
