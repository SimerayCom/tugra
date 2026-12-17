import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import type { Job, Queue, Worker } from "bullmq";
import { QueueHubService } from "../scheduler/queue-hub.service";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { RedisService } from "../redis/redis.service";
import { webBaseUrl } from "../common/web-url";
import { getProvider } from "./providers";
import { renderEvent, type NotificationEvent, type RenderEnv } from "./event";
import { NotifI18nService } from "./notif-i18n.service";
import { eventSeverity, routedConfig } from "./routing";
import { entityKey } from "./entity-key";
import { buildSummaryCtx, inQuietHours, msUntilQuietEnds, parsePolicy, rateLimitFor, type HeldEntry, type HoldReason } from "./policy";

const QUEUE = "notifications";

// Monitor events are NOT deduped at the notification layer: the monitor runner's state machine
// (monitors/transition.ts) is their authoritative throttle — it fires only on down/up EDGES plus the
// configured `resendEvery` re-alerts. A blind time-window dedup would silently drop those configured
// resend re-alerts AND (worse) suppress a genuine re-DOWN that follows a recovery, leaving the operator's
// last alert as "recovered" while the service is down. So we skip anything monitor_*.
const MONITOR_PREFIX = "monitor_";

/** Redis key for the dedupe window. event.type is part of the key so distinct event types on the same
 *  resource never collapse into each other. */
function dedupeKey(channelId: string, eventType: string, entity: string): string {
  return `notifdedup:${channelId}:${eventType}:${entity}`;
}

interface DeliverJob {
  deliveryId: string;
  channelId: string;
  event: NotificationEvent;
  /** A follow-up of a job whose every attempt found the delivery busy (Q11): which one, and how many attempts came before it. */
  round?: number;
  attemptBase?: number;
}

/** How a deliver job retries: 10s → 20s → 40s → 80s, ±jitter so N channels don't retry in lockstep on a provider outage. */
const DELIVER_JOB_OPTS = {
  attempts: 5,
  backoff: { type: "exponential", delay: 10_000, jitter: 0.5 },
  removeOnComplete: 1000,
  // NOT `false` — that keeps every dead job in Redis forever; the DB row is the durable record.
  removeOnFail: { count: 5000 },
} as const;

/** A delayed job that turns what a channel held back (repeats / quiet hours / rate limit) into one summary. */
export interface FlushJob {
  channelId: string;
  reason: HoldReason;
  key: string;
  teamId: string;
  locale?: string;
  windowSec: number;
}

/** What {@link NotificationQueueService.enqueue} may be told up front, to skip a channel lookup. */
export interface EnqueueOpts {
  /** The channel's type + stored policy, when the caller already loaded the row. */
  channel?: { type: string; policy: unknown };
  /** Deliver regardless of quiet hours / repeat window / rate limit (digests, summaries). */
  bypassPolicy?: boolean;
  /** The alert this delivery belongs to (a monitor alert's id), stamped on its row: where that alert went survives a hub restart. */
  alertKey?: string;
}

const LEDGER_CAP = 200;
/** How long one worker's send of a delivery holds it: another worker (a stalled job run again, a duplicate job) waits it out. */
export const SEND_CLAIM_MS = 60_000;
/** While its send is still running a worker renews its claim this often, so a slow provider (an SMTP server) is never sent to twice. */
const SEND_RENEW_MS = SEND_CLAIM_MS / 3;
/** A send still running after this long (a hung provider call, past nodemailer's own 10 min socket limit) stops renewing its claim. */
export const SEND_MAX_MS = 15 * 60_000;
/** Follow-up rounds for a delivery whose every attempt found another worker's claim, before it is closed with an unknown outcome. */
export const MAX_BUSY_ROUNDS = 3;
/** Why such a delivery was closed: another worker held its send the whole time, and whether it was sent is not known here. */
export const BUSY_GAVE_UP = "outcome unknown: another worker held this send through every retry";
/** Thrown when another worker is sending the same delivery right now: the job is retried later and then finds the receipt. */
export class DeliveryBusyError extends Error {
  constructor() {
    super("this alert is being sent by another worker; trying again later");
  }
}
/** Why a queued delivery was closed without sending: its channel was switched off after the alert was queued. */
export const CHANNEL_DISABLED_DROP = "dropped: channel disabled";

