/**
 * Step 2, IMPORT (P7 lane A, rollback UNDOABLE): create the Tugra apps and databases of the frozen plan with the
 * importer's `apply`, on one import op the run points at (`run.opId`).
 *
 * The importer's fan-out is fire-and-forget and in-process, and every apply makes a NEW op (so a partially failed import
 * cannot resume in place). The step therefore encodes three rules:
 *  - observe-then-act: the op's tasks are the truth; `apply` is only called when the run has no live op;
 *  - retry = rollback + re-apply on a fresh op (at most 2 redos), and a hub restart that left PENDING/RUNNING tasks without
 *    a driver (`trigger === "recover"`) is treated the same way: cancel, wait for the stale RUNNING tasks to settle,
 *    rollback, re-apply;
 *  - a crash between the apply and the moment the op id was recorded is healed by `opsSince`: the orphan op is adopted
 *    (and, because its fan-out died with the process, redone).
 * Abort cancels the op (and revokes its migration token); the optional cleanup is the importer's rollback, widened by
 * `RollbackOptions` for the run's own deployments and (with typed names) data-bearing resources.
 *
 * Grup-7 safety rules, applied once the op's tasks settled and before anything is deployed:
 *  - push-to-deploy is switched OFF on every imported app that had it on (R17/R64): while the source is authoritative a push
 *    would otherwise deploy on Tugra too. The ids are recorded before the switch; OBSERVE/FINALIZE restore them after the
 *    point of no return (`baseline/post-ponr.ts`);
 *  - `deployWaves: earlyBuild` builds every app image on its target server, `deployConcurrency` at a time per server, with
 *    nothing started (R27/C5): the freeze window then holds only starts;
 *  - `earlyStateless` never starts a held worker (R26/C13).
 */
import { HttpException, Inject, Injectable, OnModuleInit, Optional } from "@nestjs/common";
import type { ImportApplyInput } from "../../../importer/dto";
import type { ImportPlanResponse } from "../../../importer/importer.service";
import type { DryRunItem, GateCheck, GateResult } from "../../core/dto";
import {
  STEP_HANDLERS,
  RunLeaseLostError,
  StepFailure,
  deployConcurrencyOf,
  makeGate,
  unmappedSourceServers,
  type ActResult,
  type CompResult,
  type CompensateHow,
  type Observation,
  type StepContext,
  type StepHandler,
  type StepHandlerRegistry,
} from "../../core/run-contract";
import { CLEANUP_REQUEST_KEY, RunAbortRequestedError, type CleanupRequest } from "../../core/run-engine.service";
import { SESSION_EXPIRED_CODE } from "../../core/run-logic";
import { UNKNOWN_SERVER_REF, serverRefOfItemRef } from "../../../importer/server-map";
import { IMPORT_STEPS_PORT, type DeploymentRef, type ImportStepsPort, type OpSnapshot, type SessionState } from "./import-ports";
import { isInPlaceRun } from "../inplace/inplace-run-logic";
import { applyInputOf, deployKeyBase, failureOf, hasActive, hasBad, includedItems, isConflict, itemTasks, stopRunApps, unackedBlockers, warningRisks, BAD_TASK } from "./step-utils";
import { REUSED_EVENT_CODE, REUSE_PENDING_CODE, adoptRefusal, decideReuse, previousRunOf, skippedRefs } from "./import-reuse";
import { appTasksOf, duePinsOf, earlyHeldForImage, pinExactImages, pinFloatingImages, targetOfTask, workerSetsOfOp } from "./baseline/op-safety";
import { RUN_HINTS, type RunHint, type RunHintStore } from "./baseline/run-hints";
import { leftOutRefs, taskLeftOut } from "../../core/run-scope";
import { bindingOf, driftEmpty, rebasedExclusions, scopeDrift } from "../../core/scope-binding";
import type { RunApplyInput } from "../../core/dto";

/** The item tasks of the op that are about this run's own items (the ones its scope leaves out are SKIPPED by the importer and are not counted). */
export function ownTasks(op: OpSnapshot, run: { applyInput: Parameters<typeof leftOutRefs>[0] }): ReturnType<typeof itemTasks> {
  const left = leftOutRefs(run.applyInput);
  return itemTasks(op).filter((t) => !taskLeftOut(t.itemRef ?? null, left));
}
import { floatingImages, imageParams } from "./baseline/image-pins";
import { withExactPins } from "./baseline/exact-images";
import type { RunSettingsReport } from "../../../importer/settings/import-settings.service";

/** How long a redo waits for orphaned RUNNING tasks to settle before it gives up (the importer's reaper frees them after 10 min). */
const REDO_PATIENCE_MS = 15 * 60_000;
const MAX_REDOS = 2;

export interface ImportObs extends Observation {
  session: SessionState;
  op: OpSnapshot | null;
  /** earlyStateless: stateless apps still to deploy / already deployed / failed. */
  wave: { candidates: Array<{ appId: string; name: string }>; deployed: number; failed: number; active: number; /** Image apps kept out of the wave until DEPLOY_DARK: the exact image the source runs is not known yet. */ held: string[] } | null;
  /**
   * Multi-host runs only, and only while the import is still to be applied: the source servers the run's `serverMap` does not
   * place. Any of them would silently land on the default target, so the pre-gate fails closed. null = not checked.
   */
  placement: { unmapped: string[]; unreadable: boolean } | null;
  /** earlyBuild: the apps whose image is still to be built, per target server. `null` = not an earlyBuild run (or the port cannot build). */
  build: { total: number; pending: Array<{ appId: string; name: string; server: string }> } | null;
  /** Apps of the settled op whose push-to-deploy is still ON (to be switched off). `null` = not observed (op running, or the port cannot say). */
  autoDeployOn: string[] | null;
  /** R11: how many image apps still have to be pointed at the digest the source runs (0 = none, or already done / not possible with this port). */
  pinsDue: number;
  /**
   * An agent session imports with the owner's consent for secret values standing, and only while the import is still to be applied:
   * `missing` = it does not stand now (never given for a renewed session, ran out, or replaced by another owner's). `undefined` = not
   * checked (nothing to apply, a session without such consent, or a port that cannot tell).
   */
  consent?: "ok" | "missing";
  /**
   * An in-place run of a server an earlier run already imported (see `import-reuse.ts`): what to do with those records. Absent = nothing
   * earlier (or not an in-place run, or the import is still running). `mode`: `direct` = every item is there, no apply; `apply-first` = items new
   * since then are imported first and move into the earlier operation; `merge` = the run's own operation is settled and joins the earlier one.
   */
  reuse?: ReuseObs;
}

type ReuseObs =
  | { kind: "refuse"; code: string; params: Record<string, string | number> }
  | { kind: "use"; opId: string; run: string | null; count: number; mode: "direct" | "apply-first" | "merge" };

/** The wait code of an IMPORT that cannot start for want of the owner's consent for secret values (the run page shows the consent card). */
export const CONSENT_REQUIRED_CODE = "import.consent-required";

