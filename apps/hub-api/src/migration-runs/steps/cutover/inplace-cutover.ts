/**
 * CUTOVER of an in-place takeover run (Coolify hub takeover, lane F inside the guided run). The data was never copied and nothing was built,
 * so what is left is taking the ports: the takeover service switches the apps that share data with Coolify's copy, puts Coolify's
 * certificates in place as a short fallback, stops Coolify's proxy and starts Tugra's on :80/:443, checks every domain again, and then
 * works on a NEW Let's Encrypt certificate per domain. This step drives that and keeps the run's swap record (`MigrationRunSwap`) in step
 * with it, so OBSERVE and FINALIZE read the same facts they read for the classic swap.
 *
 * Reversible by design: Coolify's containers, images and volumes are only stopped and started, so "reverse" and "abort" are the same
 * give-back and lose nothing. That is why no point of no return is marked here (it would only add a data-loss acknowledgement to an undo that
 * loses none). Codes + params only.
 */
import { Inject, Injectable, Optional } from "@nestjs/common";
import { certDone } from "@tugra/shared";
import { IMPORT_STEPS_PORT, type ImportStepsPort } from "../import/import-ports";
import { PostPonrRelease } from "../import/baseline/post-ponr";
import type { GateCheck, GateResult, StepApprovalRecord } from "../../core/dto";
import { RunLeaseLostError, StepFailure, makeGate, type ActResult, type CompResult, type CompensateHow, type StepContext } from "../../core/run-contract";
import { INPLACE_RUN_PORT, type InPlaceRunPort, type RunTakeoverState } from "../../../coolify-inplace/inplace-run";
import { approvalValid, chk, iso, webhookRepointChecks } from "./run-cutover-logic";
import { CutoverWorld, type GitWebhookApp, type SwapRow } from "./cutover-world.service";
import { ambiguousRoute } from "../../../coolify-inplace/inplace-plan";
import { CUTOVER_FAILURE, INPLACE_CERT_DEADLINE_MS, dbFailureParams, dbLoginBlock, dbSpecBlock, INPLACE_POLL_MS, INPLACE_VERIFY_DEADLINE_MS, activeHosts, activeRefs, afterSwapFindings, isCleanPutBack, planDrift, refusalOf, staleWorkers } from "../inplace/inplace-run-logic";

/** What this step reads of CUTOVER's observation (the handler's own type extends it). */
export interface InPlaceCutoverObs {
  opId: string | null;
  servers: ReadonlyArray<{ serverId: string; name: string; acmeEmailOk: boolean }>;
  swap: SwapRow | null;
  inPlace?: RunTakeoverState | null;
  /** The taken-over git apps, read once the swap was made: their pushes still reach Coolify's webhook until the owner repoints it. */
  webhooks?: readonly GitWebhookApp[];
}

const LIVE_FROM = ["PLANNED", "STOPPING_SOURCE_PROXY", "STARTING_TARGET_PROXY"] as const;
const UNDO_FROM = ["PLANNED", "STOPPING_SOURCE_PROXY", "STARTING_TARGET_PROXY", "LIVE", "REVERSING"] as const;
const SWAPPED_STATES: ReadonlySet<string> = new Set(["SWAPPED", "VERIFIED"]);

/**
 * When the first swap attempt began. `inPlaceSwapAt` is the LAST attempt (the certificate clock runs from it), so it cannot say whether the owner's
 * approval stood when the first one began; this stamp is never overwritten. A run that began before it only has the last stamp, which stands in.
 */
function firstSwapAtOf(comp: Readonly<Record<string, unknown>> | null | undefined): Date | null {
  const raw = typeof comp?.inPlaceFirstSwapAt === "string" ? comp.inPlaceFirstSwapAt : typeof comp?.inPlaceSwapAt === "string" ? comp.inPlaceSwapAt : null;
  const at = raw === null ? null : new Date(raw);
  return at !== null && Number.isFinite(at.getTime()) ? at : null;
}