/**
 * Durable notification delivery. Firing sites enqueue one job per channel; a BullMQ worker sends it
 * with retry/backoff and records the outcome in a NotificationDelivery row (PENDING → SENT | FAILED →
 * DEAD). The job carries only {deliveryId, channelId, event} — the channel config (secrets) is NEVER
 * put on Redis; the worker re-fetches the channel and decrypts the config at send time. In tests
 * (NODE_ENV==="test") no Queue/Worker/Redis is created and delivery runs inline+synchronously.
 */
@Injectable()
export class NotificationQueueService implements OnApplicationBootstrap {
  private readonly logger = new Logger(NotificationQueueService.name);
  private queue?: Queue;
  private worker?: Worker;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly i18n: NotifI18nService,
    private readonly redis: RedisService,
    private readonly hub: QueueHubService,
  ) {}

  /** Render environment for the templates: deep-link base + a translator bound to the channel's locale. */
  private renderEnv(locale?: string): RenderEnv {
    return { webBaseUrl: webBaseUrl(this.config), t: this.i18n.forLocale(locale) };
  }

  private decodeConfig(configEnc: string): Record<string, unknown> {
    try {
      return JSON.parse(this.crypto.decrypt(configEnc));
    } catch {
      return {};
    }
  }

  onApplicationBootstrap(): void {
    // BullMQ worker/Redis are disabled in tests; delivery runs inline (see enqueue/deliverNow).
    if (process.env.NODE_ENV === "test") return;
    this.queue = this.hub.queue(QUEUE);
    this.worker = this.hub.worker<DeliverJob | FlushJob>(QUEUE, (job) => this.handleJob(job));
    this.worker.on("failed", (job, err) => void this.handleFailed(job, err));
  }

  /**
   * Persist a PENDING snapshot, then queue it (prod) or send it once inline (test). BEST-EFFORT — this
   * NEVER throws: firing sites loop over channels and some callers (the monitor runner) don't guard the
   * await, so one channel's DB/Redis hiccup must not abort the loop or reject to the caller.
   */
  async enqueue(channelId: string, event: NotificationEvent, opts: EnqueueOpts = {}): Promise<void> {
    await this.enqueueAccepted(channelId, event, opts);
  }

  /**
   * {@link enqueue}, saying whether the alert was handed over: `true` once its snapshot is stored and the job is queued (or, with no queue, sent
   * once inline), or when the channel's policy held it for a later summary; `false` when the snapshot or the job could not be stored. Still never throws.
   * A caller that records "warned" (the expiry runner) must record only on `true`.
   */
  async enqueueAccepted(channelId: string, event: NotificationEvent, opts: EnqueueOpts = {}): Promise<boolean> {
    // Policy gate (quiet hours → repeat window → rate limit), BEFORE the snapshot — a held alert creates no
    // delivery row and no job; it is folded into one summary later. Fail-open: a Redis/DB hiccup must never
    // drop an alert (availability > policy), and nothing here may throw (enqueue is best-effort). The test
    // button (deliverNow) and bypassPolicy callers (digests, summaries) skip it entirely.
    if (!opts.bypassPolicy && !(await this.admit(channelId, event, opts))) return true; // held: folded into a summary later
    let delivery: { id: string };
    try {
      delivery = await this.snapshot(channelId, event, opts.alertKey);
    } catch (err) {
      // Couldn't even record it (e.g. the channel was deleted between the fire query and here → FK
      // violation). Log and move on so the remaining channels in the loop still fire.
      this.logger.error(`enqueue snapshot(${channelId}): ${sanitizeError(err)}`);
      return false;
    }
    if (this.queue) {
      try {
        await this.queue.add("deliver", { deliveryId: delivery.id, channelId, event }, { ...DELIVER_JOB_OPTS });
      } catch (err) {
        // Queue unavailable (Redis down) — don't leave the row stuck PENDING and don't reject the fire.
        this.logger.error(`enqueue add(${channelId}): ${sanitizeError(err)}`);
        await this.markFailed(delivery.id, 0, err, false).catch(() => undefined);
        return false;
      }
      return true;
    }
    // test / no-Redis: one synchronous attempt; record the outcome and swallow (fire is best-effort).
    try {
      await this.attempt(delivery.id, channelId, event, 1);
    } catch (err) {
      await this.markFailed(delivery.id, 1, err, false).catch(() => undefined);
      await this.audit.log({ actor: "system", action: "notification.failed", target: channelId }).catch(() => undefined);
    }
    return true;
  }

  /** true = deliver now; false = held (and folded into a later summary). Never throws. */
  private async admit(channelId: string, event: NotificationEvent, opts: EnqueueOpts): Promise<boolean> {
    try {
      const channel =
        opts.channel ?? (await this.prisma.notificationChannel.findUnique({ where: { id: channelId }, select: { type: true, policy: true } }));
      if (!channel) return true; // gone — the snapshot step logs and skips it
      const policy = parsePolicy(channel.policy);
      const now = new Date();

      const quiet = policy.quietHours;
      if (quiet && inQuietHours(quiet, now) && !(quiet.allowCritical && eventSeverity(event) === "critical")) {
        // held only when the hold itself was stored; otherwise the alert is sent now (a lost alert is worse than one outside quiet hours)
        return !(await this.hold(channelId, "quiet", "all", event, msUntilQuietEnds(quiet, now), 0));
      }

      // Repeat window. Skipped for monitors (the runner's state machine is their authoritative throttle — a
      // blind window would swallow configured resend re-alerts and a genuine re-DOWN after recovery) and for
      // events with no unique entity id (never risk collapsing two distinct resources).
      const windowSec = policy.dedupeWindowSec ?? Number(this.config.get<number>("NOTIFY_DEDUPE_WINDOW_SEC") ?? 0);
      if (windowSec > 0 && !event.type.startsWith(MONITOR_PREFIX)) {
        const entity = entityKey(event.ctx);
        if (entity) {
          const fresh = await this.redis.firstInWindow(dedupeKey(channelId, event.type, entity), windowSec).catch(() => true);
          if (!fresh) {
            return !(await this.hold(channelId, "repeat", `${event.type}:${entity}`, event, windowSec * 1000, windowSec));
          }
        }
      }

      const limit = rateLimitFor(channel.type, policy);
      const minute = Math.floor(now.getTime() / 60_000);
      const used = await this.redis.incr(`notifrate:${channelId}:${minute}`, 120);
      if (used > limit) {
        return !(await this.hold(channelId, "rate", String(minute), event, 60_000 - (now.getTime() % 60_000) + 1000, 60));
      }
      return true;
    } catch {
      return true;
    }
  }

  /** Record a held alert and make sure one flush job is waiting to summarise the group. Never throws. True only when the alert is
   *  really held: its ledger entry is stored and (with a queue) a summary job is waiting for it. False = it could not be held, and the
   *  caller sends it now instead of dropping it (Q08: a failed ledger write; Q09: a summary job that could not be scheduled). */
  private async hold(channelId: string, reason: HoldReason, group: string, event: NotificationEvent, delayMs: number, windowSec: number): Promise<boolean> {
    try {
      const msg = renderEvent(event, this.renderEnv(event.locale));
      const key = `notifsup:${channelId}:${reason}:${group}`;
      const entry: HeldEntry = { type: event.type, title: msg.title.slice(0, 200), level: msg.level, at: new Date().toISOString() };
      await this.redis.ledgerAdd(key, JSON.stringify(entry), LEDGER_CAP, Math.ceil(delayMs / 1000) + 3600);
      if (!this.queue) return true; // tests / no-Redis: the ledger is kept, flush() is driven directly
      const job: FlushJob = { channelId, reason, key, teamId: event.teamId, locale: event.locale, windowSec };
      await this.queue.add("flush", job, {
        delay: Math.max(1000, delayMs),
        // Same group → same id → BullMQ ignores the duplicate, so a burst schedules exactly one summary.
        jobId: `flush-${createHash("sha1").update(key).digest("hex")}`,
        removeOnComplete: true,
        removeOnFail: true,
        attempts: 3,
        backoff: { type: "fixed", delay: 30_000 },
      });
      return true;
    } catch (err) {
      this.logger.warn(`hold(${channelId}): ${sanitizeError(err)}`);
      return false;
    }
  }

  /** Turn a held group into one summary message and deliver it (durably, bypassing the policy gate). */
  async flush(job: FlushJob): Promise<void> {
    const { total, entries } = await this.redis.ledgerDrain(job.key);
    const held: HeldEntry[] = [];
    for (const raw of entries) {
      try {
        const e = JSON.parse(raw) as HeldEntry;
        if (typeof e.title === "string" && typeof e.level === "string") held.push(e);
      } catch {
        /* skip a corrupt entry */
      }
    }
    if (!total && held.length === 0) return;
    const ctx = buildSummaryCtx(job.reason, held, total || held.length, job.windowSec);
    const accepted = await this.enqueueAccepted(job.channelId, { type: "alert_summary", teamId: job.teamId, locale: job.locale, ctx }, { bypassPolicy: true });
    if (!accepted) {
      // The summary could not be stored (Q5/Q10): the drained entries go back into the ledger and the flush job fails, so its own retry
      // (or the next hold of the group) summarises them again. Never acknowledged as done while nothing was handed over.
      await this.redis.ledgerRestore(job.key, total, entries, LEDGER_CAP, 3600).catch((e) => this.logger.warn(`flush restore(${job.channelId}): ${sanitizeError(e)}`));
      throw new Error("the alert summary could not be stored; its held alerts were put back for the next attempt");
    }
  }

  /** Test button: one synchronous send that records a delivery and RETHROWS so the caller sees pass/fail. */
  async deliverNow(channelId: string, event: NotificationEvent): Promise<void> {
    const delivery = await this.snapshot(channelId, event);
    try {
      await this.attempt(delivery.id, channelId, event, 1, { allowDisabled: true });
    } catch (err) {
      await this.markFailed(delivery.id, 1, err, false).catch(() => undefined);
      throw err;
    }
  }

  /** Create the PENDING delivery row with a rendered snapshot (title/summary/level) for the history. */
  private async snapshot(channelId: string, event: NotificationEvent, alertKey?: string) {
    const msg = renderEvent(event, this.renderEnv(event.locale));
    return this.prisma.notificationDelivery.create({
      data: { channelId, event: event.type, level: msg.level, title: msg.title, summary: msg.summary, ...(alertKey ? { alertKey } : {}) },
    });
  }

  /** One send attempt: re-fetch the channel (fresh config), render, send. Throws on provider failure. */
  private async attempt(deliveryId: string, channelId: string, event: NotificationEvent, attempts: number, opts: { allowDisabled?: boolean } = {}): Promise<void> {
    // A job that runs again (a stalled worker's job re-run, a duplicate job for one row) must not reach the provider a second time:
    // the send is claimed on the row first (one worker at a time, Q11), and the SENT row is the receipt.
    const claim = await this.claimSend(deliveryId);
    if (claim === "done") return;
    if (claim === "busy") throw new DeliveryBusyError();
    // Q11: the claim is renewed for as long as the send runs (a slow SMTP server can take minutes), so a second worker never takes it over.
    const held = claim instanceof Date ? this.keepClaim(deliveryId, claim) : null;
    try {
      await this.sendClaimed(deliveryId, channelId, event, attempts, opts);
    } catch (err) {
      // Not sent: give the claim back so the retry does not wait for it to run out.
      if (held) await this.releaseSend(deliveryId, await held.stop());
      throw err;
    } finally {
      await held?.stop();
    }
  }

  /**
   * Renews this worker's claim on a delivery every SEND_RENEW_MS while its send runs (a compare-and-set on the stamp it wrote last), for
   * at most SEND_MAX_MS. It stops at once when the claim is no longer this worker's (recorded, given back, or taken over). `stop()`
   * waits for a renewal in flight and returns the stamp the row holds for this worker.
   */
  private keepClaim(deliveryId: string, first: Date): { stop: () => Promise<Date> } {
    let stamp = first;
    let pending: Promise<void> = Promise.resolve();
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started >= SEND_MAX_MS) return clearInterval(timer);
      const next = new Date();
      pending = this.prisma.notificationDelivery
        .updateMany({ where: { id: deliveryId, sendingAt: stamp }, data: { sendingAt: next } })
        .then(
          ({ count }) => {
            if (count === 1) stamp = next;
            else clearInterval(timer);
          },
          () => undefined, // one failed renewal is retried at the next beat
        );
    }, SEND_RENEW_MS);
    timer.unref?.();
    return {
      stop: async () => {
        clearInterval(timer);
        await pending;
        return stamp;
      },
    };
  }

  /** The send itself, once this worker holds the delivery's claim. */
  private async sendClaimed(deliveryId: string, channelId: string, event: NotificationEvent, attempts: number, opts: { allowDisabled?: boolean }): Promise<void> {
    const ch = await this.prisma.notificationChannel.findUnique({ where: { id: channelId } });
    if (!ch) return; // channel was deleted (its deliveries cascade away) — nothing to send, no retry
    // Q15: a channel switched off after the alert was queued gets nothing more. Its queued deliveries
    // are closed as dropped (never retried), so switching it back on later does not send a backlog of old alerts. The test button
    // (deliverNow) still reaches a switched-off channel on purpose.
    if (ch.enabled === false && !opts.allowDisabled) {
      await this.prisma.notificationDelivery
        .updateMany({ where: { id: deliveryId, status: { notIn: ["SENT", "DEAD"] } }, data: { status: "DEAD", attempts, lastError: CHANNEL_DISABLED_DROP } })
        .catch((e) => this.logger.error(`drop(${deliveryId}): ${sanitizeError(e)}`));
      return;
    }
    const msg = renderEvent(event, this.renderEnv(event.locale));
    // Telegram: the event's category may select a forum topic (resolved here, from the fresh channel row,
    // so a topic edited between enqueue and a retry applies). Other types are untouched.
    const cfg = routedConfig(ch.type, this.decodeConfig(ch.configEnc), ch.topics, event);
    await getProvider(ch.type).send(cfg, msg); // throws → inline caller / BullMQ retry
    // The send already happened — a DB hiccup here must NOT reject the job (that would re-send). Swallow.
    await this.markSent(deliveryId, attempts).catch((e) => this.logger.error(`markSent: ${e.message}`));
  }

  /** BullMQ processor. Throwing schedules a backoff retry; success is recorded inside attempt(). */
  private async handleJob(job: Job<DeliverJob | FlushJob>): Promise<void> {
    if (job.name === "flush") return this.flush(job.data as FlushJob);
    const data = job.data as DeliverJob;
    const attemptNo = (data.attemptBase ?? 0) + job.attemptsMade + 1;
    try {
      await this.attempt(data.deliveryId, data.channelId, data.event, attemptNo);
    } catch (err) {
      // Q11: the last attempt finding another worker's claim must not leave the row open for good (that worker may have stopped
      // without recording anything): a follow-up job looks again once a claim could have run out.
      if (err instanceof DeliveryBusyError && job.attemptsMade + 1 >= (job.opts?.attempts ?? DELIVER_JOB_OPTS.attempts)) return this.followUp(data, attemptNo);
      throw err;
    }
  }

  /**
   * Q11: schedules the next look at a delivery whose every attempt found it busy, after SEND_CLAIM_MS (a stopped holder's claim has
   * run out by then, a live holder has renewed it). After MAX_BUSY_ROUNDS such rounds the row is closed DEAD with an unknown outcome and
   * audited, so it is never left PENDING; a holder that does finish later still records SENT over it.
   */
  private async followUp(data: DeliverJob, attemptNo: number): Promise<void> {
    const round = (data.round ?? 0) + 1;
    if (round > MAX_BUSY_ROUNDS || !this.queue) {
      const recorded = await this.markFailed(data.deliveryId, attemptNo, new Error(BUSY_GAVE_UP), true).catch(() => false);
      if (recorded) await this.audit.log({ actor: "system", action: "notification.dead", target: data.channelId }).catch(() => undefined);
      return;
    }
    await this.queue.add(
      "deliver",
      { deliveryId: data.deliveryId, channelId: data.channelId, event: data.event, round, attemptBase: attemptNo },
      { ...DELIVER_JOB_OPTS, delay: SEND_CLAIM_MS + 5_000, jobId: `deliver-${data.deliveryId}-busy-${round}` },
    );
  }

  /** 'failed' handler — fire-and-forget; must never throw. Marks FAILED (interim) or DEAD (final). */
  private async handleFailed(job: Job<DeliverJob | FlushJob> | undefined, err: Error): Promise<void> {
    if (!job || job.name === "flush") return; // a flush has no delivery row; its own retries cover a hiccup
    // Another worker is sending this delivery right now: not a failure of it. That worker records the outcome (a worker that stopped
    // holding the claim is taken over by a later retry, after SEND_CLAIM_MS).
    if (err instanceof DeliveryBusyError) return;
    const { deliveryId, channelId, attemptBase } = job.data as DeliverJob;
    // In BullMQ v5, attemptsMade is already incremented (includes the attempt that just failed). A follow-up job (Q11) counts on
    // from the attempts before it, so its failures are recorded over the earlier ones (markFailed never goes back).
    const attempts = (attemptBase ?? 0) + job.attemptsMade;
    const dead = job.attemptsMade >= (job.opts.attempts ?? 1);
    const recorded = await this.markFailed(deliveryId, attempts, err, dead).catch(() => false);
    // Only a failure that actually became the row's final state is a dead notification: a late failure of an attempt whose
    // row was SENT (or already DEAD) in the meantime changes nothing and audits nothing.
    if (dead && recorded) {
      await this.audit.log({ actor: "system", action: "notification.dead", target: channelId }).catch(() => undefined);
    }
  }

  private async markSent(deliveryId: string, attempts: number): Promise<void> {
    // updateMany + status guard: a stale interim-FAILED can never clobber SENT, and a cascade-deleted
    // row is a 0-row no-op instead of a P2025 throw.
    await this.prisma.notificationDelivery.updateMany({
      where: { id: deliveryId, status: { not: "SENT" } },
      data: { status: "SENT", attempts, sentAt: new Date(), lastError: null, sendingAt: null },
    });
  }

  /** Record a failed attempt. Never over a SENT or DEAD row, and never from an attempt older than the one already recorded (a late
   *  first-attempt failure must not turn the final DEAD, or a newer FAILED, back into an earlier state). True when the row changed. */
  private async markFailed(deliveryId: string, attempts: number, err: unknown, dead: boolean): Promise<boolean> {
    const { count } = await this.prisma.notificationDelivery.updateMany({
      where: { id: deliveryId, status: { notIn: ["SENT", "DEAD"] }, attempts: { lte: attempts } },
      data: { status: dead ? "DEAD" : "FAILED", attempts, lastError: sanitizeError(err) },
    });
    return count === 1;
  }

  /**
   * Q11: claim the delivery for one send (compare-and-set on the row): the claim stamp when this worker may send, "done" when the row
   * is already SENT or DEAD (or gone), "busy" while another worker's claim holds. A claim older than SEND_CLAIM_MS is from a worker
   * that stopped and is taken over. Fail-open: when the row cannot be written or read, the send goes ahead ("open"), as a lost alert
   * is worse than a rare duplicate.
   */
  private async claimSend(deliveryId: string): Promise<Date | "done" | "busy" | "open"> {
    const now = new Date();
    try {
      const { count } = await this.prisma.notificationDelivery.updateMany({
        where: { id: deliveryId, status: { notIn: ["SENT", "DEAD"] }, OR: [{ sendingAt: null }, { sendingAt: { lt: new Date(now.getTime() - SEND_CLAIM_MS) } }] },
        data: { sendingAt: now },
      });
      if (count === 1) return now;
    } catch {
      return "open";
    }
    const status = await this.deliveryStatus(deliveryId);
    if (status === "SENT" || status === "DEAD" || status === "gone") return "done";
    return status === null ? "open" : "busy";
  }

  /** Gives a claim back after a failed send (only our own: the stamp must still be the one we wrote). Never throws. */
  private async releaseSend(deliveryId: string, claim: Date): Promise<void> {
    await this.prisma.notificationDelivery.updateMany({ where: { id: deliveryId, sendingAt: claim }, data: { sendingAt: null } }).catch(() => undefined);
  }

  /** The delivery row's status, "gone" when it no longer exists, or null when it cannot be read. */
  private async deliveryStatus(deliveryId: string): Promise<string | null> {
    try {
      const row = await this.prisma.notificationDelivery.findUnique({ where: { id: deliveryId }, select: { status: true } });
      return row ? row.status : "gone";
    } catch {
      return null;
    }
  }
}

/** Keep a delivery error useful in the history UI but redact anything that looks like a credential. */
export function sanitizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/\b(token|api[_-]?key|password|passwd|pass|secret|authorization|bearer)\b\s*[:=]?\s*\S+/gi, "$1=***")
    .replace(/([?&](?:token|api[_-]?key|key|secret|access_token)=)[^&\s]+/gi, "$1***")
    .slice(0, 200);
}
