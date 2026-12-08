import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { appVersion, isNewer, parseVersion } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { RedisService } from "../redis/redis.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { hubComposeProject } from "../hub-backup/hub-backup-script";
import { UpdateService } from "./update.service";
import { UPDATE_LOCK_KEY, UPDATE_STATUS_KEY, mapStatus } from "./updater.service";
import type { UpdaterView } from "./dto";
import {
  buildProbeScript,
  buildRefreshScript,
  decideConverge,
  parseProbeOutput,
  parseRefreshOutput,
  plannedServices,
  reasonOfRefresh,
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
  failAttempt,
  freshRecord,
  helperFailure,
  markRestarting,
  planConverge,
  type ConvergePhase,
  type ConvergeReason,
  type ConvergeRecord,
  type HelperTrace,
} from "./updater-converge-state";

const INFO_KEY = "instance:update:updater-info";
/** The attempt record (see updater-converge-state.ts). Replaces the old once-per-release marker `instance:update:stack-converge`. */
export const CONVERGE_RECORD_KEY = "instance:update:updater-converge";
const INFO_TTL_S = 14 * 24 * 3600;
const RECORD_TTL_S = 30 * 24 * 3600;
/** After the helper is scheduled the update lock stays for this long: the recreate window (helper delay + `up`). */
const LOCK_HOLD_S = 120;
const PROBE_TIMEOUT_MS = 30_000;
const REFRESH_TIMEOUT_MS = 12 * 60_000;
/**
 * The lock is taken for the WHOLE operation: the refresh script pulls images and applies host files for up to
 * REFRESH_TIMEOUT_MS before it even starts the detached helper, and a lock that lapsed in between would let an
 * "Update now" queue a job that the helper's recreate then cuts off. Shortened to LOCK_HOLD_S once the helper runs.
 */
