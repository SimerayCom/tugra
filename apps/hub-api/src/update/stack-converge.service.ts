import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { appVersion, isNewer, parseVersion } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { RedisService } from "../redis/redis.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { hubComposeProject } from "../hub-backup/hub-backup-script";
import { InFlightService } from "../in-flight/in-flight.service";
import { isRestore } from "../in-flight/in-flight.dto";
import { UpdateService } from "./update.service";
import { UPDATE_HALF_STATE_KEY, UPDATE_LOCK_KEY, UPDATE_QUEUE_KEY, UPDATE_STATUS_KEY, UPDATE_WATCHER_KEY, mapHalfState, mapStatus } from "./updater.service";
import { UPDATE_SCOPE_KEY } from "./update-status";
import type { UpdaterView } from "./dto";
import {
  buildProbeScript,
  buildReapScript,
  buildRefreshScript,
  decideConverge,
  parseProbeOutput,
  parseRefreshOutput,
  plannedServices,
  reasonOfRefresh,
  type ConvergeDecision,
  type IsBehind,
  type StackProbe,
} from "./stack-converge-script";
import {
  CONVERGE_REASONS,
  MAX_ATTEMPTS,
  RUNNING_STALE_MS,
  VERIFY_AFTER_MS,
  VERIFY_WINDOW_MS,
  blockAttempt,
  confirmTargets,
  failAttempt,
  freshRecord,
  helperFailure,
  markRestarting,
  planConverge,
  type ConvergePhase,
  type ConvergeReason,
  type ConvergeRecord,
  type ConvergeStatus,
  type HelperTrace,
  type ServiceObs,
} from "./updater-converge-state";

const INFO_KEY = "instance:update:updater-info";
/** The attempt record (see updater-converge-state.ts). Replaces the old once-per-release marker `instance:update:stack-converge`. */
export const CONVERGE_RECORD_KEY = "instance:update:updater-converge";
/** One pass at a time across hub processes: probe, plan, attempt and verdict all happen under this owned lease. */
export const CONVERGE_PASS_KEY = "instance:update:converge-pass";
const INFO_TTL_S = 14 * 24 * 3600;
const RECORD_TTL_S = 30 * 24 * 3600;
const PROBE_TIMEOUT_MS = 30_000;
const REFRESH_TIMEOUT_MS = 12 * 60_000;
/** The pass lease covers the longest pass: probe + the refresh script (REFRESH_TIMEOUT_MS) + a second probe. */
const PASS_TTL_S = Math.ceil(REFRESH_TIMEOUT_MS / 1000) + 180;
/**
 * The update lease (the one "Update now" and the updater honour) is taken for the WHOLE operation and then kept through the
 * helper's recreate until a probe has given its verdict - not for a window the hub guessed. It is OWNED (a token per attempt):
 * only the attempt that took it renews or releases it. The host stack lock (scripts/lib/stacklock.sh) covers whatever outlives it.
 */
export const LOCK_OPERATION_S = Math.ceil(REFRESH_TIMEOUT_MS / 1000) + 120;
export const HELPER_LEASE_S = Math.ceil(VERIFY_WINDOW_MS / 1000) + 180;
const PANEL_MIN_GAP_MS = 10 * 60_000;
const NUDGE_GAP_MS = 20_000;
const FIRST_RUN_DELAY_MS = 2 * 60_000;
/** Each pass is one cheap probe through the agent; this is also the finest grain of the retry waits. */
const INTERVAL_MS = 10 * 60_000;
/** A recorded "restarting" is shown as failed this long after the verify window if nothing settled it (agent unreachable). */
const VIEW_GRACE_MS = 60_000;
const IN_FLIGHT_PHASES = new Set(["queued", "pulling", "recreating"]);
/** An updater that announces it runs the lock-aware script writes this key (scripts/update.sh announce_watcher). */
export const WATCHER_KEY = UPDATE_WATCHER_KEY;

export type ConvergeOutcome =
  | "disabled"
  | "no-local-agent"
  | "agent-offline"
  | "no-capability"
  | "probe-failed"
  | "current"
  | "waiting"
  | "gave-up"
  | "update-in-progress"
  | "no-digest"
  | "scheduled"
  | "failed"
  | "error";

/** What the owner's "Refresh the update helper" answers right away (the refresh itself runs in the background). */
export type RefreshNowStatus = "started" | "in-progress" | "current" | "unavailable";

interface StoredInfo {
  present: boolean;
  version: string | null;
  image: string | null;
  checkedAt: string;
  /** Whether the updater container was running at that probe. */
  running?: boolean;
}

const PHASES: readonly ConvergePhase[] = ["idle", "running", "restarting", "blocked", "failed", "gave_up"];

/** `other` is strictly older than `own`. An unparseable side is never "behind": the hub never acts on a guess. */
export const isBehind: IsBehind = (own, other) => !!other && !!parseVersion(own) && !!parseVersion(other) && isNewer(own, other);

/** uname/docker arch → the release pipeline's platform key (amd64 | arm64); unknown → null. */
function platformArch(arch: string | null | undefined): "amd64" | "arm64" | null {
  const a = (arch ?? "").toLowerCase();
  if (a === "x86_64" || a === "amd64") return "amd64";
  if (a === "aarch64" || a === "arm64") return "arm64";
  return null;
}

/** The Redis record changed under this pass (another pass won): this pass stops without writing. */
class LostRecordError extends Error {}

/** The token that owns the update lease for an attempt. */
export const leaseTokenOf = (attemptId: string | null): string => `converge:${attemptId ?? "none"}`;