interface Comp {
  applyStartedAt?: string | null;
  applyDone?: boolean;
  adopted?: boolean;
  redos?: number;
  redoOpen?: boolean;
  redoAt?: string;
  /** earlyStateless: the apps the early wave may have deployed (written before the first deploy). */
  earlyAppIds?: string[];
  /** earlyStateless: the image apps kept out of the wave (their exact image is not known yet), as last announced. */
  earlyHeld?: string[];
  /** The apps this run switched push-to-deploy off for (written BEFORE the switch; the release restores them after the PONR). */
  autoDeployHeld?: string[];
  /** earlyBuild: the apps whose image build finished (or that have nothing to build). */
  prebuilt?: string[];
  /** R11: the image apps of THIS op were pointed at the digests the source runs (before any deploy path can start them). */
  imagesPinned?: boolean;
  /** The settings carry of THIS op (tasks and backups held until the switch, tags): what it carried, per section. */
  settings?: RunSettingsReport | null;
  /**
   * An in-place run of a server an earlier run already imported: `none` = nothing was imported before, `merge` = the earlier operation `opId`
   * is the one in use (the items new since then are still imported and move into it), `done` = the run points at it. `run` = the run that held it.
   */
  reuse?: { state: "none" | "merge" | "done"; opId?: string; run?: string | null; count?: number; /** nothing new to import: the run points at the earlier operation without an apply */ direct?: boolean };
  [CLEANUP_REQUEST_KEY]?: CleanupRequest;
}

const compOf = (ctx: StepContext): Comp => (ctx.step.compensation ?? {}) as Comp;

/** The run codes of the settings a move carries on its own, per section (the web has a sentence for each; no section key reaches the owner). */
type CarriedSection = "backups" | "scheduledTasks" | "tags";
const SETTINGS_CARRIED_CODES: Record<CarriedSection, string> = { backups: "import.settings-backups-carried", scheduledTasks: "import.settings-tasks-carried", tags: "import.settings-tags-carried" };
const SETTINGS_UNREADABLE_CODES: Record<CarriedSection, string> = { backups: "import.settings-backups-unreadable", scheduledTasks: "import.settings-tasks-unreadable", tags: "import.settings-tags-unreadable" };
const SETTINGS_FAILED_CODES: Record<CarriedSection, string> = { backups: "import.settings-backups-failed", scheduledTasks: "import.settings-tasks-failed", tags: "import.settings-tags-failed" };
/** The sections the owner carries from the run page, one line each so none is only a part of a total. */
const SETTINGS_OWNER_CODES: Record<string, string> = {
  notifications: "import.settings-owner-notifications",
  storages: "import.settings-owner-storages",
  sharedVariables: "import.settings-owner-variables",
  serverSettings: "import.settings-owner-cleanup",
  members: "import.settings-owner-members",
};
/** What the source has that Tugra cannot carry as written, by the plan's blocked code. */
const SETTINGS_NOT_CARRIED_CODES: Record<string, string> = {
  invalid_schedule: "import.settings-schedule-invalid",
  one_schedule_per_database: "import.settings-backup-second-schedule",
  invalid_name: "import.settings-tag-invalid",
};
const sectionKey = (s: string): CarriedSection => (s === "backups" || s === "tags" ? s : "scheduledTasks");

/** A section the carry could not read, or an entry it could not create: the jobs it holds would not run under Tugra. */
const settingsIncomplete = (r: RunSettingsReport): boolean => r.sections.some((s) => !!s.unreadable || s.failed > 0);

/** The in-place move stops before the switch, at the first section that is short, until the owner fixes it (the consent, then Retry). */
function settingsFailure(r: RunSettingsReport): ActResult {
  const bad = r.sections.find((s) => !!s.unreadable) ?? r.sections.find((s) => s.failed > 0)!;
  return bad.unreadable
    ? { outcome: "fail", code: SETTINGS_UNREADABLE_CODES[sectionKey(bad.section)], params: {}, retryable: true }
    : { outcome: "fail", code: SETTINGS_FAILED_CODES[sectionKey(bad.section)], params: { count: bad.failed }, retryable: true };
}

/** The importer's "the import session ended" refusal (400 session_ended). */
const isSessionEnded = (e: unknown): boolean => {
  if (!(e instanceof HttpException)) return false;
  const r = e.getResponse();
  return typeof r === "object" && r !== null && (r as { code?: unknown }).code === "session_ended";
};

/** True while the run has no usable op: the next thing to do is `apply`. */
const needsApply = (obs: ImportObs): boolean => !obs.op || obs.op.rolledBack;

/** The run has a non-empty serverMap (single-target runs skip every placement check). */
const hasMap = (ctx: StepContext): boolean => Object.keys(ctx.run.serverMap ?? {}).length > 0;

/**
 * The source servers of the items this run would import that its serverMap does not place. A service with an explicit
 * target server (or skipped) of its own choice is placed (or dropped) by that choice, exactly as the importer decides.
 */
function unmappedOf(ctx: StepContext, plan: ImportPlanResponse): string[] {
  const choices = ctx.run.applyInput.serviceChoices ?? {};
  const refs = includedItems(plan, ctx.run)
    .filter((i) => {
      if (i.kind !== "app" && i.kind !== "database" && i.kind !== "service") return false;
      const c = i.kind === "service" ? choices[i.itemRef] : undefined;
      return !(c?.skip || c?.targetServerId);
    })
    // an item with an unknown source server counts as `_`: with a map it never silently falls to the default
    .map((i) => serverRefOfItemRef(i.itemRef) ?? UNKNOWN_SERVER_REF);
  return unmappedSourceServers(ctx.run, refs).sort();
}

@Injectable()
export class ImportStep implements StepHandler<ImportObs>, OnModuleInit {
  readonly key = "IMPORT" as const;
  readonly kind = "auto" as const;
  readonly rollback = "UNDOABLE" as const;

  constructor(
    @Inject(STEP_HANDLERS) private readonly registry: StepHandlerRegistry,
    @Inject(IMPORT_STEPS_PORT) private readonly port: ImportStepsPort,
    @Optional() @Inject(RUN_HINTS) private readonly hintStore?: RunHintStore,
  ) {}

  private hints(run: { id: string; promotedFromId: string | null }): Promise<RunHint[]> {
    return this.hintStore ? this.hintStore.list(run.id, run.promotedFromId).catch(() => []) : Promise.resolve([]);
  }

  onModuleInit(): void {
    this.registry.register(this);
  }

  applicable(): boolean {
    return true;
  }

  // ───────────────────────────── observe / gates ─────────────────────────────

  async observe(ctx: StepContext): Promise<ImportObs> {
    const userId = ctx.actor.userId;
    const run = ctx.run;
    const session = await this.port.sessionState(userId, run.sessionId);
    const op = run.opId ? await this.port.opSnapshot(userId, run.opId) : null;
    const live = !!op && !op.rolledBack;
    const hints = live ? await this.hints(run) : [];
    const wave = live && run.options.deployWaves === "earlyStateless" ? await this.waveState(ctx, op!, hints) : null;
    const settledOp = live && !hasActive(op!) && !hasBad(op!);
    const build = settledOp && run.options.deployWaves === "earlyBuild" && this.port.prebuild ? this.buildState(ctx, op!) : null;
    const autoDeployOn = settledOp ? await this.autoDeployOn(ctx, op!) : null;
    const pinsDue = settledOp && this.port.pinImage && compOf(ctx).imagesPinned !== true ? duePinsOf(op!, hints).length : 0;
    const tasks = op ? ownTasks(op, run) : [];
    const settled = tasks.filter((t) => !["PENDING", "RUNNING", "AWAITING_CUTOVER"].includes(t.status)).length;
    const placement = await this.placementOf(ctx, session, op);
    const consent = await this.consentOf(ctx, session, op);
    const reuse = await this.reuseOf(ctx, session, op);
    return { session, op, wave, build, autoDeployOn, pinsDue, placement, ...(consent ? { consent } : {}), ...(reuse ? { reuse } : {}), progress: { done: settled, total: tasks.length, unit: "item" } };
  }

