import { Inject, Injectable, Optional } from "@nestjs/common";
import { CutoverService } from "../../../cutover/cutover.service";
import { INPLACE_RUN_PORT, type InPlaceRunPort } from "../../../coolify-inplace/inplace-run";
import { containerName } from "../../../deploy/deploy-script";
import { NetProbe } from "../../../cutover/net-probe";
import type { DryRunItem, GateCheck, GateResult } from "../../core/dto";
import {
  STEP_HANDLERS,
  StepFailure,
  makeGate,
  type ActResult,
  type CompResult,
  type CompensateHow,
  type Observation,
  type RunSnapshot,
  type StepContext,
  type StepHandler,
  type StepHandlerRegistry,
} from "../../core/run-contract";
import { PostPonrRelease, type WorkerVerify } from "../import/baseline/post-ponr";
import { degradedItemRefs } from "../import/baseline/source-health";
import { degradedAtSourceHosts, excuseSwapVerify, excusedBoxHosts, excusedSwapHosts } from "./baseline-hosts";
import { CutoverStepBase } from "./cutover-step-base";
import { CutoverWorld, type OpApp, type ServerFacts, type SwapRow } from "./cutover-world.service";
import { forwardRecordOf, installForward, removeForward, FORWARD_FILE } from "./stale-dns-forward";
import { verifySwapHosts, type SwapVerify } from "./swap-runtime";
import { actionableEntries, capHosts, chk, compDate, earliestVerified, iso, type Entry } from "./run-cutover-logic";

/** How often the observe window re-verifies the hosts (and re-arms its timer). */
export const OBSERVE_CHECK_EVERY_MS = 5 * 60 * 1000;

export interface ObserveObs extends Observation {
  opId: string | null;
  topology: RunSnapshot["topology"];
  entries: Entry[];
  /** When the window opened (null = not yet), from the step's own compensation. */
  startedAt: Date | null;
  /** Crash/OOM episodes of the run's containers since the window opened. */
  crashes: number;
  /** Run containers left out of the crash watch because they were already degraded at the source (the health baseline, R28/R66). */
  baselineExcluded: number;
  swap: SwapRow | null;
  swapVerify: SwapVerify | null;
  /** The held workers' state once the window is open (null before, or when the run holds none). */
  workers: WorkerVerify | null;
  /** Hosts that do not answer healthily but whose app was already unhealthy at the source (R52): reported, never failed. */
  excused: string[];
  /** Hosts whose users got server errors through the window (see {@link erroringHosts}); null before the window opens or when the answers could not be read. */
  erroring: string[] | null;
}

/** At least this many answers in the window before a host's error share says anything (a handful of requests is noise). */
export const OBSERVE_ERRORS_MIN_REQUESTS = 20;
/** A host whose proxy answered at least this share of its requests with a server error (5xx) in the window is failing for its users. */
export const OBSERVE_ERRORS_MAX_SHARE = 0.25;

/**
 * The hosts whose users get server errors: through the window, at least {@link OBSERVE_ERRORS_MIN_REQUESTS} answers and at least
 * {@link OBSERVE_ERRORS_MAX_SHARE} of them 5xx. A host excused because its app was already unhealthy at the source is left out. This is what a
 * probe of `/` does not see: an app whose health page answers while every request that needs its database fails.
 */
export function erroringHosts(rows: ReadonlyArray<{ host: string; requests: number; s5xx: number }>, excused: readonly string[] = []): string[] {
  const skip = new Set(excused);
  return rows
    .filter((r) => !skip.has(r.host) && r.requests >= OBSERVE_ERRORS_MIN_REQUESTS && r.s5xx >= r.requests * OBSERVE_ERRORS_MAX_SHARE)
    .map((r) => r.host)
    .sort();
}

