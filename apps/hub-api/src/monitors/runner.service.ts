import { randomUUID } from "node:crypto";
import { Injectable, Optional } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { NotificationsService } from "../notifications/notifications.service";
import { CryptoService } from "../crypto/crypto.service";
import { applyUpsideDown, checkers, isPctMetric, lastValidReadingWhere, metricCheckResult, readingMissing, readingOf, type HttpOptions, type MetricKind } from "./checkers";
import { Prisma, type Monitor, type MonitorStatus } from "@prisma/client";
import { isJobPing } from "./job-ping";
import { DEFAULT_RECOVERY_CHECKS, nextState, type Transition } from "./transition";

const MAX_COMMIT_ATTEMPTS = 5;
/** Usage has to fall this many points under warnPct before the warning is over: a disk at the line must not warn again and again. */
const WARN_CLEAR_PCT = 2;

/**
 * The columns a probe's verdict depends on (what is checked, against which limit, how). A result is recorded only while the
 * monitor still has exactly these values: one measured against a limit, target or option that was edited while the probe
 * was in flight is not a verdict on the monitor as it is now. Its own state columns, its name, channels and cadence of
 * notifications (retries / resendEvery / recoveryChecks are read fresh at commit) are not part of it.
 */
function probeBasis(m: Monitor): Prisma.MonitorWhereInput {
  return {
    type: m.type,
    target: m.target,
    serverId: m.serverId,
    metric: m.metric,
    thresholdPct: m.thresholdPct,
    thresholdValue: m.thresholdValue,
    intervalSec: m.intervalSec,
    timeoutMs: m.timeoutMs,
    method: m.method,
    keyword: m.keyword,
    keywordInvert: m.keywordInvert,
    acceptedStatus: { equals: m.acceptedStatus ?? [] },
    httpOptionsEnc: m.httpOptionsEnc,
    ignoreTls: m.ignoreTls,
    maxRedirects: m.maxRedirects,
    upsideDown: m.upsideDown,
    dnsRecordType: m.dnsRecordType,
    dnsServer: m.dnsServer,
    dnsExpect: m.dnsExpect,
  };
}

/**
 * An alert of the current state not yet handed to every channel (Monitor.alertPending).
 * `channels`: the channels still to be handed it; null = every linked channel that does not have it yet.
 * `id`: the alert's own id, stamped on each of its delivery rows (NotificationDelivery.alertKey): the durable record of which channel
 * it really reached, which survives a hub that stops mid-fire.
 * `handed`: the channels the firing check handed it to so far (row and job stored, or held for a later summary).
 * `owner` + `until`: the check that is handing it over right now, and until when that claim holds. While it holds no other check
 * touches the marker (an overlapping check must not send the same alert again); a claim left by a hub that stopped mid-fire
 * runs out and the next check takes the alert over.
 */
interface AlertPending {
  status: string;
  channels: string[] | null;
  at: string;
  id?: string;
  handed?: string[];
  /** A recovery: the outage alert it follows (its id, the claim it had and the channels it had been handed to). */
  after?: OutageRef;
  /** A recovery: channels whose outage alert has an unknown outcome (still queued, or still being handed over); they wait for it. */
  waiting?: string[];
  /** A marker written before alerts had an id: channels its outage alert never reached (no recovery for them). */
  except?: string[];
  /** Planned maintenance is on: the alert waits for its end, and is then sent only if it is still true. */
  held?: boolean;
  /** An outage that followed a recovery nobody was told of: as far as the channels know, the outage before it never ended. */
  prior?: OutageRef;
  /** A recovery: channels the outage was escalated to, which are not linked to the monitor. */
  further?: string[];
  owner?: string;
  until?: string;
}

interface OutageRef {
  id: string;
  until?: string;
  handed?: string[];
}

/** How long a check may take to hand one alert to its channels before another check may take it over. */
export const ALERT_CLAIM_MS = 5 * 60_000;
/**
 * How long a recovery waits for an outage alert whose outcome is unknown (its delivery still queued or retried). A delivery the queue
 * has not settled by then is orphaned (its job is gone): it is counted as not reached and the recovery for that channel is dropped,
 * never sent to a channel that most likely never had the outage.
 */
export const RECOVERY_WAIT_MS = 30 * 60_000;

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((c) => typeof c === "string");

function parseRef(v: unknown): OutageRef | undefined {
  const a = v as Record<string, unknown> | undefined;
  if (!a || typeof a !== "object" || typeof a.id !== "string") return undefined;
  return { id: a.id, ...(typeof a.until === "string" ? { until: a.until } : {}), ...(strings(a.handed) && a.handed.length ? { handed: a.handed } : {}) };
}