  /** Does the owner's consent for secret values stand for this run's session? Only asked while the apply is still to come, and only of a port that can say. */
  private async consentOf(ctx: StepContext, session: SessionState, op: OpSnapshot | null): Promise<ImportObs["consent"]> {
    if (ctx.run.dryRun || (op && !op.rolledBack) || session !== "active" || !ctx.run.sessionId || !this.port.consentState) return undefined;
    try {
      const c = await this.port.consentState(ctx.actor.userId, { sessionId: ctx.run.sessionId, sourceKind: ctx.run.sourceKind });
      return c.applies ? (c.standing ? "ok" : "missing") : undefined;
    } catch {
      return undefined; // not knowing is not a refusal: the apply itself still refuses without the consent
    }
  }

  /** Multi-host: which source servers the serverMap leaves unplaced. Read-only (the adapter memoizes the plan for a short while). */
  private async placementOf(ctx: StepContext, session: SessionState, op: OpSnapshot | null): Promise<ImportObs["placement"]> {
    if (!hasMap(ctx) || (op && !op.rolledBack) || session !== "active" || !ctx.run.sessionId) return null;
    const run = ctx.run;
    try {
      const plan = await this.port.plan(ctx.actor.userId, { sessionId: run.sessionId!, sourceKind: run.sourceKind, ...(run.applyInput.dbDataModes ? { dbDataModes: run.applyInput.dbDataModes } : {}) });
      return { unmapped: unmappedOf(ctx, plan), unreadable: false };
    } catch {
      return { unmapped: [], unreadable: true };
    }
  }

  /** The op's apps whose push-to-deploy is still on. Null when the port cannot read it (nothing to enforce then). */
  private async autoDeployOn(ctx: StepContext, op: OpSnapshot): Promise<string[] | null> {
    if (!this.port.autoDeployState || !this.port.setAutoDeploy) return null;
    const on: string[] = [];
    for (const t of appTasksOf(op)) if ((await this.port.autoDeployState(ctx.actor.userId, t.resourceId!)) === true) on.push(t.resourceId!);
    return on;
  }

  /** earlyBuild: every app of the op whose image build is not recorded yet, with the target server each builds on. */
  private buildState(ctx: StepContext, op: OpSnapshot): NonNullable<ImportObs["build"]> {
    const done = new Set(compOf(ctx).prebuilt ?? []);
    const apps = appTasksOf(op);
    return {
      total: apps.length,
      pending: apps.filter((t) => !done.has(t.resourceId!)).map((t) => ({ appId: t.resourceId!, name: t.name ?? t.itemRef ?? "", server: targetOfTask(ctx.targetFor, t) })),
    };
  }

  private async waveState(ctx: StepContext, op: OpSnapshot, hints: readonly RunHint[]): Promise<NonNullable<ImportObs["wave"]>> {
    const userId = ctx.actor.userId;
    const sets = workerSetsOfOp(ctx.run, op, hints); // a worker never starts before the cutover, whatever it depends on
    // an image app whose exact image is not known yet waits for DEPLOY_DARK: started now it could pull a newer image than the source runs
    const heldImg = earlyHeldForImage(op, hints, !!this.port.pinExactImage);
    const stateless = new Set(op.planItems.filter((p) => p.kind === "app" && p.dependsOn.length === 0 && !sets.held.has(p.itemRef) && !sets.excluded.has(p.itemRef) && !heldImg.has(p.itemRef)).map((p) => p.itemRef));
    const candidates = op.tasks.filter((t) => t.kind === "app" && t.status === "DONE" && t.resourceType === "application" && !!t.resourceId && !!t.itemRef && stateless.has(t.itemRef));
    let deployed = 0;
    let failed = 0;
    let active = 0;
    for (const t of candidates) {
      const deps = await this.port.deployments(t.resourceId!, deployKeyBase(ctx.run.id, t.resourceId!));
      const last = deps[deps.length - 1];
      if (last?.status === "SUCCESS") deployed++;
      else if (last?.status === "FAILED" || last?.status === "CANCELLED") failed++;
      else if (last) active++;
    }
    void userId;
    const nameOf = new Map(op.tasks.filter((t) => !!t.itemRef).map((t) => [t.itemRef as string, t.name ?? (t.itemRef as string)]));
    const held = op.planItems.filter((p) => p.kind === "app" && p.dependsOn.length === 0 && !sets.held.has(p.itemRef) && !sets.excluded.has(p.itemRef) && heldImg.has(p.itemRef)).map((p) => nameOf.get(p.itemRef) ?? p.itemRef);
    return { candidates: candidates.map((t) => ({ appId: t.resourceId!, name: t.name ?? t.itemRef ?? "" })), deployed, failed, active, held };
  }

  preGate(ctx: StepContext, obs: ImportObs): GateResult {
    const comp = compOf(ctx);
    const willApply = needsApply(obs) && !(comp.applyStartedAt && comp.applyDone !== true);
    // an in-place run that adopted an earlier import applies nothing, yet its settings are carried again from the source: that needs the session too
    if ((willApply || this.carryDue(ctx, obs)) && obs.session !== "active") {
      return makeGate([{ id: "import.session", status: "fail", code: "import.session-expired", evidence: "hub-verified" }], { wait: { kind: "operator", code: SESSION_EXPIRED_CODE } });
    }
    // a run that only takes an earlier import over reads nothing to do it: the consent is asked later, where something is read (the carry back-fill)
    const adoptsDirectly = obs.reuse?.kind === "use" && obs.reuse.mode === "direct";
    if (willApply && obs.consent === "missing" && !adoptsDirectly) {
      return makeGate([{ id: "import.consent", status: "fail", code: CONSENT_REQUIRED_CODE, evidence: "hub-verified" }], { wait: { kind: "operator", code: CONSENT_REQUIRED_CODE } });
    }
    if (willApply && obs.placement && obs.placement.unmapped.length > 0) {
      const u = obs.placement.unmapped;
      return makeGate([{ id: "import.placement", status: "fail", code: "import.server-unmapped", params: { count: u.length, servers: u.slice(0, 10) }, evidence: "hub-verified" }]);
    }
    return makeGate([{ id: "import.ready", status: "pass", code: "import.ready", evidence: "hub-verified" }]);
  }

