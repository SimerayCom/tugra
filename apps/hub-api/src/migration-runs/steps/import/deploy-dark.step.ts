/**
 * Step 8, DEPLOY_DARK (P7 lane A, rollback UNDOABLE): bring the migrated databases up and deploy the migrated apps on the
 * target, "dark" (no production traffic reaches them: DNS/proxy still point at the source).
 *
 * Databases first (each `provision`ed once), then the apps in small batches through `apps.deploy` under the idempotency
 * key `migrun:<runId>:<appId>` (a retry after a failed deploy takes a numbered suffix), so a crash and a re-drive never
 * deploy an app twice. Compensation ids are written before the first side effect; abort stops exactly those apps and
 * databases (never removes anything). Imported compose SERVICES (a search engine, a document converter) are started after the
 * databases and BEFORE the apps that need them, per the `serviceStart` choice (C14/R30): by default the services a dark app depends on
 * start and the others stay stopped (see `deploy-dark-services.ts`).
 *
 * Grup-7 safety rules:
 *  - WORKERS (apps with no domain, or marked job runners) are not deployed here: they stay stopped until after the point of
 *    no return (R26/C13; see `baseline/post-ponr.ts`), and an abort never starts them;
 *  - an image app on a floating tag is pinned to the digest the source runs before it is deployed (R11);
 *  - builds run `deployConcurrency` per TARGET server (R25, default 1), and an app already built early (`deployWaves:
 *    earlyBuild`, R27) only costs its start.
 */
import { Inject, Injectable, OnModuleInit, Optional } from "@nestjs/common";
import type { DryRunItem, GateCheck, GateResult } from "../../core/dto";
import {
  RunLeaseLostError,
  STEP_HANDLERS,
  StepFailure,
  deployConcurrencyOf,
  makeGate,
  serviceStartOf,
  type ActResult,
  type CompResult,
  type CompensateHow,
  type Observation,
  type RunSnapshot,
  type StepContext,
  type StepHandler,
  type StepHandlerRegistry,
} from "../../core/run-contract";
import { IMPORT_STEPS_PORT, type DeploymentRef, type ImportStepsPort } from "./import-ports";
import { deployKeyBase, failureOf, includedItems, isActiveDeploy, stopRunApps } from "./step-utils";
import { pinFor, isFloatingImage, serverRefOfItem } from "./baseline/image-pins";
import { appTasksOf, markConflictsOfOp, pinExactImagesDetailed, unmatchedMarksOfOp, workerSetsOfOp } from "./baseline/op-safety";
import { EXACT_UNAPPLIED_CODE } from "../../../importer/exact-db-pin";
import { RUN_HINTS, type RunHint, type RunHintStore } from "./baseline/run-hints";
import { workerMarks, workerSets } from "./baseline/workers";
import { resolveOwnerInput } from "../../core/run-contract";
import { planServiceStart, type SvcRow } from "./deploy-dark-services";
import type { RunTakeoverState } from "../../../coolify-inplace/inplace-run";
import { isInPlaceRun } from "../inplace/inplace-run-logic";
import { REUSE_READY_CODE, decideReuse, reuseFailure, skippedRefs } from "./import-reuse";
import { ownTasks } from "./import.step";
import { InPlaceRunSteps } from "../inplace/inplace-run.steps";

/**
 * A database row can be left PROVISIONING by a hub that died inside `provision` (nothing reaps it; a live provision ends
 * within the agent's 5 minute timeout). Past this patience the step stops polling it.
 */
const PROVISION_PATIENCE_MS = 10 * 60_000;

interface DbRow {
  id: string;
  name: string;
  status: string;
  exists: boolean;
}
interface AppRow {
  id: string;
  name: string;
  status: string;
  exists: boolean;
  deployments: DeploymentRef[];
  /** `held`: a worker kept stopped until after the cutover; `excluded`: a worker this run does not migrate; null: an ordinary app. */
  worker: "held" | "excluded" | null;
  /** The Tugra target server the app lives on (the run's `serverMap` for the item's source server). */
  server: string;
  /** The digest to pin a floating image app to before its deploy, when the operator/host recorded one. */
  pin: string | null;
}