function parsePending(v: unknown): AlertPending | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const p = v as Record<string, unknown>;
  if (typeof p.status !== "string" || typeof p.at !== "string") return null;
  if (p.channels !== null && !strings(p.channels)) return null;
  const out: AlertPending = { status: p.status, channels: p.channels as string[] | null, at: p.at };
  if (typeof p.id === "string") out.id = p.id;
  if (strings(p.handed) && p.handed.length) out.handed = p.handed;
  const after = parseRef(p.after);
  if (after) out.after = after;
  const prior = parseRef(p.prior);
  if (prior) out.prior = prior;
  if (p.held === true) out.held = true;
  if (strings(p.further) && p.further.length) out.further = p.further;
  if (strings(p.waiting) && p.waiting.length) out.waiting = p.waiting;
  if (strings(p.except) && p.except.length) out.except = p.except;
  if (typeof p.owner === "string" && typeof p.until === "string") {
    out.owner = p.owner;
    out.until = p.until;
  }
  return out;
}

/** The marker as nobody's (what a finished or failed hand-over leaves for the next check), optionally with new channels / waiting. */
function released(p: AlertPending, channels: string[] | null = p.channels, waiting: string[] | undefined = p.waiting): AlertPending {
  const { owner: _owner, until: _until, waiting: _waiting, ...rest } = p;
  return { ...rest, channels, ...(waiting?.length ? { waiting } : {}) };
}

/** Which channels a (re)send of `p` goes to: an explicit list, every channel but those a legacy outage never reached, or every channel. */
function audience(p: AlertPending): { only: string[]; further?: string[] } | { except: string[] } | undefined {
  if (p.channels) return { only: p.channels, ...(p.further ? { further: p.further } : {}) };
  return p.except ? { except: p.except } : undefined;
}

/** The marker claimed by `owner` until `now + ALERT_CLAIM_MS`. */
function claimedBy(p: AlertPending, owner: string, now: number): AlertPending {
  const { held: _held, ...rest } = released(p);
  return { ...rest, owner, until: new Date(now + ALERT_CLAIM_MS).toISOString() };
}

/** Another check is handing this alert over right now (its claim has not run out). */
function inFlight(p: AlertPending, now: number): boolean {
  return !!p.owner && !!p.until && Date.parse(p.until) > now;
}

/** The outage a recovery follows, as the recovery remembers it. */
function outageRef(p: AlertPending & { id: string }): OutageRef {
  return { id: p.id, ...(p.until ? { until: p.until } : {}), ...(p.handed?.length ? { handed: p.handed } : {}) };
}

/** Monitor.lastOutage: the outage alert that was handed to every channel it could (its marker cleared). */
function parseLastOutage(v: unknown): { id: string; handed?: string[] } | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.id !== "string" || !o.id) return null;
  return { id: o.id, ...(strings(o.handed) && o.handed.length ? { handed: o.handed } : {}) };
}

/** What a cleared marker leaves behind: an outage alert's id (and who it was handed to without a row), for its recovery to follow. */
function lastOutageOf(p: AlertPending): Prisma.InputJsonValue | undefined {
  return p.status === "DOWN" && p.id ? ({ id: p.id, ...(p.handed?.length ? { handed: p.handed } : {}) } as Prisma.InputJsonValue) : undefined;
}

type Reach = "reached" | "failed" | "unknown" | "none";
interface DeliveryFact {
  channelId: string;
  status: string;
  attempts: number;
}

/**
 * T7: where an alert went, per channel, from its durable delivery rows (alertKey = the alert's id):
 * - reached: a row was SENT, or the alert was handed over without a row (held for the channel's later summary);
 * - unknown: a row the queue is still working on (PENDING, or FAILED after a real attempt), or no row yet while the check handing it
 *   over still holds its claim (it may still reach this channel);
 * - failed: only rows the queue gave up on (DEAD), or that never got a job (FAILED with no attempt: the queue refused it);
 * - none: no row, never handed over, and nobody is handing it over any more (the hub stopped before this channel).
 */
function reachOf(channelId: string, rows: DeliveryFact[], ref: OutageRef, now: number): Reach {
  const mine = rows.filter((r) => r.channelId === channelId);
  if (mine.some((r) => r.status === "SENT")) return "reached";
  if (mine.some((r) => r.status === "PENDING" || (r.status === "FAILED" && r.attempts > 0))) return "unknown";
  if (mine.length) return "failed";
  if (ref.handed?.includes(channelId)) return "reached";
  if (ref.until && Date.parse(ref.until) > now) return "unknown";
  return "none";
}

const asJson = (p: AlertPending): Prisma.InputJsonValue => p as unknown as Prisma.InputJsonValue;

/** probeBasis as a plain comparison, for the row read inside the commit transaction. */
function sameBasis(a: Monitor, b: Monitor): boolean {
  const x = probeBasis(a) as Record<string, unknown>;
  const y = probeBasis(b) as Record<string, unknown>;
  return Object.keys(x).every((k) => JSON.stringify(x[k] ?? null) === JSON.stringify(y[k] ?? null));
}
import { StatusSubscribersService } from "../status-page/status-subscribers.service";
import { AlertingService } from "./alerting/alerting.service";
import { toldChannels } from "./alerting/steps";
import { MonitorPointsService } from "./points/points.service";
import { upsideDown, verdict } from "./points/vote";
import type { Silence } from "../maintenance/maintenance.service";