/**
 * The owner's approval counts while its window is open, or (to try a refused swap again) when it was open as the first attempt began: one given
 * after that attempt is judged by its own window only, or an old stamp would keep an expired new approval alive.
 */
function approvedFor(approval: StepApprovalRecord | null, now: Date, firstSwapAt: Date | null): boolean {
  if (approvalValid(approval, now)) return true;
  return approval !== null && firstSwapAt !== null && Date.parse(approval.at) <= firstSwapAt.getTime() && approvalValid(approval, firstSwapAt);
}

@Injectable()
export class InPlaceCutover {
  constructor(
    @Inject(INPLACE_RUN_PORT) private readonly port: InPlaceRunPort,
    private readonly world: CutoverWorld,
    @Optional() @Inject(IMPORT_STEPS_PORT) private readonly importPort?: Pick<ImportStepsPort, "releaseHeldSettings" | "reholdSettings">,
    @Optional() @Inject(PostPonrRelease) private readonly release?: Pick<PostPonrRelease, "releaseAutoDeploy" | "reholdAutoDeploy">,
  ) {}

  /**
   * Tugra is authoritative: the swap was made AND every domain, certificate and database check passed, so the scheduled tasks and backup
   * schedules the import carried switched off run here from now on (once; a give-back switches them off again). Never at the bare swap: a
   * verify that fails puts the swap back and Coolify runs them again.
   */
  private async releaseSettings(ctx: StepContext): Promise<void> {
    const run = ctx.run;
    if (!run.opId || !this.importPort?.releaseHeldSettings || ctx.step.compensation?.inPlaceSettingsReleased === true) return;
    await ctx.assertLease();
    const r = await this.importPort.releaseHeldSettings(ctx.actor.userId, run.opId);
    await ctx.recordCompensation({ inPlaceSettingsReleased: true });
    if (r.tasks || r.backups) await ctx.emit({ stepKey: "CUTOVER", level: "info", code: "release.settings-on", params: { tasks: r.tasks, backups: r.backups } });
    if (r.failed) await ctx.emit({ stepKey: "CUTOVER", level: "warn", code: "release.settings-failed", params: { count: r.failed } });
  }

  /**
   * The same moment, for push-to-deploy: the apps whose switch IMPORT turned off (own and inherited ids) deploy a push here from now on. An in-place
   * run marks no point of no return, so the release that does this for a classic run never gets to act. Once; a give-back switches them off again.
   */
  private async releaseAutoDeploy(ctx: StepContext): Promise<void> {
    if (!ctx.run.opId || !this.release || ctx.step.compensation?.inPlaceAutoDeployReleased === true) return;
    await this.release.releaseAutoDeploy(ctx);
    await ctx.recordCompensation({ inPlaceAutoDeployReleased: true });
  }

  /** Coolify serves again: the held apps' push-to-deploy goes back off, or a push would deploy on both sides. Idempotent. */
  private async reholdAutoDeploy(ctx: StepContext, force: boolean): Promise<void> {
    if (!ctx.run.opId || !this.release) return;
    if (!force && ctx.step.compensation?.inPlaceAutoDeployReleased !== true) return;
    const r = await this.release.reholdAutoDeploy(ctx).catch(() => ({ changed: 0, failed: 1 }));
    await ctx.recordCompensation({ inPlaceAutoDeployReleased: false });
    if (r.failed) await ctx.emit({ stepKey: "CUTOVER", level: "warn", code: "release.auto-deploy-rehold-failed", params: { count: r.failed } });
  }

  /** Coolify serves again (a put-back, by the owner or by itself): the carried jobs go back off, or they would run twice. Idempotent. */
  private async reholdSettings(ctx: StepContext, force = false): Promise<void> {
    const run = ctx.run;
    await this.reholdAutoDeploy(ctx, force);
    if (!run.opId || !this.importPort?.reholdSettings) return;
    if (!force && ctx.step.compensation?.inPlaceSettingsReleased !== true) return;
    const r = await this.importPort.reholdSettings(ctx.actor.userId, run.opId).catch(() => ({ tasks: 0, backups: 0, failed: 1 }));
    await ctx.recordCompensation({ inPlaceSettingsReleased: false });
    if (r.failed) await ctx.emit({ stepKey: "CUTOVER", level: "warn", code: "release.settings-rehold-failed", params: { count: r.failed } });
  }