export interface DeployDarkObs extends Observation {
  agentOnline: boolean;
  dbs: DbRow[];
  apps: AppRow[];
  /** The imported compose services and what the `serviceStart` choice does with each (started in this order, before the apps). */
  services: SvcRow[];
  /** Apps marked `job-runner` that serve a domain: a mark that cannot hold them (they would be deployed here), so the step refuses to start. */
  markConflicts: string[];
  /** Marked item refs that name no app of the plan: ignored by every lookup, so the step refuses to start until they are fixed or removed. */
  markUnmatched: string[];
  /** In-place run only: the takeover that carries the run (null before it was planned). Databases, apps and services above stay empty then. */
  inPlace?: RunTakeoverState | null;
}

interface Comp {
  dbIds?: string[];
  appIds?: string[];
  /** The Tugra app ids of the services this step starts (stopped again by an abort, like the apps). */
  serviceIds?: string[];
  /** dbId -> ISO instant this step first saw the database PROVISIONING (the stuck-provision clock). */
  provisioningSince?: Record<string, string>;
  /** R11: the exact images the host reported were written into the records of this op (before anything is started). */
  exactPinned?: boolean;
}
const compOf = (ctx: StepContext): Comp => (ctx.step.compensation ?? {}) as Comp;

/** What the deploy machinery needs of a row: an app, or a service (which has no worker role and no image pin). */
type Deployable = Pick<AppRow, "id" | "name" | "status" | "exists" | "deployments" | "server"> & { pin?: string | null };

const latest = (a: Pick<AppRow, "deployments">): DeploymentRef | undefined => a.deployments[a.deployments.length - 1];
const appOk = (a: AppRow): boolean => a.exists && latest(a)?.status === "SUCCESS" && a.status === "RUNNING";
/** Workers (held or excluded) are not required to run before the cutover. */
const required = (a: AppRow): boolean => a.worker === null;
const dbOk = (d: DbRow): boolean => d.exists && d.status === "RUNNING";
const svcOk = (x: SvcRow): boolean => x.exists && latest(x)?.status === "SUCCESS" && x.status === "RUNNING";
/** The services DEPLOY_DARK starts (the others stay stopped). */
const startedSvcs = (obs: Pick<DeployDarkObs, "services">): SvcRow[] => obs.services.filter((x) => x.start);

@Injectable()
export class DeployDarkStep implements StepHandler<DeployDarkObs>, OnModuleInit {
  readonly key = "DEPLOY_DARK" as const;
  readonly kind = "auto" as const;
  readonly rollback = "UNDOABLE" as const;

  constructor(
    @Inject(STEP_HANDLERS) private readonly registry: StepHandlerRegistry,
    @Inject(IMPORT_STEPS_PORT) private readonly port: ImportStepsPort,
    @Optional() @Inject(RUN_HINTS) private readonly hintStore?: RunHintStore,
    @Optional() private readonly inplace?: InPlaceRunSteps,
  ) {}

  /** The in-place engine when this run is an in-place takeover (nothing is built or started by the classic path then). */
  private inPlaceOf(run: Parameters<typeof isInPlaceRun>[0]): InPlaceRunSteps | null {
    return isInPlaceRun(run) ? (this.inplace ?? null) : null;
  }

  /**
   * The takeover found nothing to take over in the run's import. When that import came out empty because every item was already imported by an
   * earlier run, say so: Try again lets IMPORT take those records over (a refusal that has its own sentence names what to do instead).
   * Any other failure is returned as it came.
   */
  private async noAppsReason(ctx: StepContext, e: unknown): Promise<unknown> {
    if (!(e instanceof StepFailure) || e.code !== "deploy-dark.inplace-refused" || e.params?.reason !== "takeover-no-apps") return e;
    const run = ctx.run;
    if (!run.opId || !this.port.priorImports) return e;
    try {
      const op = await this.port.opSnapshot(ctx.actor.userId, run.opId);
      const refs = skippedRefs(ownTasks(op, run));
      if (!refs.length) return e;
      const found = await this.port.priorImports(ctx.actor.userId, { runId: run.id, serverIds: ctx.targetServerIds, itemRefs: refs, excludeOpId: op.id });
      const name = (await this.port.target(ctx.actor.userId, { serverId: ctx.targetServerIds[0] ?? run.targetServerId, hosts: [] })).serverName;
      const d = decideReuse(found, name);
      if (d.kind === "use") return new StepFailure(REUSE_READY_CODE, { server: name }, true);
      if (d.kind === "refuse") return reuseFailure(d);
    } catch (err) {
      if (err instanceof RunLeaseLostError) throw err;
    }
    return e;
  }