  /** The settings of the run's settled operation are still to be carried (or the carry was short and is done again): the next act reads the source with the run's session (in place only). */
  private carryDue(ctx: StepContext, obs: ImportObs): boolean {
    const op = obs.op;
    const carried = compOf(ctx).settings;
    return isInPlaceRun(ctx.run) && !!this.port.carrySettings && !!ctx.run.sessionId && !ctx.dryRun && !!op && !op.rolledBack && !hasActive(op) && !hasBad(op) && (!carried || settingsIncomplete(carried));
  }

  postGate(ctx: StepContext, obs: ImportObs): GateResult {
    const op = obs.op;
    const checks: GateCheck[] = [];
    // the records an earlier run made of this server are still to be taken over (or that cannot be): IMPORT is not done before
    if (obs.reuse?.kind === "refuse") return makeGate([{ id: "import.reuse", status: "fail", code: obs.reuse.code, params: obs.reuse.params, evidence: "hub-verified" }]);
    if (obs.reuse?.kind === "use" && obs.reuse.mode !== "apply-first") return makeGate([{ id: "import.reuse", status: "fail", code: REUSE_PENDING_CODE, params: { count: obs.reuse.count }, evidence: "hub-verified" }]);
    if (!op || op.rolledBack) return makeGate([{ id: "import.op", status: "fail", code: "import.no-op" }]);
    // the run's own items: a campaign run's scope leaves every other server's items out, and those are no part of what this server did
    const tasks = ownTasks(op, ctx.run);
    const done = tasks.filter((t) => t.status === "DONE").length;
    const skipped = tasks.filter((t) => t.status === "SKIPPED").length;
    const bad = tasks.filter((t) => ["FAILED", "FAILED_VERIFY", "CANCELLED"].includes(t.status));
    const active = hasActive(op);
    checks.push({
      id: "import.tasks",
      status: active ? "fail" : bad.length ? "fail" : "pass",
      code: active ? "import.tasks-running" : bad.length ? "import.tasks-failed" : "import.tasks-done",
      params: { done, skipped, failed: bad.length, total: tasks.length, ...(bad.length ? { items: bad.slice(0, 10).map((t) => t.name ?? t.itemRef ?? "") } : {}) },
      evidence: "hub-verified",
    });
    // C14/R30: backends need their Meilisearch, gotenberg and object-store services to be verified dark. A service the import did
    // not create (skipped by the importer's verdict or by a choice) cannot be started later, so the run says so up front.
    const svcSkipped = tasks.filter((t) => t.kind === "service" && t.status === "SKIPPED").map((t) => t.name ?? t.itemRef ?? "");
    if (svcSkipped.length) checks.push({ id: "import.services-skipped", status: "warn", code: "import.services-skipped", params: { count: svcSkipped.length, items: svcSkipped.slice(0, 10) }, evidence: "hub-verified" });
    const needsSource = tasks.filter((t) => t.gitStatus === "needs_source").map((t) => t.name ?? t.itemRef ?? "");
    if (needsSource.length) checks.push({ id: "import.git-needs-source", status: "warn", code: "import.git-needs-source", params: { count: needsSource.length, items: needsSource.slice(0, 10) }, evidence: "hub-verified" });
    if (obs.wave) {
      const w = obs.wave;
      const ok = w.deployed === w.candidates.length;
      checks.push({ id: "import.early-wave", status: ok ? "pass" : "fail", code: ok ? "import.early-wave-done" : "import.early-wave-pending", params: { deployed: w.deployed, total: w.candidates.length }, evidence: "hub-verified" });
    }
    if (obs.pinsDue > 0) checks.push({ id: "import.images-pin", status: "fail", code: "import.images-pin-pending", params: { count: obs.pinsDue }, evidence: "hub-verified" });
    if (obs.autoDeployOn) {
      const n = obs.autoDeployOn.length;
      checks.push({ id: "import.auto-deploy", status: n ? "fail" : "pass", code: n ? "import.auto-deploy-pending" : "import.auto-deploy-held", params: { count: n }, evidence: "hub-verified" });
    }
    if (obs.build) {
      const left = obs.build.pending.length;
      checks.push({ id: "import.early-build", status: left ? "fail" : "pass", code: left ? "import.early-build-pending" : "import.early-build-done", params: { built: obs.build.total - left, total: obs.build.total }, evidence: "hub-verified" });
    }
    // what the move keeps running besides the apps: carried once the op settled, then one line per section, carried against what the source has
    if (this.port.carrySettings && ctx.run.sessionId && !ctx.dryRun && !active && !bad.length && !compOf(ctx).settings) {
      checks.push({ id: "import.settings", status: "fail", code: "import.settings-pending", evidence: "hub-verified" });
    }
    for (const sec of compOf(ctx).settings?.sections ?? []) {
      if (!sec.unreadable && sec.source === 0) continue;
      const short = !!sec.unreadable || sec.failed > 0;
      const k = sectionKey(sec.section);
      checks.push({
        id: "import.settings",
        subject: sec.section,
        // backups that upload nowhere yet (their S3 storage is not carried) are carried, but not as the source had them
        status: short ? (isInPlaceRun(ctx.run) ? "fail" : "warn") : sec.carried < sec.source || (sec.localOnly ?? 0) > 0 ? "warn" : "pass",
        code: sec.unreadable ? SETTINGS_UNREADABLE_CODES[k] : SETTINGS_CARRIED_CODES[k],
        params: sec.unreadable ? {} : { carried: sec.carried, total: sec.source },
        evidence: "hub-verified",
      });
    }
    return makeGate(checks);
  }

  // ───────────────────────────── act ─────────────────────────────

  async act(ctx: StepContext, obs: ImportObs): Promise<ActResult> {
    const comp = compOf(ctx);
    const userId = ctx.actor.userId;
    const run = ctx.run;

    // A crash between `apply` and recording the op id: adopt the orphan op the apply created.
    if (await this.adoptOrphan(ctx)) return { outcome: "continue", pollAfterMs: 1000 };

    // A server an earlier run already imported: its records are taken over, never imported again.
    if (obs.reuse?.kind === "refuse") return { outcome: "fail", code: obs.reuse.code, params: obs.reuse.params, retryable: true };
    if (obs.reuse?.kind === "use") {
      const u = obs.reuse;
      if (u.mode === "apply-first") await ctx.recordCompensation({ reuse: { state: "merge", opId: u.opId, run: u.run, count: u.count } });
      else return this.adopt(ctx, u.opId, u.mode === "merge" ? (obs.op?.id ?? null) : null, u.run, u.count);
    }

    const op = obs.op;
    if (op && !op.rolledBack) {
      const active = hasActive(op);
      const orphan = active && (ctx.trigger === "recover" || comp.adopted === true);
      // the operation of an earlier run is never rolled back by a redo: its records alias the data Coolify runs on
      const inUse = comp.reuse?.state === "done";
      const failed = !active && (inUse ? ownTasks(op, run).some((t) => BAD_TASK.has(t.status)) : hasBad(op));
      if (!inUse && (comp.redoOpen === true || orphan || (failed && ctx.trigger === "retry"))) return this.redo(ctx, obs, op);
      if (active) return { outcome: "continue", pollAfterMs: 2000 };
      if (failed) {
        // the names of the items (a database whose login could not be read is named here), never a value
        const bad = itemTasks(op).filter((t) => ["FAILED", "FAILED_VERIFY", "CANCELLED"].includes(t.status));
        return { outcome: "fail", code: "import.tasks-failed", params: { failed: bad.length, items: bad.slice(0, 10).map((t) => t.name ?? t.itemRef ?? "") }, retryable: true };
      }
      if (comp.imagesPinned !== true) return this.pinImages(ctx, op);
      if (obs.autoDeployOn?.length) return this.holdAutoDeploy(ctx, obs.autoDeployOn);
      const carried = await this.carrySettings(ctx, op);
      if (carried) return carried;
      const built = await this.earlyBuild(ctx, obs);
      if (built) return built;
      return this.earlyWave(ctx, obs);
    }
    return this.applyNow(ctx);
  }