/** What one committed result changed, and the alert that follows from it. */
interface Committed {
  t: Transition;
  prevStatus: MonitorStatus;
  pendingBefore: AlertPending | null;
  marker: AlertPending | null;
  silent: boolean;
  /** The outage that ends here was held back during maintenance from its beginning: nobody outside heard of it. */
  unheard: boolean;
}

/** The job's own row was written by somebody else meanwhile: this result is out of date. */
class SupersededError extends Error {}

export interface CheckOutcome {
  status: string;
  ms: number;
  msg: string;
  important: boolean;
  cause?: string | null;
}

/** Decrypt a monitor's request options; a value that cannot be opened degrades to "no options" (the check then
 *  fails visibly on auth) rather than breaking the whole scheduler. */
function readOptions(crypto: CryptoService, enc: string | null | undefined): HttpOptions | undefined {
  if (!enc) return undefined;
  try {
    return JSON.parse(crypto.decrypt(enc)) as HttpOptions;
  } catch {
    return undefined;
  }
}

@Injectable()
export class MonitorRunnerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly crypto: CryptoService,
    // Email updates for a public status page that lists this monitor (only does anything while mail is configured).
    @Optional() private readonly statusSubscribers?: StatusSubscribersService,
    // Planned maintenance, acknowledged outages and escalation. Without it every alert goes out at once, as it always did.
    @Optional() private readonly alerting?: AlertingService,
    // Servers a monitor is also checked from. Without it the hub's own check decides alone.
    @Optional() private readonly points?: MonitorPointsService,
  ) {}

  /** Whether planned maintenance holds this monitor's alerts back. Asked only when the result can lead to one: most checks find what was before. */
  private async quiet(m: Monitor, up: boolean): Promise<Silence | null> {
    if (!this.alerting || (up && m.status === "UP" && !m.alertPending)) return null;
    return this.alerting.silence(m).catch(() => null); // not known: the alert goes out
  }

  /** `manual` = an explicit "check now" from a user, which is allowed on a paused monitor; the scheduler is not. */
  async runCheck(monitorId: string, opts: { manual?: boolean; rerun?: boolean } = {}): Promise<CheckOutcome | null> {
    const m = await this.prisma.monitor.findUnique({ where: { id: monitorId } });
    if (!m) return null;
    if (m.enabled === false && !opts.manual) return null; // paused: never check or alert
    // Waits for pings: there is nothing to go and look at (job-ping.service.ts judges it by the clock).
    if (isJobPing(m)) return { status: m.status, ms: 0, msg: "", important: false };

    let r;
    let usedPct: number | null = null; // METRIC (percent kinds): what a fresh sample says, rounded as the check compares it
    let sampleTs: Date | null = null; // METRIC: the agent's time of the sample judged (one sample is one piece of evidence)
    if (m.type === "METRIC") {
      const now = Date.now();
      // A sample older than ~3 check intervals (min 90s for scheduler jitter + agent report cadence) can't
      // confirm current health → treated as a failure, never a recovery.
      const maxAgeMs = Math.max(3 * (m.intervalSec ?? 30) * 1000, 90_000);
      const row = m.serverId
        ? await this.prisma.metric.findFirst({
            // `ts` is the agent's clock: exclude a future-dated row so a single clock-skewed sample can't sort
            // first and shadow the real, fresh rows (which would wedge the monitor DOWN until real time passes).
            where: { serverId: m.serverId, ts: { lte: new Date(now + 60_000) } },
            orderBy: { ts: "desc" },
          })
        : null;
      const sample = row
        ? {
            cpu: row.cpu,
            memUsed: Number(row.memUsed),
            memTotal: Number(row.memTotal),
            diskUsed: Number(row.diskUsed),
            diskTotal: Number(row.diskTotal),
            load1: row.load1,
            load5: row.load5,
            load15: row.load15,
            temp: row.temp,
            netBps: Number(row.netRx) + Number(row.netTx),
          }
        : null;
      // "no metrics yet" (UP) is a grace ONLY for a genuinely NEW monitor (a fresh monitor defaults to PENDING
      // and may not have a sample yet — don't false-alarm it). An absent row fails the check when the monitor
      // is already DOWN (don't recover from no data) OR is ESTABLISHED (older than maxAge): that covers the
      // windows a DOWN-only check missed — disabled→re-enabled, a deleted server, the retention purge, and a
      // long PENDING ladder — without breaking a just-created monitor's grace.
      const established = m.createdAt ? now - new Date(m.createdAt).getTime() > maxAgeMs : false;
      const kind = (m.metric as MetricKind) ?? "DISK";
      // Percent kinds read thresholdPct; load / temperature / bandwidth read thresholdValue.
      const limit = isPctMetric(kind) ? (m.thresholdPct ?? 90) : (m.thresholdValue ?? m.thresholdPct ?? 90);
      // when the newest sample lacks this metric, find out whether the server ever reported it (the newest earlier valid
      // reading within retention): measured before = lost data (a failed check), never measured = not reported.
      let lastValid: { value: number; ts: Date } | null = null;
      const lostWhere = sample && m.serverId && readingMissing(kind, sample) ? lastValidReadingWhere(kind) : null;
      if (lostWhere && m.serverId) {
        const prev = await this.prisma.metric
          .findFirst({ where: { serverId: m.serverId, ts: { lte: new Date(now + 60_000) }, ...lostWhere }, orderBy: { ts: "desc" } })
          .catch(() => null);
        if (prev) {
          const v = readingOf(kind, {
            cpu: prev.cpu,
            memUsed: Number(prev.memUsed),
            memTotal: Number(prev.memTotal),
            diskUsed: Number(prev.diskUsed),
            diskTotal: Number(prev.diskTotal),
            load1: prev.load1,
            load5: prev.load5,
            load15: prev.load15,
            temp: prev.temp,
            netBps: Number(prev.netRx) + Number(prev.netTx),
          });
          if (v != null && Number.isFinite(v)) lastValid = { value: v, ts: prev.ts };
        }
      }
      sampleTs = row?.ts ?? null;
      if (row && sample && isPctMetric(kind) && now - row.ts.getTime() <= maxAgeMs) {
        const v = readingOf(kind, sample);
        if (v != null && Number.isFinite(v)) usedPct = Math.round(v);
      }
      r = metricCheckResult(kind, sample, limit, {
        ts: row?.ts,
        now,
        maxAgeMs,
        noDataIsDown: m.status === "DOWN" || established,
        lastValid,
        wasDown: m.status === "DOWN",
      });
    } else {
      const checker = checkers[m.type];
      const own = checker
        ? checker(m, readOptions(this.crypto, m.httpOptionsEnc))
        : Promise.resolve({ up: false, ms: 0, msg: `unsupported monitor type ${m.type}` });
      const seen = this.points && (m.type === "HTTP" || m.type === "TCP") ? await this.points.look(m, own) : { own: await own, points: [] };
      r = m.upsideDown ? verdict(applyUpsideDown(seen.own), seen.points.map(upsideDown)) : verdict(seen.own, seen.points);
    }
    const silence = await this.quiet(m, r.up);
    const committed = await this.commit(m, r, { manual: opts.manual === true, sampleTs, silence });
    if (committed === "stale") {
      // Paused, or its limit / target / options edited while the probe ran: nothing recorded, nothing sent. Probe once more
      // against the monitor as it is now (a paused one stops there unless the check was asked for by hand).
      return opts.rerun ? null : this.runCheck(monitorId, { ...opts, rerun: true });
    }
    if (!committed) return null; // the monitor was deleted while the probe was in flight
    // The service derives monitor_up/monitor_down from ctx.status to select the template.
    const ctx = {
      status: committed.t.status,
      monitorId: m.id,
      monitorName: m.name,
      target: m.target,
      monitorType: m.type,
      resultMsg: r.msg,
      cause: r.cause ?? undefined,
      responseMs: r.ms,
      teamId: m.teamId,
    };
    await this.announce(m.id, committed, ctx, silence);
    if (usedPct !== null) await this.warn(m.id, usedPct, committed.t.status, ctx).catch(() => undefined); // tried again at the next check
    return { status: committed.t.status, ms: r.ms, msg: r.msg, important: committed.t.important, cause: r.cause ?? null };
  }

  /**
   * Records what a scheduled job said, or that it said nothing in time, through the same state change, history row and alert as a check.
   * One word from the job is enough either way: no retries before DOWN and no waiting for a second good ping. `also` writes the job's own
   * row in the same transaction; when it returns false (another ping or tick was first) nothing at all is recorded and the answer is null.
   */
  async recordJob(
    m: Monitor,
    r: { up: boolean; ms: number; msg: string | null; cause?: string | null },
    also: (tx: Prisma.TransactionClient) => Promise<boolean>,
    ctx: Record<string, unknown>,
  ): Promise<CheckOutcome | null> {
    const silence = await this.quiet(m, r.up);
    const committed = await this.commit(m, r, { manual: false, silence, job: { also } });
    if (!committed || committed === "stale") return null;
    await this.announce(m.id, committed, { ...ctx, status: committed.t.status }, silence);
    return { status: committed.t.status, ms: r.ms, msg: r.msg ?? "", important: committed.t.important, cause: r.cause ?? null };
  }

  /** Sends what an earlier alert of this monitor still owes a channel (a check does this by itself; a job monitor has no checks). */
  async retryAlerts(m: Monitor, ctx: Record<string, unknown>): Promise<void> {
    const pending = parsePending(m.alertPending);
    if (pending) await this.retryPending(m.id, pending, m.status, { ...ctx, status: m.status }, pending.held ? await this.quiet(m, false) : null);
  }

  /** After a state change was committed: hand its alert to the channels, or send again what an earlier one still owes. */
  private async announce(monitorId: string, committed: Committed, ctx: Record<string, unknown>, silence: Silence | null): Promise<void> {
    const { t, prevStatus, pendingBefore, marker, silent, unheard } = committed;
    if (t.important && marker?.held) return; // told when maintenance is over, see retryPending
    if (t.important && (marker || silent)) {
      // a recovery goes only where its outage alert really went (see commit); `silent` = the outage alert reached no
      // channel at all, so the outage is closed without a recovery.
      if (marker) {
        const track = this.tracker(monitorId, marker);
        // null = the fire itself failed: the marker is released (nobody's) so the next check sends it again where it is still missing
        const failed = await this.fire(monitorId, ctx, marker, track);
        await this.settlePending(monitorId, track.current(), failed); // the marker as the hand-over left it (its `handed` list grew)
      }
      // Only the real edges (first DOWN, recovery) — a long DOWN's resend beats must not re-email subscribers.
      // Compared with the status this commit actually replaced, not the one read before the probe.
      if ((t.status === "UP" || t.status === "DOWN") && t.status !== prevStatus && !unheard) {
        void this.statusSubscribers?.notifyMonitor(monitorId, t.status).catch(() => undefined);
      }
    } else if (pendingBefore) {
      // the first good answer of a target that is still counted as down: what was held back waits for the second look
      if (pendingBefore.held && t.status === "DOWN" && t.recoverCount > 0) return;
      await this.retryPending(monitorId, pendingBefore, t.status, ctx, silence);
    }
  }

  /**
   * The first limit of a percent monitor (warnPct): told once when usage reaches it, and once more when usage is clearly back under it
   * (an incident tool closes on that). At the second limit the outage alert says it, so the warning only counts as given. `warnedAt` is
   * claimed before the alert is sent, so two checks never send two; one that no channel took is given back for the next check, and with
   * nobody to tell it is not claimed at all: the first channel the monitor gets hears it.
   */
  private async warn(monitorId: string, usedPct: number, status: MonitorStatus, ctx: Record<string, unknown>): Promise<void> {
    const m = await this.prisma.monitor.findUnique({ where: { id: monitorId }, select: { metric: true, warnPct: true, warnedAt: true, thresholdPct: true, enabled: true, serverId: true, appId: true, channels: { where: { channel: { enabled: true } }, select: { channelId: true }, take: 1 } } });
    if (!m || m.warnPct == null || !m.enabled) return;
    const over = usedPct >= m.warnPct;
    if (over ? m.warnedAt !== null : m.warnedAt === null || usedPct > m.warnPct - WARN_CLEAR_PCT) return;
    if (over && !m.channels.length) return;
    if (await this.alerting?.silence({ id: monitorId, teamId: String(ctx.teamId), serverId: m.serverId, appId: m.appId }).catch(() => null)) return; // said after the maintenance, when it is still so
    const at = over ? new Date() : null;
    const { count } = await this.prisma.monitor.updateMany({ where: { id: monitorId, warnPct: m.warnPct, warnedAt: m.warnedAt }, data: { warnedAt: at } });
    if (count === 0 || (over && m.thresholdPct != null && usedPct >= m.thresholdPct) || status === "DOWN") return;
    const said = { ...ctx, status: over ? "WARNING" : "UP", metric: m.metric, warnPct: m.warnPct, thresholdPct: m.thresholdPct, usedPct };
    let told = 0;
    const track = { onHanded: async () => void told++ };
    let failed = await this.notifications.fireForMonitorAccepted(monitorId, said, {}, track).catch(() => null);
    if (failed?.length) failed = await this.notifications.fireForMonitorAccepted(monitorId, said, { only: failed }, track).catch(() => failed);
    if (told === 0 && (failed === null || failed.length)) await this.prisma.monitor.updateMany({ where: { id: monitorId, warnedAt: at }, data: { warnedAt: m.warnedAt } });
  }

  /**
   * After a hand-over by the check that claimed `claimed`: clear the marker when every channel took the alert and no channel is waiting,
   * keep only the channels that could not (failed list) and those still waiting, or, when the fire itself failed (null), release it
   * unchanged so the next check tries again. A marker another check replaced meanwhile (a newer state change) is left alone: the
   * write is a compare-and-set on the claimed marker (as this check last wrote it).
   */
  private async settlePending(monitorId: string, claimed: AlertPending, failed: string[] | null): Promise<void> {
    const next =
      failed === null ? asJson(released(claimed)) : failed.length || claimed.waiting?.length ? asJson(released(claimed, failed)) : Prisma.DbNull;
    // an outage alert that reached every channel it could is remembered: its recovery follows it (T066)
    const last = next === Prisma.DbNull ? lastOutageOf(claimed) : undefined;
    await this.prisma.monitor
      .updateMany({ where: { id: monitorId, alertPending: { equals: asJson(claimed) } }, data: { alertPending: next, ...(last ? { lastOutage: last } : {}) } })
      .catch(() => undefined);
  }

  /**
   * R11: an alert of the CURRENT state that did not reach every channel (its delivery row or job could not be stored, or the hub
   * stopped between the state change and the fire) is sent again by the next check, to the channels still missing it. A marker that
   * another check is handing over right now is not touched; otherwise the check claims it first (compare-and-set to itself with a
   * time limit), so two overlapping checks never both resend. A marker of a state that has since changed is dropped (the new state
   * has its own alert). T7: a recovery waiting for its outage's outcome goes out to each waiting channel once that outage is SENT.
   * An alert held back by planned maintenance is sent here once that is over, when it is still true, to the subscribers of a status page too.
   */
  private async retryPending(monitorId: string, pending: AlertPending, status: string, ctx: Record<string, unknown>, silence: Silence | null): Promise<void> {
    const now = Date.now();
    if (inFlight(pending, now)) return;
    if (pending.held && (silence || status === "PENDING")) return;
    const tellHeld = async () => {
      if (!pending.held) return;
      if (pending.status === "DOWN") await this.alerting?.announced(monitorId).catch(() => undefined);
      if (pending.status === "UP" || pending.status === "DOWN") void this.statusSubscribers?.notifyMonitor(monitorId, pending.status).catch(() => undefined);
    };
    if (pending.status !== status) {
      await this.prisma.monitor
        .updateMany({ where: { id: monitorId, alertPending: { equals: asJson(pending) } }, data: { alertPending: Prisma.DbNull } })
        .catch(() => undefined);
      return;
    }
    const work = await this.stillOwed(monitorId, pending, now);
    if (work === "unchanged") return; // only waiting channels, none settled yet: nothing to write, nothing to send
    if (!work) {
      const last = lastOutageOf(pending);
      const cleared = await this.prisma.monitor
        .updateMany({ where: { id: monitorId, alertPending: { equals: asJson(pending) } }, data: { alertPending: Prisma.DbNull, ...(last ? { lastOutage: last } : {}) } })
        .catch(() => undefined);
      if (cleared?.count === 1) await tellHeld();
      return;
    }
    const mine = claimedBy(work, randomUUID(), now);
    const claimed = await this.prisma.monitor
      .updateMany({ where: { id: monitorId, alertPending: { equals: asJson(pending) } }, data: { alertPending: asJson(mine) } })
      .then((x) => x.count === 1, () => false);
    if (!claimed) return;
    await tellHeld();
    const track = this.tracker(monitorId, mine);
    const failed = await this.fire(monitorId, ctx, mine, track);
    await this.settlePending(monitorId, track.current(), failed);
  }

  /**
   * What a released marker still owes, read from its delivery rows: null = nothing (clear it), "unchanged" = nothing to send yet and
   * nothing to rewrite. An alert with no confirmed list (its fire failed, or the hub stopped mid-fire) goes only to the linked channels
   * that have no SENT row and were not handed it. A recovery's waiting channels are judged against their outage's rows: SENT → owed
   * now, DEAD / never queued / never handed → dropped, still unknown → kept waiting (until RECOVERY_WAIT_MS, then dropped).
   */
  private async stillOwed(monitorId: string, p: AlertPending, now: number): Promise<AlertPending | null | "unchanged"> {
    if (p.after && p.waiting?.length) {
      const { reached, unknown } = await this.reach(monitorId, p.after, now, p.waiting);
      let still = unknown;
      if (still.length && now - Date.parse(p.at) > RECOVERY_WAIT_MS) still = [];
      const channels = [...new Set([...(p.channels ?? []), ...reached])];
      if (!channels.length && !still.length) return null;
      if (!reached.length && still.length === p.waiting.length && !p.channels?.length) return "unchanged";
      return released(p, channels, still);
    }
    if (p.channels === null && p.id && !p.except) {
      const [links, rows] = await this.facts(monitorId, p.id);
      const left = links.filter((c) => !rows.some((r) => r.channelId === c && r.status === "SENT") && !p.handed?.includes(c));
      return left.length ? released(p, left) : null;
    }
    if (p.channels && !p.channels.length) return null;
    return p;
  }

  /** The monitor's linked channels and the delivery rows of one alert. */
  private async facts(monitorId: string, alertKey: string, db: Pick<PrismaService, "monitorChannel" | "notificationDelivery"> = this.prisma): Promise<[string[], DeliveryFact[]]> {
    const [links, rows] = await Promise.all([
      db.monitorChannel.findMany({ where: { monitorId }, select: { channelId: true } }),
      db.notificationDelivery.findMany({ where: { alertKey }, select: { channelId: true, status: true, attempts: true } }),
    ]);
    return [links.map((l) => l.channelId), rows];
  }

  /** The linked channels (or only `among`) an outage alert reached, and those whose outcome is not known yet (see reachOf). */
  private async reach(
    monitorId: string,
    ref: OutageRef,
    now: number,
    among?: string[],
    db?: Pick<PrismaService, "monitorChannel" | "notificationDelivery">,
  ): Promise<{ reached: string[]; unknown: string[] }> {
    const [links, rows] = await this.facts(monitorId, ref.id, db);
    const reached: string[] = [];
    const unknown: string[] = [];
    for (const c of links) {
      if (among && !among.includes(c)) continue;
      const r = reachOf(c, rows, ref, now);
      if (r === "reached") reached.push(c);
      else if (r === "unknown") unknown.push(c);
    }
    return { reached, unknown };
  }

  /**
   * Keeps the claimed marker's `handed` list current while its alert is handed over, so a hub that stops mid-fire leaves a record of
   * the channels that already have it. A compare-and-set on the version this check wrote last; once another check replaced the
   * marker it stops (that check owns it now). A write that fails for another reason is skipped (the delivery rows still tell).
   */
  private tracker(monitorId: string, claimed: AlertPending) {
    let cur = claimed;
    let lost = false;
    return {
      alertKey: claimed.id,
      current: () => cur,
      onHanded: async (channelId: string): Promise<void> => {
        if (lost) return;
        const next: AlertPending = { ...cur, handed: [...new Set([...(cur.handed ?? []), channelId])] };
        const count = await this.prisma.monitor
          .updateMany({ where: { id: monitorId, alertPending: { equals: asJson(cur) } }, data: { alertPending: asJson(next) } })
          .then((x) => x.count, () => -1);
        if (count === 1) cur = next;
        else if (count === 0) lost = true;
      },
    };
  }

  /** Hands the alert to its channels: the channels that could not take it, or null when the fire itself failed. */
  private fire(monitorId: string, ctx: Record<string, unknown>, p: AlertPending, track?: { alertKey?: string; onHanded: (c: string) => Promise<void> }): Promise<string[] | null> {
    const to = audience(p);
    if (to && "only" in to && !to.only.length) return Promise.resolve([]); // nobody to send to now (only waiting channels left)
    const t = track ? { ...(track.alertKey ? { alertKey: track.alertKey } : {}), onHanded: track.onHanded } : undefined;
    return this.notifications.fireForMonitorAccepted(monitorId, ctx, to, t).then(
      (failed) => failed ?? [],
      () => null,
    );
  }

  /**
   * Applies one probe result to the stored state. The probe can take seconds and checks may overlap (a manual
   * "check now" against a scheduled one), so the transition is computed from the row as it is at commit time —
   * including the current retries / resendEvery / recoveryChecks — and written with a compare-and-set on the status
   * and counters it was computed from. A lost race re-reads and recomputes; nothing is locked during the probe.
   * Notifications are fired by the caller, after this transaction has committed.
   */
  private async commit(
    probed: Monitor,
    r: { up: boolean; ms: number; msg: string | null; cause?: string | null },
    { manual, sampleTs = null, silence = null, job }: { manual: boolean; sampleTs?: Date | null; silence?: Silence | null; job?: { also: (tx: Prisma.TransactionClient) => Promise<boolean> } },
  ): Promise<Committed | "stale" | null> {
    const monitorId = probed.id;
    for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt++) {
      const done = await this.prisma.$transaction(async (tx) => {
        const cur = await tx.monitor.findUnique({ where: { id: monitorId } });
        if (!cur) return "gone" as const;
        // A scheduled probe of a monitor paused meanwhile, or of one whose check was edited meanwhile, records nothing.
        if ((!manual && cur.enabled === false) || !sameBasis(probed, cur)) return "stale" as const;
        const prev = { status: cur.status, failCount: cur.failCount, downCount: cur.downCount, recoverCount: cur.recoverCount ?? 0 };
        // A metric check faster than the agent reports reads the same sample again: it is no second good check toward a recovery,
        // and neither is an older row read out of order.
        const seen = cur.lastSampleAt ? new Date(cur.lastSampleAt).getTime() : null;
        const freshEvidence = !(sampleTs && seen !== null && sampleTs.getTime() <= seen);
        let t = nextState(prev, r.up, {
          retries: job ? 0 : cur.retries,
          resendEvery: cur.resendEvery,
          recoveryChecks: job ? 1 : (cur.recoveryChecks ?? DEFAULT_RECOVERY_CHECKS),
          freshEvidence,
        });
        const newest = sampleTs && (seen === null || sampleTs.getTime() > seen) ? sampleTs : null;
        // An important result's alert is marked pending in the same write as the state change, so a hub that stops before the
        // fire still has it to send (the next check retries it); the fire narrows or clears it. The marker is claimed by this check
        // from the start: an overlapping check leaves it alone while this one fires.
        // T7: a recovery goes only where the outage alert really went, read from that alert's delivery rows (reachOf): channels it
        // reached get the recovery now, channels whose outcome is not known yet (still queued, or still being handed over by a
        // check that holds its claim) wait for it, and channels it never reached get none. An outage alert that reached nobody
        // and is not pending anywhere is closed without a recovery (`silent`).
        const before = parsePending(cur.alertPending);
        const open = this.alerting && t.important && cur.status === "DOWN" ? await this.alerting.outage(tx, monitorId) : null;
        // no reminder during maintenance, of an outage somebody has taken, or of one whose first alert is still to be sent
        if (t.important && t.status === "DOWN" && cur.status === "DOWN" && (silence || open?.ackedAt || before?.held)) t = { ...t, important: false };
        const now = Date.now();
        const at = new Date(now).toISOString();
        // T066: an outage alert that already reached every channel it could has no marker any more; its record still says where it went
        const delivered = !before ? parseLastOutage(cur.lastOutage) : null;
        const outage =
          t.important && t.status === "UP"
            ? before?.status === "DOWN"
              ? before
              : delivered
                ? ({ status: "DOWN", channels: [], at, id: delivered.id, ...(delivered.handed ? { handed: delivered.handed } : {}) } as AlertPending)
                : null
            : null;
        let marker: AlertPending | null = null;
        let silent = false;
        const unheard = !!outage?.held && !outage.prior;
        const further = t.status === "UP" && open ? toldChannels(open.told) : [];
        if (outage?.id) {
          const ref = outage.held && outage.prior ? outage.prior : outageRef(outage as AlertPending & { id: string });
          const { reached, unknown } = await this.reach(monitorId, ref, now, undefined, tx);
          silent = !reached.length && !unknown.length && !further.length;
          const to = [...new Set([...reached, ...further])];
          if (!silent) marker = claimedBy({ status: t.status, channels: to, at, id: randomUUID(), after: ref, ...(unknown.length ? { waiting: unknown } : {}), ...(further.length ? { further } : {}) }, randomUUID(), now);
        } else if (outage && !inFlight(outage, now)) {
          // A marker written before alerts had an id: what it recorded is all there is (no rows to read).
          silent = outage.channels === null;
          if (!silent) marker = claimedBy({ status: t.status, channels: null, at, id: randomUUID(), ...(outage.channels?.length ? { except: outage.channels } : {}) }, randomUUID(), now);
        } else if (t.important) {
          marker = claimedBy({ status: t.status, channels: null, at, id: randomUUID() }, randomUUID(), now);
        }
        if (silence && t.important) {
          const { owner: _owner, until: _until, ...idle } = marker ?? ({ status: t.status, channels: [], at, id: randomUUID() } as AlertPending);
          // the news of an earlier recovery never went out, so its outage is the one the channels know of
          const prior = t.status === "DOWN" && before?.held && before.status === "UP" ? before.after : undefined;
          marker = unheard && silent ? null : { ...idle, held: true, ...(prior ? { prior } : {}) };
        }
        const won = await tx.monitor.updateMany({
          // The same row we judged, also for a pause or an edit committed between that read and this write.
          where: { id: monitorId, status: cur.status, failCount: cur.failCount, downCount: cur.downCount, recoverCount: cur.recoverCount, ...(manual ? {} : { enabled: true }), ...probeBasis(probed) },
          data: {
            status: t.status,
            failCount: t.failCount,
            downCount: t.downCount,
            recoverCount: t.recoverCount,
            ...(newest ? { lastSampleAt: newest } : {}),
            ...(marker ? { alertPending: asJson(marker) } : silent ? { alertPending: Prisma.DbNull } : {}),
            // a new alert (an outage, its reminder, a recovery) replaces the one a recovery would follow
            ...(t.important && cur.lastOutage != null ? { lastOutage: Prisma.DbNull } : {}),
          },
        });
        if (won.count === 0) return null;
        if (this.alerting && t.important && t.status !== cur.status) {
          if (t.status === "DOWN") await this.alerting.open(tx, monitorId, { announced: !silence, told: before?.held && before.status === "UP" ? before.further : undefined }, new Date(now));
          else await this.alerting.close(tx, monitorId);
        }
        await tx.heartbeat.create({
          data: { monitorId, status: t.status, ms: r.ms, msg: r.msg, cause: r.cause ?? null, important: t.important },
        });
        if (job && !(await job.also(tx))) throw new SupersededError(); // rolls the state change back
        return { t, prevStatus: cur.status, pendingBefore: before, marker, silent, unheard };
      }).catch((e) => {
        if (e instanceof SupersededError) return "stale" as const;
        throw e;
      });
      if (done === "gone") return null;
      if (done === "stale") return "stale";
      if (done) return done;
    }
    throw new Error(`monitor ${monitorId}: state changed concurrently ${MAX_COMMIT_ATTEMPTS} times, result not recorded`);
  }
}