  private hints(run: { id: string; promotedFromId: string | null }): Promise<RunHint[]> {
    return this.hintStore ? this.hintStore.list(run.id, run.promotedFromId).catch(() => []) : Promise.resolve([]);
  }

  onModuleInit(): void {
    this.registry.register(this);
  }

  applicable(): boolean {
    return true;
  }

  /** The takeover's test reads the box again each time: a stored pass says nothing about what Try again was pressed for. */
  actOnRetry(run: RunSnapshot): boolean {
    return isInPlaceRun(run);
  }

  async observe(ctx: StepContext): Promise<DeployDarkObs> {
    const run = ctx.run;
    const userId = ctx.actor.userId;
    if (!run.opId) return { agentOnline: true, dbs: [], apps: [], services: [], markConflicts: [], markUnmatched: [] };
    const inPlace = this.inPlaceOf(run);
    if (inPlace) {
      const targets = await Promise.all(ctx.targetServerIds.map((serverId) => this.port.target(userId, { serverId, hosts: [] })));
      return { agentOnline: targets.every((t) => t.agentOnline), dbs: [], apps: [], services: [], markConflicts: [], markUnmatched: [], inPlace: await inPlace.state(ctx) };
    }
    const op = await this.port.opSnapshot(userId, run.opId);
    // every target server of the run must have its agent online (a multi-host run deploys on all of them)
    const targets = await Promise.all(ctx.targetServerIds.map((serverId) => this.port.target(userId, { serverId, hosts: [] })));
    const agentOnline = targets.every((t) => t.agentOnline);
    const hints = await this.hints(run);
    const sets = workerSetsOfOp(run, op, hints);
    const imageOf = new Map(op.planItems.map((p) => [p.itemRef, p.image] as const));
    const dbTasks = op.tasks.filter((t) => t.kind === "database" && t.status === "DONE" && t.resourceType === "database" && !!t.resourceId);
    const appTasks = appTasksOf(op);
    const dbs: DbRow[] = [];
    for (const t of dbTasks) {
      const s = await this.port.dbState(userId, t.resourceId!);
      dbs.push({ id: t.resourceId!, name: s.name ?? t.name ?? "", status: s.status, exists: s.exists });
    }
    const apps: AppRow[] = [];
    for (const t of appTasks) {
      const id = t.resourceId!;
      const [s, deployments] = await Promise.all([this.port.appState(userId, id), this.port.deployments(id, deployKeyBase(run.id, id))]);
      const ref = t.itemRef ?? "";
      const image = imageOf.get(ref);
      const pin = image && isFloatingImage(image) ? pinFor(hints, image, serverRefOfItem(ref)) : null;
      apps.push({
        id,
        name: s.name ?? t.name ?? "",
        status: s.status,
        exists: s.exists,
        deployments,
        worker: sets.held.has(ref) ? "held" : sets.excluded.has(ref) ? "excluded" : null,
        server: ctx.targetFor(serverRefOfItem(ref) || null),
        pin,
      });
    }
    const need = apps.filter(required);
    const services = await this.serviceRows(ctx, apps);
    const svcStart = services.filter((x) => x.start);
    const done = dbs.filter(dbOk).length + svcStart.filter(svcOk).length + need.filter(appOk).length;
    return { agentOnline, dbs, apps, services, markConflicts: markConflictsOfOp(op, hints).map((c) => c.name), markUnmatched: unmatchedMarksOfOp(op, hints), progress: { done, total: dbs.length + svcStart.length + need.length, unit: "app" } };
  }