const LOCK_OPERATION_S = Math.ceil(REFRESH_TIMEOUT_MS / 1000) + 120;
const PANEL_MIN_GAP_MS = 10 * 60_000;
const NUDGE_GAP_MS = 20_000;
const FIRST_RUN_DELAY_MS = 2 * 60_000;
/** Each pass is one cheap probe through the agent; this is also the finest grain of the retry waits. */
const INTERVAL_MS = 10 * 60_000;
/** A recorded "restarting" is shown as failed this long after the verify window if nothing settled it (agent unreachable). */
const VIEW_GRACE_MS = 60_000;
const IN_FLIGHT_PHASES = new Set(["queued", "pulling", "recreating"]);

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
  /** The background run a manual refresh started (tests await it; production ignores it). */
  private pending: Promise<ConvergeOutcome> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly redis: RedisService,
    private readonly agentWs: AgentWsServer,
    private readonly update: UpdateService,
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
   */
  async refreshNow(): Promise<RefreshNowStatus> {
    if (this.running) return "in-progress";
    const own = appVersion();
    const now = Date.now();
    const rec = await this.readRecord();
    if (rec && rec.target === own && (rec.phase === "running" || rec.phase === "restarting")) {
      const since = Date.parse((rec.phase === "running" ? rec.startedAt : rec.scheduledAt) ?? "");
      const limit = rec.phase === "running" ? RUNNING_STALE_MS : VERIFY_WINDOW_MS + VIEW_GRACE_MS;
      if (Number.isFinite(since) && now - since < limit) return "in-progress";
    }
    const pre = await this.preconditions();
    if (!pre.ok) {
      await this.writeRecord(blockAttempt(freshRecord(own, now, true), pre.reason));
      return "unavailable";
    }
    const info = await this.readInfo();
    if (info?.present && info.version && !isBehind(own, info.version) && !isBehind(own, pre.local.agentVersion) && now - Date.parse(info.checkedAt) < PANEL_MIN_GAP_MS) {
      return "current";
    }
    await this.writeRecord({ ...freshRecord(own, now, true), phase: "running" });
    this.pending = this.reconcile(true);
    void this.pending.catch(() => undefined);
    return "started";
  }

  /** Resolves when the run a manual refresh started is over (tests). */
  async settled(): Promise<ConvergeOutcome | null> {
    return this.pending ? this.pending : null;
  }

  /** What the panel shows about the update helper. Reads only Redis, never docker. */
  async view(): Promise<UpdaterView> {
    const own = appVersion();
    const [info, stored] = await Promise.all([this.readInfo(), this.readRecord()]);
    const rec = stored && stored.target === own ? stored : null;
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
    // A refresh that could not start (agent offline...) is worth showing even though no probe ever read the helper.
    if (!info || !info.present) return rec?.phase === "blocked" ? { ...empty, reason: rec.reason, detail: rec.detail } : empty;
    const behind = isBehind(own, info.version);
    const base: UpdaterView = { ...empty, version: info.version, behind };
    if (!behind) return { ...base, state: info.version ? "current" : "unknown" };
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
        return failedView("agent_error", "the refresh did not finish in time");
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

  /** One pass. Never throws; the outcome is for logs and tests. Concurrent calls collapse into one. */
  async reconcile(manual = false): Promise<ConvergeOutcome> {
    if (this.running) return "current";
    this.running = true;
    try {
      return await this.run(manual);
    } catch (e) {
      this.logger.warn(`stack converge failed: ${String((e as Error)?.message ?? e)}`);
      return "error";
    } finally {
      this.running = false;
    }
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
   * A pass that could not start. The panel says why whenever the helper is known to lag (a background pass for a helper
   * that is current stays quiet); an attempt that is waiting for its verdict is never overwritten by it.
   */
  private async stop(outcome: ConvergeOutcome, reason: ConvergeReason, manual: boolean): Promise<ConvergeOutcome> {
    const own = appVersion();
    const stored = await this.readRecord();
    const prior = stored && stored.target === own ? stored : null;
    if (!manual && prior && (prior.phase === "running" || prior.phase === "restarting")) return outcome;
    const info = await this.readInfo();
    if (manual || (info?.present && isBehind(own, info.version))) {
      await this.writeRecord(blockAttempt(prior ?? freshRecord(own, Date.now(), manual), reason));
    }
    return outcome;
  }

  private async run(manual: boolean): Promise<ConvergeOutcome> {
    const pre = await this.preconditions();
    if (!pre.ok) return this.stop(pre.outcome, pre.reason, manual);
    const local = pre.local;

    const own = appVersion();
    const project = hubComposeProject();

    let probe: StackProbe;
    try {
      const r = await this.agentWs.sendCommand(local.id, buildProbeScript(project), "deploy", PROBE_TIMEOUT_MS);
      probe = parseProbeOutput(r.output);
    } catch (e) {
      this.logger.warn(`could not inspect the updater through the local agent: ${String((e as Error)?.message ?? e)}`);
      return this.stop("probe-failed", "probe_failed", manual);
    }
    await this.saveProbe(probe);

    const decision = decideConverge({ own, updaterVersion: probe.version, updaterPresent: probe.present, agentVersion: local.agentVersion }, isBehind);
    const behind = decision.refreshUpdater || decision.refreshAgent;

    const stored = await this.readRecord();
    const prior = stored && stored.target === own ? stored : null;
    // The probe removes an exited helper after reading it: keep what it said until the attempt is judged.
    const helper: HelperTrace | null = probe.helper ?? prior?.helper ?? null;
    const plan = planConverge({ own, status: behind ? "behind" : "current", record: prior, helper, now: Date.now(), manual });
    if (plan.action === "none") {
      if (stored) await this.redis.del(CONVERGE_RECORD_KEY).catch(() => undefined);
      return "current";
    }
    if (plan.action === "wait") {
      await this.writeRecord({ ...plan.record, helper });
      return plan.why === "gave-up" ? "gave-up" : "waiting";
    }

    // The attempt: record it first (a crash mid-way is judged by the clock), then do it.
    let rec: ConvergeRecord = { ...plan.record, helper: null };
    await this.writeRecord(rec);

    // Never mid-job: an update that is queued/pulling/recreating owns the stack; the lock (also held for the recreate
    // window below) makes the check-and-take atomic against a click on "Update now".
    if (IN_FLIGHT_PHASES.has(mapStatus(await this.redis.get(UPDATE_STATUS_KEY)).phase)) {
      await this.writeRecord(blockAttempt(rec, "update_in_progress"));
      return "update-in-progress";
    }
    if (!(await this.redis.firstInWindow(UPDATE_LOCK_KEY, LOCK_OPERATION_S))) {
      await this.writeRecord(blockAttempt(rec, "update_in_progress"));
      return "update-in-progress";
    }

    let scheduled = false;
    try {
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
      const refresh = {
        project,
        version: own,
        refreshUpdater,
        refreshAgent,
        updaterDigest: entry?.imageDigests?.updater,
        agentDigest: refreshAgent ? agentDigest : undefined,
        // The host files are applied for a lagging updater only: that is the install whose checkout predates them.
        hostFilesDigest: refreshUpdater ? entry?.hostFilesDigest : undefined,
      };
      const r = await this.agentWs.sendCommand(local.id, buildRefreshScript(refresh), "deploy", REFRESH_TIMEOUT_MS);
      const res = parseRefreshOutput(r.exitCode, r.output);
      if (!res.ok) {
        const reason = reasonOfRefresh(res);
        this.logger.warn(`updater refresh to ${own} did not start (${reason}): ${res.detail ?? res.error ?? "unknown"}`);
        await this.writeRecord(failAttempt(rec, Date.now(), reason, res.detail ?? res.error));
        return "failed";
      }
      scheduled = true;
      // The helper is running now: the lock only has to cover its delay + recreate from here on.
      await this.redis.expire(UPDATE_LOCK_KEY, LOCK_HOLD_S).catch(() => undefined);
      rec = markRestarting(rec, Date.now(), res.hostFiles === "failed" ? `the release's compose and scripts were not applied${res.hostFilesDetail ? `: ${res.hostFilesDetail}` : ""}` : null);
      await this.writeRecord(rec);
      this.logger.log(`refreshing ${plannedServices(refresh).join(" + ")} to ${own} through the local agent${res.hostFiles ? ` (host files: ${res.hostFiles})` : ""}`);
      await this.audit.log({
        actor: "system",
        action: "instance_update.stack_converge",
        target: local.id,
        meta: { version: own, services: res.scheduled, hostFiles: res.hostFiles, attempt: rec.attempts + 1, manual },
      });
      this.armVerify();
      return "scheduled";
    } catch (e) {
      this.logger.warn(`updater refresh failed: ${String((e as Error)?.message ?? e)}`);
      await this.writeRecord(failAttempt(rec, Date.now(), "agent_error", "the local agent did not complete the refresh")).catch(() => undefined);
      return "failed";
    } finally {
      // Hold the lock through the recreate window after a successful start (shortened above); release it at once otherwise.
      if (!scheduled) await this.redis.del(UPDATE_LOCK_KEY).catch(() => undefined);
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
      };
    } catch {
      return null;
    }
  }

  /** Store what the probe saw. */
  private async saveProbe(probe: StackProbe): Promise<void> {
    const next: StoredInfo = { present: probe.present, version: probe.version, image: probe.image, checkedAt: new Date().toISOString() };
    await this.redis.set(INFO_KEY, JSON.stringify(next), INFO_TTL_S);
  }

  private async readRecord(): Promise<ConvergeRecord | null> {
    try {
      const raw = await this.redis.get(CONVERGE_RECORD_KEY);
      if (!raw) return null;
      const p = JSON.parse(raw) as Partial<Record<keyof ConvergeRecord, unknown>>;
      const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
      if (typeof p.target !== "string" || typeof p.phase !== "string" || !(PHASES as readonly string[]).includes(p.phase)) return null;
      const h = p.helper as Partial<HelperTrace> | null | undefined;
      return {
        target: p.target,
        attempts: typeof p.attempts === "number" && Number.isFinite(p.attempts) && p.attempts >= 0 ? Math.floor(p.attempts) : 0,
        phase: p.phase as ConvergePhase,
        startedAt: str(p.startedAt),
        scheduledAt: str(p.scheduledAt),
        lastAttemptAt: str(p.lastAttemptAt),
        nextAttemptAt: str(p.nextAttemptAt),
        reason: typeof p.reason === "string" && (CONVERGE_REASONS as readonly string[]).includes(p.reason) ? (p.reason as ConvergeReason) : null,
        detail: str(p.detail),
        helper: h && typeof h.status === "string" ? { status: h.status, exitCode: typeof h.exitCode === "number" ? h.exitCode : null, log: typeof h.log === "string" ? h.log : "" } : null,
        manual: p.manual === true,
      };
    } catch {
      return null;
    }
  }

  private async writeRecord(rec: ConvergeRecord): Promise<void> {
    await this.redis.set(CONVERGE_RECORD_KEY, JSON.stringify(rec), RECORD_TTL_S);
  }
}