interface Observation {
  probe: StackProbe;
  decision: ConvergeDecision;
  behind: boolean;
}

/**
 * Converges the bundled stack's helpers onto the hub's own release after an update, without an installer run.
 *
 * The in-app update recreates hub-api + web, and (through the checkout's scripts/update.sh) the local agent and the
 * updater sidecar. An install whose updater and update.sh predate those steps never got them, and a helper recreate
 * that failed on the install left the old updater in place with nobody noticing. The recreated hub therefore checks,
 * through the LOCAL agent (a separate container that can run docker), whether the updater (and agent) lag its own
 * release and, if so, asks that agent to run the refresh script (stack-converge-script.ts): pull by signed digest, apply
 * the signed host files, recreate the lagging services with a detached helper.
 *
 * Success is only what a LATER PROBE sees: scheduling the helper is a claim, not a result (updater-converge-state.ts).
 * An attempt the probe does not confirm is counted as failed with whatever the helper left behind as its reason, retried
 * with a growing wait, and after MAX_ATTEMPTS the hub stops and says so. The owner can start the same refresh from
 * the panel (refreshNow), which also resets the count.
 *
 * Safety: never while an update job is queued/running (and the update lock is held for the window the recreate
 * needs); only for a release the signed manifest vouches for (digests come from it, version labels are checked on the
 * pulled images); the agent's own `deploy` capability gates every command, exactly like any other signed command.
 */