  /** The op's imported services with their deployments and the verdict of the `serviceStart` choice (empty when the port cannot say). */
  private async serviceRows(ctx: StepContext, apps: AppRow[]): Promise<SvcRow[]> {
    const run = ctx.run;
    if (!run.opId || !this.port.serviceLinks) return [];
    const userId = ctx.actor.userId;
    const links = await this.port.serviceLinks(userId, run.opId);
    const facts = await Promise.all(
      links.map(async (link) => {
        const [s, deployments] = await Promise.all([this.port.appState(userId, link.appId), this.port.deployments(link.appId, deployKeyBase(run.id, link.appId))]);
        return { link, name: s.name ?? link.name ?? "", status: s.status, exists: s.exists, deployments, server: ctx.targetFor(serverRefOfItem(link.itemRef) || null) };
      }),
    );
    const requiredIds = new Set(apps.filter(required).map((a) => a.id));
    return planServiceStart(serviceStartOf(run.options), resolveOwnerInput(run.inputs, "minioPolicy") ?? "hold", facts, requiredIds, new Map(apps.map((a) => [a.id, a.name])));
  }

  async dryRun(ctx: StepContext): Promise<DryRunItem[]> {
    const run = ctx.run;
    const inPlace = this.inPlaceOf(run);
    if (inPlace) return inPlace.dryRun();
    if (!run.sessionId) return [{ code: "deploy-dark.projection-unavailable", level: "info" }];
    try {
      const plan = await this.port.plan(ctx.actor.userId, { sessionId: run.sessionId, sourceKind: run.sourceKind, ...(run.applyInput.dbDataModes ? { dbDataModes: run.applyInput.dbDataModes } : {}) });
      const items = includedItems(plan, run).filter((i) => !i.risks.some((r) => r.level === "blocker"));
      const marks = workerMarks(await this.hints(run));
      const policy = resolveOwnerInput(run.inputs, "workerPolicy") ?? "hold-dark";
      const apps = items.filter((i) => i.kind === "app");
      const sets = workerSets(apps.map((i) => ({ itemRef: i.itemRef, kind: i.kind, domain: "domain" in i.proposed ? ((i.proposed.domain as string | null) ?? null) : undefined })), run.applyInput, marks, policy);
      const out: DryRunItem[] = [{ code: "deploy-dark.order", level: "info", params: { databases: items.filter((i) => i.kind === "database").length, apps: apps.length - sets.held.size - sets.excluded.size } }];
      out.push({ code: "deploy-dark.service-start", level: "info", params: { mode: serviceStartOf(run.options), services: items.filter((i) => i.kind === "service").length } });
      if (sets.held.size) out.push({ code: "deploy-dark.workers-held", level: "info", params: { count: sets.held.size } });
      if (sets.excluded.size) out.push({ code: "deploy-dark.workers-excluded", level: "info", params: { count: sets.excluded.size } });
      return out;
    } catch {
      return [{ code: "deploy-dark.projection-unavailable", level: "info" }];
    }
  }

  preGate(_ctx: StepContext, obs: DeployDarkObs): GateResult {
    const inPlace = this.inPlaceOf(_ctx.run);
    if (inPlace) return inPlace.preGate(_ctx, obs.agentOnline);
    void _ctx;
    const checks: GateCheck[] = [{ id: "deploy-dark.agent", status: obs.agentOnline ? "pass" : "fail", code: obs.agentOnline ? "deploy-dark.agent-online" : "deploy-dark.agent-offline", evidence: "hub-verified" }];
    if (obs.markConflicts.length) checks.push({ id: "deploy-dark.job-runner-domain", status: "fail", code: "deploy-dark.job-runner-has-domain", params: { count: obs.markConflicts.length, items: obs.markConflicts.slice(0, 10) }, evidence: "hub-verified" });
    if (obs.markUnmatched.length) checks.push({ id: "deploy-dark.worker-mark-unmatched", status: "fail", code: "deploy-dark.worker-mark-unmatched", params: { count: obs.markUnmatched.length, items: obs.markUnmatched.slice(0, 10) }, evidence: "hub-verified" });
    const waitCode = !obs.agentOnline ? "deploy-dark.agent-offline" : obs.markConflicts.length ? "deploy-dark.job-runner-has-domain" : "deploy-dark.worker-mark-unmatched";
    return makeGate(checks, { wait: { kind: "operator", code: waitCode } });
  }