  async state(ctx: StepContext): Promise<RunTakeoverState | null> {
    try {
      return await this.port.runState(ctx.actor.userId, ctx.run.id);
    } catch (e) {
      if (e instanceof RunLeaseLostError) throw e;
      if (refusalOf("cutover", e)) return null;
      throw e;
    }
  }

  // ───────────────────────────── gates ─────────────────────────────

  /** Taking the ports needs the owner's VERIFY approval and a takeover that passed its test; a swap that already started resumes without either. */
  preGate(ctx: StepContext, obs: InPlaceCutoverObs): GateResult {
    const st = obs.inPlace ?? null;
    const verify = ctx.stepState("VERIFY");
    const committed = st !== null && st.status !== "PLANNED" && st.status !== "TESTING";
    const checks: GateCheck[] = [chk("cutover.import-op", obs.opId ? "pass" : "fail", "cutover.import-op")];
    if (!committed) {
      checks.push(chk("cutover.verify-passed", verify.status === "PASSED" ? "pass" : "fail", "cutover.verify-not-passed"));
      // a swap that was refused before anything stopped is tried again on the approval that stood as it began: the retry compares the plan again (drift pending) before it acts
      const retryOfRefused = ctx.step.compensation?.inPlaceDriftPending === true && st?.status === "TESTING";
      checks.push(chk("cutover.approval", (retryOfRefused ? approvedFor(verify.approval, ctx.now(), firstSwapAtOf(ctx.step.compensation)) : approvalValid(verify.approval, ctx.now())) ? "pass" : "fail", verify.approval ? "cutover.approval-expired" : "cutover.approval-missing"));
      checks.push(chk("cutover.inplace-tested", st?.status === "TESTING" && st.gate.ok ? "pass" : "fail", "cutover.inplace-not-tested", { evidence: "hub-verified" }));
    }
    // a new certificate needs the server's ACME email: asked for up front, never discovered after Coolify's proxy is stopped
    for (const s of obs.servers.filter((x) => x.serverId === ctx.run.targetServerId)) {
      checks.push(chk("cutover.acme-email", s.acmeEmailOk ? "pass" : "unknown", "cutover.acme-email", { ownerInput: "acmeEmail", evidence: "hub-verified" }));
    }
    return makeGate(checks);
  }

  postGate(obs: InPlaceCutoverObs): GateResult {
    const st = obs.inPlace ?? null;
    if (!st) return makeGate([chk("cutover.swap", "fail", "cutover.swap-not-live")]);
    const checks: GateCheck[] = [chk("cutover.swap", SWAPPED_STATES.has(st.status) ? "pass" : "fail", "cutover.swap-not-live", { evidence: "hub-verified" }), chk("cutover.inplace-verified", st.verified ? "pass" : "fail", "cutover.inplace-not-verified", { evidence: "hub-verified" })];
    for (const i of st.items) {
      if (i.skipped) continue;
      for (const d of i.domains) checks.push(chk("cutover.host", d.finalCheck === "ok" && certDone(d.cert) ? "pass" : "fail", "cutover.host-not-verified", { subject: d.host, params: { check: d.finalCheck, cert: d.cert }, evidence: "hub-verified" }));
    }
    // which push path is live, per git app: Coolify's webhook, until the owner points it at Tugra (a warning, never a failure)
    if (obs.webhooks?.length) checks.push(...webhookRepointChecks(obs.webhooks, this.world.hubPublicUrl() ?? "", true));
    return makeGate(checks);
  }

  // ───────────────────────────── act ─────────────────────────────