/** The hosts the window watches: the run's cutover rows (a move to another box), or the hosts the swap probe checks (a same-host switch). */
function watchedHosts(topology: RunSnapshot["topology"], entries: readonly Entry[], swapVerify: SwapVerify | null): string[] {
  return topology === "two-box" ? entries.filter((e) => e.state === "VERIFIED").map((e) => e.hostname) : Object.keys(swapVerify ?? {});
}

/** A VERIFIED host that still answers through the target with a valid certificate and a router (`needsDeploy` is the cutover probe's "router gone / unreachable" flag). */
export function hostHealthy(e: Entry): boolean {
  return e.state === "VERIFIED" && !e.needsDeploy && (e.certState === "ready" || e.challenge === "http01") && (e.dnsObserved === "target" || e.dnsObserved === "proxied" || e.dnsMode === "manual");
}

/**
 * OBSERVE: stay on watch after the point of no return for `observeMinutes` (default 30, 0 = skipped). Re-verifies the
 * hosts (cutover check / dark-free swap probe) every few minutes and watches the run's containers for crash and OOM
 * events. A violation fails the step (retryable: a retry opens a fresh window); the engine never reverses on its own.
 *
 * Judged against the SOURCE, not against perfection (R28/R66): an app that was already crashing or unhealthy when the run took
 * its health baseline is left out of the crash watch (and counted), so a container that never worked cannot fail the window.
 * Opening the window also releases what the run held back until after the point of no return (held workers start,
 * push-to-deploy is restored: see `import/baseline/post-ponr.ts`), and a reverse undoes that again.
 */
@Injectable()
export class ObserveHandler extends CutoverStepBase implements StepHandler<ObserveObs> {
  readonly key = "OBSERVE" as const;
  readonly kind = "timer" as const;
  readonly rollback = "LOSSY_AFTER_PONR" as const;

  constructor(
    @Inject(STEP_HANDLERS) registry: StepHandlerRegistry,
    private readonly cutover: CutoverService,
    readonly world: CutoverWorld,
    readonly net: NetProbe,
    @Optional() private readonly release?: PostPonrRelease,
    @Optional() @Inject(INPLACE_RUN_PORT) private readonly inPlace?: InPlaceRunPort,
  ) {
    super(registry);
  }

  /** The run's containers to watch for crashes: all of them, less the apps that were already degraded at the source. */
  private async watched(run: RunSnapshot, opId: string): Promise<{ names: string[]; excluded: number }> {
    const names = await this.world.opContainerNames(opId);
    const skip = degradedItemRefs(run.sourceBaseline);
    if (!skip.size) return { names, excluded: 0 };
    const drop = new Set((await this.world.opApps(opId)).filter((a) => a.itemRef && skip.has(a.itemRef)).map((a) => containerName({ id: a.appId })));
    return { names: names.filter((n) => !drop.has(n)), excluded: drop.size };
  }

  /**
   * The swap probe of the watched hosts, judged against the source: the run's cutover rows, or in an in-place run (which never makes
   * rows) the takeover's active hosts, each probed at the path Coolify routed it at, an app that was degraded at the source excused by its item.
   */
  private async probeSwap(ctx: StepContext, facts: ServerFacts, entries: readonly Entry[], apps: () => Promise<OpApp[]>): Promise<SwapVerify | null> {
    const run = ctx.run;
    const healthPath = run.options.healthPath ?? "/";
    if (!run.inPlace) return excuseSwapVerify(await verifySwapHosts(this, facts, actionableEntries(entries).map((e) => e.hostname), healthPath), run.sourceBaseline, entries, await apps());
    const st = await this.inPlace?.runState(ctx.actor.userId, run.id);
    const paths = new Map<string, string>();
    const owner: Array<{ hostname: string; applicationId: string }> = [];
    for (const i of st?.items ?? []) {
      if (i.skipped) continue;
      for (const d of i.domains) if (!paths.has(d.host)) { paths.set(d.host, d.path ?? healthPath); owner.push({ hostname: d.host, applicationId: i.itemRef }); }
    }
    const verify: SwapVerify = {};
    for (const path of new Set(paths.values())) Object.assign(verify, await verifySwapHosts(this, facts, [...paths].filter(([, p]) => p === path).map(([h]) => h).sort(), path));
    return excuseSwapVerify(verify, run.sourceBaseline, owner, owner.map((o) => ({ appId: o.applicationId, itemRef: o.applicationId })));
  }