  postGate(_ctx: StepContext, obs: DeployDarkObs): GateResult {
    const inPlace = this.inPlaceOf(_ctx.run);
    if (inPlace) return inPlace.postGate(obs.inPlace ?? null);
    void _ctx;
    const checks: GateCheck[] = [];
    const badDbs = obs.dbs.filter((d) => !dbOk(d));
    const need = obs.apps.filter(required);
    const badApps = need.filter((a) => !appOk(a));
    const held = obs.apps.filter((a) => a.worker === "held").length;
    const excluded = obs.apps.filter((a) => a.worker === "excluded").length;
    if (held) checks.push({ id: "deploy-dark.workers", status: "pass", code: "deploy-dark.workers-held", params: { count: held }, evidence: "hub-verified" });
    if (excluded) checks.push({ id: "deploy-dark.workers-excluded", status: "pass", code: "deploy-dark.workers-excluded", params: { count: excluded }, evidence: "hub-verified" });
    const svc = startedSvcs(obs);
    const badSvc = svc.filter((x) => !svcOk(x));
    const kept = obs.services.length - svc.length;
    if (kept > 0) checks.push({ id: "deploy-dark.services-kept", status: "pass", code: "deploy-dark.services-kept", params: { count: kept }, evidence: "hub-verified" });
    for (const x of badSvc.slice(0, 100)) checks.push({ id: "deploy-dark.service", status: "fail", code: "deploy-dark.service-not-running", subject: x.name, params: { deploy: latest(x)?.status ?? "none", status: x.status }, evidence: "hub-verified" });
    if (svc.length) checks.push({ id: "deploy-dark.services-summary", status: badSvc.length ? "fail" : "pass", code: "deploy-dark.services-summary", params: { services: svc.length, servicesUp: svc.length - badSvc.length, kept }, evidence: "hub-verified" });
    for (const d of badDbs.slice(0, 100)) checks.push({ id: "deploy-dark.db", status: "fail", code: "deploy-dark.db-not-running", subject: d.name, params: { status: d.status }, evidence: "hub-verified" });
    for (const a of badApps.slice(0, 100)) {
      checks.push({ id: "deploy-dark.app", status: "fail", code: "deploy-dark.app-not-running", subject: a.name, params: { deploy: latest(a)?.status ?? "none", status: a.status }, evidence: "hub-verified" });
    }
    checks.push({
      id: "deploy-dark.summary",
      status: badDbs.length || badApps.length ? "fail" : "pass",
      code: "deploy-dark.summary",
      params: { databases: obs.dbs.length, apps: need.length, databasesUp: obs.dbs.length - badDbs.length, appsUp: need.length - badApps.length },
      evidence: "hub-verified",
    });
    return makeGate(checks);
  }