  async act(ctx: StepContext, obs: InPlaceCutoverObs): Promise<ActResult> {
    const run = ctx.run;
    const userId = ctx.actor.userId;
    let st = obs.inPlace ?? null;
    if (!st) throw new StepFailure("cutover.inplace-not-tested", {}, false);
    // when the ports were taken (a swap made in this very call counts from now, not from an earlier try the step remembers)
    let swappedNow = false;
    let swapRow = obs.swap;

    // A swap that failed and was put back cleanly can be tried again: Coolify serves as before, nothing was lost. The retry plans and tests the
    // takeover again (the dark test is what the swap rests on), and goes on only with the owner's VERIFY approval still standing, the fresh test passed
    // and the fresh plan still being what the owner reviewed: the approval was bound to the first takeover, so a new one that leaves an app out or
    // serves other domains is refused and given back (a transient failure of the app's adoption must never take a site's address away).
    const driftRefused = ctx.step.compensation?.inPlaceDriftRefused === true;
    // A takeover planned before apps with no domain took part (a live run waiting at VERIFY when this was deployed) left them out: nothing was switched,
    // so it is planned again with them in, and the same drift check below tells the owner what the new plan has that they never reviewed. A plan that
    // was being compared when the step stopped (not tested yet, a failed try) is compared the next time too: the swap never rests on an unchecked plan.
    const stale = st.status === "TESTING" && staleWorkers(st).length > 0;
    const driftPending = ctx.step.compensation?.inPlaceDriftPending === true && st.status === "TESTING";
    // the passes of the dark test expire: the owner's go-ahead may come long after them, and the swap then asks for the test again (against the same reviewed plan)
    // ...and so does a takeover with a Coolify answer never read (a legacy run waiting at CUTOVER): testing again is what reads it, under the same approval
    const retest = st.status === "TESTING" && !st.gate.ok && (st.gate.code === "not_tested" || st.gate.code === "no_baseline");
    if (((isCleanPutBack(st) || (st.status === "GIVEN_BACK" && driftRefused)) && ctx.trigger === "retry") || stale || driftPending || retest) {
      const verify = ctx.stepState("VERIFY");
      if (verify.status !== "PASSED") throw new StepFailure("cutover.verify-not-passed", {}, false);
      // the owner's "Try again" is the go-ahead for the same reviewed plan (the drift check below refuses any other): an approval that stood when the first
      // swap began stays good for its clean put-back, so a fix that takes longer than the approval window never strands the run
      if (!approvedFor(verify.approval, ctx.now(), firstSwapAtOf(ctx.step.compensation))) throw new StepFailure(verify.approval ? "cutover.approval-expired" : "cutover.approval-missing", {}, false);
      // the hosts the reviewed takeover served, remembered from the first retry on (a refused plan is given back and must not become the reference)
      const kept = ctx.step.compensation?.inPlaceReviewedHosts;
      const reviewedHosts = Array.isArray(kept) ? (kept as unknown[]).map(String) : activeHosts(st);
      const keptApps = ctx.step.compensation?.inPlaceReviewedApps;
      const reviewedApps = Array.isArray(keptApps) ? (keptApps as unknown[]).map(String) : activeRefs(st);
      if (!Array.isArray(kept) || !Array.isArray(keptApps) || !driftPending) await ctx.recordCompensation({ inPlaceReviewedHosts: reviewedHosts, inPlaceReviewedApps: reviewedApps, inPlaceDriftPending: true });
      await ctx.assertLease();
      try {
        st = await this.port.runPrepare(ctx.actor.userId, { runId: run.id, serverId: run.targetServerId, opId: run.opId as string, rebuild: run.options.rebuild ?? [] });
      } catch (e) {
        if (e instanceof RunLeaseLostError) throw e;
        const r = refusalOf("cutover", e);
        if (!r) throw e;
        throw new StepFailure(r.code, r.params, r.retryable);
      }
      // a database whose login could not be matched to Coolify's: the swap does not start, nothing was stopped, and the owner can try again
      const dbLogin = dbLoginBlock(st);
      if (dbLogin) throw new StepFailure("cutover.inplace-db-login", { database: dbLogin.database, issue: dbLogin.issue }, true);
      const dbSpec = dbSpecBlock(st);
      if (dbSpec) throw new StepFailure("cutover.inplace-db-spec", { database: dbSpec.database, flags: dbSpec.flags, issue: dbSpec.issue }, true);
      if (st.status !== "TESTING" || !st.gate.ok || st.pending > 0) throw new StepFailure("cutover.inplace-not-tested", {}, true);
      const drift = planDrift(reviewedHosts, st, verify.approval?.acks ?? [], reviewedApps);
      if (drift.apps.length > 0 || drift.hosts.length > 0 || drift.added.length > 0) {
        // the new takeover is not what the owner approved: put it back so nothing waits half-tested, and let the owner try again or undo.
        // An app it now has that the reviewed one did not is told by name, once: the owner's "Try again" after reading it accepts the new plan.
        await ctx.recordCompensation({ inPlaceDriftRefused: true, inPlaceDriftPending: true, ...(drift.added.length > 0 ? { inPlaceReviewedApps: activeRefs(st) } : {}) });
        await ctx.assertLease();
        let back: RunTakeoverState | null;
        try {
          back = await this.port.runGiveBack(userId, run.id);
        } catch (e) {
          if (e instanceof RunLeaseLostError) throw e;
          throw new StepFailure("cutover.inplace-give-back-failed", {}, false);
        }
        if (back && back.status !== "GIVEN_BACK") throw new StepFailure("cutover.inplace-give-back-failed", { status: back.status }, false);
        throw new StepFailure("cutover.inplace-plan-changed", { apps: drift.apps.slice(0, 20).join(", ") || "-", hosts: drift.hosts.slice(0, 20).join(", ") || "-", added: drift.added.slice(0, 20).join(", ") || "-" }, true);
      }
      await ctx.recordCompensation({ inPlaceDriftPending: false, ...(driftRefused ? { inPlaceDriftRefused: false } : {}) });
      // the run's swap record was closed by the put-back: it starts over for this try
      if (obs.swap?.state === "REVERSED" && (await this.world.setSwapState(run.id, run.targetServerId, ["REVERSED"], "PLANNED"))) swapRow = { ...obs.swap, state: "PLANNED" };
    }

    if (st.status === "PLANNED" || st.status === "TESTING") {
      if (st.status !== "TESTING" || !st.gate.ok) throw new StepFailure("cutover.inplace-not-tested", {}, false);
      await ctx.recordCompensation({ inPlaceSwapAt: iso(ctx.now()), inPlaceFirstSwapAt: iso(firstSwapAtOf(ctx.step.compensation) ?? ctx.now()) });
      swappedNow = true;
      await ctx.assertLease();
      // the run's swap record first, then the takeover's swap: a crash in between leaves a record the reverse knows about
      let swap = swapRow ?? (await this.world.createSwap(run.id, run.targetServerId, st.proxy, st.bindBefore));
      if (swap.state === "PLANNED") {
        await this.world.setSwapState(run.id, run.targetServerId, ["PLANNED"], "STOPPING_SOURCE_PROXY");
        swap = { ...swap, state: "STOPPING_SOURCE_PROXY" };
      }
      if (!run.freezeStartedAt) await ctx.patchRun({ freezeStartedAt: ctx.now() });
      await ctx.emit({ stepKey: "CUTOVER", level: "info", code: "cutover.swap-planned", params: { image: st.proxy.image, restart: st.proxy.restartPolicy, hosts: st.items.filter((i) => !i.skipped).reduce((n, i) => n + i.domains.length, 0) } });
      try {
        st = await this.port.runSwap(userId, run.id);
      } catch (e) {
        if (e instanceof RunLeaseLostError) throw e;
        const r = refusalOf("cutover", e);
        if (!r) throw e;
        // refused before anything stopped: the retry compares the plan with the reviewed one again, and so may go on after the approval window
        if (r.retryable) await ctx.recordCompensation({ inPlaceDriftPending: true });
        throw new StepFailure(r.code, r.params, r.retryable);
      }
      if (SWAPPED_STATES.has(st.status)) {
        await this.world.setSwapState(run.id, run.targetServerId, LIVE_FROM, "LIVE");
        await ctx.emit({ stepKey: "CUTOVER", level: "info", code: "cutover.swap-live" });
      }
    }

    if (st.status === "SWAPPING" || st.status === "GIVING_BACK") throw new StepFailure("cutover.inplace-swap-interrupted", { status: st.status }, false);
    if (st.status === "GIVEN_BACK") {
      await this.reholdSettings(ctx);
      throw new StepFailure("cutover.inplace-reversed", {}, false);
    }
    if (st.status === "FAILED") {
      await this.world.setSwapState(run.id, run.targetServerId, UNDO_FROM, "REVERSED").catch(() => undefined);
      await this.reholdSettings(ctx);
      throw new StepFailure(st.failureCode ? CUTOVER_FAILURE[st.failureCode] : "cutover.inplace-swap-interrupted", dbFailureParams(st), isCleanPutBack(st));
    }

    const comp = ctx.step.compensation;
    // a retry is the owner asking for another go: it also starts the certificate clock over (one attempt per domain is about a minute, so an old
    // swap would otherwise run out of time after the first). Remembered, because only the first drive of a retry carries the trigger and a busy
    // takeover must not lose it on the next poll.
    const retryNow = ctx.trigger === "retry" && st.status === "SWAPPED";
    const retryPending = comp?.inPlaceRetryPending === true;
    if (retryNow && !retryPending) await ctx.recordCompensation({ inPlaceRetryPending: true, inPlaceRetryAt: iso(ctx.now()) });
    const retryAt = retryNow && !retryPending ? ctx.now().getTime() : Date.parse(typeof comp?.inPlaceRetryAt === "string" ? comp.inPlaceRetryAt : "") || 0;
    const swapAt = swappedNow ? ctx.now().getTime() : Date.parse(typeof comp?.inPlaceSwapAt === "string" ? comp.inPlaceSwapAt : "") || ctx.now().getTime();
    const since = Math.max(swapAt, retryAt);
    const age = ctx.now().getTime() - since;

    // SWAPPED or VERIFIED: re-check every domain and work on the new certificates (a few per call)
    if (st.status === "SWAPPED") {
      await ctx.assertLease();
      try {
        st = await this.port.runVerify(userId, run.id, { retry: retryNow || retryPending });
      } catch (e) {
        if (e instanceof RunLeaseLostError) throw e;
        const r = refusalOf("cutover", e);
        // the sweeper (or another call) is working on it: look again on the next tick
        if (r && r.code === "cutover.inplace-refused" && r.params.reason === "takeover-busy") return { outcome: "continue", pollAfterMs: INPLACE_POLL_MS };
        // the agent restarted or dropped for a moment: the takeover is healthy and its own timer keeps working, so the step waits for it up to the same deadline (said once, not every poll)
        if (r && r.code === "cutover.inplace-refused" && r.params.reason === "takeover-server-offline" && age <= INPLACE_CERT_DEADLINE_MS) {
          if (comp?.inPlaceOfflineNoted !== true) {
            await ctx.recordCompensation({ inPlaceOfflineNoted: true });
            await ctx.emit({ stepKey: "CUTOVER", level: "warn", code: "cutover.inplace-agent-offline", params: { minutes: Math.round(INPLACE_CERT_DEADLINE_MS / 60_000) } });
          }
          return { outcome: "continue", pollAfterMs: INPLACE_POLL_MS };
        }
        if (!r) throw e;
        throw new StepFailure(r.code, r.params, r.retryable);
      }
      // the pass ran: the retry's new attempts were given, and an offline note no longer holds
      if (retryNow || retryPending || comp?.inPlaceOfflineNoted === true) await ctx.recordCompensation({ inPlaceRetryPending: false, inPlaceOfflineNoted: false });
    }
    // the verify put the swap back by itself (a domain, certificate or database check failed): Coolify serves and runs its jobs again
    if (st.status === "GIVEN_BACK" || st.status === "FAILED") await this.reholdSettings(ctx);
    const found = afterSwapFindings(st);
    // the ports were found lost: nothing below completes the step, whatever the domains passed before (Coolify's proxy may be serving them)
    if (st.failureCode === "swap_lost" || st.failureCode === "route_ambiguous" || st.failureCode === "baseline_missing") throw new StepFailure(CUTOVER_FAILURE[st.failureCode], dbFailureParams(st), true);
    // a takeover made before routes were told apart may serve one hostname at two paths: its passes stood for one look per hostname, so it does not complete
    if (ambiguousRoute(st.items.map((i) => ({ state: (i.skipped ? "skipped" : "prepared") as "skipped" | "prepared", itemRef: i.itemRef, domains: i.domains })))) throw new StepFailure(CUTOVER_FAILURE.route_ambiguous, dbFailureParams(st), true);
    // the freeze ends only when every active host has passed its check through Tugra's own proxy: one still pending is not served yet
    const notPassed = st.status === "SWAPPED" || st.status === "VERIFIED" ? found.unverified : found.checkFailed;
    if (notPassed.length === 0 && !run.freezeEndedAt) await ctx.patchRun({ freezeEndedAt: ctx.now() });
    if (st.verified) {
      await this.releaseSettings(ctx);
      await this.releaseAutoDeploy(ctx);
      return { outcome: "done" };
    }

    if (notPassed.length > 0 && age > INPLACE_VERIFY_DEADLINE_MS) throw new StepFailure("cutover.inplace-host-not-verified", { hosts: [...new Set(notPassed)].slice(0, 20), minutes: Math.round(INPLACE_VERIFY_DEADLINE_MS / 60_000) }, true);
    if (st.failureCode && st.failureCode !== "fallback_overdue") throw new StepFailure(CUTOVER_FAILURE[st.failureCode], dbFailureParams(st), true);
    // attempts used up (or the deadline passed): Coolify's certificate stays on those domains and the owner decides; never a quiet stop
    if ((!st.certWorkLeft && found.noCert.length > 0) || age > INPLACE_CERT_DEADLINE_MS) throw new StepFailure("cutover.inplace-certs-pending", { domains: found.noCert.slice(0, 20) }, true);
    return { outcome: "continue", pollAfterMs: INPLACE_POLL_MS };
  }