  /**
   * An in-place run of a server whose items an earlier import already made (the owner gave the server back and started a new campaign): the
   * existing records are taken over by pointing the run at the earlier operation, so REMAP_ENV, the carry back-fill, the login and spec
   * alignment, the takeover plan and the report all work on them. Decided before anything is made (and again for a run whose own import came
   * out empty because every item was a repeat). Items new since the earlier import are imported as usual and move into that operation.
   * Several earlier operations, one a live run holds or another user made = a refusal that changes nothing. Read-only; undefined = nothing to do.
   */
  private async reuseOf(ctx: StepContext, session: SessionState, op: OpSnapshot | null): Promise<ReuseObs | undefined> {
    const run = ctx.run;
    const prior = compOf(ctx).reuse;
    if (!isInPlaceRun(run) || ctx.dryRun || !this.port.priorImports || !this.port.adoptOp || prior?.state === "done") return undefined;
    const live = op && !op.rolledBack ? op : null;
    if (live && (hasActive(live) || hasBad(live))) return undefined; // the usual path settles (or redoes) it first
    if (prior?.state === "merge" && prior.opId) {
      // the earlier operation is chosen: the run's own settled operation joins it, or (nothing new to import) the run just points at it
      if (live) return { kind: "use", opId: prior.opId, run: prior.run ?? null, count: prior.count ?? 0, mode: "merge" };
      if (prior.direct === true) return { kind: "use", opId: prior.opId, run: prior.run ?? null, count: prior.count ?? 0, mode: "direct" };
      return undefined;
    }
    const userId = ctx.actor.userId;
    let refs: string[];
    if (live) refs = skippedRefs(ownTasks(live, run));
    else {
      if (session !== "active" || !run.sessionId) return undefined; // the pre-gate says it
      try {
        const plan = await this.port.plan(userId, { sessionId: run.sessionId, sourceKind: run.sourceKind, ...(run.applyInput.dbDataModes ? { dbDataModes: run.applyInput.dbDataModes } : {}) });
        refs = includedItems(plan, run).filter((i) => i.kind === "app" || i.kind === "database" || i.kind === "service").map((i) => i.itemRef);
      } catch {
        return undefined; // the apply reports a plan that cannot be read
      }
    }
    if (!refs.length) return undefined;
    const d = decideReuse(await this.port.priorImports(userId, { runId: run.id, serverIds: ctx.targetServerIds, itemRefs: refs, excludeOpId: live?.id ?? null }), await this.serverName(ctx));
    if (d.kind === "none") return undefined;
    if (d.kind === "refuse") return { kind: "refuse", code: d.code, params: d.params };
    const held = previousRunOf(d.op);
    const count = d.op.refs.length;
    if (live) return { kind: "use", opId: d.op.opId, run: held, count, mode: "merge" };
    return { kind: "use", opId: d.op.opId, run: held, count, mode: refs.every((r) => d.op.refs.includes(r)) ? "direct" : "apply-first" };
  }

  /** Point the run at the earlier operation (written first, so a crash in between is finished by the next try: the move is idempotent). */
  private async adopt(ctx: StepContext, opId: string, fromOpId: string | null, held: string | null, count: number): Promise<ActResult> {
    await ctx.assertLease();
    await ctx.recordCompensation({ reuse: { state: "merge", opId, run: held, count, ...(fromOpId === null ? { direct: true } : {}) } });
    const r = await this.port.adoptOp!(ctx.actor.userId, { runId: ctx.run.id, opId, fromOpId });
    if (!r.ok) {
      const f = adoptRefusal(r, await this.serverName(ctx));
      return { outcome: "fail", code: f.code, params: f.params, retryable: true };
    }
    await ctx.patchRun({ opId });
    // The earlier run switched push-to-deploy off for these apps and never restored it (it was given back first), so they already are off now and this
    // run's own hold finds nothing to record. Their ids are taken over, so the release after the point of no return switches them back on.
    const inherited = held && this.port.priorAutoDeployHeld ? await this.port.priorAutoDeployHeld({ heldRunId: held, opId }) : [];
    const heldNow = [...new Set([...(compOf(ctx).autoDeployHeld ?? []), ...inherited])];
    // a fresh start for what the earlier operation carried: its pins and settings are done again for this run
    await ctx.recordCompensation({ reuse: { state: "done", opId, run: held, count }, applyDone: true, adopted: false, redoOpen: false, imagesPinned: false, settings: null, ...(inherited.length ? { autoDeployHeld: heldNow } : {}) });
    await ctx.emit({ level: "info", code: REUSED_EVENT_CODE, params: { op: opId, run: held ?? "-", count } });
    return { outcome: "continue", pollAfterMs: 1000 };
  }

  /** The name of the run's server, for a sentence (only read when a refusal is about to be shown). */
  private async serverName(ctx: StepContext): Promise<string> {
    const id = ctx.targetServerIds[0] ?? ctx.run.targetServerId;
    try {
      return (await this.port.target(ctx.actor.userId, { serverId: id, hosts: [] })).serverName || id;
    } catch {
      return id;
    }
  }

  /**
   * R11: a floating image app is pointed at the digest the source runs as soon as the op settled, so EVERY later way of starting it
   * (the early wave, DEPLOY_DARK, the worker release after the point of no return, TLS_PREISSUE's redeploy) runs that digest and
   * never today's `latest`. Idempotent: an app on its digest, or without a recorded digest, is untouched.
   */
  private async pinImages(ctx: StepContext, op: OpSnapshot): Promise<ActResult> {
    await ctx.assertLease();
    let pinned: string[];
    try {
      pinned = await pinFloatingImages(this.port, ctx.actor.userId, op, await this.hints(ctx.run));
    } catch (e) {
      throw failureOf(e, "import.image-pin");
    }
    await ctx.recordCompensation({ imagesPinned: true });
    if (pinned.length) await ctx.emit({ level: "info", code: "import.images-pinned", params: { count: pinned.length } });
    return { outcome: "continue", pollAfterMs: 1000 };
  }

  /**
   * R17/R64: switch push-to-deploy off for the apps that have it on. The ids are recorded BEFORE the first switch (a crash right
   * after one still tells the release what to restore); an app that was already off is never touched, so it is never switched on.
   */
  private async holdAutoDeploy(ctx: StepContext, on: readonly string[]): Promise<ActResult> {
    const userId = ctx.actor.userId;
    const held = [...new Set([...(compOf(ctx).autoDeployHeld ?? []), ...on])];
    await ctx.recordCompensation({ autoDeployHeld: held });
    for (const id of on) {
      await ctx.assertLease();
      try {
        await this.port.setAutoDeploy!(userId, id, false);
      } catch (e) {
        throw failureOf(e, "import.auto-deploy");
      }
    }
    await ctx.emit({ level: "info", code: "import.auto-deploy-held", params: { count: on.length } });
    return { outcome: "continue", pollAfterMs: 1000 };
  }

