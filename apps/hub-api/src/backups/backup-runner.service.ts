import { BadGatewayException, ConflictException, Injectable, Logger, Optional, ServiceUnavailableException } from "@nestjs/common";
import { destinationSecrets } from "./destination";
import { randomBytes } from "crypto";
import { Backup, Database, Prisma, Restore, RestoreKind, RestoreStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentCommandTimeoutException, AgentDisconnectedException } from "../agent-gateway/agent-offline.exception";
import { NotificationsService } from "../notifications/notifications.service";
import { DatabasesService } from "../databases/databases.service";
import {
  resolveImage,
  supportsBackup,
  type DbCredentials,
  type DbEngine,
  type DbSpec,
} from "../databases/database-script";
import {
  backupFilename,
  buildBackupScript,
  buildBackupSizeScript,
  buildDeleteBackupScript,
  buildRestoreScript,
  gpgMissingTail,
  scrubRestoreOutput,
  scrubRunOutput,
} from "./backup-script";
import { BackupAlertsService } from "./backup-alerts.service";
import { newSizeNonce, parseSize, resolveRunSize } from "./backup-size";
import { LOCAL_DEST, objectKey, type DestinationSpec } from "./destination";
import { resolveDestinationSpec } from "./destination-resolver";
import { GIB, MIGRATION_SNAPSHOT_PREFIX, planRetention } from "./retention";
import { sweepDatabaseParts } from "./sftp-parts";
import { InFlightRegistry } from "../in-flight/in-flight.registry";
import { RestoreCommandsService, RestoreStillOutException, type RestoreEnd } from "./restore-commands.service";
import { ORPHAN_MS } from "../in-flight/in-flight.service";
import { checkSummary, finishedSteps, startedSteps, withStep, type DrillStep } from "./drill-steps";

// A dump or restore runs while data moves and stops after XFER_STALL_SEC without a byte (see backup-script.ts), whatever the database's size: a
// multi-day transfer of a huge database is fine, a true stall is not. This is only the outer ceiling (two weeks, below the 2^31 ms a timer can
// hold), there so that a script that hangs where no byte is counted (before the first byte, or in a stage after the last one) cannot hang forever.
export const BACKUP_TIMEOUT_MS = 14 * 24 * 3_600_000;
export const RESTORE_TIMEOUT_MS = 14 * 24 * 3_600_000;

/** The id the agent journals a backup's command under: a later hub can ask for it with nothing but the row. */
export const backupReqId = (backupId: string): string => `bkp-${backupId}`;

/** The server stayed away while its agent ran the dump, which may still go on. The row stays RUNNING until LeftBackupsService has asked how it ended. */
class BackupStillOutException extends Error {}

export interface RestoreRun {
  db: Database;
  command: string;
  kind: RestoreKind;
  createdBy: string;
  auditAction: string;
  auditMeta?: Record<string, unknown>;
  backupId?: string | null;
  sourceDatabaseId?: string | null;
  // Receives the created Restore row's id as soon as it exists (before the command runs, so it fires on
  // EVERY outcome including a thrown failure). The verify drill uses it to pin the exact attestation row.
  onRecord?: (id: string) => void;
  /** The restore script's own deadline (see buildRestoreScript): the command's timer ends a little after it instead of at the general ceiling. */
  deadlineSec?: number;
  /** A restore test: how long its temporary database took to start. Its steps are kept on the row. */
  drillStartMs?: number;
}