  /** The watched hosts whose users get server errors since the window opened; null when the answers could not be read (never a pass or a fail). */
  private async erroring(serverId: string, hosts: readonly string[], since: Date, excused: readonly string[]): Promise<string[] | null> {
    try {
      return erroringHosts(await this.world.proxyAnswersSince(serverId, hosts, since), excused);
    } catch {
      return null;
    }
  }

  applicable(run: RunSnapshot): boolean {
    return run.options.observeMinutes > 0;
  }

  async dryRun(ctx: StepContext): Promise<DryRunItem[]> {
    return [{ code: "observe.dry.window", level: "info", params: { minutes: ctx.run.options.observeMinutes } }];
  }

  async observe(ctx: StepContext): Promise<ObserveObs> {
    const run = ctx.run;
    const opId = run.opId;
    const startedAt = compDate(ctx.step.compensation, "observeStartedAt");
    const base: ObserveObs = { opId, topology: run.topology, entries: [], startedAt, crashes: 0, baselineExcluded: 0, swap: null, swapVerify: null, workers: null, excused: [], erroring: null };
    if (!opId) return base;
    const view = await this.cutover.view(ctx.actor.userId, opId);
    const obs: ObserveObs = { ...base, entries: view.entries };
    if (startedAt) {
      const w = await this.watched(run, opId);
      obs.baselineExcluded = w.excluded;
      obs.crashes = await this.world.crashEventsSince(run.targetServerId, w.names, startedAt);
      obs.workers = (await this.release?.verify(ctx)) ?? null;
    }
    if (run.topology === "swap-proxy") {
      obs.swap = await this.world.getSwap(run.id, run.targetServerId);
      const facts = await this.world.serverFacts(run.targetServerId);
      if (startedAt && facts && obs.swap?.state === "LIVE") obs.swapVerify = await this.probeSwap(ctx, facts, view.entries, () => this.world.opApps(opId));
    }
    obs.excused = run.topology === "two-box" ? [...excusedBoxHosts(view.entries)] : excusedSwapHosts(obs.swapVerify);
    if (startedAt) obs.erroring = await this.erroring(run.targetServerId, watchedHosts(run.topology, view.entries, obs.swapVerify), startedAt, obs.excused);
    return obs;
  }

  preGate(ctx: StepContext): GateResult {
    const c = ctx.stepState("CUTOVER").status;
    return makeGate([chk("observe.cutover-passed", c === "PASSED" || c === "SKIPPED" ? "pass" : "fail", "observe.cutover-not-passed")]);
  }