  /**
   * The move keeps what the source runs besides its apps: its scheduled tasks and database backup schedules (created switched off and
   * switched on at the point of no return, so the same job never runs on both sides) and its tags. Once per op (a retry carries again: what
   * is there already counts as carried). An in-place move does not go on while a section could not be read or an entry failed: the jobs
   * would silently stop at the switch. Returns null when there is nothing (left) to do.
   */
  private async carrySettings(ctx: StepContext, op: OpSnapshot): Promise<ActResult | null> {
    const run = ctx.run;
    if (!this.port.carrySettings || !run.sessionId || ctx.dryRun) return null;
    const prev = compOf(ctx).settings;
    // an incomplete carry is done again on a retry, and when the run comes back from the wait for a live session (a failed step is not driven by ticks)
    if (prev && !((ctx.trigger === "retry" || ctx.trigger === "tick") && settingsIncomplete(prev))) return settingsIncomplete(prev) && isInPlaceRun(run) ? settingsFailure(prev) : null;
    await ctx.assertLease();
    let report: RunSettingsReport;
    try {
      report = await this.port.carrySettings(ctx.actor.userId, { sessionId: run.sessionId, sourceKind: run.sourceKind, opId: op.id });
    } catch (e) {
      if (e instanceof RunLeaseLostError || e instanceof RunAbortRequestedError) throw e;
      // an in-place move does not go on without its settings: an ended session is the owner's to renew, any other error is a failure of its own
      if (isInPlaceRun(run)) {
        // the session ended between the check and the read: the next pass sees it and parks on the session wait (a wait returned from here would not wake)
        if (isSessionEnded(e)) return { outcome: "continue", pollAfterMs: 1000 };
        throw failureOf(e, "import.settings");
      }
      report = { sections: [{ section: "scheduledTasks", source: 0, carried: 0, failed: 0, notCarried: {}, unreadable: "error" }], ownerSections: [] };
    }
    await ctx.recordCompensation({ settings: report });
    for (const s of report.sections) {
      const k = sectionKey(s.section);
      if (s.unreadable) await ctx.emit({ level: "warn", code: SETTINGS_UNREADABLE_CODES[k], params: {} });
      else if (s.source > 0) await ctx.emit({ level: s.failed ? "warn" : "info", code: SETTINGS_CARRIED_CODES[k], params: { carried: s.carried, total: s.source } });
      for (const [why, count] of Object.entries(s.notCarried)) await ctx.emit({ level: "warn", code: SETTINGS_NOT_CARRIED_CODES[why] ?? "import.settings-entry-not-carried", params: { count } });
      if (s.localOnly) await ctx.emit({ level: "warn", code: "import.settings-backup-local", params: { count: s.localOnly } });
      if (s.zones?.length) await ctx.emit({ level: "warn", code: "import.settings-backup-timezone", params: { zones: s.zones.join(", ") } });
    }
    const ownerEntries = report.ownerSections.reduce((n, o) => n + o.entries, 0);
    if (ownerEntries) await ctx.emit({ level: "info", code: "import.settings-owner", params: { count: ownerEntries } });
    // S3 storages are a warning: until one is carried the backups that upload there keep their copies on the server only
    for (const o of report.ownerSections) {
      const code = SETTINGS_OWNER_CODES[o.section];
      if (code && o.entries) await ctx.emit({ level: o.section === "storages" ? "warn" : "info", code, params: { count: o.entries } });
    }
    if (settingsIncomplete(report) && isInPlaceRun(run)) return settingsFailure(report);
    return { outcome: "continue", pollAfterMs: 1000 };
  }