@Injectable()
export class BackupRunnerService {
  private readonly logger = new Logger(BackupRunnerService.name);
  /** The paths of the backups this process runs. */
  private readonly running = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly agentWs: AgentWsServer,
    private readonly notifications: NotificationsService,
    private readonly alerts: BackupAlertsService,
    private readonly databases: DatabasesService,
    @Optional() private readonly inFlight?: InFlightRegistry,
    @Optional() private readonly commands?: RestoreCommandsService,
  ) {
    if (commands) commands.late = (id, end) => this.settleLate(id, end);
  }

  /**
   * Run a restore command, recording the attempt + its outcome. A non-zero exit or an offline agent is
   * recorded FAILED, alerted on, and thrown — never silently reported as success. Shared by the user-facing
   * restore / restore-to / import-from-URL paths (via BackupsService) and the verify drill.
   */
  runRestore(opts: RestoreRun): Promise<void> {
    // a restore test fills a throwaway: an update may cut it
    if (opts.kind === RestoreKind.VERIFY || !this.inFlight) return this.restoreNow(opts);
    return this.inFlight.overwriting(this.asWork(opts.db), () => this.restoreNow(opts));
  }

  private asWork(db: Database) {
    return { id: db.id, label: db.name, serverIds: [db.serverId], teamId: db.teamId };
  }

  private async restoreNow(opts: RestoreRun): Promise<void> {
    const { db, command, kind, createdBy, auditAction, auditMeta } = opts;
    const rec = await this.prisma.restore.create({
      data: {
        databaseId: db.id,
        backupId: opts.backupId ?? null,
        sourceDatabaseId: opts.sourceDatabaseId ?? null,
        kind,
        status: RestoreStatus.RUNNING,
        createdBy,
        ...(opts.drillStartMs !== undefined ? { steps: asJson(startedSteps(opts.drillStartMs)) } : {}),
      },
    });
    const told = (output: string, exitCode: number | null) =>
      opts.drillStartMs === undefined ? {} : { steps: asJson(finishedSteps(output, exitCode, opts.drillStartMs)), ...(exitCode === null ? {} : { checkSummary: asJson(checkSummary(output)) }) };
    opts.onRecord?.(rec.id);
    if (this.databases.isErasing(db.id)) {
      await this.failRestore(rec.id, db, null, "the data of this database is being erased");
      await this.audit.log({ actor: createdBy, action: auditAction, target: db.id, meta: { ...auditMeta, status: "FAILED" } });
      throw new ConflictException("the data of this database is being erased: restore again when that is done");
    }

    let r: { exitCode: number; output: string };
    try {
      const timeoutMs = commandTimeoutMs(RESTORE_TIMEOUT_MS, opts.deadlineSec);
      // sensitive: storage credentials and the encryption key. A restore test fills a throwaway that goes with this process: it is not followed.
      r =
        this.commands && kind !== RestoreKind.VERIFY
          ? await this.commands.run({ serverId: db.serverId, item: this.asWork(db), restoreId: rec.id, audit: { actor: createdBy, action: auditAction, target: db.id, meta: auditMeta ?? {} } }, command, timeoutMs, true)
          : await this.agentWs.sendCommand(db.serverId, command, "backup", timeoutMs, undefined, undefined, { sensitive: true });
    } catch (e) {
      // it may still be writing: the row stays RUNNING, which keeps the data and the backup it reads (as long as any running restore does), and settleLate closes it
      if (e instanceof RestoreStillOutException) throw e;
      await this.failRestore(rec.id, db, null, e instanceof Error ? e.message : String(e), told("", null));
      await this.audit.log({ actor: createdBy, action: auditAction, target: db.id, meta: { ...auditMeta, status: "FAILED" } });
      throw new ServiceUnavailableException("restore could not run (agent offline)");
    }
    if (r.exitCode !== 0) {
      await this.failRestore(rec.id, db, r.exitCode, r.output, told(r.output, r.exitCode));
      await this.audit.log({ actor: createdBy, action: auditAction, target: db.id, meta: { ...auditMeta, status: "FAILED", exitCode: r.exitCode } });
      throw new BadGatewayException("restore failed");
    }
    await this.prisma.restore.update({
      where: { id: rec.id },
      data: { status: RestoreStatus.SUCCESS, exitCode: 0, note: restoreNote(r.output), completedAt: new Date(), ...told(r.output, 0) },
    });
    await this.audit.log({ actor: createdBy, action: auditAction, target: db.id, meta: { ...auditMeta, status: "SUCCESS" } });
  }

  /** The outcome of a restore whose caller is gone (the hub restarted, or gave up on the agent). */
  private async settleLate(id: string, end: RestoreEnd): Promise<void> {
    const row = await this.prisma.restore.findUnique({ where: { id }, include: { database: true } });
    if (!row) return;
    if (end.exitCode === 0) {
      await this.prisma.restore.updateMany({
        where: { id, status: RestoreStatus.RUNNING },
        data: { status: RestoreStatus.SUCCESS, exitCode: 0, note: restoreNote(end.output), completedAt: new Date() },
      });
    } else if (row.status === RestoreStatus.RUNNING) await this.failRestore(id, row.database, end.exitCode, end.output);
  }

  private async failRestore(id: string, db: Database, exitCode: number | null, output: string, extra: Prisma.RestoreUpdateInput = {}): Promise<void> {
    await this.prisma.restore.update({
      where: { id },
      // Scrub customer row data (pg/mysql echo values in errors) before storing.
      data: { status: RestoreStatus.FAILED, exitCode, errorTail: scrubRestoreOutput(output), completedAt: new Date(), ...extra },
    });
    // Best-effort: a notification failure must not mask the restore error. Scrub the raw output for
    // the ctx too (pg/mysql echo customer row values).
    await this.notifications
      .fireForEvent(db.teamId, "backup_restore_failed", {
        dbId: db.id,
        dbName: db.name,
        engine: db.engine,
        exitCode,
        errorTail: scrubRestoreOutput(output),
      })
      .catch(() => undefined);
  }

  /**
   * Restore-verification CORE: prove `backup` actually RESTORES by restoring it into a disposable, faithful
   * throwaway database (same engine/version/image/server as `src`), recording the outcome as a VERIFY Restore
   * row HOMED ON `src` (so the attestation survives the throwaway's teardown — Restore.database is
   * onDelete:Cascade). The throwaway is ALWAYS reaped (via {@link DatabasesService.withSystemThrowaway}). A
   * backup that does not restore is attested FAILED (returned, not thrown); an offline agent surfaces 503.
   *
   * This is the cycle-safe home for the drill: BackupSchedulerService injects this runner, and this runner
   * reaches DatabasesService (which has no backups dependency) — so a scheduled verify never routes through
   * BackupsService. User-facing privilege checks ('backups'/'databases'/'apps:config') are the CALLER's job
   * (BackupsService.verifyBackupNow); `createdBy` is only an audit/actor label, never an authz input. Whether the
   * test may start at all (room on the server, one test per server) is DrillService's: nothing else calls this.
   * `compare` false: the live database is not running, so there is nothing to hold the copy against.
   */
  async verifyBackup(src: Database, backup: Backup, createdBy: string, onRecord?: () => void, compare = true): Promise<Restore> {
    // Read from the backup's OWN destination — the source's current destination may have changed since.
    const dest = await this.destinationSpecById(backup.destinationId);
    // Faithful throwaway: only forward the image when it is NON-standard (a standard image is left for the
    // throwaway to resolve, exactly the ref the source already uses).
    const standardImage = resolveImage(src.engine as DbEngine, src.version);
    const customImage = src.image !== standardImage ? src.image : undefined;
    let recordId: string | undefined;
    const began = Date.now();
    let testedAt = began;
    let removed: boolean | null = null;
    try {
      await this.databases.withSystemThrowaway(
        {
          name: `verify_${src.id}_${Date.now()}`,
          serverId: src.serverId, // SAME server → the LOCAL-backup same-server rule holds and sendCommand reaches it
          engine: src.engine as DbEngine,
          version: src.version,
          image: customImage,
          username: "tugra",
          password: randomBytes(24).toString("base64url"),
          database: "verifydb",
          environmentId: src.environmentId,
        },
        createdBy,
        async (ephDb) => {
          const drillStartMs = Date.now() - began;
          await this.runRestore({
            drillStartMs,
            // Row HOMED ON SOURCE (survives teardown); same server, so sendCommand(src.serverId) reaches the
            // throwaway container, while the restore pipeline targets the throwaway's own spec.
            db: src,
            // the drill also compares the copy with the source cluster, so an empty dump cannot pass (see pg-cluster.ts)
            command: buildRestoreScript(this.toSpec(ephDb), backup.filename, dest, backup.databaseId, { drill: true, ...(compare ? { verifyAgainst: this.toSpec(src) } : {}), format: backup.format }),
            kind: RestoreKind.VERIFY,
            createdBy,
            backupId: backup.id,
            auditAction: "database.verify",
            auditMeta: { backupId: backup.id, ephemeral: ephDb.id },
            onRecord: (id) => {
              recordId = id;
              onRecord?.();
            },
          }).finally(() => (testedAt = Date.now()));
        },
        (ok) => (removed = ok),
      );
    } catch (e) {
      // A non-zero restore exit (BadGateway) means the drill RAN and the backup did not restore — a
      // successful verification with a FAILED result, so fall through and return the FAILED VERIFY row.
      // Anything else (agent offline → ServiceUnavailable, provision failure → 503) propagates.
      if (!(e instanceof BadGatewayException)) {
        if (recordId) await this.recordRemoval(recordId, removed, Date.now() - testedAt);
        throw e;
      }
    }
    if (recordId) await this.recordRemoval(recordId, removed, Date.now() - testedAt);
    // Pin to the EXACT row this drill created — a re-query by (databaseId, kind, backupId) could return a
    // concurrent or prior same-backup drill's row and misreport this call's result.
    const row = recordId ? await this.prisma.restore.findUnique({ where: { id: recordId } }) : null;
    if (!row) throw new BadGatewayException("verification did not record a result");
    if (row.status === RestoreStatus.SUCCESS) {
      // Stamp the last-verified time (UI + watchdog reference) and clear any verify_missing/failure state.
      // Best-effort: a stamp/notify failure must not mask a successful verification.
      await this.prisma.database.update({ where: { id: src.id }, data: { lastVerifiedAt: new Date() } }).catch(() => undefined);
      await this.alerts
        .recover("verify", src.id, src.teamId, { dbId: src.id, dbName: src.name, engine: src.engine, version: src.version })
        .catch(() => undefined);
    } else if (row.status === RestoreStatus.FAILED) {
      // Record the verify fail-state so a later SUCCESS fires verify_recovered (after a failure, not only
      // after a watchdog "missing"). The user-facing failure notice is backup_restore_failed, already fired
      // by the restore path; this only arms recovery. Best-effort.
      await this.alerts.shouldNotifyFailure("verify", src.id).catch(() => undefined);
    }
    return row;
  }

  /** The last step of a restore test: its temporary database is gone, or could not be removed. Best-effort: it never changes the verdict. */
  private async recordRemoval(id: string, removed: boolean | null, ms: number): Promise<void> {
    try {
      const row = await this.prisma.restore.findUnique({ where: { id }, select: { steps: true } });
      if (!Array.isArray(row?.steps)) return;
      const steps = withStep(row.steps as unknown as DrillStep[], "remove", removed === null ? "unknown" : removed ? "done" : "failed", ms);
      await this.prisma.restore.update({ where: { id }, data: { steps: asJson(steps) } });
    } catch (e) {
      this.logger.warn(`could not record the end of restore test ${id}: ${e instanceof Error ? e.message : e}`);
    }
  }

  toSpec(db: Database): DbSpec {
    const creds = JSON.parse(this.crypto.decrypt(db.credentials)) as DbCredentials;
    return {
      id: db.id,
      engine: db.engine as DbEngine,
      image: db.image,
      port: db.port,
      hostPort: db.hostPort,
      credentials: creds,
    };
  }

  /** Resolve a database's configured backup destination (or LOCAL by default). */
  async destinationSpec(db: Database): Promise<DestinationSpec> {
    return this.destinationSpecById(db.backupDestinationId);
  }

  /** Resolve a destination by id (or LOCAL when none). Used by cross-resource restore
   *  to read the backup from the destination it was WRITTEN to, not the target's. */
  async destinationSpecById(destinationId: string | null): Promise<DestinationSpec> {
    return resolveDestinationSpec(this.prisma, this.crypto, destinationId);
  }

  /** Run a dump for the database, record it, then prune to the retention limit. */
  /** `retry`: a scheduled run's place in its retry chain — `retryInMin` is when the next try comes if this one fails (shown in the
   *  failure notice), `retried` is how many earlier tries of this chain failed (shown in the recovery notice). */
  async runBackup(
    databaseId: string,
    actor = "scheduler",
    retry?: { retryInMin?: number | null; retried?: number },
    /** A caller's absolute deadline (epoch ms; a project move's freeze): nothing starts after it, and the run itself stops at it (see buildBackupScript). */
    limit: { deadlineAt?: number } = {},
  ): Promise<Backup> {
    const deadlineSec = secondsLeft(limit.deadlineAt);
    const db = await this.prisma.database.findUnique({ where: { id: databaseId } });
    if (!db) throw new Error("database not found");
    if (!supportsBackup(db.engine as DbEngine)) {
      throw new Error(`backup not supported for ${db.engine}`);
    }

    // A destination that cannot be resolved (encryption key missing/unreadable) fails closed. A manual run is told
    // why (a typed 422); a scheduled one has no caller, so it is recorded as a FAILED row (against the implicit
    // LOCAL path, no key involved) and goes through the normal failure alert instead of dying silently.
    let dest: DestinationSpec;
    let destError: string | null = null;
    try {
      dest = await this.destinationSpec(db);
    } catch (e) {
      if (actor !== "scheduler") throw e;
      destError = e instanceof Error ? e.message : String(e);
      dest = LOCAL_DEST;
      this.logger.warn(`scheduled backup of database ${db.id} cannot resolve its destination: ${destError}`);
    }
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = backupFilename(db.engine as DbEngine, ts, dest);
    const path = `/etc/tugra/backups/${db.id}/${filename}`;
    const key = dest.type === "S3" && dest.s3 ? objectKey(dest.s3, db.id, filename) : null;
    this.running.add(path); // before the row exists: nobody may take it for one that was left behind
    try {
      return await this.runRecorded(db, actor, { dest, destError, filename, path, key }, retry, limit.deadlineAt, deadlineSec);
    } finally {
      this.running.delete(path);
    }
  }

  /** Does a run of this process write the backup with this path? */
  owns(path: string): boolean {
    return this.running.has(path);
  }

  private async runRecorded(
    db: Database,
    actor: string,
    { dest, destError, filename, path, key }: { dest: DestinationSpec; destError: string | null; filename: string; path: string; key: string | null },
    retry: { retryInMin?: number | null; retried?: number } | undefined,
    deadlineAt: number | undefined,
    deadlineSec: number | undefined,
  ): Promise<Backup> {
    const backup = await this.prisma.backup.create({
      data: {
        databaseId: db.id,
        status: "RUNNING",
        filename,
        path,
        destinationId: db.backupDestinationId,
        objectKey: key,
        // a Postgres backup writes its cluster manifest (see pg-cluster.ts), and its restore checks it strictly
        format: db.engine === "POSTGRES" ? 1 : null,
        createdBy: actor,
      },
    });

    // Everything the run was handed that must never reach the persisted/notified output.
    let dbPassword: string | undefined;
    try {
      dbPassword = this.toSpec(db).credentials.password;
    } catch {
      /* undecryptable creds → the dump below fails and is recorded; nothing to redact */
    }
    const secrets = [dbPassword, ...destinationSecrets(dest)];
    const startedAt = Date.now();
    let succeeded = false;
    let errorText = "";
    let exitCode: number | null = null;
    let sizeBytes: bigint | null = null;
    let sizeNote: string | null = null;
    const sizeNonce = newSizeNonce();
    try {
      if (destError) throw new Error(destError);
      if (this.databases.isErasing(db.id)) throw new Error("the data of this database is being erased");
      const run = () =>
        this.dump(
          db.serverId,
          backup.id,
          buildBackupScript(this.toSpec(db), filename, dest, sizeNonce, ((b) => (b !== undefined ? { deadlineSec: b } : {}))(dispatchBudget(deadlineAt))),
          deadlineSec,
        );
      const r = await (this.inFlight ? this.inFlight.track({ kind: "backup", ...this.asWork(db) }, run) : run());
      succeeded = r.exitCode === 0;
      exitCode = r.exitCode;
      if (!succeeded) errorText = r.output;
      // a long run's output is cut at the agent's limit and may lose its size line: measure the stored backup instead, and say why when even that fails
      if (succeeded) {
        const size = await resolveRunSize(r.output, {
          nsId: db.id,
          filename,
          dest,
          nonce: sizeNonce,
          cluster: db.engine === "POSTGRES", // only a Postgres logical backup stores more beside its main object
          run: (script) => this.agentWs.sendCommand(db.serverId, script, "backup", 120_000),
        });
        sizeBytes = size.sizeBytes;
        sizeNote = size.sizeNote;
      }
      const completedAt = new Date();
      await this.prisma.backup.update({
        where: { id: backup.id },
        data: {
          status: succeeded ? "SUCCESS" : "FAILED",
          sizeBytes,
          sizeNote,
          exitCode,
          errorTail: succeeded ? null : gpgMissingTail(errorText, exitCode, dest.encryption.enabled, secrets) ?? scrubRunOutput(errorText, secrets),
          durationMs: completedAt.getTime() - startedAt,
          completedAt,
        },
      });
    } catch (e) {
      if (e instanceof BackupStillOutException) return this.prisma.backup.findUnique({ where: { id: backup.id } }) as Promise<Backup>;
      // Reaching here with succeeded already true means the dump ran (exit 0) but persisting the SUCCESS
      // row threw — the backup is now recorded FAILED, so force succeeded=false to fire backup_failed (not
      // a false backup_success for a FAILED row).
      succeeded = false;
      errorText = e instanceof Error ? e.message : String(e);
      const completedAt = new Date();
      await this.prisma.backup.update({
        where: { id: backup.id },
        data: {
          status: "FAILED",
          exitCode,
          errorTail: scrubRunOutput(errorText, secrets),
          durationMs: completedAt.getTime() - startedAt,
          completedAt,
        },
      });
    }
    await this.audit.log({ actor, action: "database.backup", target: db.id });
    await this.announce(db, dest, { succeeded, sizeBytes, errorTail: scrubRunOutput(errorText, secrets) }, retry);
    await this.prune(db);
    // not awaited: it changes nothing recorded, and a caller with a deadline must not wait for it
    void sweepDatabaseParts(this.prisma, { agentWs: this.agentWs, serverId: db.serverId, spec: (id) => this.destinationSpecById(id), maxRunMs: BACKUP_TIMEOUT_MS }, db.id);
    return this.prisma.backup.findUnique({ where: { id: backup.id } }) as Promise<Backup>;
  }

  /**
   * Send the dump and wait for its end. The agent goes on with it when the connection drops, so it is asked for the outcome when it is back, and the
   * dump is not taken for a failed one; when nobody can say, its server is looked at later (LeftBackupsService). A run with a
   * deadline is not waited for: its caller has to go on.
   */
  private async dump(serverId: string, backupId: string, script: string, deadlineSec: number | undefined): Promise<{ exitCode: number; output: string }> {
    const timeoutMs = commandTimeoutMs(BACKUP_TIMEOUT_MS, deadlineSec);
    const reqId = backupReqId(backupId);
    const journaled = deadlineSec === undefined && this.commands?.journals(serverId) === true;
    const until = Date.now() + timeoutMs;
    try {
      // sensitive: storage credentials, the database password and the encryption key
      return await this.agentWs.sendCommand(serverId, script, "backup", timeoutMs, undefined, undefined, { sensitive: true, ...(journaled ? { reqId, durable: true } : {}) });
    } catch (e) {
      if (deadlineSec !== undefined || !this.commands || !(e instanceof AgentDisconnectedException || e instanceof AgentCommandTimeoutException)) throw e;
      if (!journaled) throw new BackupStillOutException();
      const end = await this.commands.follow({ reqId, serverId, until });
      // no outcome (the agent restarted, or knows nothing of it): what the dump started may still run, so the look decides that too
      if (end === "away" || end.exitCode === null) throw new BackupStillOutException();
      return { exitCode: end.exitCode, output: end.output };
    }
  }

  /**
   * Record how a backup ended that no run waits for (see LeftBackupsService). Only a row that is still RUNNING changes. Nothing is pruned here: the
   * next regular backup does that, so finding an old result never costs a stored backup.
   */
  async settleLeft(row: Backup & { database: Database }, end: RestoreEnd): Promise<void> {
    const db = row.database;
    const succeeded = end.exitCode === 0;
    let dest: DestinationSpec | null = null;
    try {
      dest = await this.destinationSpecById(row.destinationId);
    } catch (e) {
      this.logger.warn(`backup ${row.id}: its destination cannot be read: ${e instanceof Error ? e.message : e}`);
    }
    let dbPassword: string | undefined;
    try {
      dbPassword = this.toSpec(db).credentials.password;
    } catch {
      /* nothing to redact */
    }
    const secrets = [dbPassword, ...(dest ? destinationSecrets(dest) : [])];
    // the nonce of its size line went with the hub that wrote it: the stored backup is measured
    const size =
      succeeded && dest
        ? await resolveRunSize(end.output, {
            nsId: db.id,
            filename: row.filename,
            dest,
            nonce: newSizeNonce(),
            cluster: db.engine === "POSTGRES",
            run: (script) => this.agentWs.sendCommand(db.serverId, script, "backup", 120_000),
          })
        : { sizeBytes: null, sizeNote: succeeded ? "unreadable" : null };
    const errorTail = succeeded ? null : gpgMissingTail(end.output, end.exitCode, dest?.encryption.enabled ?? false, secrets) ?? scrubRunOutput(end.output, secrets);
    const { count } = await this.prisma.backup.updateMany({
      where: { id: row.id, status: "RUNNING" },
      data: { status: succeeded ? "SUCCESS" : "FAILED", ...size, exitCode: end.exitCode, errorTail, completedAt: new Date() },
    });
    if (!count) return;
    this.logger.log(`backup ${row.id} of ${db.name}, left running by an earlier hub or connection: ${succeeded ? "succeeded" : `failed (${end.exitCode ?? end.output})`}`);
    await this.audit.log({ actor: row.createdBy, action: "database.backup", target: db.id, meta: { status: succeeded ? "SUCCESS" : "FAILED", foundLater: true } });
    await this.announce(db, dest ?? LOCAL_DEST, { succeeded, sizeBytes: size.sizeBytes, errorTail: errorTail ?? "" });
  }

  /** The notices of a backup that ended. Best effort: none of them changes what was recorded. */
  private async announce(
    db: Database,
    dest: DestinationSpec,
    { succeeded, sizeBytes, errorTail }: { succeeded: boolean; sizeBytes: bigint | null; errorTail: string },
    retry?: { retryInMin?: number | null; retried?: number },
  ): Promise<void> {
    if (!succeeded) {
      // Don't let a silent backup failure go unnoticed (best-effort). Scrub the agent output the same
      // way restore does (pg/mysql can echo row data / connection detail); only bucket/region — never
      // secrets — reach the ctx.
      // Throttled: first failure, then at most daily while it keeps failing (recovery is announced on the
      // next success). The persisted errorTail above is unaffected — every failed run is still recorded.
      if (await this.alerts.shouldNotifyFailure("database", db.id)) {
        await this.notifications
          .fireForEvent(db.teamId, "backup_failed", {
            dbId: db.id,
            dbName: db.name,
            engine: db.engine,
            version: db.version,
            destType: dest.type,
            bucket: dest.type === "S3" && dest.s3 ? dest.s3.bucket : "",
            region: dest.type === "S3" && dest.s3 ? dest.s3.region : "",
            errorTail,
            ...(retry?.retryInMin ? { retryInMin: retry.retryInMin } : {}),
          })
          .catch(() => undefined);
      }
    } else {
      // sizeBytes is a Prisma BigInt — stringify before it reaches the notification queue's JSON payload
      // (JSON.stringify throws on a raw BigInt). No agent output in ctx on success (nothing to scrub).
      await this.notifications
        .fireForEvent(db.teamId, "backup_success", {
          dbId: db.id,
          dbName: db.name,
          engine: db.engine,
          version: db.version,
          destType: dest.type,
          bucket: dest.type === "S3" && dest.s3 ? dest.s3.bucket : "",
          region: dest.type === "S3" && dest.s3 ? dest.s3.region : "",
          sizeBytes: sizeBytes != null ? sizeBytes.toString() : "",
        })
        .catch(() => undefined);
      // First success after a notified failure / missing-backup alert → one recovery notice.
      await this.alerts
        .recover("database", db.id, db.teamId, { dbId: db.id, dbName: db.name, engine: db.engine, version: db.version, ...(retry?.retried ? { retried: retry.retried } : {}) })
        .catch(() => undefined);
    }
  }

  /** Prune successful backups via the shared planner: delete any beyond the newest `backupRetention` (count),
   *  older than `backupRetentionDays`, or — oldest first — beyond the `backupMaxSizeGb` total. The single newest
   *  backup is always kept, and so is what a restore still needs ({@link heldForRestore}). With no age and no size set this is
   *  exactly the original keep-N rule. */
  async prune(db: Database): Promise<void> {
    const all = await this.prisma.backup.findMany({
      where: { databaseId: db.id, status: "SUCCESS", NOT: { createdBy: { startsWith: MIGRATION_SNAPSHOT_PREFIX } } },
      orderBy: { createdAt: "desc" },
    });
    const plan = planRetention(
      all.map((b) => ({ id: b.id, series: "db", createdAt: b.createdAt, sizeBytes: b.sizeBytes })),
      {
        keep: db.backupRetention,
        maxAgeDays: db.backupRetentionDays,
        maxBytes: db.backupMaxSizeGb != null ? BigInt(db.backupMaxSizeGb) * GIB : null,
      },
    );
    if (plan.overBudget) this.logger.warn(`database ${db.id} backups exceed the ${db.backupMaxSizeGb} GiB budget with only the newest backup left`);
    const byId = new Map(all.map((b) => [b.id, b]));
    const held = plan.remove.length ? await this.heldForRestore(db.id, all) : new Set<string>();
    for (const { id } of plan.remove) {
      const b = byId.get(id)!;
      // asked again before every delete: a restore can start while the ones before are being removed
      if (held.has(id) || (await this.isBeingRead(id, RESTORE_TIMEOUT_MS))) {
        this.logger.log(`backup ${id} is past the retention limit and stays: a restore needs it`);
        continue;
      }
      // Each stale backup may live in a different destination — delete from its own. An unresolvable
      // destination (e.g. its key is gone) leaves the row + object alone instead of orphaning silently.
      let spec: DestinationSpec;
      try {
        spec = await this.destinationSpecById(b.destinationId);
      } catch (e) {
        this.logger.warn(`prune skipped backup ${b.id}: ${e instanceof Error ? e.message : e}`);
        continue;
      }
      await this.agentWs
        .sendCommand(db.serverId, buildDeleteBackupScript(db.id, b.filename, spec), "backup")
        .catch(() => undefined);
      await this.prisma.backup.delete({ where: { id: b.id } });
    }
  }

  /**
   * Whether a restore or a restore test is reading this backup right now. A row older than `maxAgeMs` is a leftover and does not count: the clean-up
   * waits as long as a restore may take, an owner who deletes a backup is not held up that long by a row a crash left behind.
   */
  async isBeingRead(backupId: string, maxAgeMs: number = ORPHAN_MS.pitr): Promise<boolean> {
    const since = new Date(Date.now() - maxAgeMs);
    return (await this.prisma.restore.count({ where: { backupId, status: RestoreStatus.RUNNING, createdAt: { gt: since } } })) > 0;
  }

  /**
   * A restore INTO this database that is running, was cut off or failed leaves it half filled, and a backup taken since then holds just that. Until
   * a restore succeeds, the backups those restores used stay, and so does the newest one from before the first of them. So does a backup of this
   * database that failed to restore into ANOTHER one, until a restore into that one succeeds.
   */
  private async heldForRestore(databaseId: string, rowsNewestFirst: Pick<Backup, "id" | "createdAt" | "completedAt">[]): Promise<Set<string>> {
    const into = { databaseId, kind: { in: [RestoreKind.RESTORE, RestoreKind.RESTORE_TO, RestoreKind.IMPORT_URL] } };
    const good = await this.prisma.restore.findFirst({ where: { ...into, status: RestoreStatus.SUCCESS }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
    const open = await this.prisma.restore.findMany({
      where: { ...into, status: { not: RestoreStatus.SUCCESS }, ...(good ? { createdAt: { gt: good.createdAt } } : {}) },
      orderBy: { createdAt: "asc" },
      select: { backupId: true, createdAt: true },
    });
    const held = new Set(open.flatMap((r) => (r.backupId ? [r.backupId] : [])));
    const before = open.length ? rowsNewestFirst.find((b) => (b.completedAt ?? b.createdAt).getTime() <= open[0].createdAt.getTime()) : undefined;
    if (before) held.add(before.id);
    const others = await this.prisma.restore.findMany({
      where: { sourceDatabaseId: databaseId, databaseId: { not: databaseId }, kind: RestoreKind.RESTORE_TO, status: { not: RestoreStatus.SUCCESS } },
      select: { backupId: true, databaseId: true, createdAt: true },
    });
    for (const r of others) {
      if (!r.backupId || held.has(r.backupId)) continue;
      const since = { databaseId: r.databaseId, kind: into.kind, status: RestoreStatus.SUCCESS, createdAt: { gt: r.createdAt } };
      if (!(await this.prisma.restore.findFirst({ where: since, select: { id: true } }))) held.add(r.backupId);
    }
    return held;
  }
}

const asJson = (v: unknown): Prisma.InputJsonValue => v as Prisma.InputJsonValue;

export { parseSize };

/**
 * What a successful restore wants said about itself: `legacy_unverified:<n>` when it ran in legacy mode (a backup from before manifests: restored as
 * found, nothing to verify it against) and restored <n> other databases beside the main one, else null.
 */
export function restoreNote(output: string): string | null {
  const m = /^TUGRA_RESTORE_MODE legacy-unverified databases=(\d+)$/m.exec(output);
  return m ? `legacy_unverified:${m[1]}` : null;
}

/** The hub's own grace past a run's deadline: the script stops itself at the deadline and needs a moment to say so and end. */
const DEADLINE_GRACE_SEC = 60;
/** The script's own clock starts on the host, after the dispatch: it is handed this much less, so it ends BEFORE the caller's deadline, not after. */
export const DEADLINE_MARGIN_SEC = 5;

/**
 * The budget a script is handed at the moment it is dispatched: the time left now, less the margin; undefined without a deadline. When less than a
 * second would be left the run is not sent at all ({@link DeadlinePassedError}): a script that could only stop again at once is not started.
 */
export function dispatchBudget(deadlineAt: number | undefined, now = Date.now()): number | undefined {
  if (deadlineAt === undefined || !Number.isFinite(deadlineAt)) return undefined;
  const left = Math.floor((deadlineAt - now) / 1000) - DEADLINE_MARGIN_SEC;
  if (left < 1) throw new DeadlinePassedError();
  return left;
}

/**
 * Whole seconds left until an absolute deadline (epoch ms); undefined without one. A deadline already reached throws {@link DeadlinePassedError}:
 * nothing is dispatched after it.
 */
export function secondsLeft(deadlineAt: number | undefined, now = Date.now()): number | undefined {
  if (deadlineAt === undefined || !Number.isFinite(deadlineAt)) return undefined;
  const left = Math.floor((deadlineAt - now) / 1000);
  if (left <= 0) throw new DeadlinePassedError();
  return left;
}

/** The command's timer: the general ceiling, or the run's own deadline plus a grace when that comes first. */
export function commandTimeoutMs(ceilingMs: number, deadlineSec: number | undefined): number {
  return deadlineSec === undefined ? ceilingMs : Math.min(ceilingMs, (deadlineSec + DEADLINE_GRACE_SEC) * 1000);
}

/** A run asked for after its caller's deadline: refused before anything is recorded or dispatched. */
export class DeadlinePassedError extends Error {
  constructor() {
    super("the deadline of this run has passed, so it was not started");
    this.name = "DeadlinePassedError";
  }
}