  async act(ctx: StepContext, obs: DeployDarkObs): Promise<ActResult> {
    const userId = ctx.actor.userId;
    const run = ctx.run;
    const inPlace = this.inPlaceOf(run);
    if (inPlace) {
      try {
        return await inPlace.act(ctx);
      } catch (e) {
        throw await this.noAppsReason(ctx, e);
      }
    }
    // compensation ids first: a crash right after a side effect still tells abort what to stop
    // (workers are never deployed here, so an abort has nothing of theirs to stop)
    await ctx.recordCompensation({ dbIds: obs.dbs.map((d) => d.id), appIds: obs.apps.filter(required).map((a) => a.id), serviceIds: startedSvcs(obs).map((x) => x.id) });

    // R11: every record the import created runs the exact image the source runs (what the host reported), never what its tag points at today
    if (compOf(ctx).exactPinned !== true) {
      let pinned: Awaited<ReturnType<typeof pinExactImagesDetailed>>;
      try {
        pinned = await pinExactImagesDetailed(this.port, userId, await this.port.opSnapshot(userId, run.opId!), await this.hints(run));
      } catch (e) {
        throw failureOf(e, "deploy-dark.exact-image");
      }
      await ctx.recordCompensation({ exactPinned: true });
      if (pinned.changed.length) await ctx.emit({ level: "info", code: "deploy-dark.exact-images-pinned", params: { count: pinned.changed.length } });
      // a record that cannot run the image the source runs (another repository, a database that was started before the pin arrived) is named, never skipped silently
      for (const r of pinned.refused.slice(0, 50)) await ctx.emit({ level: "warn", code: EXACT_UNAPPLIED_CODE, params: { kind: r.kind, name: r.name.slice(0, 300), itemRef: r.itemRef.slice(0, 300), reason: "refused" } });
    }

    // 1) databases, one at a time
    let started = false;
    const since = { ...(compOf(ctx).provisioningSince ?? {}) };
    for (const d of obs.dbs) {
      if (!d.exists) return { outcome: "fail", code: "deploy-dark.db-missing", params: { name: d.name }, retryable: false };
      if (d.status === "RUNNING") continue;
      if (d.status === "PROVISIONING") {
        const first = since[d.id] ?? ctx.now().toISOString();
        if (!since[d.id]) {
          since[d.id] = first;
          await ctx.recordCompensation({ provisioningSince: since });
        }
        if (ctx.now().getTime() - Date.parse(first) <= PROVISION_PATIENCE_MS) {
          started = true;
          continue;
        }
        // stuck far past any live provision (the hub that began it died): the operator's retry provisions it again
        if (ctx.trigger !== "retry") return { outcome: "fail", code: "deploy-dark.db-stuck", params: { name: d.name }, retryable: true };
        delete since[d.id];
        await ctx.recordCompensation({ provisioningSince: since });
      }
      await ctx.assertLease();
      let state;
      try {
        state = await this.port.startDb(userId, d.id);
      } catch (e) {
        throw failureOf(e, "deploy-dark.db");
      }
      if (state.status !== "RUNNING") return { outcome: "fail", code: "deploy-dark.db-failed", params: { name: d.name }, retryable: true };
      started = true;
    }
    if (started) return { outcome: "continue", pollAfterMs: 2000 };

    // 2) the services the dark apps need, BEFORE those apps (C14/R30): started, then waited for, then the apps follow
    const svcPhase = await this.startServices(ctx, obs);
    if (svcPhase) return svcPhase;

    // 3) apps, in small batches
    const need = obs.apps.filter(required);
    const failed = need.filter((a) => ["FAILED", "CANCELLED"].includes(latest(a)?.status ?? ""));
    if (failed.length && ctx.trigger !== "retry") return { outcome: "fail", code: "deploy-dark.app-failed", params: { name: failed[0].name, count: failed.length }, retryable: true };
    const todo = need.filter((a) => {
      if (!a.exists) return false;
      const l = latest(a);
      return !l || ((l.status === "FAILED" || l.status === "CANCELLED") && ctx.trigger === "retry");
    });
    const missing = need.find((a) => !a.exists);
    if (missing) return { outcome: "fail", code: "deploy-dark.app-missing", params: { name: missing.name }, retryable: false };
    if (!todo.length) return { outcome: "continue", pollAfterMs: 3000 }; // deploys are queued/running: wait for them
    // builds run `deployConcurrency` at a time PER TARGET server (R25): the small hosts of the real fleet (2 CPU / 4 GB) cannot
    // build a handful of images at once. Deploys already queued or running on a server count against its slots.
    const batch = this.nextBatch(todo, need, deployConcurrencyOf(run.options));
    if (!batch.length) return { outcome: "continue", pollAfterMs: 3000 }; // every slot is building: wait for one to free
    await this.deployRows(ctx, batch, "deploy-dark.deploy");
    return { outcome: "continue", pollAfterMs: 1000 };
  }

  /** The rows of `todo` that fit the free build slots of their target servers (`all` = every row of the phase: their active deploys use slots). */
  private nextBatch<T extends Deployable>(todo: readonly T[], all: readonly Deployable[], slots: number): T[] {
    const busy = new Map<string, number>();
    for (const a of all) if (a.exists && latest(a) && isActiveDeploy(latest(a)!)) busy.set(a.server, (busy.get(a.server) ?? 0) + 1);
    const batch: T[] = [];
    for (const a of todo) {
      if ((busy.get(a.server) ?? 0) >= slots) continue;
      busy.set(a.server, (busy.get(a.server) ?? 0) + 1);
      batch.push(a);
    }
    return batch;
  }

