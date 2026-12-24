import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { CutoverService } from "../../../cutover/cutover.service";
import type { ApprovalBinding, DryRunItem, GateCheck, GateResult } from "../../core/dto";
import {
  RunLeaseLostError,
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
import { CutoverStepBase } from "./cutover-step-base";
import { CutoverWorld, type SwapRow } from "./cutover-world.service";
import { FORWARD_FILE, forwardRecordOf, removeForward } from "./stale-dns-forward";
import { shownNames, sourceLeftOff, type SourceLeftOff } from "./source-left-off";
import { capHosts, chk, earliestVerified, finalizeBindingHash, hasLoweredUnflippedTtl, type Entry } from "./run-cutover-logic";

export interface FinalizeObs extends Observation {
  opId: string | null;
  topology: RunSnapshot["topology"];
  entries: Entry[];
  tokenActive: boolean;
  swap: SwapRow | null;
  /** The held workers' state (null when the run holds none or cannot say). */
  workers: WorkerVerify | null;
  /** Coolify's auto-deploy of the moved apps: off since the freeze, or still on because it could not be switched off. */
  sourceAutoDeploy: Pick<SourceLeftOff, "autoDeployOff" | "autoDeployOn">;
}

/**
 * FINALIZE: close the migration. Restores each verified host's original TTL (`cutover.finalize`), revokes the op's
 * migration token and stamps the end of the downtime window. With `manualFinalize` it first waits for a typed approval.
 * Benign and irreversible: nothing here can be undone, and nothing here touches traffic.
 */
@Injectable()
export class FinalizeHandler extends CutoverStepBase implements StepHandler<FinalizeObs> {
  readonly key = "FINALIZE" as const;
  readonly kind = "auto" as const;
  readonly rollback = "IRREVERSIBLE" as const;
  private readonly logger = new Logger(FinalizeHandler.name);

  constructor(
    @Inject(STEP_HANDLERS) registry: StepHandlerRegistry,
    private readonly cutover: CutoverService,
    private readonly world: CutoverWorld,
    @Optional() private readonly release?: PostPonrRelease,
  ) {
    super(registry);
  }

  applicable(): boolean {
    return true;
  }

  async dryRun(ctx: StepContext): Promise<DryRunItem[]> {
    return [
      { code: ctx.run.topology === "two-box" ? "finalize.dry.restore-ttl" : "finalize.dry.no-dns", level: "info" },
      { code: "finalize.dry.revoke-token", level: "info" },
      ...(ctx.run.options.manualFinalize ? [{ code: "finalize.dry.manual-approval", level: "info" as const }] : []),
    ];
  }

  async observe(ctx: StepContext): Promise<FinalizeObs> {
    const run = ctx.run;
    const opId = run.opId;
    const base: FinalizeObs = { opId, topology: run.topology, entries: [], tokenActive: false, swap: null, workers: null, sourceAutoDeploy: { autoDeployOff: [], autoDeployOn: [] } };
    if (!opId) return base;
    const [view, tokenActive] = await Promise.all([this.cutover.view(ctx.actor.userId, opId), this.world.migrationTokenActive(opId)]);
    return { ...base, entries: view.entries, tokenActive, swap: run.topology === "swap-proxy" ? await this.world.getSwap(run.id, run.targetServerId) : null, workers: (await this.release?.verify(ctx)) ?? null, sourceAutoDeploy: await sourceLeftOff(ctx, this.world) };
  }

  async approvalBinding(ctx: StepContext, obs: FinalizeObs): Promise<ApprovalBinding | null> {
    if (!ctx.run.options.manualFinalize) return null;
    const verified = obs.entries.filter((e) => e.state === "VERIFIED").map((e) => e.hostname);
    return {
      inputHash: finalizeBindingHash({ runId: ctx.run.id, opId: obs.opId, verifiedHosts: verified }),
      ponr: false,
      confirm: "run-id",
      ttlSec: null,
      requiresDataRisk: false,
      ackable: [],
      requiredAcks: [],
      review: { hosts: verified.length, topology: obs.topology, tokenActive: obs.tokenActive },
    };
  }

  preGate(ctx: StepContext): GateResult {
    const o = ctx.stepState("OBSERVE").status;
    const c = ctx.stepState("CUTOVER").status;
    return makeGate([
      chk("finalize.cutover-passed", c === "PASSED" || c === "SKIPPED" ? "pass" : "fail", "finalize.cutover-not-passed"),
      chk("finalize.observe-passed", o === "PASSED" || o === "SKIPPED" ? "pass" : "fail", "finalize.observe-not-passed"),
    ]);
  }

  async act(ctx: StepContext, obs: FinalizeObs): Promise<ActResult> {
    const run = ctx.run;
    const opId = obs.opId;
    if (!opId) throw new StepFailure("finalize.import-op");
    // The measured end of the downtime window first (the run column is the engine's, this is the documented way to set it).
    if (!run.freezeEndedAt) {
      const at = run.topology === "swap-proxy" ? (obs.swap?.liveAt ?? null) : earliestVerified(obs.entries);
      if (at) await ctx.patchRun({ freezeEndedAt: at });
    }
    await ctx.assertLease();
    if (run.topology === "two-box") {
      const r = await this.cutover.finalize(ctx.actor.userId, opId, {});
      const restored = r.entries.filter((e) => e.finalizedAt !== null).length;
      await ctx.emit({ stepKey: "FINALIZE", level: "info", code: "finalize.ttl-restored", params: { hosts: restored } });
      // A host DNS_PREPARE lowered that never flipped (parked as BLOCKED, or left unflipped) is not VERIFIED, so `finalize` skips it.
      await ctx.assertLease();
      const unflipped = await this.cutover.restoreTtlsUnflipped(ctx.actor.userId, opId);
      if (unflipped > 0) await ctx.emit({ stepKey: "FINALIZE", level: "info", code: "finalize.ttl-restored-unflipped", params: { records: unflipped } });
      // R39: the old server stops forwarding the moved hosts (OBSERVE wrote the forward when its window opened)
      const fwd = forwardRecordOf(ctx.stepState("OBSERVE").compensation);
      if (fwd && fwd.servers.length) {
        const failed = await removeForward(this.world, fwd);
        if (failed.length) throw new StepFailure("finalize.forward-remove-failed", { count: failed.length, file: FORWARD_FILE }, true);
        await ctx.emit({ stepKey: "FINALIZE", level: "info", code: "finalize.forward-removed", params: { servers: fwd.servers.length } });
      }
    }
    const revoked = await this.world.revokeMigrationToken(opId, ctx.actor.userId);
    await ctx.emit({ stepKey: "FINALIZE", level: "info", code: revoked ? "finalize.token-revoked" : "finalize.token-already-revoked" });
    // The importer's automatic source tags (imported / coolify / dokploy / coolify-service) say nothing once the move is closed: off every app
    // this run's import ops created, the owner's own tags kept. Informational only, so best-effort: a failure is reported, never fails the step.
    await this.clearSourceTags(ctx, [opId, ...run.opHistory]);
    // What the run held back until after the point of no return is released here at the latest (OBSERVE does it when its window
    // opens; with the window skipped this is the first chance). Idempotent: a second release changes nothing and says nothing.
    await this.release?.run(ctx, { retry: ctx.trigger === "retry" });
    // the carried tasks and backups run here from the end of the move at the latest (also for a run that marked no point of no return)
    await this.release?.releaseSettings(ctx);
    return { outcome: "done" };
  }

  private async clearSourceTags(ctx: StepContext, opIds: string[]): Promise<void> {
    try {
      const cleared = await this.world.clearSourceTags(opIds);
      if (cleared > 0) await ctx.emit({ stepKey: "FINALIZE", level: "info", code: "finalize.source-tags-cleared", params: { count: cleared } });
    } catch (e) {
      if (e instanceof RunLeaseLostError) throw e;
      this.logger.warn(`finalize: source tags of run ${ctx.run.id} not cleared: ${e instanceof Error ? e.message : String(e)}`);
      await ctx.emit({ stepKey: "FINALIZE", level: "warn", code: "finalize.source-tags-failed" }).catch(() => undefined);
    }
  }

  postGate(_ctx: StepContext, obs: FinalizeObs): GateResult {
    if (!obs.opId) return makeGate([chk("finalize.done", "fail", "finalize.import-op")]);
    const pending = obs.entries.filter((e) => e.state === "VERIFIED" && e.finalizedAt === null);
    const lowered = obs.entries.filter(hasLoweredUnflippedTtl);
    return makeGate([
      chk("finalize.ttl", obs.topology === "swap-proxy" || pending.length === 0 ? "pass" : "fail", "finalize.ttl-pending", { params: { hosts: pending.length }, evidence: "hub-verified" }),
      chk("finalize.ttl-unflipped", obs.topology === "swap-proxy" || lowered.length === 0 ? "pass" : "fail", "finalize.ttl-unflipped-pending", { params: { hosts: capHosts(lowered.map((e) => e.hostname)) }, evidence: "hub-verified" }),
      chk("finalize.token", obs.tokenActive ? "fail" : "pass", "finalize.token-active", { evidence: "hub-verified" }),
      ...workerChecks(obs.workers),
      ...(obs.sourceAutoDeploy.autoDeployOff.length ? [chk("finalize.source-auto-deploy", "warn", "finalize.source-auto-deploy-off", { params: { count: obs.sourceAutoDeploy.autoDeployOff.length, names: shownNames(obs.sourceAutoDeploy.autoDeployOff) }, evidence: "source-api-reported" })] : []),
      ...(obs.sourceAutoDeploy.autoDeployOn.length ? [chk("finalize.source-auto-deploy-on", "warn", "finalize.source-auto-deploy-on", { params: { count: obs.sourceAutoDeploy.autoDeployOn.length, names: shownNames(obs.sourceAutoDeploy.autoDeployOn) }, evidence: "source-api-reported" })] : []),
    ]);
  }

  async compensate(_ctx: StepContext, _how: CompensateHow): Promise<CompResult> {
    return { outcome: "nothing-to-do" };
  }
}

/** A worker that failed to start fails the close (its jobs run nowhere); one that is only still starting is reported, not waited for. */
function workerChecks(w: WorkerVerify | null): GateCheck[] {
  if (!w || w.total === 0) return [];
  if (w.failed.length) return [chk("finalize.workers", "fail", "finalize.workers-not-running", { params: { count: w.failed.length, workers: w.failed.slice(0, 10) }, evidence: "hub-verified" })];
  if (w.starting.length) return [chk("finalize.workers", "warn", "finalize.workers-starting", { params: { count: w.starting.length, workers: w.starting.slice(0, 10) }, evidence: "hub-verified" })];
  return [chk("finalize.workers", "pass", "finalize.workers-running", { params: { count: w.running }, evidence: "hub-verified" })];
}
