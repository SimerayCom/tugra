import { ConflictException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import type { ObjectMigration, ObjectMigrationBucket, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { OBJECT_LOCK_CHECKED } from "./dto";
import type { ObjectBucketStatus, ObjectIamStored, ObjectMigrationStatus, ObjectMigrationWarning } from "./dto";
import {
  buildObjCleanupScript,
  buildObjConfigApplyScript,
  buildObjContentStartScript,
  buildObjContentStatusScript,
  buildObjDiffScript,
  buildObjDuScript,
  buildObjIamScript,
  buildObjProbeScript,
  buildObjStartScript,
  buildObjStatusScript,
  type ObjConfigApply,
  type ObjSides,
  type ObjStartBucket,
} from "./obj-scripts";
import { classifyMirrorError, contentVerdict, parseCfgResults, parseContentStatus, parseDiff, parseDuOutput, parseIam, parseProbe, parseStarted, parseStatus, type ContentStatus, type ExportedConfig, type HelperStatus, type ObjErrorCode } from "./obj-parse";

/** Helpers a single target server runs at once, across ALL migrations (excess selected buckets wait QUEUED). */
export const MAX_HELPERS_PER_SERVER = 2;
/** Full content checks at once on a server. It can run for hours, so it never takes the last slot of a copy. */
export const MAX_CONTENT_PER_SERVER = 1;
const MAX_BUCKETS = 500;
const DU_GROUP = 3;
const MAX_REISSUE = 3;

export const LIVE_BUCKET: ReadonlySet<string> = new Set(["SEEDING", "FINALIZING"]);
const ACTIVE_BUCKET: ReadonlySet<string> = new Set(["QUEUED", "SEEDING", "FINALIZING"]);

export const ACTIVE_CONTENT: ReadonlySet<string> = new Set(["QUEUED", "RUNNING"]);
/** Takes the last full content check off the screen. `contentDiffers` stays: a check that is cancelled does not undo a difference found before. */
const CONTENT_CLEAR = { contentStatus: null, contentChecked: null, contentMismatched: null, contentUnread: null, contentFinishedAt: null } as const;
/** What a new copy into a bucket does to the last full content check: it no longer says anything. */
export const CONTENT_RESET = { ...CONTENT_CLEAR, contentDiffers: false } as const;
/** The full content check compares a source that stands still, so only a bucket whose final pass is done can be checked. */
export const contentEligible = (b: { selected: boolean; status: string }): boolean => b.selected && ["FINAL", "VERIFIED", "DIFFERS"].includes(b.status);

type HistoryRow = { versioning: string | null; objectLock?: string | null };

/** Is this bucket copied and checked version by version? Only with the setting on, and only for a bucket that has a history or a lock.
 *  Both are read from the bucket row, so a later preflight that fails or cannot tell changes nothing. */
export function keepsHistory(m: { keepVersions?: boolean }, b: HistoryRow): boolean {
  return !!m.keepVersions && (b.versioning === "enabled" || b.versioning === "suspended" || b.objectLock === "enabled");
}

/** A bucket row as the script builders take it. */
function scriptBucket(m: ObjectMigration, b: ObjectMigrationBucket): ObjStartBucket {
  const history = keepsHistory(m, b) ? { history: { locked: b.objectLock === "enabled" } } : {};
  return { idx: b.idx, src: b.srcBucket, dst: b.dstBucket, exclude: b.exclude, ...history };
}

const TIMEOUTS = { probe: 240_000, du: 620_000, start: 60_000, status: 60_000, diff: 620_000, cfg: 180_000, clean: 60_000, iam: 660_000 };

export interface ObjRunnerTiming {
  pollMs: number;
}

type MigrationWithBuckets = ObjectMigration & { buckets: ObjectMigrationBucket[] };

/** Pure: the migration's status from its selected buckets. Never reports success without every selected bucket being
 *  there: DONE only when EVERY selected bucket was VERIFIED after a final pass. */
export function deriveMigrationStatus(current: string, phase: string | null, buckets: Array<{ selected: boolean; status: string; contentStatus?: string | null }>): ObjectMigrationStatus {
  if (current === "DRAFT") return "DRAFT";
  const sel = buckets.filter((b) => b.selected);
  if (sel.some((b) => ACTIVE_BUCKET.has(b.status))) return phase === "final" ? "FINALIZING" : "SEEDING";
  if (sel.some((b) => b.contentStatus && ACTIVE_CONTENT.has(b.contentStatus))) return "VERIFYING";
  if (sel.length === 0) return "PREFLIGHTED";
  if (sel.some((b) => b.status === "FAILED")) return "FAILED";
  if (sel.every((b) => b.status === "VERIFIED")) return "DONE";
  if (sel.every((b) => ["FINAL", "VERIFIED", "DIFFERS"].includes(b.status))) return "FINAL";
  if (sel.every((b) => ["SEEDED", "FINAL", "VERIFIED", "DIFFERS"].includes(b.status))) return "SEEDED";
  return "PREFLIGHTED";
}

const big = (n: number | null | undefined): bigint | null => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? BigInt(Math.trunc(n)) : null);

/**
 * Drives the object migration on the TARGET server's agent (capability `backup`): probe, sizes, detached `mc mirror`
 * helpers, polling, verify and the optional config carry. The ObjectMigration rows are the source of truth; helpers are
 * DETACHED containers, so a hub restart or agent reconnect never loses a mirror: the poll loop (re)attaches by
 * `docker inspect` and re-issues a vanished helper (mirror is idempotent). Nothing is ever marked successful without its
 * markers: a missing marker, an unknown state or an unreachable side fails closed.
 */
@Injectable()
export class ObjMigrationRunnerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ObjMigrationRunnerService.name);
  timing: ObjRunnerTiming = { pollMs: 10_000 };
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly ticking = new Set<string>();
  private readonly reissues = new Map<string, number>();
  /** Servers a content check is being started on, so two migrations never start the same one twice. */
  private readonly contentStarting = new Set<string>();
  /** Migrations whose users-and-policies helper is running: a second one would remove the first one's container. */
  private readonly iamRunning = new Set<string>();
  private destroyed = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
  ) {}

  /** Hub restart: re-attach to every migration that still has active buckets or a running content check (the poll re-issues a vanished
   *  helper). A plain verify runs inside a request, so one that is still "VERIFYING" here was cut off: its status is worked out again. */
  async onModuleInit(): Promise<void> {
    try {
      const rows = await this.prisma.objectMigration.findMany({ where: { buckets: { some: { status: { in: [...ACTIVE_BUCKET] } } } }, select: { id: true } });
      const checking = await this.prisma.objectMigration.findMany({ where: { buckets: { some: { contentStatus: { in: [...ACTIVE_CONTENT] } } } }, select: { id: true } });
      const attached = new Set([...rows, ...checking].map((r) => r.id));
      for (const id of attached) this.ensurePolling(id);
      const verifying = await this.prisma.objectMigration.findMany({ where: { status: "VERIFYING" }, select: { id: true } });
      for (const r of verifying) if (!attached.has(r.id)) await this.refreshStatus(r.id, {});
    } catch (e) {
      this.logger.warn(`object-migration reconcile skipped: ${e instanceof Error ? e.constructor.name : "error"}`);
    }
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  // ───────────────────────────── helpers ─────────────────────────────

  /** Decrypt the two credential pairs. Callers must not log or return the result. */
  sides(m: ObjectMigration): ObjSides {
    return {
      src: { endpoint: m.srcEndpoint, accessKey: this.crypto.decrypt(m.srcAccessKeyEnc), secretKey: this.crypto.decrypt(m.srcSecretKeyEnc) },
      dst: { endpoint: m.dstEndpoint, accessKey: this.crypto.decrypt(m.dstAccessKeyEnc), secretKey: this.crypto.decrypt(m.dstSecretKeyEnc) },
    };
  }

  private run(m: { targetServerId: string }, script: string, timeoutMs: number): Promise<{ exitCode: number; output: string }> {
    return this.agentWs.sendCommand(m.targetServerId, script, "backup", timeoutMs);
  }

  private async load(id: string): Promise<MigrationWithBuckets | null> {
    return this.prisma.objectMigration.findUnique({ where: { id }, include: { buckets: { orderBy: { idx: "asc" } } } });
  }

  /** Recompute + persist the migration status (and clear `phase` when nothing is active). */
  async refreshStatus(id: string, extra: Prisma.ObjectMigrationUpdateInput = {}): Promise<ObjectMigrationStatus | null> {
    const m = await this.load(id);
    if (!m) return null;
    const active = m.buckets.some((b) => b.selected && ACTIVE_BUCKET.has(b.status));
    const status = deriveMigrationStatus(m.status === "VERIFYING" ? "PREFLIGHTED" : m.status, m.phase, m.buckets);
    await this.prisma.objectMigration.update({
      where: { id },
      data: { status, ...(active ? {} : { phase: null }), ...(status === "DONE" || status === "FAILED" ? { finishedAt: new Date() } : {}), ...extra },
    });
    return status;
  }

  // ───────────────────────────── preflight ─────────────────────────────

  /** Probe both S3 sides, list buckets, size them (du, <= 3 per call) and export each bucket's read-only config. Returns
   *  the fixed-code warnings (a `blocker` keeps the migration in DRAFT). Never assumes anything: an unreachable side, a
   *  missing mc, a truncated probe or an unknown size is reported. */
  async preflight(m: MigrationWithBuckets): Promise<ObjectMigrationWarning[]> {
    const sides = this.sides(m);
    const warnings: ObjectMigrationWarning[] = [];
    const probeRes = await this.run(m, buildObjProbeScript(sides), TIMEOUTS.probe);
    const probe = parseProbe(probeRes.output);
    if (probe.noAgentImage) warnings.push({ code: "no_agent_image", level: "blocker" });
    else if (!probe.complete || !probe.protocol) warnings.push({ code: "probe_incomplete", level: "blocker" });
    else if (!probe.tool || !probe.tool.present) warnings.push({ code: "no_mc", level: "blocker" });
    else {
      if (!probe.reach.src?.ok) warnings.push({ code: "src_unreachable", level: "blocker" });
      if (!probe.reach.dst?.ok) warnings.push({ code: "dst_unreachable", level: "blocker" });
    }
    if (warnings.some((w) => w.level === "blocker")) {
      await this.prisma.objectMigration.update({ where: { id: m.id }, data: { warnings: warnings as unknown as Prisma.InputJsonValue } });
      return warnings;
    }

    const names = probe.srcBuckets.slice(0, MAX_BUCKETS);
    if (probe.srcBuckets.length > MAX_BUCKETS) warnings.push({ code: "too_many_buckets", level: "warn" });
    if (names.length === 0) warnings.push({ code: "no_buckets", level: "warn" });
    const existing = new Map(m.buckets.map((b) => [b.srcBucket, b]));
    let nextIdx = m.buckets.reduce((n, b) => Math.max(n, b.idx + 1), 0);
    for (const name of names) {
      if (existing.has(name)) continue;
      const row = await this.prisma.objectMigrationBucket.create({ data: { migrationId: m.id, idx: nextIdx++, srcBucket: name, dstBucket: name, selected: false } });
      existing.set(name, row);
    }
    // A source bucket that vanished and was never started is dropped; a started one stays (the data may already be copied).
    for (const b of m.buckets) if (!names.includes(b.srcBucket) && b.status === "PENDING") await this.prisma.objectMigrationBucket.delete({ where: { id: b.id } });

    const dstSet = new Set(probe.dstBuckets);
    const rows = [...existing.values()].filter((b) => names.includes(b.srcBucket)).sort((a, b) => a.idx - b.idx);
    let totalBytes = 0;
    for (let i = 0; i < rows.length; i += DU_GROUP) {
      const group = rows.slice(i, i + DU_GROUP);
      let parsed: ReturnType<typeof parseDuOutput> | null = null;
      try {
        const r = await this.run(m, buildObjDuScript(sides, group.map((b) => ({ src: b.srcBucket, dst: b.dstBucket, dstExists: dstSet.has(b.dstBucket), ...(m.keepVersions ? { dstLock: true } : {}) }))), TIMEOUTS.du);
        parsed = parseDuOutput(r.output);
      } catch (e) {
        if (e instanceof Error && /offline/i.test(e.message)) throw e; // the agent went away: surface it, do not pretend sizes are unknown
        parsed = null;
      }
      for (const b of group) {
        const res = parsed?.get(b.srcBucket);
        if (!res || !res.src) {
          warnings.push({ code: "size_unknown", level: "warn", bucket: b.srcBucket });
        } else totalBytes += res.src.bytes;
        const versioned = res?.versioning === "enabled" || res?.versioning === "suspended";
        const locked = res?.objectLock === "enabled";
        if (!m.keepVersions) {
          if (versioned) warnings.push({ code: "versions_not_carried", level: "warn", bucket: b.srcBucket });
          // a locked (WORM) bucket: the copy would land in a bucket without the lock and its retention would be gone without a word; refused
          if (locked) warnings.push({ code: "object_lock_not_carried", level: "blocker", bucket: b.srcBucket });
        } else {
          // asked to keep every version and unable to tell whether there are any: never fall back to the current objects in silence
          if (!res?.versioning) warnings.push({ code: "versions_unknown", level: "blocker", bucket: b.srcBucket });
          // an overwrite or delete there replaces a version in place, so the copy could never be continued
          else if (res.versioning === "suspended") warnings.push({ code: "versions_suspended", level: "blocker", bucket: b.srcBucket });
          else if (versioned && !locked) warnings.push({ code: "versions_carried", level: "info", bucket: b.srcBucket });
          // a destination bucket that does not exist yet is made with the lock, and nothing is written before the lock is seen on it
          if (locked && dstSet.has(b.dstBucket) && res?.dstObjectLock !== "enabled") warnings.push({ code: "object_lock_dst_unsupported", level: "blocker", bucket: b.srcBucket });
          else if (locked) warnings.push({ code: "object_lock_carried", level: "info", bucket: b.srcBucket });
          // the walk takes over nothing it did not write: a destination that already holds versions or markers would stop it midway
          if ((versioned || locked) && !b.dispatched && dstSet.has(b.dstBucket) && res?.dstHasVersions !== false) warnings.push({ code: "history_dst_not_empty", level: "blocker", bucket: b.srcBucket });
        }
        // could not be told (no permission, a provider without the call, a script that failed): said, so a locked bucket is never copied in silence
        if (!locked && res?.objectLock !== "none") {
          // a versioned bucket can be a locked one: copied with its history it must not be taken for unlocked
          if (m.keepVersions && versioned) warnings.push({ code: "object_lock_unreadable", level: "blocker", bucket: b.srcBucket });
          else warnings.push({ code: "object_lock_unknown", level: "warn", bucket: b.srcBucket });
        }
        if (res?.dst && res.dst.objects > 0) warnings.push({ code: "dst_not_empty", level: "info", bucket: b.srcBucket });
        const cfg = res?.config ?? ({} as ExportedConfig);
        const hasCfg = !!(cfg.policy || cfg.lifecycle || cfg.tags);
        const prevStatus = b.configStatus;
        await this.prisma.objectMigrationBucket.update({
          where: { id: b.id },
          data: {
            srcObjects: res?.src ? big(res.src.objects) : null,
            srcBytes: res?.src ? big(res.src.bytes) : null,
            dstObjects: dstSet.has(b.dstBucket) ? (res?.dst ? big(res.dst.objects) : null) : big(0),
            dstBytes: dstSet.has(b.dstBucket) ? (res?.dst ? big(res.dst.bytes) : null) : big(0),
            versioning: res?.versioning ?? (m.keepVersions ? b.versioning : null),
            ...(res?.objectLock ? { objectLock: res.objectLock } : {}),
            config: hasCfg ? ({ policy: cfg.policy ?? null, lifecycle: cfg.lifecycle ?? null, tags: cfg.tags ?? null } as unknown as Prisma.InputJsonValue) : undefined,
            configStatus: !res ? prevStatus : hasCfg ? (prevStatus === "APPLIED" || prevStatus === "FAILED" ? prevStatus : "EXPORTED") : "NONE",
          },
        });
      }
    }
    // Informational: mc streams through the helper's memory (no local disk); a same-host destination keeps its data under
    // the docker root, so warn (never block) when the selected data would not fit.
    if (probe.dfAvailKb !== null && /^https?:\/\/host\.docker\.internal(?::\d+)?$/i.test(m.dstEndpoint) && totalBytes > probe.dfAvailKb * 1024) {
      warnings.push({ code: "dst_space_low", level: "warn" });
    }
    // the lock check ran for every bucket above (a lock, "unknown" or nothing): this marker is what lets `start` trust the record
    warnings.push({ code: OBJECT_LOCK_CHECKED, level: "info" });
    // saved together with the warnings it produced, so the setting never stands next to the answers of the other one
    await this.prisma.objectMigration.update({ where: { id: m.id }, data: { warnings: warnings as unknown as Prisma.InputJsonValue, keepVersions: !!m.keepVersions } });
    await this.refreshStatus(m.id, {});
    const after = await this.prisma.objectMigration.findUnique({ where: { id: m.id }, select: { status: true } });
    if (after?.status === "DRAFT") await this.prisma.objectMigration.update({ where: { id: m.id }, data: { status: "PREFLIGHTED" } });
    return warnings;
  }

  // ───────────────────────────── start / poll ─────────────────────────────

  /** Mark the selected, startable buckets QUEUED for `phase` and start up to the slot cap. On a dispatch failure the
   *  buckets go back to their previous status and full-check result (nothing was copied, so a difference it found still stands) and the
   *  error propagates (an offline agent is a clean 503 for the caller). */
  async start(id: string, opts: { phase: "seed" | "final"; remove: boolean; bucketIds: string[] }): Promise<void> {
    const before = (await this.load(id))?.buckets ?? [];
    const prior = new Map(before.filter((b) => opts.bucketIds.includes(b.id)).map((b) => [b.id, b]));
    await this.prisma.objectMigration.update({ where: { id }, data: { phase: opts.phase, removeExtraneous: opts.phase === "final" ? opts.remove : undefined, cancelRequested: false } });
    await this.prisma.objectMigrationBucket.updateMany({ where: { id: { in: opts.bucketIds } }, data: { status: "QUEUED", lastError: null, doneObjects: null, doneBytes: null, startedAt: null, finishedAt: null, ...CONTENT_RESET } });
    try {
      const m = await this.load(id);
      if (!m) return;
      await this.fillSlots(m.targetServerId, true);
    } catch (e) {
      for (const [bid, b] of prior) {
        const check = b.contentStatus && ACTIVE_CONTENT.has(b.contentStatus) ? CONTENT_CLEAR : { contentStatus: b.contentStatus, contentChecked: b.contentChecked, contentMismatched: b.contentMismatched, contentUnread: b.contentUnread, contentFinishedAt: b.contentFinishedAt };
        await this.prisma.objectMigrationBucket.update({ where: { id: bid }, data: { status: b.status, ...check, contentDiffers: b.contentDiffers } });
      }
      await this.refreshStatus(id, {});
      throw e;
    }
    await this.refreshStatus(id, {});
    this.ensurePolling(id);
  }

  /** Start QUEUED buckets of this server (oldest migration first, by idx) while helper slots are free. `strict` rethrows a
   *  dispatch error (the user-triggered start); the poll loop swallows it and retries next tick. */
  async fillSlots(serverId: string, strict = false): Promise<void> {
    const live = await this.prisma.objectMigrationBucket.count({ where: { status: { in: [...LIVE_BUCKET] }, migration: { targetServerId: serverId } } });
    const checking = await this.prisma.objectMigrationBucket.count({ where: { contentStatus: "RUNNING", migration: { targetServerId: serverId } } });
    let free = MAX_HELPERS_PER_SERVER - live - checking;
    if (free <= 0) return;
    const queued = await this.prisma.objectMigrationBucket.findMany({
      where: { status: "QUEUED", migration: { targetServerId: serverId, cancelRequested: false } },
      orderBy: [{ migration: { createdAt: "asc" } }, { idx: "asc" }],
      include: { migration: true },
      take: free,
    });
    const byMig = new Map<string, ObjectMigrationBucket[]>();
    for (const b of queued) {
      if (free-- <= 0) break;
      byMig.set(b.migrationId, [...(byMig.get(b.migrationId) ?? []), b]);
    }
    for (const [migId, buckets] of byMig) {
      const m = queued.find((q) => q.migrationId === migId)!.migration;
      try {
        await this.dispatch(m, buckets);
      } catch (e) {
        if (strict) throw e;
        this.logger.debug(`object-migration dispatch deferred: ${e instanceof Error ? e.constructor.name : "error"}`);
      }
    }
  }

  /** Run the start script for these buckets and record which helpers actually started (a missing STARTED => run-failed). */
  private async dispatch(m: ObjectMigration, buckets: ObjectMigrationBucket[]): Promise<void> {
    const phase = m.phase === "final" ? "final" : "seed";
    const script = buildObjStartScript(this.sides(m), {
      id: m.id,
      phase,
      remove: phase === "final" && m.removeExtraneous,
      preserve: m.preserve,
      buckets: buckets.map((b) => scriptBucket(m, b)),
    });
    let r: { output: string };
    try {
      r = await this.run(m, script, TIMEOUTS.start);
    } catch (e) {
      // an answer that got lost may hide a helper that did start; an offline agent was never sent anything
      if (!(e instanceof Error && /offline/i.test(e.message))) await this.prisma.objectMigrationBucket.updateMany({ where: { id: { in: buckets.map((b) => b.id) } }, data: { dispatched: true } });
      throw e;
    }
    const parsed = parseStarted(r.output);
    for (const b of buckets) {
      if (parsed.started.has(b.idx) && parsed.complete) {
        await this.prisma.objectMigrationBucket.update({ where: { id: b.id }, data: { status: phase === "final" ? "FINALIZING" : "SEEDING", dispatched: true, startedAt: b.startedAt ?? new Date(), lastError: null } });
      } else {
        const code: ObjErrorCode = parsed.noAgentImage ? "helper-missing" : "run-failed";
        await this.prisma.objectMigrationBucket.update({ where: { id: b.id }, data: { status: "FAILED", lastError: code, finishedAt: new Date() } });
      }
    }
  }

  ensurePolling(id: string): void {
    if (this.destroyed || this.timers.has(id)) return;
    const t = setTimeout(() => {
      this.timers.delete(id);
      void this.tick(id).catch(() => undefined);
    }, this.timing.pollMs);
    t.unref?.();
    this.timers.set(id, t);
  }

  /** One poll: read the helpers' state, settle finished ones, fill free slots, and re-arm while anything is active. */
  async tick(id: string): Promise<void> {
    if (this.ticking.has(id)) return;
    this.ticking.add(id);
    try {
      const m = await this.load(id);
      if (!m) return;
      const live = m.buckets.filter((b) => LIVE_BUCKET.has(b.status));
      if (live.length > 0 && !m.cancelRequested) {
        let status: Map<number, HelperStatus> | null = null;
        try {
          const r = await this.run(m, buildObjStatusScript({ id: m.id, idxs: live.map((b) => b.idx) }), TIMEOUTS.status);
          status = parseStatus(r.output);
        } catch {
          status = null; // agent offline / timeout: keep every state as it is and retry next tick
        }
        if (status) for (const b of live) await this.settle(m, b, status.get(b.idx));
      }
      const checking = m.buckets.filter((b) => b.contentStatus === "RUNNING");
      if (checking.length > 0 && !m.cancelRequested) {
        let status: Map<number, ContentStatus> | null = null;
        try {
          const r = await this.run(m, buildObjContentStatusScript({ id: m.id, idxs: checking.map((b) => b.idx) }), TIMEOUTS.status);
          status = parseContentStatus(r.output);
        } catch {
          status = null; // agent offline / timeout: retry next tick
        }
        if (status) for (const b of checking) await this.settleContent(m, b, status.get(b.idx));
      }
      if (!m.cancelRequested) {
        await this.fillSlots(m.targetServerId).catch(() => undefined);
        await this.fillContentSlot(m.targetServerId).catch(() => undefined);
      }
      await this.refreshStatus(id, {});
      const fresh = await this.load(id);
      if (fresh && fresh.buckets.some((b) => ACTIVE_BUCKET.has(b.status) || (b.contentStatus && ACTIVE_CONTENT.has(b.contentStatus))) && !fresh.cancelRequested) this.ensurePolling(id);
    } finally {
      this.ticking.delete(id);
    }
  }

  /** Apply ONE helper's observed state to its bucket row. A missing/unknown observation changes nothing. */
  private async settle(m: MigrationWithBuckets, b: ObjectMigrationBucket, st: HelperStatus | undefined): Promise<void> {
    if (!st) return;
    const key = `${m.id}:${b.idx}`;
    const progress = { doneObjects: big(st.doneObjects), doneBytes: big(st.doneBytes) };
    if (st.state === "exited") {
      const ok = st.exitCode === 0 && st.errors === 0;
      if (ok) {
        const done = m.phase === "final" ? "FINAL" : "SEEDED";
        // a history is only right when every version of it was compared, so its check follows the final pass by itself
        const check = done === "FINAL" && keepsHistory(m, b) ? { ...CONTENT_CLEAR, contentStatus: "QUEUED" } : {};
        await this.prisma.objectMigrationBucket.update({ where: { id: b.id }, data: { status: done, finishedAt: new Date(), lastError: null, ...progress, ...check } });
      } else {
        const code: ObjErrorCode = st.exitCode === 0 ? "mirror-errors" : classifyMirrorError(st.last);
        await this.prisma.objectMigrationBucket.update({ where: { id: b.id }, data: { status: "FAILED", finishedAt: new Date(), lastError: code, ...progress } });
      }
      this.reissues.delete(key);
      await this.run(m, buildObjCleanupScript(m.id, b.idx), TIMEOUTS.clean).catch(() => undefined);
      return;
    }
    if (st.state === "dead") {
      await this.prisma.objectMigrationBucket.update({ where: { id: b.id }, data: { status: "FAILED", finishedAt: new Date(), lastError: "run-failed", ...progress } });
      return;
    }
    if (st.state === "absent") {
      // The detached helper is gone (hub restart race, manual removal): mirror is idempotent, so re-issue it, a bounded number of times.
      const n = (this.reissues.get(key) ?? 0) + 1;
      this.reissues.set(key, n);
      if (n > MAX_REISSUE) {
        await this.prisma.objectMigrationBucket.update({ where: { id: b.id }, data: { status: "FAILED", finishedAt: new Date(), lastError: "helper-missing" } });
        this.reissues.delete(key);
        return;
      }
      await this.dispatch(m, [b]).catch(() => undefined);
      return;
    }
    await this.prisma.objectMigrationBucket.update({ where: { id: b.id }, data: progress }); // running (or transitional): progress only
  }

  // ───────────────────────────── verify ─────────────────────────────

  /** `mc diff` per selected bucket (counts tallied in the script; no key leaves the host). From a FINAL bucket a clean diff
   *  is VERIFIED, a dirty one DIFFERS; from a SEEDED bucket the numbers are recorded and the status is unchanged (DONE is
   *  only reachable after a final pass). A missing marker, a non-zero mc exit or any error line is reported as a failure
   *  (lastError verify-failed), never as "no differences". */
  async verify(id: string): Promise<void> {
    const m = await this.load(id);
    if (!m) return;
    const sides = this.sides(m);
    const eligible = m.buckets.filter((b) => b.selected && ["SEEDED", "FINAL", "VERIFIED", "DIFFERS"].includes(b.status));
    // `mc diff` sees current objects only: a finally copied history is verified by its own check, in the background
    const histories = eligible.filter((b) => b.status !== "SEEDED" && keepsHistory(m, b));
    const targets = eligible.filter((b) => !histories.includes(b));
    await this.prisma.objectMigration.update({ where: { id }, data: { status: "VERIFYING" } });
    try {
      if (histories.length > 0) await this.prisma.objectMigrationBucket.updateMany({ where: { id: { in: histories.map((b) => b.id) } }, data: { ...CONTENT_CLEAR, contentStatus: "QUEUED" } });
      for (let i = 0; i < targets.length; i += DU_GROUP) {
        const group = targets.slice(i, i + DU_GROUP);
        const r = await this.run(m, buildObjDiffScript(sides, group.map((b) => ({ src: b.srcBucket, dst: b.dstBucket }))), TIMEOUTS.diff);
        const parsed = parseDiff(r.output);
        for (const b of group) {
          const row = parsed.complete ? parsed.rows.get(b.srcBucket) : undefined;
          // the content check must have run and read every object it picked: without it nothing is ever called clean
          const sample = parsed.complete ? parsed.samples.get(b.srcBucket) : undefined;
          const du = parsed.du.get(b.srcBucket);
          // nothing read: only right for a source bucket known to be empty, else its content was not checked at all
          const unread = sample?.checked === 0 && Number(du?.src?.objects ?? NaN) !== 0;
          if (!row || row.rc !== 0 || row.errors > 0 || !sample || sample.errors > 0 || unread) {
            await this.prisma.objectMigrationBucket.update({
              where: { id: b.id },
              data: { lastError: "verify-failed", diffMissing: null, diffDiffer: null, diffExtra: null, sampleChecked: null, sampleMismatched: null },
            });
            continue;
          }
          // a difference the full content check found stands until a clean check or a new copy: a sample that misses it does not clear it
          const clean = row.missing === 0 && row.differ === 0 && sample.mismatched === 0 && !b.contentDiffers;
          const afterFinal = b.status !== "SEEDED";
          await this.prisma.objectMigrationBucket.update({
            where: { id: b.id },
            data: {
              diffMissing: row.missing,
              diffDiffer: row.differ,
              diffExtra: row.extra,
              sampleChecked: sample.checked,
              sampleMismatched: sample.mismatched,
              lastError: null,
              ...(du?.src ? { srcObjects: big(du.src.objects), srcBytes: big(du.src.bytes) } : {}),
              ...(du?.dst ? { dstObjects: big(du.dst.objects), dstBytes: big(du.dst.bytes) } : {}),
              ...(afterFinal ? { status: clean ? "VERIFIED" : "DIFFERS" } : {}),
            },
          });
        }
      }
    } finally {
      if (histories.length > 0) {
        await this.fillContentSlot(m.targetServerId).catch(() => undefined);
        this.ensurePolling(id);
      }
      await this.refreshStatus(id, {});
    }
  }

  // ───────────────────────────── full content check ─────────────────────────────

  /** Queue the full content check of every finally copied bucket and start the first one. When nothing could be started the earlier results
   *  come back and the error propagates (an offline agent is a clean 503 for the caller). */
  async startContent(id: string): Promise<void> {
    const m = await this.load(id);
    if (!m) return;
    const targets = m.buckets.filter(contentEligible);
    await this.prisma.objectMigrationBucket.updateMany({ where: { id: { in: targets.map((b) => b.id) } }, data: { ...CONTENT_CLEAR, contentStatus: "QUEUED" } });
    try {
      await this.fillContentSlot(m.targetServerId, id);
    } catch (e) {
      for (const b of targets) {
        await this.prisma.objectMigrationBucket.update({
          where: { id: b.id },
          data: { contentStatus: b.contentStatus, contentChecked: b.contentChecked, contentMismatched: b.contentMismatched, contentUnread: b.contentUnread, contentFinishedAt: b.contentFinishedAt },
        });
      }
      await this.refreshStatus(id, {});
      throw e;
    }
    await this.refreshStatus(id, {});
    this.ensurePolling(id);
  }

  /** Start the oldest queued content check of this server when none runs and a helper slot is free. `strictFor` rethrows a dispatch error of
   *  that migration (the one a person just asked for); otherwise the poll retries on its next tick. */
  private async fillContentSlot(serverId: string, strictFor?: string): Promise<void> {
    if (this.contentStarting.has(serverId)) return;
    this.contentStarting.add(serverId);
    try {
      await this.startNextContent(serverId, strictFor);
    } finally {
      this.contentStarting.delete(serverId);
    }
  }

  private async startNextContent(serverId: string, strictFor?: string): Promise<void> {
    const running = await this.prisma.objectMigrationBucket.count({ where: { contentStatus: "RUNNING", migration: { targetServerId: serverId } } });
    if (running >= MAX_CONTENT_PER_SERVER) return;
    const live = await this.prisma.objectMigrationBucket.count({ where: { status: { in: [...LIVE_BUCKET] }, migration: { targetServerId: serverId } } });
    if (live + running >= MAX_HELPERS_PER_SERVER) return;
    const [next] = await this.prisma.objectMigrationBucket.findMany({
      where: { contentStatus: "QUEUED", migration: { targetServerId: serverId, cancelRequested: false } },
      orderBy: [{ migration: { createdAt: "asc" } }, { idx: "asc" }],
      include: { migration: true },
      take: 1,
    });
    if (!next) return;
    try {
      await this.dispatchContent(next.migration, next, "QUEUED");
    } catch (e) {
      if (strictFor === next.migrationId) throw e;
      this.logger.debug(`object content check deferred: ${e instanceof Error ? e.constructor.name : "error"}`);
    }
  }

  /** Start one content helper. The row only moves on from the state it was read in: a cancel in between wins, and its helper is removed. */
  private async dispatchContent(m: ObjectMigration, b: ObjectMigrationBucket, from: "QUEUED" | "RUNNING"): Promise<void> {
    const r = await this.run(m, buildObjContentStartScript(this.sides(m), { id: m.id, buckets: [scriptBucket(m, b)] }), TIMEOUTS.start);
    const parsed = parseStarted(r.output);
    const started = parsed.complete && parsed.started.has(b.idx);
    const moved = await this.prisma.objectMigrationBucket.updateMany({
      where: { id: b.id, contentStatus: from },
      data: started ? { contentStatus: "RUNNING", contentChecked: 0n, contentMismatched: 0n, contentUnread: 0n } : { contentStatus: "FAILED", contentFinishedAt: new Date() },
    });
    if (started && moved.count === 0) await this.run(m, buildObjCleanupScript(m.id, b.idx), TIMEOUTS.clean).catch(() => undefined);
  }

  /** Apply the observed state of ONE content helper. A missing or unknown observation changes nothing. */
  private async settleContent(m: MigrationWithBuckets, b: ObjectMigrationBucket, st: ContentStatus | undefined): Promise<void> {
    if (!st || st.state === "unknown") return;
    const key = `${m.id}:${b.idx}:content`;
    const where = { id: b.id, contentStatus: "RUNNING" };
    if (st.state === "absent") {
      // Removed by hand or with the host's containers: a check only reads, so it starts over, a bounded number of times.
      const n = (this.reissues.get(key) ?? 0) + 1;
      this.reissues.set(key, n);
      if (n > MAX_REISSUE) {
        this.reissues.delete(key);
        await this.prisma.objectMigrationBucket.updateMany({ where, data: { contentStatus: "FAILED", contentFinishedAt: new Date() } });
      } else await this.dispatchContent(m, b, "RUNNING").catch(() => undefined);
      return;
    }
    const counts = st.sum ? { contentChecked: big(st.sum.checked), contentMismatched: big(st.sum.mismatched), contentUnread: big(st.sum.unread) } : {};
    if (st.state !== "exited" && st.state !== "dead") {
      await this.prisma.objectMigrationBucket.updateMany({ where, data: counts });
      return;
    }
    const verdict = contentVerdict(st, b.srcObjects === null ? null : Number(b.srcObjects));
    await this.prisma.objectMigrationBucket.updateMany({
      where,
      data: { ...counts, contentStatus: verdict, contentFinishedAt: new Date(), ...(verdict === "FAILED" ? {} : { contentDiffers: verdict === "DIFFERS" }), ...(verdict === "DIFFERS" && contentEligible(b) ? { status: "DIFFERS" } : {}), ...(verdict === "CLEAN" && contentEligible(b) && keepsHistory(m, b) ? { status: "VERIFIED" } : {}) },
    });
    this.reissues.delete(key);
    await this.run(m, buildObjCleanupScript(m.id, b.idx), TIMEOUTS.clean).catch(() => undefined);
  }

  // ───────────────────────────── config carry ─────────────────────────────

  /** Apply the exported anonymous policy / lifecycle / tags to the destination buckets, AFTER the data. A failure only marks
   *  that bucket's configStatus FAILED (loud); it never touches data states. A policy for a renamed bucket has its ARNs
   *  rewritten to the destination name. */
  async carryConfig(id: string): Promise<{ applied: number; failed: number }> {
    const m = await this.load(id);
    if (!m) return { applied: 0, failed: 0 };
    const targets = m.buckets.filter((b) => b.selected && ["SEEDED", "FINAL", "VERIFIED", "DIFFERS"].includes(b.status) && (b.configStatus === "EXPORTED" || b.configStatus === "FAILED") && b.config);
    if (targets.length === 0) return { applied: 0, failed: 0 };
    const items: ObjConfigApply[] = [];
    const expected = new Map<string, Set<string>>();
    for (const b of targets) {
      const cfg = b.config as { policy?: string | null; lifecycle?: string | null; tags?: Array<[string, string]> | null };
      const item: ObjConfigApply = { dst: b.dstBucket };
      const want = new Set<string>();
      if (cfg.policy) {
        item.policy = b.srcBucket === b.dstBucket ? cfg.policy : rewriteArns(cfg.policy, b.srcBucket, b.dstBucket);
        want.add("policy");
      }
      if (cfg.lifecycle) {
        item.ilm = cfg.lifecycle;
        want.add("ilm");
      }
      if (cfg.tags && cfg.tags.length) {
        item.tags = cfg.tags;
        want.add("tag");
      }
      if (want.size) {
        items.push(item);
        expected.set(b.dstBucket, want);
      }
    }
    const r = await this.run(m, buildObjConfigApplyScript(this.sides(m), items), TIMEOUTS.cfg);
    const parsed = parseCfgResults(r.output);
    let applied = 0;
    let failed = 0;
    for (const b of targets) {
      const want = expected.get(b.dstBucket);
      if (!want) continue;
      const got = parsed.results.filter((x) => x.bucket === b.dstBucket);
      const ok = parsed.complete && [...want].every((k) => got.some((x) => x.kind === k && x.ok));
      await this.prisma.objectMigrationBucket.update({ where: { id: b.id }, data: { configStatus: ok ? "APPLIED" : "FAILED" } });
      if (ok) applied++;
      else failed++;
    }
    return { applied, failed };
  }

  // ───────────────────────────── users and policies ─────────────────────────────

  iamBusy(id: string): boolean {
    return this.iamRunning.has(id);
  }

  /** Look at (`plan`) or move (`apply`) users, groups, policies and service accounts, and keep the names-and-counts record. */
  async iam(m: ObjectMigration, mode: "plan" | "apply", overwrite: boolean): Promise<ObjectIamStored> {
    if (this.iamRunning.has(m.id)) throw new ConflictException("users and policies of this migration are already being read or moved");
    this.iamRunning.add(m.id);
    try {
      const prior = (m.iam ?? null) as unknown as ObjectIamStored | null;
      let output: string;
      try {
        output = (await this.run(m, buildObjIamScript(this.sides(m), { id: m.id, mode, overwrite, seen: prior?.seen }), TIMEOUTS.iam)).output;
      } catch (e) {
        // an import may have reached the destination before the answer was lost: the record says so and drops the list, so a new check comes first
        if (mode === "apply") {
          const lost: ObjectIamStored = { checkedAt: new Date().toISOString(), movedAt: prior?.movedAt ?? null, error: "incomplete", overwrote: overwrite, skippedServiceAccounts: 0, kinds: null };
          await this.prisma.objectMigration.update({ where: { id: m.id }, data: { iam: lost as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
        }
        throw e;
      }
      const parsed = parseIam(output);
      const now = new Date().toISOString();
      const moved = mode === "apply" && parsed.applied;
      const record: ObjectIamStored = {
        checkedAt: now,
        movedAt: moved ? now : (prior?.movedAt ?? null),
        error: parsed.error,
        overwrote: mode === "apply" && overwrite,
        skippedServiceAccounts: parsed.skippedServiceAccounts,
        kinds: parsed.kinds,
        ...(parsed.seen ? { seen: parsed.seen } : {}),
      };
      await this.prisma.objectMigration.update({ where: { id: m.id }, data: { iam: record as unknown as Prisma.InputJsonValue } });
      return record;
    } finally {
      this.iamRunning.delete(m.id);
    }
  }

  // ───────────────────────────── cancel / cleanup ─────────────────────────────

  /** Cooperative cancel: stop polling, remove every helper, send running buckets back so a later `start` resumes. */
  async cancel(id: string): Promise<void> {
    const m = await this.load(id);
    if (!m) return;
    await this.prisma.objectMigration.update({ where: { id }, data: { cancelRequested: true } });
    const t = this.timers.get(id);
    if (t) {
      clearTimeout(t);
      this.timers.delete(id);
    }
    // the checks first: one that is starting right now finds its row taken back and removes its own helper (dispatchContent)
    await this.prisma.objectMigrationBucket.updateMany({ where: { migrationId: id, contentStatus: { in: [...ACTIVE_CONTENT] } }, data: CONTENT_CLEAR });
    try {
      await this.run(m, buildObjCleanupScript(id), TIMEOUTS.clean);
    } catch {
      /* agent offline: the rows are reset below; any orphan helper is removed by the label sweep on the next start/cleanup */
    }
    for (const b of m.buckets) {
      if (!ACTIVE_BUCKET.has(b.status)) continue;
      const back: ObjectBucketStatus = b.status === "FINALIZING" || (b.status === "QUEUED" && m.phase === "final") ? "SEEDED" : "PENDING";
      await this.prisma.objectMigrationBucket.update({ where: { id: b.id }, data: { status: back, startedAt: null, finishedAt: null } });
    }
    await this.refreshStatus(id, { cancelRequested: false });
  }

  /** Best-effort removal of any helper of this migration (used on delete). */
  async cleanup(m: { id: string; targetServerId: string }): Promise<void> {
    try {
      await this.run(m, buildObjCleanupScript(m.id), TIMEOUTS.clean);
    } catch {
      /* best effort */
    }
    const t = this.timers.get(m.id);
    if (t) clearTimeout(t);
    this.timers.delete(m.id);
  }
}

/** Rewrite the source bucket's ARNs in an exported policy to the destination bucket's name (exact bucket boundary only). */
export function rewriteArns(policy: string, src: string, dst: string): string {
  const esc = src.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return policy.replace(new RegExp(`arn:aws:s3:::${esc}(?=["/])`, "g"), `arn:aws:s3:::${dst}`);
}