  /**
   * R27/C5 (`deployWaves: earlyBuild`): build every image now, nothing started. One chunk per act: up to `deployConcurrency`
   * builds per target server, the servers in parallel (a build blocks until it ends, so a tick is one build long). Returns null
   * when there is nothing (left) to build.
   */
  private async earlyBuild(ctx: StepContext, obs: ImportObs): Promise<ActResult | null> {
    const b = obs.build;
    if (!b || !b.pending.length || !this.port.prebuild) return null;
    const userId = ctx.actor.userId;
    const slots = deployConcurrencyOf(ctx.run.options);
    const taken = new Map<string, number>();
    const chunk = b.pending.filter((a) => {
      const n = taken.get(a.server) ?? 0;
      taken.set(a.server, n + 1);
      return n < slots;
    });
    const done = [...(compOf(ctx).prebuilt ?? [])];
    const results = await Promise.allSettled(
      chunk.map(async (a) => {
        if (ctx.signal.aborted) return null;
        await ctx.assertLease();
        await this.port.prebuild!(userId, a.appId);
        return a.appId;
      }),
    );
    for (const r of results) if (r.status === "fulfilled" && r.value) done.push(r.value);
    await ctx.recordCompensation({ prebuilt: done });
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status !== "rejected") continue;
      if (r.reason instanceof RunLeaseLostError || r.reason instanceof RunAbortRequestedError) throw r.reason; // control flow, never a failure code
      throw new StepFailure("import.early-build-failed", { name: chunk[i].name }, true);
    }
    return { outcome: "continue", pollAfterMs: 1000 };
  }

  private async applyNow(ctx: StepContext): Promise<ActResult> {
    const sessionId = ctx.run.sessionId;
    if (!sessionId) return { outcome: "fail", code: "import.session-expired", retryable: true };
    await ctx.assertLease();
    // before the apply marker: a refusal here creates nothing, so a retry must not go looking for an op
    let run: StepContext["run"];
    try {
      run = await this.rebindBeforeApply(ctx);
    } catch (e) {
      throw failureOf(e, "import.apply");
    }
    await ctx.recordCompensation({ applyStartedAt: ctx.now().toISOString(), applyDone: false });
    let opId: string;
    try {
      // The serverMap lives on the run (not in the frozen applyInput or the plan hash): the importer places each item from it.
      const base = hasMap(ctx) ? ({ ...applyInputOf(run, sessionId), serverMap: run.serverMap } as ImportApplyInput) : applyInputOf(run, sessionId);
      // R11: the exact images the run already knows (a promoted dry run, a retried apply) ride along in the apply input, outside the plan hash
      const input = withExactPins(base as ImportApplyInput & { imagePins?: Record<string, string> }, await this.hints(run)) as ImportApplyInput;
      opId = (await this.port.apply(ctx.actor.userId, input, { inPlace: isInPlaceRun(run) })).opId;
    } catch (e) {
      const f = failureOf(e, "import.apply");
      // an HTTP answer is a definitive refusal that created no op: forget the marker so a retry never goes looking for one
      // (and never adopts somebody else's import). Any other error may have left an op behind: keep the marker.
      if (e instanceof HttpException) await ctx.recordCompensation({ applyStartedAt: null });
      throw f;
    }
    await ctx.patchRun({ opId });
    // a fresh op: what an earlier op carried and pinned is not this one's (its settings are carried again for it)
    await ctx.recordCompensation({ applyDone: true, adopted: false, redoOpen: false, imagesPinned: false, settings: null });
    await ctx.emit({ level: "info", code: "import.applied" });
    return { outcome: "continue", pollAfterMs: 1000 };
  }

  /**
   * A scoped run is bound to the plan PREFLIGHT read. The apply re-reads the source and must find the very same plan and mapping, but the read can
   * differ for a reason that is not this server's: a deploy on another server since, or a connection that PREFLIGHT read before the owner allowed
   * secret values (what the agent may read is part of the plan). So read the source now, as the apply will, and when this server's own items are
   * the same, bind the run to that plan and its mapping before applying. When they differ nothing is applied: the plan changed for real.
   */
  private async rebindBeforeApply(ctx: StepContext): Promise<StepContext["run"]> {
    const run = ctx.run;
    const binding = run.scopeBinding;
    if (!binding || !run.sessionId || run.opId !== null) return run;
    const a = run.applyInput;
    const read = { sessionId: run.sessionId, sourceKind: run.sourceKind, ...(a.dbDataModes ? { dbDataModes: a.dbDataModes } : {}) };
    const plan = this.port.freshPlan ? await this.port.freshPlan(ctx.actor.userId, read) : await this.port.plan(ctx.actor.userId, read);
    if (plan.planHash === run.planHash && a.planHash === run.planHash) return run;
    const { drift, inScope } = scopeDrift(binding, plan);
    if (!inScope || !driftEmpty(drift)) {
      throw new StepFailure("import.plan-changed", { added: drift.added.length, removed: drift.removed.length, changed: drift.changed.length }, false);
    }
    const rebased = rebasedExclusions(plan, inScope, { ...(a.mapping ? { mapping: a.mapping } : {}), ...(a.serviceChoices ? { serviceChoices: a.serviceChoices } : {}) });
    const res = await this.port.resolveMapping(ctx.actor.userId, {
      ...read,
      planHash: plan.planHash,
      targetServerId: run.targetServerId,
      ...(a.environmentId ? { environmentId: a.environmentId } : {}),
      ...(a.reconcile !== undefined ? { reconcile: a.reconcile } : {}),
      ...(a.acks ? { acks: a.acks } : {}),
      ...(Object.keys(run.serverMap ?? {}).length > 0 ? { serverMap: run.serverMap } : {}),
      mapping: rebased.mapping,
    });
    const scopeBinding = bindingOf(plan, binding.scope, inScope);
    await ctx.patchRun({ planRebind: { planHash: plan.planHash, mapping: rebased.mapping, mappingHash: res.mappingHash, ...(rebased.serviceChoices ? { serviceChoices: rebased.serviceChoices } : {}), scopeBinding } });
    await ctx.emit({ level: "info", code: "import.plan-rebound", params: { added: 0, removed: 0, changed: 0 } });
    const { serviceChoices: _old, ...rest } = a;
    void _old;
    const applyInput: RunApplyInput = { ...rest, planHash: plan.planHash, mapping: rebased.mapping, mappingHash: res.mappingHash, ...(rebased.serviceChoices ? { serviceChoices: rebased.serviceChoices } : {}) };
    return { ...run, planHash: plan.planHash, applyInput, scopeBinding };
  }

  /** Cancel -> wait for the fan-out to stop -> rollback -> (the next act applies a fresh op). */
  private async redo(ctx: StepContext, obs: ImportObs, op: OpSnapshot): Promise<ActResult> {
    const comp = compOf(ctx);
    const userId = ctx.actor.userId;
    let redoAt = comp.redoAt;
    if (comp.redoOpen !== true) {
      const n = comp.redos ?? 0;
      if (n >= MAX_REDOS) return { outcome: "fail", code: "import.retry-exhausted", params: { redos: n }, retryable: false };
      redoAt = ctx.now().toISOString();
      await ctx.recordCompensation({ redos: n + 1, redoOpen: true, redoAt, adopted: false });
      await ctx.emit({ level: "warn", code: "import.redo", params: { attempt: n + 1 } });
    }
    if (hasActive(op)) {
      const since = redoAt ? Date.parse(redoAt) : ctx.now().getTime();
      if (ctx.now().getTime() - since > REDO_PATIENCE_MS) return { outcome: "fail", code: "import.op-stuck", retryable: true };
      await this.port.cancelOp(userId, op.id);
      return { outcome: "continue", pollAfterMs: 15_000 };
    }
    try {
      await this.port.rollbackOp(userId, op.id, {});
    } catch (e) {
      if (isConflict(e)) return { outcome: "continue", pollAfterMs: 15_000 }; // still settling
      throw failureOf(e, "import.rollback");
    }
    const after = await this.port.opSnapshot(userId, op.id);
    const kept = itemTasks(after).filter((t) => t.status === "DONE" && !!t.resourceId);
    if (kept.length) return { outcome: "fail", code: "import.rollback-incomplete", params: { count: kept.length }, retryable: false };
    void obs;
    return { outcome: "continue", pollAfterMs: 1000 };
  }

  /** earlyStateless: deploy the apps that depend on nothing right after the import settled. Idempotent per `migrun:` key. */
  private async earlyWave(ctx: StepContext, obs: ImportObs): Promise<ActResult> {
    const w = obs.wave;
    if (w) {
      // the image apps kept out of the wave are said once, by name: they start at DEPLOY_DARK, after the host's inventory wrote the image the source runs
      const heldNow = [...w.held].sort();
      if (heldNow.length && heldNow.join("\u0000") !== [...(compOf(ctx).earlyHeld ?? [])].sort().join("\u0000")) {
        await ctx.recordCompensation({ earlyHeld: heldNow });
        await ctx.emit({ level: "info", code: "import.early-wave-held", params: { count: heldNow.length, items: heldNow.slice(0, 10) } });
      }
    }
    if (!w || w.deployed === w.candidates.length) return { outcome: "done" };
    const userId = ctx.actor.userId;
    if (w.failed > 0 && ctx.trigger !== "retry") return { outcome: "fail", code: "import.early-deploy-failed", params: { failed: w.failed }, retryable: true };
    await ctx.recordCompensation({ earlyAppIds: w.candidates.map((c) => c.appId) });
    const todo: Array<{ appId: string; key: string }> = [];
    for (const c of w.candidates) {
      const deps = await this.port.deployments(c.appId, deployKeyBase(ctx.run.id, c.appId));
      const last = deps[deps.length - 1];
      if (!last) todo.push({ appId: c.appId, key: deployKeyBase(ctx.run.id, c.appId) });
      else if ((last.status === "FAILED" || last.status === "CANCELLED") && ctx.trigger === "retry") todo.push({ appId: c.appId, key: `${deployKeyBase(ctx.run.id, c.appId)}:${deps.length}` });
    }
    if (!todo.length) return { outcome: "continue", pollAfterMs: 3000 };
    // whatever exact image the run already knows is written into the records right before they start (a promoted dry run, a retried apply)
    try {
      await pinExactImages(this.port, userId, obs.op!, await this.hints(ctx.run), new Set(todo.map((t) => t.appId)));
    } catch (e) {
      throw failureOf(e, "import.exact-image");
    }
    for (const t of todo.slice(0, 3)) {
      await ctx.assertLease();
      let d: DeploymentRef | null;
      try {
        d = await this.port.deploy(userId, t.appId, t.key);
      } catch (e) {
        throw failureOf(e, "import.early-deploy");
      }
      if (d && d.requestedBy !== userId) throw new StepFailure("import.early-deploy-collision", undefined, false);
    }
    return { outcome: "continue", pollAfterMs: 1000 };
  }

  // ───────────────────────────── dry-run ─────────────────────────────

  async dryRun(ctx: StepContext): Promise<DryRunItem[]> {
    const run = ctx.run;
    const state = await this.port.sessionState(ctx.actor.userId, run.sessionId);
    if (state !== "active" || !run.sessionId) return [{ code: "import.session-expired", level: "block" }];
    let plan;
    try {
      plan = await this.port.plan(ctx.actor.userId, { sessionId: run.sessionId, sourceKind: run.sourceKind, ...(run.applyInput.dbDataModes ? { dbDataModes: run.applyInput.dbDataModes } : {}) });
    } catch (e) {
      return [{ code: failureOf(e, "import.plan").code, level: "block" }];
    }
    const items = includedItems(plan, run);
    const blocked = unackedBlockers(plan, run);
    const out: DryRunItem[] = [
      { code: "import.projection", level: "info", params: { apps: items.filter((i) => i.kind === "app").length, databases: items.filter((i) => i.kind === "database").length, services: items.filter((i) => i.kind === "service").length } },
      { code: plan.planHash === run.planHash ? "import.plan-fresh" : "import.plan-changed", level: plan.planHash === run.planHash ? "info" : "block" },
    ];
    for (const [code, names] of blocked) out.push({ code: "import.item-skipped", level: "warn", params: { risk: code, count: names.length, items: names.slice(0, 10) } });
    // the floating images behind a `service.image.floating` warning travel with it (image as the source writes it, the version the source
    // shows), so the result screen can pin them without asking the operator to look the names up again
    const unpinned = floatingImages(items.filter((i) => i.kind === "service"), run.applyInput, await this.hints(run), plan.preflight?.services).filter((f) => !f.pinned);
    for (const [code, names] of warningRisks(plan, run)) {
      out.push({ code: "import.risk-warning", level: "warn", params: { risk: code, count: names.length, items: names.slice(0, 10), ...(code === "service.image.floating" && unpinned.length ? imageParams(unpinned) : {}) } });
    }
    if (hasMap(ctx)) {
      const sources = new Set(
        includedItems(plan, run)
          .filter((i) => i.kind === "app" || i.kind === "database" || i.kind === "service")
          .map((i) => serverRefOfItemRef(i.itemRef))
          .filter((r): r is string => !!r),
      );
      const unmapped = unmappedOf(ctx, plan);
      out.push({ code: "import.placement", level: "info", params: { targets: ctx.targetServerIds.length, sources: sources.size } });
      if (unmapped.length) out.push({ code: "import.server-unmapped", level: "block", params: { count: unmapped.length, servers: unmapped.slice(0, 10) } });
    }
    return out;
  }

  // ───────────────────────────── compensate ─────────────────────────────

  /** When `apply` was started and never recorded, find the op it created (`opsSince`), point the run at it and return its id. */
  private async adoptOrphan(ctx: StepContext): Promise<string | null> {
    const comp = compOf(ctx);
    const run = ctx.run;
    if (!comp.applyStartedAt || comp.applyDone === true) return null;
    const known = new Set<string>([...run.opHistory, ...(run.opId ? [run.opId] : [])]);
    const found = (await this.port.opsSince(ctx.actor.userId, run.targetServerId, new Date(comp.applyStartedAt))).filter((id) => !known.has(id));
    if (!found.length) return null;
    const opId = found[found.length - 1];
    await ctx.patchRun({ opId });
    await ctx.recordCompensation({ applyDone: true, adopted: true });
    await ctx.emit({ level: "warn", code: "import.op-adopted" });
    return opId;
  }

  async compensate(ctx: StepContext, how: CompensateHow): Promise<CompResult> {
    const userId = ctx.actor.userId;
    const run = ctx.run;
    if (how === "reverse") return { outcome: "nothing-to-do" };

    // A crash between `apply` and recording the op id left an op the run does not point at: adopt it first, so abort
    // cancels it and cleanup can roll it back (otherwise its PENDING tasks keep the target server blocked forever).
    let opId = run.opId;
    try {
      opId = (await this.adoptOrphan(ctx)) ?? opId;
    } catch (e) {
      return { outcome: "failed", code: failureOf(e, "import.abort").code };
    }
    if (!opId) return { outcome: "nothing-to-do" };

    if (how === "abort") {
      // earlyStateless deployed these apps during IMPORT: they would keep running on Tugra after the abort otherwise
      let early = { stopped: 0, failed: 0, active: 0 };
      try {
        early = await stopRunApps(this.port, userId, run.id, compOf(ctx).earlyAppIds ?? []);
      } catch (e) {
        return { outcome: "failed", code: failureOf(e, "import.abort").code };
      }
      const snap = await this.port.opSnapshot(userId, opId).catch(() => null);
      let cancelled = false;
      if (snap && !snap.rolledBack) {
        try {
          await this.port.cancelOp(userId, opId); // cancels PENDING tasks, revokes the migration token, drops staged artifacts
          cancelled = true;
        } catch (e) {
          return { outcome: "failed", code: failureOf(e, "import.abort").code };
        }
      }
      if (early.active > 0) return { outcome: "failed", code: "import.early-deploy-active", params: { count: early.active } };
      if (early.failed > 0) return { outcome: "failed", code: "import.early-stop-failed", params: { count: early.failed } };
      return { outcome: cancelled || early.stopped > 0 ? "done" : "nothing-to-do" };
    }

    // cleanup: the importer's rollback with the run's own deployments (and, typed, the data-bearing resources)
    const req = compOf(ctx)[CLEANUP_REQUEST_KEY] ?? { includeData: false, dataConfirmNames: [] };
    try {
      await this.port.rollbackOp(userId, opId, {
        runOwnedDeployments: { runId: run.id },
        includeData: req.includeData,
        dataConfirmNames: req.dataConfirmNames,
      });
    } catch (e) {
      if (isConflict(e)) return { outcome: "failed", code: "import.cleanup-op-running" };
      return { outcome: "failed", code: failureOf(e, "import.cleanup").code };
    }
    const after = await this.port.opSnapshot(userId, opId).catch(() => null);
    const kept = after ? itemTasks(after).filter((t) => t.status === "DONE" && !!t.resourceId && (t.resourceType === "application" || t.resourceType === "database")) : [];
    if (kept.length) {
      return { outcome: "manual", manual: kept.slice(0, 50).map((t) => ({ code: "import.cleanup-kept", params: { name: t.name ?? t.itemRef ?? "", kind: t.resourceType ?? "" } })) };
    }
    return { outcome: "done" };
  }
}