  // ───────────────────────────── compensate ─────────────────────────────

  /** Abort and reverse are the same give-back: Tugra's proxy and copies stop, Coolify's containers and proxy start as they were. Idempotent. */
  async compensate(ctx: StepContext, how: CompensateHow): Promise<CompResult> {
    if (how === "cleanup") return { outcome: "nothing-to-do" };
    const run = ctx.run;
    let st: RunTakeoverState | null;
    try {
      await ctx.assertLease();
      st = await this.port.runGiveBack(ctx.actor.userId, run.id);
    } catch (e) {
      if (e instanceof RunLeaseLostError) throw e;
      return { outcome: "failed", code: "cutover.inplace-give-back-failed" };
    }
    if (!st) return { outcome: "nothing-to-do" };
    if (st.status !== "GIVEN_BACK") return { outcome: "failed", code: "cutover.inplace-give-back-failed", params: { status: st.status } };
    await this.world.setSwapState(run.id, run.targetServerId, UNDO_FROM, "REVERSED").catch(() => undefined);
    // Coolify runs its tasks and backups again and deploys a push again: the carried jobs and the held push-to-deploy go back off (they would run twice)
    await this.reholdSettings(ctx, true);
    await ctx.emit({ stepKey: "CUTOVER", level: "info", code: "cutover.swap-reversed" });
    return { outcome: "done" };
  }
}