  /** Enqueue the deploy of each row under its idempotency key (`migrun:<run>:<app>`, numbered after a failed one); a rejection fails the step with `prefix`. */
  private async deployRows(ctx: StepContext, rows: readonly Deployable[], prefix: string): Promise<void> {
    const userId = ctx.actor.userId;
    const run = ctx.run;
    const results = await Promise.allSettled(
      rows.map(async (a) => {
        if (ctx.signal.aborted) return;
        await ctx.assertLease();
        const base = deployKeyBase(run.id, a.id);
        const key = a.deployments.length === 0 ? base : `${base}:${a.deployments.length}`;
        // R11: an image app on a floating tag runs the digest the source runs, never today's `latest`
        if (a.pin && this.port.pinImage && (await this.port.pinImage(userId, a.id, a.pin)).pinned) await ctx.emit({ level: "info", code: "deploy-dark.image-pinned", params: { name: a.name } });
        const dep = await this.port.deploy(userId, a.id, key);
        if (dep && dep.requestedBy !== userId) throw new StepFailure("deploy-dark.key-collision", undefined, false);
      }),
    );
    const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (rejected) throw failureOf(rejected.reason, prefix);
  }

  /**
   * The services phase of `act`: deploy the services the choice starts (one batch per free slot, a service never before its data
   * arrived), then wait until they all run. `null` = nothing left to do here, the apps may start.
   */
  private async startServices(ctx: StepContext, obs: DeployDarkObs): Promise<ActResult | null> {
    const svc = startedSvcs(obs);
    if (svc.length === 0) return null;
    // a service on an empty volume would make its first deploy the "live" volume and refuse the data that is still to come
    const pending = svc.find((x) => x.dataPending);
    if (pending) return { outcome: "fail", code: "deploy-dark.service-data-pending", params: { name: pending.name, count: svc.filter((x) => x.dataPending).length }, retryable: true };
    const missing = svc.find((x) => !x.exists);
    if (missing) return { outcome: "fail", code: "deploy-dark.service-missing", params: { name: missing.name }, retryable: false };
    const failed = svc.filter((x) => ["FAILED", "CANCELLED"].includes(latest(x)?.status ?? ""));
    if (failed.length && ctx.trigger !== "retry") return { outcome: "fail", code: "deploy-dark.service-failed", params: { name: failed[0].name, count: failed.length }, retryable: true };
    const todo = svc.filter((x) => {
      const l = latest(x);
      return !l || ((l.status === "FAILED" || l.status === "CANCELLED") && ctx.trigger === "retry");
    });
    if (todo.length) {
      const batch = this.nextBatch(todo, svc, deployConcurrencyOf(ctx.run.options));
      if (batch.length) {
        await this.deployRows(ctx, batch, "deploy-dark.service");
        await ctx.emit({ level: "info", code: "deploy-dark.services-started", params: { count: batch.length } });
        return { outcome: "continue", pollAfterMs: 1000 };
      }
    }
    // every service is deployed or deploying: the apps wait until each one runs
    return svc.every(svcOk) ? null : { outcome: "continue", pollAfterMs: 3000 };
  }

  async compensate(ctx: StepContext, how: CompensateHow): Promise<CompResult> {
    if (how !== "abort") return { outcome: "nothing-to-do" };
    const inPlace = this.inPlaceOf(ctx.run);
    if (inPlace) return inPlace.compensate(ctx, how);
    const comp = compOf(ctx);
    const userId = ctx.actor.userId;
    // `apps.deploy` only enqueues: an app whose deploy is still queued or running turns RUNNING after the abort, so those
    // deployments are cancelled first (and an uncancellable one fails the compensation until it settles)
    const apps = await stopRunApps(this.port, userId, ctx.run.id, [...(comp.appIds ?? []), ...(comp.serviceIds ?? [])]);
    let stopped = apps.stopped;
    let failed = apps.failed;
    for (const id of comp.dbIds ?? []) {
      const s = await this.port.dbState(userId, id);
      if (!s.exists || (s.status !== "RUNNING" && s.status !== "PROVISIONING")) continue;
      try {
        await this.port.stopDb(userId, id);
        stopped++;
      } catch {
        failed++;
      }
    }
    if (apps.active > 0) return { outcome: "failed", code: "deploy-dark.deploy-active", params: { count: apps.active } };
    if (failed > 0) return { outcome: "failed", code: "deploy-dark.stop-failed", params: { count: failed } };
    return { outcome: stopped > 0 ? "done" : "nothing-to-do" };
  }
}