  async act(ctx: StepContext, obs: ObserveObs): Promise<ActResult> {
    const run = ctx.run;
    const userId = ctx.actor.userId;
    const opId = obs.opId;
    if (!opId) throw new StepFailure("observe.import-op");
    const now = ctx.now();
    const minutes = run.options.observeMinutes;
    let startedAt = obs.startedAt;
    if (!startedAt || ctx.trigger === "retry") {
      // A retry after a violation opens a fresh window.
      startedAt = now;
      await ctx.recordCompensation({ observeStartedAt: iso(now) });
      if (!run.freezeEndedAt) {
        const at = run.topology === "swap-proxy" ? (obs.swap?.liveAt ?? null) : earliestVerified(obs.entries);
        if (at) await ctx.patchRun({ freezeEndedAt: at });
      }
      await ctx.emit({ stepKey: "OBSERVE", level: "info", code: "observe.started", params: { minutes } });
      const excluded = (await this.watched(run, opId)).excluded;
      if (excluded > 0) await ctx.emit({ stepKey: "OBSERVE", level: "info", code: "observe.baseline-excluded", params: { count: excluded } });
    }
    // R39: clients that still resolve the old server are forwarded to the new one until FINALIZE (written once per run, a retry keeps it)
    if (run.topology === "two-box" && !forwardRecordOf(ctx.step.compensation)) {
      const rec = await installForward(ctx, this.world, obs.entries, await this.world.opApps(opId));
      await ctx.recordCompensation({ forward: rec });
    }
    // after the point of no return Tugra is authoritative: start the held workers, restore push-to-deploy (once per window)
    // (a retry of the window starts the workers whose start failed once more)
    if (this.release && (compDate(ctx.step.compensation, "releasedAt") === null || ctx.trigger === "retry")) {
      if (await this.release.run(ctx, { retry: ctx.trigger === "retry" })) await ctx.recordCompensation({ releasedAt: iso(now) });
    }
    // a worker that did not come up is a failure of the window, never a silent gap: its jobs are not running anywhere
    const workers = (await this.release?.verify(ctx)) ?? null;
    if (workers && workers.failed.length > 0) {
      for (const name of workers.failed) await ctx.emit({ stepKey: "OBSERVE", level: "warn", code: "release.worker-failed", params: { name } });
      throw new StepFailure("observe.workers-not-running", { count: workers.failed.length, workers: workers.failed.slice(0, 10) }, true);
    }
    const windowEnd = new Date(startedAt.getTime() + minutes * 60_000);

    // Re-verify (a fresh read after the check, not the tick-start observation).
    let entries = obs.entries;
    let swapVerify = obs.swapVerify;
    if (run.topology === "two-box") {
      const verified = entries.filter((e) => e.state === "VERIFIED").map((e) => e.hostname);
      if (verified.length) entries = (await this.cutover.check(userId, opId, { hostnames: verified, ...(run.options.healthPath ? { healthPath: run.options.healthPath } : {}) }, { degradedAtSource: await degradedAtSourceHosts(this.world, opId, run.sourceBaseline, entries) })).entries;
    } else {
      const facts = await this.world.serverFacts(run.targetServerId);
      if (facts) swapVerify = await this.probeSwap(ctx, facts, entries, () => this.world.opApps(opId));
    }
    const crashes = await this.world.crashEventsSince(run.targetServerId, (await this.watched(run, opId)).names, startedAt);
    if (crashes > 0) throw new StepFailure("observe.crash-detected", { events: crashes }, true);
    const bad = run.topology === "two-box" ? entries.filter((e) => e.state !== "BLOCKED" && e.state !== "EXCLUDED" && e.state !== "ROLLED_BACK" && !hostHealthy(e)).map((e) => e.hostname) : Object.entries(swapVerify ?? {}).filter(([, v]) => !v.ok).map(([h]) => h);
    if (bad.length > 0) throw new StepFailure("observe.host-unhealthy", { hosts: capHosts(bad) }, true);
    // an app can answer its health page and still fail every request that needs its database: its users' errors are watched too
    const errs = await this.erroring(run.targetServerId, watchedHosts(run.topology, entries, swapVerify), startedAt, run.topology === "two-box" ? [...excusedBoxHosts(entries)] : excusedSwapHosts(swapVerify));
    if (errs && errs.length > 0) throw new StepFailure("observe.app-errors", { hosts: capHosts(errs) }, true);

    if (now >= windowEnd) {
      if (workers && workers.starting.length === 0) return { outcome: "done" };
      if (!workers) return { outcome: "done" };
      // the window itself is over, a held worker is still building or starting: look again soon (a start that fails is caught above)
      const soon = new Date(now.getTime() + OBSERVE_CHECK_EVERY_MS);
      return { outcome: "wait", wait: { kind: "timer", notBefore: iso(soon), code: "observe.workers-starting", params: { count: workers.starting.length, workers: workers.starting.slice(0, 10) } } };
    }
    const next = new Date(Math.min(windowEnd.getTime(), now.getTime() + OBSERVE_CHECK_EVERY_MS));
    return { outcome: "wait", wait: { kind: "timer", notBefore: iso(next), code: "observe.window-open", params: { windowEndsAt: iso(windowEnd), minutes } } };
  }

