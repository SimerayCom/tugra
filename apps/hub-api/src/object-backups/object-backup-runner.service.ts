import { ConflictException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import type { Application, ObjectBackupPolicy, ObjectBackupRun, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { NotificationsService } from "../notifications/notifications.service";
import { BackupAlertsService } from "../backups/backup-alerts.service";
import { resolveDestinationSpec } from "../backups/destination-resolver";
import { DestinationKeyError } from "../backups/destination-key-error";
import { buildObkCleanupScript, buildObkProbeScript, buildObkStartScript, buildObkStatusScript, type ObkDest, type ObkSource } from "./obk-scripts";
import { parseObkProbe, parseObkStarted, parseObkStatus, restoreVerdict, type ObkStatus } from "./obk-parse";
import { minioCredentials, minioTargetOf, readAppEnv } from "./minio-source";
import type { ObkBucketStat, ObkRunStats, ObkRunStatus, ObkSourceBuckets } from "./dto";

/** Fixed, secret-free reasons a run (or its resolution) fails with; the web layer translates them. */
export class ObkError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const TIMEOUTS = { probe: 300_000, start: 90_000, status: 60_000, clean: 60_000 };
const POLL_MS = 15_000;
/** A helper that vanished (hub restart race, docker restart, manual removal) is re-issued: the run is resumable from its manifest. */
const MAX_REISSUE = 3;
/** A run that has not finished after this long is stopped and failed (a stuck helper must not block the next night). */
const MAX_RUN_MS = 7 * 24 * 3_600_000;
const ACTIVE = "RUNNING";

type PolicyWithApp = ObjectBackupPolicy & { app: Application | null };

const EMPTY_STATS: ObkRunStats = { buckets: [], lifecycle: null, progress: null, issues: [] };

/**
 * Pure: the run's verdict from the helper's final state. Never reports success without every selected bucket having been
 * reported OK by the helper: a bucket with no result line counts as failed, an unknown or missing marker fails closed.
 */
export function deriveBackupStatus(st: ObkStatus, expected: string[]): { status: ObkRunStatus; stats: ObkRunStats; error: string | null } {
  const issues: string[] = [];
  const buckets: ObkBucketStat[] = [...st.buckets];
  for (const b of expected) {
    if (!buckets.some((x) => x.bucket === b)) {
      buckets.push({ bucket: b, status: "failed", srcObjects: 0, srcBytes: 0, uploaded: 0, uploadedBytes: 0, deleted: 0, skipped: 0, failed: 0, kept: 0, dstObjects: 0, dstBytes: 0, manifestObjects: 0, manifestBytes: 0, manifestState: null, verified: { sampled: 0, ok: 0, md5Checked: 0 }, errorCode: null, issues: ["no-result"] });
    }
  }
  if (st.lifecycle === "fail") issues.push("lifecycle");
  const stats: ObkRunStats = { buckets, lifecycle: st.lifecycle, progress: null, issues };
  if (st.error) return { status: "FAILED", stats, error: st.error };
  if (st.noBuckets || buckets.length === 0) return { status: "FAILED", stats, error: "no-buckets" };
  const ok = buckets.filter((b) => b.status === "ok").length;
  const partial = buckets.filter((b) => b.status === "partial").length;
  if (ok === buckets.length && st.lifecycle !== "fail") return { status: "SUCCESS", stats, error: null };
  if (ok + partial > 0 || (ok === buckets.length && st.lifecycle === "fail")) return { status: "PARTIAL", stats, error: null };
  return { status: "FAILED", stats, error: null };
}

/** One short, secret-free line per problem bucket, for the failure notification (bucket names + fixed codes only). */
export function failureSummary(stats: ObkRunStats, error: string | null): string {
  const parts: string[] = [];
  if (error) parts.push(error);
  for (const b of stats.buckets) if (b.status !== "ok") parts.push(`${b.bucket}: ${b.issues.join(", ") || b.status}`);
  if (stats.issues.length) parts.push(stats.issues.join(", "));
  return parts.join("; ").slice(0, 1500);
}

/**
 * Drives the object backups on the SOURCE server's agent (capability `backup`): resolve the MinIO app and the destination, start a
 * detached helper (mc + gpg), poll it, settle the run and raise the alerts. The ObjectBackupRun rows are the source of truth; the
 * helper is a DETACHED container, so a hub restart or agent reconnect never loses a run: the poll loop re-attaches by `docker inspect`
 * and re-issues a vanished helper (a run resumes from its manifest checkpoints). Nothing is marked successful without its markers.
 */
/** The source bucket a RESTORE run was asked to restore (its params), or null when the row does not say. */
function restoreBucketOf(params: unknown): string | null {
  const b = params && typeof params === "object" ? (params as { bucket?: unknown }).bucket : null;
  return typeof b === "string" && b ? b : null;
}

@Injectable()
export class ObjectBackupRunnerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ObjectBackupRunnerService.name);
  pollMs = POLL_MS;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly ticking = new Set<string>();
  private readonly reissues = new Map<string, number>();
  private destroyed = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly alerts: BackupAlertsService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Hub restart: re-attach to every run that was still going (the poll re-issues a vanished helper). */
  async onModuleInit(): Promise<void> {
    try {
      const rows = await this.prisma.objectBackupRun.findMany({ where: { status: ACTIVE }, select: { id: true } });
      for (const r of rows) this.ensurePolling(r.id);
    } catch (e) {
      this.logger.warn(`object-backup reconcile skipped: ${e instanceof Error ? e.constructor.name : "error"}`);
    }
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  // ───────────────────────────── resolution ─────────────────────────────

  /** MinIO source (container discovery target + root credentials from the app's encrypted env) and the encrypted S3 destination. */
  async resolve(policy: PolicyWithApp): Promise<{ source: ObkSource; dest: ObkDest }> {
    const app = policy.app;
    if (!app) throw new ObkError("source-app-missing");
    let creds: { accessKey: string; secretKey: string } | null;
    try {
      creds = minioCredentials(readAppEnv(app, (v) => this.crypto.decrypt(v)));
    } catch {
      throw new ObkError("env-unreadable");
    }
    if (!creds) throw new ObkError("no-credentials");
    let spec;
    try {
      spec = await resolveDestinationSpec(this.prisma, this.crypto, policy.destinationId);
    } catch (e) {
      if (e instanceof DestinationKeyError) throw new ObkError("destination-key-unavailable");
      throw e;
    }
    // A missing destination row resolves to the implicit LOCAL disk: never a valid target for this feature.
    if (spec.type !== "S3" || !spec.s3 || !spec.s3.endpoint || !spec.s3.accessKey || !spec.s3.secretKey) throw new ObkError("destination-not-s3");
    if (!spec.encryption.enabled || !spec.encryption.key) throw new ObkError("destination-not-encrypted");
    if (spec.s3.bucket === policy.targetBucket) throw new ObkError("target-not-separate");
    return {
      source: { target: minioTargetOf(app, policy.sourceService), port: policy.sourcePort, accessKey: creds.accessKey, secretKey: creds.secretKey },
      dest: {
        endpoint: spec.s3.endpoint,
        accessKey: spec.s3.accessKey,
        secretKey: spec.s3.secretKey,
        bucket: policy.targetBucket,
        prefix: policy.targetPrefix,
        passphrase: spec.encryption.key,
        limitMiBps: policy.uploadLimitMiBps,
      },
    };
  }

  private async loadPolicy(id: string): Promise<PolicyWithApp | null> {
    return this.prisma.objectBackupPolicy.findUnique({ where: { id }, include: { app: true } });
  }

  private run(serverId: string, script: string, timeoutMs: number): Promise<{ exitCode: number; output: string }> {
    return this.agentWs.sendCommand(serverId, script, "backup", timeoutMs);
  }

  /** The bucket names the source MinIO lists (and whether it is reachable), for the policy form. Nothing is stored. */
  async listSourceBuckets(app: Application, port: number, service: string | null): Promise<ObkSourceBuckets> {
    let creds: { accessKey: string; secretKey: string } | null;
    try {
      creds = minioCredentials(readAppEnv(app, (v) => this.crypto.decrypt(v)));
    } catch {
      return { buckets: [], reachable: false, error: "env-unreadable" };
    }
    if (!creds) return { buckets: [], reachable: false, error: "no-credentials" };
    const source: ObkSource = { target: minioTargetOf(app, service), port, accessKey: creds.accessKey, secretKey: creds.secretKey };
    const r = await this.run(app.serverId, buildObkProbeScript(source, null), TIMEOUTS.probe);
    const p = parseObkProbe(r.output);
    if (p.noAgentImage) return { buckets: [], reachable: false, error: "no-agent-image" };
    if (p.hostError) return { buckets: [], reachable: false, error: p.hostError };
    if (!p.complete) return { buckets: [], reachable: false, error: "probe-incomplete" };
    if (!p.tool?.present) return { buckets: [], reachable: false, error: "no-mc" };
    if (p.missingTools.length) return { buckets: [], reachable: false, error: "no-tools" };
    if (p.reach.src !== true) return { buckets: [], reachable: false, error: "src-unreachable" };
    return { buckets: p.buckets, reachable: true, error: null };
  }

  // ───────────────────────────── start / poll ─────────────────────────────

  /** A run of this server is going (one helper at a time per source server: the copy must not choke the box). */
  async busyOn(serverId: string, exceptPolicyId?: string): Promise<boolean> {
    const n = await this.prisma.objectBackupRun.count({
      where: { status: ACTIVE, policy: { serverId, ...(exceptPolicyId ? { id: { not: exceptPolicyId } } : {}) } },
    });
    return n > 0;
  }

  /**
   * Start a BACKUP (or, with `restore`, a RESTORE) run of the policy. Throws ConflictException when the policy or its server already
   * has a run going. A failure to resolve or to dispatch does NOT throw: it is recorded as a FAILED run (with its fixed code) and
   * alerted, so the history says what happened.
   */
  async start(policyId: string, trigger: "schedule" | "manual", userId: string | null, restore?: { bucket: string; targetBucket: string; prefix: string; overwrite: boolean }): Promise<ObjectBackupRun> {
    const policy = await this.loadPolicy(policyId);
    if (!policy) throw new ObkError("policy-missing");
    if (await this.prisma.objectBackupRun.count({ where: { policyId, status: ACTIVE } })) throw new ConflictException("a run of this policy is already in progress");
    if (await this.busyOn(policy.serverId)) throw new ConflictException("another object backup is running on this server");
    const kind = restore ? "RESTORE" : "BACKUP";
    const run = await this.prisma.objectBackupRun.create({
      data: {
        policyId,
        kind,
        trigger,
        status: ACTIVE,
        createdById: userId,
        stats: EMPTY_STATS as unknown as Prisma.InputJsonValue,
        params: restore ? ({ bucket: restore.bucket, targetBucket: restore.targetBucket, prefixB64: Buffer.from(restore.prefix, "utf8").toString("base64"), overwrite: restore.overwrite } as Prisma.InputJsonValue) : undefined,
      },
    });
    await this.prisma.objectBackupPolicy.update({ where: { id: policyId }, data: { lastRunAt: run.startedAt, lastStatus: ACTIVE } });
    try {
      await this.dispatch(policy, run);
    } catch (e) {
      const code = e instanceof ObkError ? e.code : e instanceof Error && /offline/i.test(e.message) ? "agent-offline" : "dispatch-failed";
      return this.settle(policy, run, "FAILED", { ...EMPTY_STATS }, code);
    }
    this.ensurePolling(run.id);
    return (await this.prisma.objectBackupRun.findUnique({ where: { id: run.id } })) ?? run;
  }

  /** Build the script from freshly resolved credentials and start the detached helper. Throws ObkError / agent errors. */
  private async dispatch(policy: PolicyWithApp, run: ObjectBackupRun): Promise<void> {
    const { source, dest } = await this.resolve(policy);
    const p = (run.params ?? null) as { bucket?: string; targetBucket?: string; prefixB64?: string; overwrite?: boolean } | null;
    const restore = run.kind === "RESTORE" && p?.bucket && p.targetBucket ? { bucket: p.bucket, targetBucket: p.targetBucket, prefix: Buffer.from(p.prefixB64 ?? "", "base64").toString("utf8"), overwrite: !!p.overwrite } : undefined;
    const script = buildObkStartScript({ runId: run.id, source, dest, buckets: policy.buckets, restore });
    const r = await this.run(policy.serverId, script, TIMEOUTS.start);
    const parsed = parseObkStarted(r.output);
    if (!parsed.started || !parsed.complete) throw new ObkError(parsed.error ?? "run-failed");
  }

  ensurePolling(id: string): void {
    if (this.destroyed || this.timers.has(id)) return;
    const t = setTimeout(() => {
      this.timers.delete(id);
      void this.tick(id).catch(() => undefined);
    }, this.pollMs);
    t.unref?.();
    this.timers.set(id, t);
  }

  /** One poll: read the helper's state and markers, record progress, settle a finished run, re-arm while it is going. */
  async tick(runId: string): Promise<void> {
    if (this.ticking.has(runId)) return;
    this.ticking.add(runId);
    try {
      const run = await this.prisma.objectBackupRun.findUnique({ where: { id: runId } });
      if (!run || run.status !== ACTIVE) return;
      const policy = await this.loadPolicy(run.policyId);
      if (!policy) {
        await this.prisma.objectBackupRun.update({ where: { id: runId }, data: { status: "FAILED", finishedAt: new Date(), error: "policy-missing" } });
        return;
      }
      if (Date.now() - run.startedAt.getTime() > MAX_RUN_MS) {
        await this.settle(policy, run, "FAILED", { ...EMPTY_STATS }, "timeout");
        return;
      }
      let st: ObkStatus | null = null;
      try {
        const r = await this.run(policy.serverId, buildObkStatusScript(run.id), TIMEOUTS.status);
        const parsed = parseObkStatus(r.output);
        st = parsed.complete ? parsed : null; // a truncated answer changes nothing: retry next tick
      } catch {
        st = null; // agent offline / timeout: keep the run as it is and retry next tick
      }
      if (st) await this.apply(policy, run, st);
      const after = await this.prisma.objectBackupRun.findUnique({ where: { id: runId }, select: { status: true } });
      if (after?.status === ACTIVE) this.ensurePolling(runId);
    } finally {
      this.ticking.delete(runId);
    }
  }

  private async apply(policy: PolicyWithApp, run: ObjectBackupRun, st: ObkStatus): Promise<void> {
    const expected = run.kind === "BACKUP" ? policy.buckets : [];
    if (st.state === "exited") {
      if (run.kind === "RESTORE") {
        const stats: ObkRunStats = { ...EMPTY_STATS, restore: st.restore };
        const v = restoreVerdict(restoreBucketOf(run.params), st);
        return void (await this.settle(policy, run, v.status, stats, v.error));
      }
      if (!st.done && !st.error) {
        // The helper stopped without its final marker (OOM kill, docker stop, crash): never a success. What it reported so far is kept.
        const d = deriveBackupStatus({ ...st, done: true }, expected);
        return void (await this.settle(policy, run, "FAILED", d.stats, st.exitCode === 0 ? "no-result" : `helper-exit-${st.exitCode}`));
      }
      const d = deriveBackupStatus(st, expected);
      return void (await this.settle(policy, run, d.status, d.stats, d.error));
    }
    if (st.state === "absent" || st.state === "dead") {
      const n = (this.reissues.get(run.id) ?? 0) + 1;
      this.reissues.set(run.id, n);
      if (n > MAX_REISSUE) return void (await this.settle(policy, run, "FAILED", { ...EMPTY_STATS }, "helper-missing"));
      // The detached helper is gone: the run resumes from the manifest it checkpointed, so it is simply started again.
      await this.dispatch(policy, run).catch((e) => this.logger.debug(`object-backup re-issue deferred: ${e instanceof Error ? e.constructor.name : "error"}`));
      return;
    }
    // running (or transitional): record what it has reported so far
    const live: ObkRunStats = { buckets: st.buckets, restore: st.restore, lifecycle: st.lifecycle, progress: st.progress, issues: [] };
    await this.prisma.objectBackupRun.update({ where: { id: run.id }, data: { stats: live as unknown as Prisma.InputJsonValue } });
  }

  /** Persist the verdict, update the policy, remove the helper, raise or clear the alert, audit. */
  private async settle(policy: PolicyWithApp, run: ObjectBackupRun, status: ObkRunStatus, stats: ObkRunStats, error: string | null): Promise<ObjectBackupRun> {
    const finishedAt = new Date();
    // The run's verdict and the policy's last status are one step: if either write fails neither lands, the run stays RUNNING and the
    // next poll settles it again from the helper's (unchanged) final status. A half-settled run (verdict written, policy not) would
    // never be polled again, so its helper would never be removed and its audit entry and alert never written.
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.objectBackupRun.update({ where: { id: run.id }, data: { status, stats: stats as unknown as Prisma.InputJsonValue, error, finishedAt } });
      await tx.objectBackupPolicy.update({ where: { id: policy.id }, data: { lastRunAt: run.startedAt, lastStatus: status } });
      return r;
    });
    this.reissues.delete(run.id);
    const t = this.timers.get(run.id);
    if (t) {
      clearTimeout(t);
      this.timers.delete(run.id);
    }
    await this.run(policy.serverId, buildObkCleanupScript(run.id), TIMEOUTS.clean).catch(() => undefined);
    await this.audit.log({ actor: run.createdById ?? "scheduler", action: run.kind === "RESTORE" ? "object_backup.restore" : "object_backup.run", target: policy.id, meta: { runId: run.id, status, error, buckets: stats.buckets.length } }).catch(() => undefined);
    if (run.kind === "BACKUP") await this.alert(policy, status, stats, error);
    return row;
  }

  /** Failure -> the existing `backup_failed` notification (throttled: first failure, then at most daily); success -> recovery. */
  private async alert(policy: PolicyWithApp, status: ObkRunStatus, stats: ObkRunStats, error: string | null): Promise<void> {
    try {
      if (status === "SUCCESS") {
        await this.alerts.recover("object", policy.id, policy.teamId, { dbName: this.label(policy), engine: "Object storage" });
        return;
      }
      if (await this.alerts.shouldNotifyFailure("object", policy.id)) {
        await this.notifications.fireForEvent(policy.teamId, "backup_failed", {
          dbName: this.label(policy),
          engine: "Object storage",
          version: "",
          destType: "S3",
          bucket: policy.targetBucket,
          errorTail: failureSummary(stats, error) || status,
        });
      }
    } catch {
      /* an alerting hiccup never changes a run's recorded outcome */
    }
  }

  label(policy: { name: string }): string {
    return `Object storage: ${policy.name}`;
  }

  /** Best-effort removal of any helper of this run (used when a policy is deleted). */
  async cleanup(serverId: string, runId: string): Promise<void> {
    await this.run(serverId, buildObkCleanupScript(runId), TIMEOUTS.clean).catch(() => undefined);
    const t = this.timers.get(runId);
    if (t) clearTimeout(t);
    this.timers.delete(runId);
  }
}