@Injectable()
export class StackConvergeService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(StackConvergeService.name);
  private running = false;
  private lastPanelRunAt = 0;
  private lastNudgeAt = 0;
  private first?: NodeJS.Timeout;
  private timer?: NodeJS.Timeout;
  private verifyTimer?: NodeJS.Timeout;
  /** The raw record this pass last read or wrote: every write is a compare-and-set against it. */
  private lastRaw: string | null = null;
  /** The pass lease this pass holds: re-checked before every record write or delete (a pass that lost it stops). */
  private currentPass: string | null = null;
  /** The generation of the durable row this pass read; every durable write names it. */
  private dbGen = 0;
  private mirrored = "";
  /** The background run a manual refresh started (tests await it; production ignores it). */
  private pending: Promise<ConvergeOutcome> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
    private readonly agentWs: AgentWsServer,
    private readonly update: UpdateService,
    @Optional() private readonly inFlight?: InFlightService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return; // schedulers disabled in tests
    if (this.update.isForcedOff()) return; // TUGRA_UPDATE_CHECKS=0 is a hard off: nothing is pulled or fetched
    // A while after boot (the update job that brought this hub up is still finishing its own steps), then every few minutes.
    this.first = setTimeout(() => void this.reconcile(), FIRST_RUN_DELAY_MS);
    this.timer = setInterval(() => void this.reconcile(), INTERVAL_MS);
    this.first.unref?.();
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    if (this.verifyTimer) clearTimeout(this.verifyTimer);
  }

  /** Opening the panel: probe/converge in the background at most every few minutes. Never waits, never throws. */
  reconcileIfStale(): void {
    const now = Date.now();
    if (this.running || now - this.lastPanelRunAt < PANEL_MIN_GAP_MS) return;
    this.lastPanelRunAt = now;
    void this.reconcile();
  }

  /** While a helper restart is being awaited the panel's polling is what moves it along: probe again, at most every few seconds. */
  private nudge(): void {
    const now = Date.now();
    if (this.running || now - this.lastNudgeAt < NUDGE_GAP_MS) return;
    this.lastNudgeAt = now;
    void this.reconcile();
  }

  /**
   * "Refresh the update helper" (the instance owner, audited by the controller). Answers at once; the refresh runs in
   * the background and its progress/outcome is what `view()` shows. Starts afresh: the attempt count and any wait are reset.
   * `started` only when this call really took the pass and began an attempt; a pass or attempt already under way is `in-progress`.
   */
  async refreshNow(): Promise<RefreshNowStatus> {
    if (this.running) return "in-progress"; // claimed before the first await: two calls cannot both get past this
    this.running = true;
    const token = this.passToken();
    let leased = false;
    let handedOver = false;
    try {
      leased = await this.redis.acquireLease(CONVERGE_PASS_KEY, token, PASS_TTL_S);
      if (!leased) return "in-progress";
      this.currentPass = token;
      const own = appVersion();
      const now = Date.now();
      const rec = await this.loadForPass(own);
      if (rec && (rec.phase === "running" || rec.phase === "restarting")) {
        const since = Date.parse((rec.phase === "running" ? rec.startedAt : rec.scheduledAt) ?? "");
        const limit = rec.phase === "running" ? RUNNING_STALE_MS : VERIFY_WINDOW_MS + VIEW_GRACE_MS;
        if (Number.isFinite(since) && now - since < limit) return "in-progress";
      }
      const pre = await this.preconditions();
      if (!pre.ok) {
        await this.writeRecord(blockAttempt(rec ?? freshRecord(own, now, true), pre.reason));
        return "unavailable";
      }
      const guard = await this.stackGuard(own);
      if (guard) {
        await this.writeRecord(blockAttempt(rec ?? freshRecord(own, now, true), guard));
        return "unavailable";
      }
      const info = await this.readInfo();
      // "current" only from a fresh observation: the updater present, RUNNING and on the release - and no attempt whose services
      // are still unconfirmed (a failure or a stopped service is not cleared by a label that happens to match).
      const unresolved = !!rec && rec.services.length > 0;
      if (info?.present && info.running === true && info.version && !unresolved && !isBehind(own, info.version) && !isBehind(own, pre.local.agentVersion) && now - Date.parse(info.checkedAt) < PANEL_MIN_GAP_MS) {
        return "current";
      }
      await this.writeRecord({ ...freshRecord(own, now, true), phase: "running", services: rec?.services ?? [] });
      handedOver = true;
      this.pending = this.finishPass(token, () => this.run(true, token));
      void this.pending.catch(() => undefined);
      return "started";
    } catch (e) {
      if (!(e instanceof LostRecordError)) this.logger.warn(`could not start the update helper refresh: ${errCode(e)}`);
      return "in-progress";
    } finally {
      if (!handedOver) {
        if (leased) await this.redis.releaseLease(CONVERGE_PASS_KEY, token).catch(() => undefined);
        this.currentPass = null;
        this.running = false;
      }
    }
  }

  /** Resolves when the run a manual refresh started is over (tests). */
  async settled(): Promise<ConvergeOutcome | null> {
    return this.pending ? this.pending : null;
  }

  /** What the panel shows about the update helper. Reads only Redis (and the DB fallback), never docker. */
  async view(): Promise<UpdaterView> {
    const own = appVersion();
    const [info, rec] = await Promise.all([this.readInfo(), this.viewRecord(own)]);
    const now = Date.now();
    const empty: UpdaterView = {
      version: null,
      behind: false,
      state: "unknown",
      checkedAt: info?.checkedAt ?? null,
      step: null,
      attempts: 0,
      maxAttempts: MAX_ATTEMPTS,
      reason: null,
      detail: null,
      startedAt: null,
      nextAttemptAt: null,
    };
    // An attempt whose services nobody has seen RUNNING the release yet is never "current", even when the version label already
    // matches (the container may be stopped) or the container is missing altogether. Only a pass that sees every targeted service
    // running clears the record.
    const unresolved = !!rec && rec.services.length > 0;
    // A refresh that could not start (agent offline...) is worth showing even though no probe ever read the helper.
    if ((!info || !info.present) && !unresolved) return rec?.phase === "blocked" ? { ...empty, reason: rec.reason, detail: rec.detail } : empty;
    const version = info?.present ? info.version : null;
    const behind = isBehind(own, version) || unresolved;
    const base: UpdaterView = { ...empty, version, behind };
    if (!behind) return { ...base, state: version ? "current" : "unknown" };
    if (!rec) return { ...base, state: "behind" };

    const ms = (v: string | null) => (v ? Date.parse(v) : NaN);
    const failedView = (reason: ConvergeReason | null, detail: string | null): UpdaterView => ({
      ...base,
      state: "failed",
      attempts: rec.attempts,
      reason,
      detail,
      startedAt: rec.startedAt,
      nextAttemptAt: rec.nextAttemptAt,
    });
    switch (rec.phase) {
      case "running": {
        const age = now - ms(rec.startedAt);
        if (Number.isFinite(age) && age <= RUNNING_STALE_MS) {
          return { ...base, state: "refreshing", step: "preparing", attempts: rec.attempts, startedAt: rec.startedAt };
        }
        return failedView("agent_error", null);
      }
      case "restarting": {
        const elapsed = now - ms(rec.scheduledAt);
        if (Number.isFinite(elapsed) && elapsed < VERIFY_WINDOW_MS + VIEW_GRACE_MS) {
          if (elapsed >= VERIFY_AFTER_MS) this.nudge();
          return { ...base, state: "refreshing", step: "restarting", attempts: rec.attempts, startedAt: rec.startedAt };
        }
        const f = helperFailure(rec.helper);
        return failedView(f.reason, f.detail);
      }
      case "failed":
      case "gave_up":
        return failedView(rec.reason, rec.detail);
      case "blocked":
        return { ...base, state: "behind", attempts: rec.attempts, reason: rec.reason, detail: rec.detail };
      default:
        return { ...base, state: "behind", attempts: rec.attempts };
    }
  }

  /** One pass. Never throws; the outcome is for logs and tests. Concurrent passes (this process or another hub process) collapse into one. */
  async reconcile(manual = false): Promise<ConvergeOutcome> {
    if (this.running) return "waiting";
    this.running = true;
    const token = this.passToken();
    let leased = false;
    try {
      leased = await this.redis.acquireLease(CONVERGE_PASS_KEY, token, PASS_TTL_S);
      if (!leased) return "waiting";
      return await this.finishPass(token, () => this.run(manual, token), false);
    } catch (e) {
      this.logger.warn(`stack converge failed: ${errCode(e)}`);
      return "error";
    } finally {
      if (leased) await this.redis.releaseLease(CONVERGE_PASS_KEY, token).catch(() => undefined);
      this.running = false;
    }
  }

  /** Runs a pass body that already holds the pass lease (manual refresh) and always lets go of it. */
  private async finishPass(token: string, body: () => Promise<ConvergeOutcome>, releaseHere = true): Promise<ConvergeOutcome> {
    try {
      return await body();
    } catch (e) {
      if (e instanceof LostRecordError) return "waiting";
      this.logger.warn(`stack converge failed: ${errCode(e)}`);
      return "error";
    } finally {
      if (releaseHere) {
        await this.redis.releaseLease(CONVERGE_PASS_KEY, token).catch(() => undefined);
        this.running = false;
      }
    }
  }

  private passToken(): string {
    return `pass:${randomBytes(8).toString("hex")}`;
  }

  /** The things that must hold before anything can be asked of the local agent. */
  private async preconditions(): Promise<
    | { ok: true; local: { id: string; arch: string | null; agentVersion: string | null; capabilities: string[] } }
    | { ok: false; outcome: ConvergeOutcome; reason: ConvergeReason }
  > {
    if (!this.update.isConfigured()) return { ok: false, outcome: "disabled", reason: "checks_disabled" };
    const local = await this.prisma.server.findFirst({ where: { isLocal: true }, select: { id: true, arch: true, agentVersion: true, capabilities: true } });
    if (!local) return { ok: false, outcome: "no-local-agent", reason: "no_local_agent" };
    if (!this.agentWs.isOnline(local.id)) return { ok: false, outcome: "agent-offline", reason: "agent_offline" };
    if (!local.capabilities.includes("deploy")) return { ok: false, outcome: "no-capability", reason: "no_capability" };
    return { ok: true, local };
  }

  /**
   * An update that failed over to manual recovery, or one that stopped half-way, owns the stack: nothing is pulled, applied or
   * recreated for a refresh until it is resolved. null = free to go on.
   */
  private async stackGuard(own: string, probe?: StackProbe): Promise<ConvergeReason | null> {
    const phase = mapStatus(await this.redis.get(UPDATE_STATUS_KEY)).phase;
    if (phase === "recovery_required") return "recovery_required";
    if (mapHalfState(await this.redis.get(UPDATE_HALF_STATE_KEY), own)) return "half_update";
    if (IN_FLIGHT_PHASES.has(phase)) return "update_in_progress";
    // The transition from an updater that predates the host lock (beta.89 and before): its detached helper is unlabelled and takes
    // no lock, and a watcher that never announced lock-aware code may still be finishing the job it just ran (checkout sync, image
    // prune, its own helper launch). Nothing is touched until that old updater is quiet; a lock-aware watcher needs no such wait.
    if (probe?.legacyHelper && ["running", "created", "restarting"].includes(probe.legacyHelper)) return "waiting_for_old_updater";
    if (!(await this.redis.get(WATCHER_KEY))) {
      // An updater that has not announced the host lock is an OLDER one. How long ago its last job ended proves nothing about whether it is
      // idle now; the evidence is that it is parked in BLPOP on its queue (a blocked client of the queue in CLIENT LIST) with nothing
      // queued - a busy watcher is not blocked there - or that its container is not running at all. Anything short of that, or a Redis that
      // will not say, waits.
      if (!(await this.oldUpdaterQuiet(probe))) return "waiting_for_old_updater";
    }
    return null;
  }

  /** An older updater is quiet when it is idle (parked in BLPOP, nothing queued) or provably not running (see {@link stoppedAndQuiet}). */
  private async oldUpdaterQuiet(probe?: StackProbe): Promise<boolean> {
    return (await this.oldWatcherIdle()) || (await this.stoppedAndQuiet(probe));
  }

  /**
   * An outdated updater whose container EXISTS but is not running can never announce itself or park in BLPOP: waiting for either would strand the
   * install for good, with its own refresh as the only thing that brings it back. Nothing of it is working when the host probe shows the container
   * stopped, no restart helper (ours, or an older updater's) is active, and nothing is queued for it. A probe that cannot say, or a Redis that will
   * not, proves nothing.
   */
  private async stoppedAndQuiet(probe?: StackProbe): Promise<boolean> {
    if (!probe || !probe.present || probe.running) return false;
    const active = (s: string | null | undefined): boolean => !!s && ["running", "created", "restarting", "paused"].includes(s);
    if (active(probe.legacyHelper) || probe.helpers.some((h) => active(h.status))) return false;
    try {
      return (await this.redis.client.llen(UPDATE_QUEUE_KEY)) === 0;
    } catch {
      return false;
    }
  }

  /** An older watcher is idle when it waits in BLPOP on the update queue and the queue is empty. */
  private async oldWatcherIdle(): Promise<boolean> {
    try {
      const list = await this.redis.clientList();
      const parked = list.split("\n").some((l) => /\bcmd=blpop\b/.test(l) && /\bflags=\w*b/.test(l));
      if (!parked) return false;
      return (await this.redis.client.llen(UPDATE_QUEUE_KEY)) === 0;
    } catch {
      return false;
    }
  }

  /**
   * A pass that could not start. The panel says why whenever the helper is known to lag (a background pass for a helper
   * that is current stays quiet); an attempt that is waiting for its verdict is never overwritten by it.
   */
  private async stop(outcome: ConvergeOutcome, reason: ConvergeReason, manual: boolean): Promise<ConvergeOutcome> {
    const own = appVersion();
    const prior = await this.loadForPass(own);
    if (!manual && prior && (prior.phase === "running" || prior.phase === "restarting")) return outcome;
    const info = await this.readInfo();
    if (manual || (info?.present && isBehind(own, info.version))) {
      await this.writeRecord(blockAttempt(prior ?? freshRecord(own, Date.now(), manual), reason));
    }
    return outcome;
  }

  /** Probe the stack through the local agent and decide what lags. Throws when the agent cannot be asked. */
  private async observe(local: { id: string; agentVersion: string | null }, own: string, project: string): Promise<Observation> {
    const r = await this.agentWs.sendCommand(local.id, buildProbeScript(project), "deploy", PROBE_TIMEOUT_MS, undefined, undefined, { sensitive: false }); // the updater path is never sensitive: an old agent must always be able to update
    const probe = parseProbeOutput(r.output);
    await this.saveProbe(probe);
    const agentVersion = probe.agent?.version ?? local.agentVersion;
    const decision = decideConverge({ own, updaterVersion: probe.version, updaterPresent: probe.present, agentVersion }, isBehind);
    return { probe, decision, behind: decision.refreshUpdater || decision.refreshAgent };
  }

  private async run(manual: boolean, passToken: string): Promise<ConvergeOutcome> {
    this.currentPass = passToken;
    const pre = await this.preconditions();
    if (!pre.ok) return this.stop(pre.outcome, pre.reason, manual);
    const local = pre.local;
    const own = appVersion();
    const project = hubComposeProject();

    let o1: Observation;
    try {
      o1 = await this.observe(local, own, project);
    } catch (e) {
      this.logger.warn(`could not inspect the updater through the local agent: ${errCode(e)}`);
      return this.stop("probe-failed", "probe_failed", manual);
    }

    let prior = await this.loadForPass(own);
    // Redis lost its record while a helper of ours is still working: that attempt is adopted, never started over.
    // Adopted as it was STARTED: the release and the exact service list come from the helper's own labels, never from what
    // still looks behind now (a helper that already replaced a target with a stopped container must still be verified for it).
    const live = o1.probe.helpers.find((h) => (h.status === "running" || h.status === "created") && h.attempt && h.target === own && (h.services ?? []).length > 0);
    if (live && (!prior || (prior.phase !== "running" && prior.phase !== "restarting") || prior.attemptId !== live.attempt)) {
      prior = { ...(prior ?? freshRecord(own, Date.now(), false)), phase: "restarting", attemptId: live.attempt, scheduledAt: new Date().toISOString(), containerId: live.id, services: [...(live.services ?? [])], helper: live };
      await this.writeRecord(prior);
    }
    // A helper's trace is recorded in the record BEFORE its (exited) container is removed.
    const mine = prior?.attemptId ? o1.probe.helpers.find((h) => h.attempt === prior!.attemptId) : undefined;
    if (prior && mine) {
      if (JSON.stringify(prior.helper) !== JSON.stringify(mine)) {
        prior = { ...prior, helper: mine };
        await this.writeRecord(prior);
      }
      if (mine.id && (mine.status === "exited" || mine.status === "dead")) await this.reap(local.id, project, [mine.id]);
    }
    const helper: HelperTrace | null = mine ?? prior?.helper ?? null;

    // The services an earlier attempt targeted stay under verification until a FRESH probe sees every one of them RUNNING the
    // intended release: a stopped, absent or unreadable one is not success, and a recorded failure is not cleared just because
    // a later pass ran. (Only a record in `restarting` waits for it; any other unresolved record is retried on its schedule.)
    const forced = prior && prior.phase !== "idle" ? prior.services : [];
    const verdict = forced.length > 0 ? confirmTargets(forced, this.obsOf(o1.probe), own, isBehind) : "confirmed";
    let status: ConvergeStatus;
    if (o1.behind || verdict === "behind") status = "behind";
    else if (verdict === "confirmed") status = "current";
    else status = prior?.phase === "restarting" ? "inconclusive" : "behind";

    const plan = planConverge({ own, status, record: prior, helper, now: Date.now(), manual });
    if (plan.action === "none") {
      if (prior?.phase === "restarting") await this.redis.releaseLease(UPDATE_LOCK_KEY, leaseTokenOf(prior.attemptId)).catch(() => undefined);
      if (prior || this.lastRaw) await this.clearRecord();
      return "current";
    }
    if (plan.action === "wait") {
      const settled = prior?.phase === "restarting" && plan.record.phase !== "restarting";
      await this.writeRecord({ ...plan.record, helper });
      if (prior?.phase === "restarting") {
        if (settled) await this.redis.releaseLease(UPDATE_LOCK_KEY, leaseTokenOf(prior.attemptId)).catch(() => undefined);
        else await this.redis.renewLease(UPDATE_LOCK_KEY, leaseTokenOf(prior.attemptId), HELPER_LEASE_S).catch(() => undefined);
      }
      return plan.why === "gave-up" ? "gave-up" : "waiting";
    }

    // ---- the attempt ----
    const attemptId = randomBytes(8).toString("hex");
    let rec: ConvergeRecord = { ...plan.record, helper: null, attemptId, services: forced, containerId: null };
    const guard = await this.stackGuard(own, o1.probe);
    if (guard) {
      await this.writeRecord(blockAttempt(rec, guard));
      return guard === "update_in_progress" ? "update-in-progress" : "waiting";
    }
    // The update lease, OWNED by this attempt. Taken before anything is pulled; kept through the helper's recreate.
    const leaseTok = leaseTokenOf(attemptId);
    if (!(await this.redis.acquireLease(UPDATE_LOCK_KEY, leaseTok, LOCK_OPERATION_S))) {
      await this.writeRecord(blockAttempt(rec, "update_in_progress"));
      return "update-in-progress";
    }
    let scheduled = false;
    try {
      await this.writeRecord(rec);
      // Re-probe under the lease: a pass that waited for it must not act on what the stack looked like before.
      let o2: Observation;
      try {
        o2 = await this.observe(local, own, project);
      } catch (e) {
        this.logger.warn(`could not inspect the updater through the local agent: ${errCode(e)}`);
        await this.writeRecord(blockAttempt(rec, "probe_failed"));
        return "probe-failed";
      }
      // The wait for an older updater is judged again UNDER the lease on this fresh look: an updater that was stopped at the first probe may have
      // been started since, and a queue that was empty may not be any more.
      if (!(await this.redis.get(WATCHER_KEY)) && !(await this.oldUpdaterQuiet(o2.probe))) {
        await this.writeRecord(blockAttempt(rec, "waiting_for_old_updater"));
        return "waiting";
      }
      // What lags NOW: a version behind, or a service an earlier attempt targeted that is not running the release.
      const decision = this.laggingNow(o2, forced, own);
      if (!decision.refreshUpdater && !decision.refreshAgent) {
        await this.clearRecord();
        return "current";
      }
      // A refreshed agent ends what it runs, and a restore cut in the middle leaves a database half filled. None starts under this lease (InFlightRegistry.refuseDuringUpdate).
      // Imported data that is being unpacked is listed as its transfer once the hub that sent it has restarted.
      if (decision.refreshAgent && (await this.inFlight?.listForServers([local.id]))?.some((i) => isRestore(i) || i.kind === "volume-transfer")) {
        await this.writeRecord(blockAttempt(rec, "restore_running"));
        return "waiting";
      }
      // Digests come ONLY from the signed manifest, and only when it is for this very release.
      const verified = await this.update.verifyLatestEntry();
      const entry = verified.status === "ok" && verified.entry.version === own ? verified.entry : null;
      const arch = platformArch(local.arch);
      const agentDigest = arch ? entry?.agentSha256?.[arch] : undefined;
      const refreshAgent = decision.refreshAgent && !!agentDigest;
      const refreshUpdater = decision.refreshUpdater;
      if (!refreshAgent && !refreshUpdater) {
        await this.writeRecord(blockAttempt(rec, "no_digest", "the signed release manifest has no digest for this agent's platform yet"));
        return "no-digest";
      }
      // Only what is replaced has to be quiet: a restore on another server goes on. Not written = everything is refused, as before.
      await this.redis.set(UPDATE_SCOPE_KEY, `${leaseTok} ${refreshAgent ? local.id : ""}`, LOCK_OPERATION_S + HELPER_LEASE_S).catch(() => undefined);
      const refresh = {
        project,
        version: own,
        attemptId,
        refreshUpdater,
        refreshAgent,
        updaterDigest: entry?.imageDigests?.updater,
        agentDigest: refreshAgent ? agentDigest : undefined,
        // The host files are applied for a lagging updater only: that is the install whose checkout predates them.
        hostFilesDigest: refreshUpdater ? entry?.hostFilesDigest : undefined,
      };
      // The record keeps EVERY unresolved target, not only the ones this attempt can refresh: an agent that lags but has no signed digest
      // for this platform (while the updater can be refreshed) stays under verification, so the retry cannot drop it and call the stack current.
      rec = { ...rec, services: [...new Set([...forced, ...plannedServices(decision), ...plannedServices(refresh)])] };
      let res;
      try {
        const r = await this.agentWs.sendCommand(local.id, buildRefreshScript(refresh), "deploy", REFRESH_TIMEOUT_MS, undefined, undefined, { sensitive: false });
        res = parseRefreshOutput(r.exitCode, r.output);
      } catch (e) {
        this.logger.warn(`updater refresh failed: ${errCode(e)}`);
        await this.writeRecord(failAttempt(rec, Date.now(), "agent_error", "the local agent did not complete the refresh"));
        return "failed";
      }
      if (!res.ok) {
        const reason = reasonOfRefresh(res);
        this.logger.warn(`updater refresh to ${own} did not start (${reason})`);
        // Refused (not an error of the refresh itself): another refresh/update holds the host, or the install disagrees about its release.
        if (reason === "lock_busy" || reason === "refresh_running" || reason === "stack_mismatch") {
          await this.writeRecord(blockAttempt(rec, reason));
          return "waiting";
        }
        await this.writeRecord(failAttempt(rec, Date.now(), reason, res.detail ?? res.error));
        return "failed";
      }
      scheduled = true;
      // The helper is running and holds the host lock now: the update lease stays until a probe has given its verdict.
      await this.redis.renewLease(UPDATE_LOCK_KEY, leaseTok, HELPER_LEASE_S).catch(() => undefined);
      rec = markRestarting(rec, Date.now(), res.hostFiles === "failed" ? `the release's compose and scripts were not applied${res.hostFilesDetail ? `: ${res.hostFilesDetail}` : ""}` : null, { containerId: res.container, services: rec.services });
      await this.writeRecord(rec);
      this.logger.log(`refreshing ${plannedServices(refresh).join(" + ")} to ${own} through the local agent${res.hostFiles ? ` (host files: ${res.hostFiles})` : ""}`);
      await this.audit.log({
        actor: "system",
        action: "instance_update.stack_converge",
        target: local.id,
        meta: { version: own, services: res.scheduled, hostFiles: res.hostFiles, attempt: rec.attempts + 1, attemptId, manual },
      });
      this.armVerify();
      return "scheduled";
    } catch (e) {
      if (e instanceof LostRecordError) return "waiting";
      throw e;
    } finally {
      // Kept (renewed above) after a successful start; let go of it at once otherwise - only if it is still this attempt's.
      if (!scheduled) await this.redis.releaseLease(UPDATE_LOCK_KEY, leaseTok).catch(() => undefined);
    }
  }

  /** The probe's view of each service the refresh can target. */
  private obsOf(probe: StackProbe): Record<string, ServiceObs | null> {
    return {
      "tugra-updater": probe.present ? { present: true, running: probe.running, version: probe.version } : { present: false, running: false, version: null },
      agent: probe.agent,
    };
  }

  /** The services to refresh now: those a version behind, plus those an earlier attempt targeted that are not seen running the release. */
  private laggingNow(o: Observation, forced: readonly string[], own: string): ConvergeDecision {
    const obs = this.obsOf(o.probe);
    const notOk = (svc: string) => forced.includes(svc) && confirmTargets([svc], obs, own, isBehind) !== "confirmed";
    return { refreshUpdater: o.decision.refreshUpdater || notOk("tugra-updater"), refreshAgent: o.decision.refreshAgent || notOk("agent") };
  }

  /** Remove exited helpers whose trace is already in the record (labelled, owned: the script checks again). */
  private async reap(serverId: string, project: string, ids: string[]): Promise<void> {
    try {
      await this.agentWs.sendCommand(serverId, buildReapScript(project, ids), "deploy", PROBE_TIMEOUT_MS, undefined, undefined, { sensitive: false });
    } catch {
      /* best effort: the age-based prune of the next refresh gets it */
    }
  }

  /** Look again once the helper has had time to recreate the updater, so the verdict does not wait for the next pass. */
  private armVerify(): void {
    if (process.env.NODE_ENV === "test") return;
    if (this.verifyTimer) clearTimeout(this.verifyTimer);
    this.verifyTimer = setTimeout(() => void this.reconcile(), VERIFY_AFTER_MS + 15_000);
    this.verifyTimer.unref?.();
  }

  private async readInfo(): Promise<StoredInfo | null> {
    try {
      const raw = await this.redis.get(INFO_KEY);
      if (!raw) return null;
      const p = JSON.parse(raw) as Partial<StoredInfo>;
      if (typeof p.present !== "boolean" || typeof p.checkedAt !== "string") return null;
      return {
        present: p.present,
        version: typeof p.version === "string" ? p.version : null,
        image: typeof p.image === "string" ? p.image : null,
        checkedAt: p.checkedAt,
        ...(typeof p.running === "boolean" ? { running: p.running } : {}),
      };
    } catch {
      return null;
    }
  }

  /** Store what the probe saw. */
  private async saveProbe(probe: StackProbe): Promise<void> {
    const next: StoredInfo = { present: probe.present, version: probe.version, image: probe.image, checkedAt: new Date().toISOString(), running: probe.running };
    await this.redis.set(INFO_KEY, JSON.stringify(next), INFO_TTL_S);
  }

  /** The record as stored (Redis), parsed; null when absent or garbled. `raw` is exactly what was read (the compare-and-set expectation). */
  private async parseRecord(): Promise<{ rec: ConvergeRecord | null; raw: string | null }> {
    let raw: string | null = null;
    try {
      raw = await this.redis.get(CONVERGE_RECORD_KEY);
      if (!raw) return { rec: null, raw };
      const p = JSON.parse(raw) as Partial<Record<keyof ConvergeRecord, unknown>>;
      const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
      if (typeof p.target !== "string" || typeof p.phase !== "string" || !(PHASES as readonly string[]).includes(p.phase)) return { rec: null, raw };
      const h = p.helper as Partial<HelperTrace> | null | undefined;
      return {
        raw,
        rec: {
          target: p.target,
          attempts: typeof p.attempts === "number" && Number.isFinite(p.attempts) && p.attempts >= 0 ? Math.floor(p.attempts) : 0,
          phase: p.phase as ConvergePhase,
          startedAt: str(p.startedAt),
          scheduledAt: str(p.scheduledAt),
          lastAttemptAt: str(p.lastAttemptAt),
          nextAttemptAt: str(p.nextAttemptAt),
          reason: typeof p.reason === "string" && (CONVERGE_REASONS as readonly string[]).includes(p.reason) ? (p.reason as ConvergeReason) : null,
          detail: str(p.detail),
          helper:
            h && typeof h.status === "string"
              ? { id: str(h.id), attempt: str(h.attempt), status: h.status, exitCode: typeof h.exitCode === "number" ? h.exitCode : null, code: str(h.code), log: typeof h.log === "string" ? h.log : "" }
              : null,
          attemptId: str(p.attemptId),
          services: Array.isArray(p.services) ? p.services.filter((x): x is string => typeof x === "string") : [],
          containerId: str(p.containerId),
          manual: p.manual === true,
        },
      };
    } catch {
      return { rec: null, raw };
    }
  }

  /** The durable row (the attempt budget and terminal state). The DATABASE is authoritative for these; Redis only caches them. */
  private async dbRow(): Promise<{ target: string | null; attempts: number; phase: string | null; reason: string | null; nextAt: Date | null; gen: number } | null> {
    try {
      const row = await this.prisma.instanceSettings.findUnique({
        where: { id: "singleton" },
        select: { updaterConvergeTarget: true, updaterConvergeAttempts: true, updaterConvergePhase: true, updaterConvergeReason: true, updaterConvergeNextAt: true, updaterConvergeGen: true },
      });
      if (!row) return null;
      return { target: row.updaterConvergeTarget, attempts: row.updaterConvergeAttempts, phase: row.updaterConvergePhase, reason: row.updaterConvergeReason, nextAt: row.updaterConvergeNextAt, gen: row.updaterConvergeGen };
    } catch {
      return null;
    }
  }

  /** Redis's record for `own`, with the attempt budget (and a terminal failure Redis lost) taken from the durable row. */
  private async mergedRecord(own: string): Promise<{ rec: ConvergeRecord | null; raw: string | null; gen: number }> {
    const { rec, raw } = await this.parseRecord();
    const row = await this.dbRow();
    const gen = row?.gen ?? 0;
    const dur = row && row.target === own ? row : null;
    let mine = rec && rec.target === own ? rec : null;
    if (mine && dur) mine = { ...mine, attempts: dur.attempts };
    // Redis lost the record: the durable row restores the BUDGET for any row of this release - a terminal failure as such, and a row that
    // only has a count (a retry was under way and cleared the phase) as an idle record that still carries its attempts.
    if (!mine && !rec && dur && (dur.attempts > 0 || dur.phase === "failed" || dur.phase === "gave_up")) {
      const reason = (CONVERGE_REASONS as readonly string[]).includes(dur.reason ?? "") ? (dur.reason as ConvergeReason) : null;
      const terminal = dur.phase === "failed" || dur.phase === "gave_up";
      mine = { ...freshRecord(own, Date.now(), false), startedAt: null, attempts: dur.attempts, phase: terminal ? (dur.phase as ConvergePhase) : "idle", reason: terminal ? reason : null, nextAttemptAt: terminal && dur.nextAt ? dur.nextAt.toISOString() : null };
    }
    this.rowKey = row ? this.durableKey(row.phase === "failed" || row.phase === "gave_up" ? "durable" : row.attempts > 0 ? "budget" : "none", row) : "";
    return { rec: mine, raw, gen };
  }

  private rowKey = "";
  private durableKey(kind: "durable" | "budget" | "none", row: { target: string | null; attempts: number; phase: string | null; reason: string | null; nextAt: Date | null }): string {
    return JSON.stringify(
      kind === "durable"
        ? { updaterConvergeTarget: row.target, updaterConvergeAttempts: row.attempts, updaterConvergePhase: row.phase, updaterConvergeReason: row.reason, updaterConvergeNextAt: row.nextAt }
        : kind === "budget"
          ? { updaterConvergeTarget: row.target, updaterConvergeAttempts: row.attempts, updaterConvergePhase: null, updaterConvergeReason: null, updaterConvergeNextAt: null }
          : { updaterConvergeTarget: null, updaterConvergeAttempts: 0, updaterConvergePhase: null, updaterConvergeReason: null, updaterConvergeNextAt: null },
    );
  }

  /** The record for `own` as a pass must see it; remembers what it read for the compare-and-set, and the durable generation. */
  private async loadForPass(own: string): Promise<ConvergeRecord | null> {
    const m = await this.mergedRecord(own);
    this.lastRaw = m.raw;
    this.dbGen = m.gen;
    this.mirrored = this.rowKey;
    return m.rec;
  }

  private async viewRecord(own: string): Promise<ConvergeRecord | null> {
    return (await this.mergedRecord(own)).rec;
  }

  /** A pass that lost its lease (it stalled past it and another pass took over) must not touch the record any more. */
  private async holdPass(): Promise<void> {
    if (!this.currentPass) return;
    if (!(await this.redis.renewLease(CONVERGE_PASS_KEY, this.currentPass, PASS_TTL_S))) throw new LostRecordError();
  }

  private async writeRecord(rec: ConvergeRecord): Promise<void> {
    await this.holdPass();
    // the durable row first: its generation fences an older writer out; Redis follows
    await this.mirror(rec);
    const json = JSON.stringify(rec);
    if (!(await this.redis.compareAndSet(CONVERGE_RECORD_KEY, this.lastRaw, json, RECORD_TTL_S))) throw new LostRecordError();
    this.lastRaw = json;
  }

  /** Delete the record - only the exact record this pass read, and only while it still holds the pass lease. */
  private async clearRecord(): Promise<void> {
    await this.holdPass();
    if (this.lastRaw !== null && !(await this.redis.compareAndDelete(CONVERGE_RECORD_KEY, this.lastRaw))) throw new LostRecordError();
    this.lastRaw = null;
    await this.mirror(null);
  }

  /**
   * Keep the budget and terminal state in the DB: a lost Redis must not hand a given-up refresh a fresh budget. Every write
   * names the generation this pass read; a write that finds a newer one means another pass wrote meanwhile, and this one stops.
   */
  private async mirror(rec: ConvergeRecord | null): Promise<void> {
    const durable = rec && (rec.phase === "failed" || rec.phase === "gave_up");
    const data = durable
      ? { updaterConvergeTarget: rec.target, updaterConvergeAttempts: rec.attempts, updaterConvergePhase: rec.phase, updaterConvergeReason: rec.reason, updaterConvergeNextAt: rec.nextAttemptAt ? new Date(rec.nextAttemptAt) : null }
      : rec && rec.attempts > 0
        ? { updaterConvergeTarget: rec.target, updaterConvergeAttempts: rec.attempts, updaterConvergePhase: null, updaterConvergeReason: null, updaterConvergeNextAt: null }
        : { updaterConvergeTarget: null, updaterConvergeAttempts: 0, updaterConvergePhase: null, updaterConvergeReason: null, updaterConvergeNextAt: null };
    const key = JSON.stringify(data);
    if (key === this.mirrored) return; // nothing durable changed
    let count = 1;
    try {
      ({ count } = await this.prisma.instanceSettings.updateMany({ where: { id: "singleton", updaterConvergeGen: this.dbGen }, data: { ...data, updaterConvergeGen: this.dbGen + 1 } }));
    } catch (e) {
      this.logger.warn(`could not persist the update helper refresh state: ${errCode(e)}`);
      return;
    }
    if (count === 0) {
      // either a newer generation (another pass wrote: stop) or no row at all (nothing to fence against)
      const row = await this.dbRow();
      if (row) throw new LostRecordError();
      return;
    }
    this.dbGen += 1;
    this.mirrored = key;
  }
}

/** A log-safe description of an error: its class and code only, never its message (a message may carry command output). */
function errCode(e: unknown): string {
  if (e instanceof Error) return `${e.name}${(e as { code?: unknown }).code ? `:${String((e as { code?: unknown }).code)}` : ""}`;
  return "error";
}