  postGate(ctx: StepContext, obs: ObserveObs): GateResult {
    if (!obs.startedAt) return makeGate([chk("observe.window", "fail", "observe.window-not-started")]);
    const end = obs.startedAt.getTime() + ctx.run.options.observeMinutes * 60_000;
    const checks: GateCheck[] = [chk("observe.window", ctx.now().getTime() >= end ? "pass" : "fail", "observe.window-open", { params: { windowEndsAt: iso(new Date(end)) } })];
    checks.push(chk("observe.crashes", obs.crashes === 0 ? "pass" : "fail", "observe.crash-detected", { params: { events: obs.crashes }, evidence: "hub-verified" }));
    if (obs.topology === "two-box") {
      const bad = obs.entries.filter((e) => e.state !== "BLOCKED" && e.state !== "EXCLUDED" && e.state !== "ROLLED_BACK" && !hostHealthy(e));
      checks.push(chk("observe.hosts", bad.length === 0 ? "pass" : "fail", "observe.host-unhealthy", { params: { hosts: capHosts(bad.map((e) => e.hostname)) }, evidence: "hub-verified" }));
    } else {
      const bad = Object.entries(obs.swapVerify ?? {}).filter(([, v]) => !v.ok);
      const unknown = obs.swap?.state === "LIVE" && obs.swapVerify === null;
      checks.push(chk("observe.hosts", unknown ? "unknown" : bad.length === 0 ? "pass" : "fail", "observe.host-unhealthy", { params: { hosts: capHosts(bad.map(([h]) => h)) }, evidence: "hub-verified" }));
    }
    if (obs.erroring && obs.erroring.length > 0) checks.push(chk("observe.app-errors", "fail", "observe.app-errors", { params: { hosts: capHosts(obs.erroring) }, evidence: "hub-verified" }));
    if (obs.excused.length) checks.push(chk("observe.hosts-pre-existing", "warn", "observe.host-pre-existing", { params: { hosts: capHosts(obs.excused) }, evidence: "source-api-reported" }));
    if (obs.workers) {
      const w = obs.workers;
      if (w.failed.length) checks.push(chk("observe.workers", "fail", "observe.workers-not-running", { params: { count: w.failed.length, workers: w.failed.slice(0, 10) }, evidence: "hub-verified" }));
      else if (w.starting.length) checks.push(chk("observe.workers", "fail", "observe.workers-starting", { params: { count: w.starting.length, workers: w.starting.slice(0, 10) }, evidence: "hub-verified" }));
      else checks.push(chk("observe.workers", "pass", "observe.workers-running", { params: { count: w.running }, evidence: "hub-verified" }));
    }
    return makeGate(checks);
  }

  /** Watching changes nothing: the CUTOVER step owns the reverse. What the window released goes back: workers stop, push-to-deploy is switched off again, the old server's forward is removed. */
  async compensate(ctx: StepContext, how: CompensateHow): Promise<CompResult> {
    if (how !== "reverse") return { outcome: "nothing-to-do" };
    // the forward goes first: once the source serves its hosts again, the old server must not send them to the new one
    const fwd = forwardRecordOf(ctx.step.compensation);
    if (fwd && fwd.servers.length) {
      const failed = await removeForward(this.world, fwd);
      if (failed.length) return { outcome: "failed", code: "observe.reverse-forward-failed", params: { count: failed.length, file: FORWARD_FILE } };
    }
    if (!this.release) return { outcome: fwd && fwd.servers.length ? "done" : "nothing-to-do" };
    const r = await this.release.undo(ctx);
    if (r.failed > 0) return { outcome: "failed", code: "observe.reverse-release-failed", params: { count: r.failed } };
    return { outcome: r.changed > 0 || (fwd && fwd.servers.length) ? "done" : "nothing-to-do" };
  }
}
