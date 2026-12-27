/**
 * Production adapter of the import-side step port (P7 lane A): binds {@link ImportStepsPort} (and the core's
 * {@link RunImportPort}) to the existing importer, executor, apps, databases, DNS and proxy-config services. It adds no
 * business logic: every call is made AS the run's actor and re-checks permissions inside the wrapped service.
 */
import { bindingOf, scopeDrift, type ScopeBinding, type ScopeDrift } from "../../core/scope-binding";
import { ConflictException, Injectable, Optional } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../../../prisma/prisma.service";
import { AgentWsServer } from "../../../agent-gateway/agent-ws.server";
import { ApplicationsService } from "../../../applications/applications.service";
import { DatabasesService } from "../../../databases/databases.service";
import { DnsAutomationService } from "../../../dns/dns-automation.service";
import { ProxyConfigService } from "../../../proxy-config/proxy-config.service";
import { validateAcmeEmail } from "../../../deploy/panel-router";
import { ImportExecutorService, type RollbackOptions } from "../../../importer/import-executor.service";
import { ImporterService, type ImportPlanResponse } from "../../../importer/importer.service";
import { ImportSettingsService, type RunSettingsReport } from "../../../importer/settings/import-settings.service";
import { MoveHeldSettingsService, type HeldSettingsReport } from "../../../importer/settings/move-held-settings.service";
import { ns, planImport } from "../../../importer/import-planner";
import { validateServiceChoices } from "../../../importer/service-choices";
import { buildServicePreview, serviceNameClashes } from "../../../importer/service-preview";
import { buildPreflight } from "../../../importer/preflight";
import { buildCoverage } from "../../../importer/coverage";
import { sourceAgentGaps } from "../../../coolify-takeover/agent-coverage";
import { mapLimit } from "../../../importer/sources/map-limit";
import type { ImportApplyInput, ImportMappingResolveInput, RemoteSourceKind, ServiceChoice } from "../../../importer/dto";
import type { SourceHealthRow } from "../../../importer/import-source";
import { vxEnabled } from "../../../importer/volume-stream/vx-constants";
import { dbStreamModeRefs, dbVolumeModeRefs, isObjectStoreResult, serviceVolumeStreamable, serviceVolumesOf, volumeItemRef } from "../../../importer/volume-stream/vx-targets";
import { buildDataIntegrity } from "../data/data-integrity";
import { pinnedImageRef } from "./baseline/image-pins";
import { pinDatabaseBeforeStart } from "../../../importer/exact-db-pin";
import { restoreSourceImage, writeExactImage, type ExactRestoreTarget, type ExactTarget } from "../../../importer/exact-record";
import type { ImportMappingDoc, ResolvedMapping } from "../../../importer/import-mapping";
import type { ServicePreview } from "../../../importer/service-preview";
import type { RunApplyInput, RunReport, RunScope } from "../../core/dto";
import { stable } from "../../core/run-logic";
import { applyScope, hostOfItemRef, leftOutRefs, resolveScope, taskLeftOut } from "../../core/run-scope";
import type { RunImportPort } from "../../core/run-ports";
import { diskReadingOf } from "./baseline/host-class";
import { imageRegistryHost, parsePullCheck, pullCheckScript, registryUrlHost } from "../../../importer/registry-host";
import { outsideConsumersScript, parseOutsideConsumers, type OutsideConsumer } from "./baseline/outside-consumers";
import type {
  AdoptOutcome,
  DeploymentRef,
  PriorOp,
  RegistryPull,
  ImportStepsPort,
  ServiceLink,
  OpSnapshot,
  RemapApplyResult,
  RemapSummary,
  ResourceState,
  SessionState,
  TargetFacts,
} from "./import-ports";
import { lockedAppsWhere } from "../../../applications/origin-lock-guard";

/** How long a discovered plan is reused (a perf rate limiter for parked PREFLIGHT ticks and dry-runs; never authority). */
const PLAN_TTL_MS = 30_000;
const ZONE_HOST_CAP = 200;

/** Run statuses that still need the import session's consent: anything not settled, and a finished dry run that has not been promoted yet. */
const CONSENT_HOLDING_STATUSES: Array<"QUEUED" | "RUNNING" | "WAITING" | "PAUSED" | "ABORTING" | "ROLLING_BACK" | "REVERSING" | "FAILED" | "DRY_RUN_DONE"> = [
  "QUEUED",
  "RUNNING",
  "WAITING",
  "PAUSED",
  "ABORTING",
  "ROLLING_BACK",
  "REVERSING",
  "FAILED",
  "DRY_RUN_DONE",
];

const metaOf = (m: unknown): Record<string, unknown> => (typeof m === "object" && m ? (m as Record<string, unknown>) : {});
/** How many earlier runs a chain of reused imports is followed back for the apps whose push-to-deploy was switched off. */
const PRIOR_HOLD_DEPTH = 10;

/**
 * Reasons the env rewrite lists that a takeover on the machine the source runs on does not change. `cross-server-target`: the app and the
 * database it names sit on different servers, so the old uuid host did not resolve in Coolify either; the takeover keeps the value as it
 * was and the app behaves as before. Every other reason stays a question for the owner (a lab check decides which more may join).
 */
export const IN_PLACE_INFO_REASONS: ReadonlySet<string> = new Set(["cross-server-target"]);

@Injectable()
export class ImportPortService implements ImportStepsPort {
  private readonly planCache = new Map<string, { at: number; plan: ImportPlanResponse }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly importer: ImporterService,
    private readonly executor: ImportExecutorService,
    private readonly apps: ApplicationsService,
    private readonly dbs: DatabasesService,
    private readonly agentWs: AgentWsServer,
    private readonly proxyConfig: ProxyConfigService,
    private readonly dns: DnsAutomationService,
    @Optional() private readonly settings?: ImportSettingsService,
    @Optional() private readonly held?: MoveHeldSettingsService,
  ) {}

  /** The move's own settings carry (tasks and backups held until the switch, tags). Absent without the settings services. */
  carrySettings(userId: string, input: { sessionId: string; sourceKind: RemoteSourceKind; opId: string }): Promise<RunSettingsReport> {
    if (!this.settings) return Promise.resolve({ sections: [], ownerSections: [] });
    return this.settings.carryForRun(userId, input);
  }

  /** The pull check of the plan's images on the server (the agent's docker client has no login) and the team's registry logins, by host. */
  async registryPullCheck(_userId: string, input: { serverId: string; teamId: string; images: readonly string[] }): Promise<RegistryPull[]> {
    const images = [...new Set(input.images)].slice(0, 100);
    if (!images.length) return [];
    const regs = await this.prisma.registry.findMany({ where: { teamId: input.teamId }, select: { url: true } });
    const hosts = new Set(regs.map((r) => registryUrlHost(r.url)));
    let states = new Map(images.map((i) => [i, "unknown" as const] as [string, "ok" | "auth" | "unknown"]));
    try {
      const r = await this.agentWs.sendCommand(input.serverId, pullCheckScript(images), "deploy", 30_000 + images.length * 30_000);
      states = parsePullCheck(r.output ?? "", images);
    } catch {
      /* unreadable: every image stays unknown, never ok */
    }
    return images.map((image) => ({ image, registry: imageRegistryHost(image), state: states.get(image) ?? "unknown", teamLogin: hosts.has(imageRegistryHost(image)) }));
  }

  /** Who else on the server reaches a moved database by its source name (see outside-consumers). Read-only; names only. */
  async outsideConsumers(_userId: string, input: { serverId: string; dbUuids: readonly string[]; movedUuids: readonly string[] }): Promise<OutsideConsumer[] | null> {
    try {
      const r = await this.agentWs.sendCommand(input.serverId, outsideConsumersScript(input.dbUuids, input.movedUuids), "deploy", 90_000);
      return parseOutsideConsumers(r.output ?? "", input.dbUuids);
    } catch {
      return null;
    }
  }

  releaseHeldSettings(userId: string, opId: string): Promise<HeldSettingsReport> {
    return this.held ? this.held.release(userId, opId) : Promise.resolve({ tasks: 0, backups: 0, failed: 0 });
  }

  reholdSettings(userId: string, opId: string): Promise<HeldSettingsReport> {
    return this.held ? this.held.rehold(userId, opId) : Promise.resolve({ tasks: 0, backups: 0, failed: 0 });
  }

  async sessionState(userId: string, sessionId: string | null): Promise<SessionState> {
    if (!sessionId) return "missing";
    const row = await this.prisma.importSession.findUnique({ where: { id: sessionId }, select: { actorId: true, status: true, expiresAt: true } });
    if (!row || row.actorId !== userId) return "missing";
    return row.status === "active" && row.expiresAt.getTime() > Date.now() ? "active" : "expired";
  }

  private async discoverPlan(userId: string, i: { sessionId: string; sourceKind: RemoteSourceKind; dbDataModes?: Record<string, "volume"> }): Promise<ImportPlanResponse> {
    // Mirrors ImporterService.plan WITHOUT its `lastUsedAt` touch: a dry-run must write nothing outside its own rows.
    const { source } = await this.importer.openSession(userId, i.sessionId, i.sourceKind, { renew: false });
    try {
      const fleet = await source.discover();
      const opts = { sourceKind: i.sourceKind, ...(i.dbDataModes && Object.keys(i.dbDataModes).length ? { dbDataModes: i.dbDataModes } : {}) };
      const coverage = buildCoverage(fleet, opts);
      return { ...planImport(fleet, opts), preflight: { ...buildPreflight(fleet, opts), ...(coverage ? { coverage } : {}) } };
    } finally {
      await source.close();
    }
  }

  async plan(userId: string, i: { sessionId: string; sourceKind: RemoteSourceKind; dbDataModes?: Record<string, "volume"> }): Promise<ImportPlanResponse> {
    const key = `${userId}|${i.sessionId}|${i.sourceKind}|${stable(i.dbDataModes ?? {})}`;
    const hit = this.planCache.get(key);
    if (hit && Date.now() - hit.at < PLAN_TTL_MS) return hit.plan;
    const plan = await this.discoverPlan(userId, i);
    this.planCache.set(key, { at: Date.now(), plan });
    for (const [k, v] of this.planCache) if (Date.now() - v.at > PLAN_TTL_MS) this.planCache.delete(k);
    return plan;
  }

  freshPlan(userId: string, i: { sessionId: string; sourceKind: RemoteSourceKind; dbDataModes?: Record<string, "volume"> }): Promise<ImportPlanResponse> {
    return this.discoverPlan(userId, i);
  }

  async planHash(userId: string, i: { sessionId: string; sourceKind: RemoteSourceKind; dbDataModes?: Record<string, "volume"> }): Promise<string> {
    return (await this.discoverPlan(userId, i)).planHash; // never cached: the source must be re-read to bind a run to it
  }

  /** The source's own version string (`GET /version` of the source adapter), or null when it did not report one. Writes nothing. */
  async sourceVersion(userId: string, i: { sessionId: string; sourceKind: RemoteSourceKind }): Promise<string | null> {
    const { source } = await this.importer.openSession(userId, i.sessionId, i.sourceKind, { renew: false });
    try {
      const v = await source.verify();
      return v.ok && v.version ? v.version : null;
    } finally {
      await source.close();
    }
  }

  /**
   * The source servers a run would move and how each lines up with a Tugra server. The same plan the first step shows (its match verdicts
   * and control-plane flag), narrowed to the servers that have an item in scope. A scope the plan cannot resolve is not judged here: the
   * scope step answers it with its own code.
   */
  async sourceHosts(userId: string, i: { sessionId: string; sourceKind: RemoteSourceKind; scope?: RunScope }): Promise<Array<{ ref: string; controlPlane: boolean; tugraServerId: string | null }>> {
    if (i.sourceKind !== "coolify" && i.sourceKind !== "dokploy") return [];
    const plan = await this.importer.plan(userId, { sourceKind: i.sourceKind, sessionId: i.sessionId });
    const resolved = i.scope ? resolveScope(plan, i.scope) : null;
    const inScope = resolved && !("fail" in resolved) ? resolved.inScope : null;
    const used = new Set<string>();
    for (const it of plan.items) if ((it.kind === "app" || it.kind === "database" || it.kind === "service") && (!inScope || inScope.has(it.itemRef))) used.add(hostOfItemRef(it.itemRef));
    // a second row for the machine Coolify itself runs on (matched to the server of the agent that read the plan) is the control plane box too
    const panelServerId = plan.preflight?.agentRead?.agentServerId ?? null;
    // Dokploy names no server for what runs on its own machine: that machine is matched through the panel's address
    const unnamed = i.sourceKind === "dokploy" && used.has("_") ? [{ ref: "_", controlPlane: true, tugraServerId: plan.preflight?.panel?.tugra.serverId ?? null }] : [];
    return [...unnamed, ...(plan.preflight?.hosts ?? []).filter((h) => used.has(h.ref)).map((h) => ({ ref: h.ref, controlPlane: h.controlPlane === true || (!!panelServerId && h.tugra?.serverId === panelServerId), tugraServerId: h.tugra?.serverId ?? null }))];
  }

  async appRefs(userId: string, i: { sessionId: string; sourceKind: RemoteSourceKind; scope?: RunScope }): Promise<string[]> {
    const plan = await this.importer.plan(userId, { sourceKind: i.sourceKind, sessionId: i.sessionId });
    const resolved = i.scope ? resolveScope(plan, i.scope) : null;
    const inScope = resolved && !("fail" in resolved) ? resolved.inScope : null;
    return plan.items.filter((it) => it.kind === "app" && (!inScope || inScope.has(it.itemRef))).map((it) => it.itemRef);
  }

  /** Health of every source resource right now, or null when the source offers no such read. Writes nothing. */
  async sourceHealth(userId: string, i: { sessionId: string; sourceKind: RemoteSourceKind }): Promise<SourceHealthRow[] | null> {
    const { source } = await this.importer.openSession(userId, i.sessionId, i.sourceKind, { renew: false });
    try {
      return source.healthBaseline ? await source.healthBaseline() : null;
    } finally {
      await source.close();
    }
  }

  /** Resolve a run's scope against a fresh plan into mapping exclusions and skipped stacks, bound by the mapping hash PREFLIGHT re-checks. Read-only. */
  async scopeApply(userId: string, i: Parameters<NonNullable<RunImportPort["scopeApply"]>>[1]): ReturnType<NonNullable<RunImportPort["scopeApply"]>> {
    const read = { sessionId: i.sessionId, sourceKind: i.sourceKind, ...(i.dbDataModes ? { dbDataModes: i.dbDataModes } : {}) };
    // a campaign made of many runs reads the plan once (the short cache), not once per run; the hash is still compared
    const plan = i.recentPlan ? await this.plan(userId, read) : await this.discoverPlan(userId, read);
    if (plan.planHash !== i.planHash) throw new ConflictException("plan-changed");
    const scope = resolveScope(plan, i.scope);
    if ("fail" in scope) return { ok: false, code: scope.fail };
    const { mapping, serviceChoices } = applyScope(plan, scope.inScope, { ...(i.serviceChoices ? { serviceChoices: i.serviceChoices } : {}) });
    const res = await this.importer.resolveMapping(userId, {
      sessionId: i.sessionId,
      sourceKind: i.sourceKind,
      planHash: i.planHash,
      targetServerId: i.targetServerId,
      ...(i.environmentId ? { environmentId: i.environmentId } : {}),
      ...(i.reconcile !== undefined ? { reconcile: i.reconcile } : {}),
      ...(i.dbDataModes ? { dbDataModes: i.dbDataModes } : {}),
      ...(i.acks ? { acks: i.acks } : {}),
      ...(i.serverMap ? { serverMap: i.serverMap } : {}),
      mapping,
    });
    return { ok: true, mapping, mappingHash: res.mappingHash, ...(serviceChoices ? { serviceChoices } : {}), kept: scope.kept, excluded: scope.excluded, binding: bindingOf(plan, i.scope, scope.inScope) };
  }

  /** How a scoped run's own items differ from a fresh read of the source (never cached: a reconnect or a promotion binds to it). */
  async scopeDrift(userId: string, i: { sessionId: string; sourceKind: RemoteSourceKind; dbDataModes?: Record<string, "volume">; binding: ScopeBinding }): Promise<ScopeDrift> {
    const plan = await this.discoverPlan(userId, { sessionId: i.sessionId, sourceKind: i.sourceKind, ...(i.dbDataModes ? { dbDataModes: i.dbDataModes } : {}) });
    return scopeDrift(i.binding, plan).drift;
  }

  /**
   * The source servers a real run would move from that have no online agent. Uses the plan route's placement facts (a registered server
   * the source server matches, and whether its agent is online). Coolify only: no other source is gated. Writes nothing the plan route
   * does not already write (its session's last-used stamp).
   */
  async sourceAgentGaps(userId: string, i: { sessionId: string; sourceKind: RemoteSourceKind; mapping?: ImportMappingDoc }): ReturnType<NonNullable<RunImportPort["sourceAgentGaps"]>> {
    if (i.sourceKind !== "coolify") return { gaps: [], unverified: false };
    const plan = await this.importer.plan(userId, { sourceKind: i.sourceKind, sessionId: i.sessionId });
    return sourceAgentGaps(plan.preflight ? { items: plan.items, preflight: plan.preflight } : { items: plan.items }, i.mapping);
  }

  resolveMapping(userId: string, input: ImportMappingResolveInput): Promise<ResolvedMapping> {
    return this.importer.resolveMapping(userId, input);
  }

  async runsOfOps(teamId: string, opIds: readonly string[]): Promise<string[]> {
    if (!opIds.length) return [];
    const rows = await this.prisma.migrationRun.findMany({ where: { teamId, OR: [{ opId: { in: [...opIds] } }, { opHistory: { hasSome: [...opIds] } }] }, orderBy: { createdAt: "asc" }, select: { id: true }, take: 50 });
    return rows.map((r) => r.id);
  }

  async storedMappingExists(userId: string, sessionId: string): Promise<boolean> {
    const p = await this.importer.getMapping(userId, sessionId);
    const d = p.doc;
    return !!d && (Object.keys(d.items).length > 0 || Object.keys(d.projects).length > 0 || Object.keys(d.gitSources).length > 0 || d.acks.length > 0);
  }

  /** Mirrors ImporterService.previewServices WITHOUT its `lastUsedAt` touch (a dry-run writes nothing outside its own rows). */
  async previewServices(userId: string, input: { sessionId: string; sourceKind: RemoteSourceKind; choices?: Record<string, ServiceChoice> }): Promise<ServicePreview[]> {
    const { source, session } = await this.importer.openSession(userId, input.sessionId, input.sourceKind, { renew: false });
    try {
      const fleet = await source.discover();
      const plan = planImport(fleet, { sourceKind: session.sourceKind });
      const choices = validateServiceChoices(fleet, plan.items, input.choices);
      const services = [...fleet.services].sort((a, b) => (ns("service", a.serverRef, a.sourceRef) < ns("service", b.serverRef, b.sourceRef) ? -1 : 1));
      const clashes = await serviceNameClashes(this.prisma, { sessionTeamId: session.teamId, importTeamIds: await this.importer.importTeamIdsOf(userId), services, choices, importAppNames: fleet.apps.map((a) => a.name) });
      return await mapLimit(services, 4, async (svc) => {
        let bundle;
        try {
          // names only (no value is shown): a source that can tell them without a secret read does, so the dry run makes no sealed request for variables
          bundle = await (source.fetchServiceBundleNames ?? source.fetchServiceBundle)?.call(source, svc.sourceRef);
        } catch {
          bundle = undefined; // a fixed degrade: the card says secretsAvailable:false, never the error text
        }
        return buildServicePreview(svc, choices[ns("service", svc.serverRef, svc.sourceRef)], bundle, clashes.get(ns("service", svc.serverRef, svc.sourceRef)));
      });
    } finally {
      await source.close();
    }
  }

  async target(userId: string, input: { serverId: string; dnsCredentialId?: string; hosts: readonly string[] }): Promise<TargetFacts> {
    const server = await this.prisma.server.findUnique({ where: { id: input.serverId }, select: { name: true, proxyBind: true, dnsCredentialId: true, capabilities: true, teamId: true, os: true, osVersion: true } });
    if (!server) return { serverName: "", agentOnline: false, capabilities: [], acmeEmailOk: false, proxyBind: null, dnsCredential: false, zones: [] };
    const cfg = await this.proxyConfig.resolveFor(input.serverId).catch(() => null);
    let acmeEmailOk = false;
    try {
      validateAcmeEmail(cfg?.acmeEmail ?? "");
      acmeEmailOk = true;
    } catch {
      acmeEmailOk = false;
    }
    const credentialId = input.dnsCredentialId ?? server.dnsCredentialId ?? undefined;
    const zones = credentialId
      ? await mapLimit([...new Set(input.hosts)].slice(0, ZONE_HOST_CAP), 4, async (host) => {
          try {
            const z = await this.dns.findZoneFor(userId, credentialId, host);
            return { host, zone: z?.zoneName ?? null, sslMode: z?.sslMode ?? null, lookupFailed: false };
          } catch {
            return { host, zone: null, sslMode: null, lookupFailed: true };
          }
        })
      : [];
    // R7: the newest disk reading the agent sent, and what the team can back up to (a failed read is reported as unreadable, never left out)
    const metric = await this.prisma.metric.findFirst({ where: { serverId: input.serverId }, orderBy: { ts: "desc" }, select: { diskUsed: true, diskTotal: true, ts: true } }).catch(() => undefined);
    const disk = metric ? diskReadingOf(metric, Date.now()) : null; // no row and a failed read both say "no reading", which the gate warns about
    const backupDestinations = await this.prisma.backupDestination.count({ where: { teamId: server.teamId } }).catch(() => null);
    const cloudflareLocked = await this.prisma.application
      .findMany({ where: lockedAppsWhere(input.serverId), select: { name: true }, orderBy: { name: "asc" } })
      .then((rows) => rows.map((r) => r.name))
      .catch(() => null);
    return {
      serverName: server.name,
      agentOnline: this.agentWs.isOnline(input.serverId),
      capabilities: server.capabilities ?? [],
      acmeEmailOk,
      proxyBind: server.proxyBind,
      cloudflareLocked,
      dnsCredential: !!credentialId,
      zones,
      disk,
      os: server.os,
      osVersion: server.osVersion,
      backupDestinations,
    };
  }

  // ── IMPORT ──

  apply(userId: string, input: ImportApplyInput, opts: { inPlace?: boolean } = {}): Promise<{ opId: string }> {
    // A run's runs, retries and promotion share one import session and its one consent for secret values: it ends with the session or with
    // the last run that uses it (`releaseConsent`), not after each apply.
    return this.executor.apply(userId, input, { keepConsent: true, ...(opts.inPlace ? { inPlace: true } : {}) });
  }

  async consentState(userId: string, i: { sessionId: string; sourceKind: RemoteSourceKind }): Promise<{ applies: boolean; standing: boolean; classes: string[]; agentServerId: string | null }> {
    return this.importer.consentState(userId, i.sessionId);
  }

  async releaseConsent(_userId: string, i: { sessionId: string }): Promise<void> {
    const rows = await this.prisma.migrationRun.findMany({ where: { sessionId: i.sessionId, status: { in: CONSENT_HOLDING_STATUSES } }, select: { id: true, status: true }, take: 500 });
    // a finished dry run that was already promoted has nothing left to start
    const dry = rows.filter((r) => r.status === "DRY_RUN_DONE").map((r) => r.id);
    const promoted = dry.length ? new Set((await this.prisma.migrationRun.findMany({ where: { promotedFromId: { in: dry } }, select: { promotedFromId: true } })).map((r) => r.promotedFromId)) : new Set<string | null>();
    const holding = rows.filter((r) => r.status !== "DRY_RUN_DONE" || !promoted.has(r.id));
    if (holding.length === 0) await this.importer.endSessionConsent(i.sessionId);
  }

  async opSnapshot(userId: string, opId: string): Promise<OpSnapshot> {
    const view = await this.executor.status(userId, opId);
    const row = await this.prisma.bulkOperation.findUnique({ where: { id: opId }, select: { meta: true, cancelRequestedAt: true } });
    const meta = metaOf(row?.meta);
    const plan = (view.plan ?? null) as { items?: Array<{ itemRef?: unknown; kind?: unknown; dependsOn?: unknown }> } | null;
    return {
      id: opId,
      rolledBack: typeof meta.rolledBackAt === "string",
      cancelRequested: !!row?.cancelRequestedAt,
      tasks: view.tasks.map((t) => ({
        itemRef: t.itemRef,
        kind: t.kind,
        status: t.status,
        resourceType: t.resourceType,
        resourceId: t.resourceId,
        name: t.name,
        gitStatus: t.git?.status ?? null,
      })),
      planItems: (plan?.items ?? [])
        .filter((i) => typeof i.itemRef === "string" && typeof i.kind === "string")
        .map((i) => {
          const proposed = (i as { proposed?: { domain?: unknown; image?: unknown } }).proposed;
          return {
            itemRef: i.itemRef as string,
            kind: i.kind as string,
            dependsOn: Array.isArray(i.dependsOn) ? i.dependsOn.filter((d): d is string => typeof d === "string") : [],
            ...(proposed && "domain" in proposed ? { domain: typeof proposed.domain === "string" && proposed.domain ? proposed.domain : null } : {}),
            ...(proposed && "image" in proposed ? { image: typeof proposed.image === "string" && proposed.image ? proposed.image : null } : {}),
          };
        }),
    };
  }

  /**
   * The op's DONE compose services with the apps that depend on each: an app depends on a service when it joined the service's private
   * network (what REMAP_ENV's service-host rewrite does). Reads only: `executor.status` is the authorization (op ownership).
   */
  async serviceLinks(userId: string, opId: string): Promise<ServiceLink[]> {
    await this.executor.status(userId, opId);
    const tasks = await this.prisma.bulkTask.findMany({ where: { opId }, select: { itemRef: true, kind: true, status: true, resourceType: true, resourceId: true, result: true } });
    const services = tasks.filter((t) => t.kind === "service" && t.status === "DONE" && t.resourceType === "application" && !!t.resourceId && !!t.itemRef);
    if (services.length === 0) return [];
    const appTasks = tasks.filter((t) => t.kind === "app" && t.status === "DONE" && t.resourceType === "application" && !!t.resourceId);
    const rows = await this.prisma.application.findMany({ where: { id: { in: appTasks.map((t) => t.resourceId as string) } }, select: { id: true, networks: true } });
    const excluded = metaOf((await this.prisma.bulkOperation.findUnique({ where: { id: opId }, select: { meta: true } }))?.meta).vxExcluded;
    const doneData = new Set(tasks.filter((t) => t.kind === "data" && t.status === "DONE" && !!t.itemRef).map((t) => t.itemRef as string));
    // a copy that is STILL EXPECTED: a streamable copy volume the owner did not exclude and whose data task has not finished. A volume the
    // stream cannot carry is not "expected" (VERIFY lists it as not migrated and the owner acknowledges it there).
    // With the stream switched off no target, transfer or data task can ever exist (VERIFY lists the volumes as not migrated, ackable), and
    // an object store's volume is not streamed at all (Object migration moves the buckets): neither is ever "still expected".
    const streamOn = vxEnabled();
    const dataPending = (itemRef: string, result: unknown): boolean =>
      streamOn && !isObjectStoreResult(result) && serviceVolumesOf(result).some((v) => {
        const ref = serviceVolumeStreamable(v) ? volumeItemRef(itemRef, v.key) : null;
        return !!ref && !(excluded && typeof excluded === "object" && ref in (excluded as Record<string, unknown>)) && !doneData.has(`data:${ref}`);
      });
    const names = await this.prisma.application.findMany({ where: { id: { in: services.map((t) => t.resourceId as string) } }, select: { id: true, name: true } });
    const nameOf = new Map(names.map((n) => [n.id, n.name]));
    return services.map((t) => {
      const net = (t.result as { privateNetwork?: { network?: unknown } } | null)?.privateNetwork?.network;
      const network = typeof net === "string" ? net : null;
      const r = (t.result ?? {}) as { serviceDomains?: { applied?: unknown }; hold?: unknown };
      return {
        itemRef: t.itemRef as string,
        appId: t.resourceId as string,
        name: nameOf.get(t.resourceId as string) ?? null,
        objectStore: isObjectStoreResult(t.result),
        dependants: network ? rows.filter((r) => (r.networks ?? []).includes(network)).map((r) => r.id).sort() : [],
        dataPending: dataPending(t.itemRef as string, t.result),
        hold: r.hold === true,
        public: !network && r.hold !== true && typeof r.serviceDomains?.applied === "number" && r.serviceDomains.applied > 0,
      };
    });
  }

  async opsSince(userId: string, serverId: string, since: Date): Promise<string[]> {
    const rows = await this.prisma.bulkOperation.findMany({
      where: { kind: "import", actorId: userId, createdAt: { gte: since }, meta: { path: ["serverId"], equals: serverId } } as Prisma.BulkOperationWhereInput,
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    return rows.map((r) => r.id);
  }

  /** The kinds of task that leave an app or database record behind (a compose stack is an application row of kind `service`). */
  private static readonly RECORD_KINDS = ["app", "database", "service"];

  async priorImports(userId: string, i: { runId: string; serverIds: readonly string[]; itemRefs: readonly string[]; excludeOpId: string | null }): Promise<PriorOp[]> {
    void userId;
    if (!i.itemRefs.length || !i.serverIds.length) return [];
    const kinds = ImportPortService.RECORD_KINDS;
    const types = ["application", "database"];
    const hit = await this.prisma.bulkTask.findMany({
      where: { itemRef: { in: [...i.itemRefs] }, status: "DONE", kind: { in: kinds }, resourceType: { in: types }, serverId: { in: [...i.serverIds] }, ...(i.excludeOpId ? { opId: { not: i.excludeOpId } } : {}), operation: { kind: "import" } },
      select: { opId: true },
    });
    const opIds = [...new Set(hit.map((t) => t.opId))];
    if (!opIds.length) return [];
    // everything each of those operations holds on these servers, kept only where the record still exists
    const held = await this.prisma.bulkTask.findMany({
      where: { opId: { in: opIds }, serverId: { in: [...i.serverIds] }, status: "DONE", kind: { in: kinds }, resourceType: { in: types } },
      select: { opId: true, itemRef: true, resourceId: true, resourceType: true },
    });
    const ids = (type: string) => held.filter((t) => t.resourceType === type && t.resourceId).map((t) => t.resourceId as string);
    const appIds = ids("application");
    const dbIds = ids("database");
    const liveApps = new Set(appIds.length ? (await this.prisma.application.findMany({ where: { id: { in: appIds } }, select: { id: true } })).map((a) => a.id) : []);
    const liveDbs = new Set(dbIds.length ? (await this.prisma.database.findMany({ where: { id: { in: dbIds } }, select: { id: true } })).map((d) => d.id) : []);
    const alive = held.filter((t) => !!t.itemRef && !!t.resourceId && (t.resourceType === "database" ? liveDbs : liveApps).has(t.resourceId));
    const ops = await this.prisma.bulkOperation.findMany({ where: { id: { in: opIds } }, select: { id: true, actorId: true, meta: true, tasks: { select: { status: true, kind: true, itemRef: true } } } });
    const runs = await this.prisma.migrationRun.findMany({ where: { id: { not: i.runId }, OR: [{ opId: { in: opIds } }, { opHistory: { hasSome: opIds } }] }, select: { id: true, status: true, opId: true, opHistory: true }, take: 200 });
    const asked = new Set(i.itemRefs);
    const out: PriorOp[] = [];
    for (const op of ops) {
      if (typeof metaOf(op.meta).rolledBackAt === "string") continue; // its records were removed
      const mine = alive.filter((t) => t.opId === op.id);
      const refs = [...new Set(mine.filter((t) => asked.has(t.itemRef as string)).map((t) => t.itemRef as string))];
      if (!refs.length) continue;
      const extra = new Set(mine.filter((t) => !asked.has(t.itemRef as string)).map((t) => t.itemRef as string)).size;
      out.push({
        opId: op.id,
        actorId: op.actorId,
        running: op.tasks.some((t) => ["PENDING", "RUNNING", "AWAITING_CUTOVER"].includes(t.status) && t.kind !== "data" && !(t.itemRef ?? "").startsWith("data:")),
        runs: runs.filter((r) => r.opId === op.id || r.opHistory.includes(op.id)).map((r) => ({ id: r.id, status: r.status, current: r.opId === op.id })),
        refs,
        extra,
      });
    }
    return out;
  }

  async adoptOp(userId: string, i: { runId: string; opId: string; fromOpId: string | null }): Promise<AdoptOutcome> {
    return this.prisma.$transaction(async (tx) => {
      const op = await tx.bulkOperation.findUnique({ where: { id: i.opId }, select: { id: true, kind: true, actorId: true, meta: true, cancelRequestedAt: true, tasks: { select: { id: true, itemRef: true, kind: true, status: true, resourceId: true } } } });
      if (!op || op.kind !== "import" || typeof metaOf(op.meta).rolledBackAt === "string") return { ok: false as const, reason: "gone" as const };
      if (op.actorId !== userId) return { ok: false as const, reason: "not-yours" as const };
      if (op.tasks.some((t) => ["PENDING", "RUNNING", "AWAITING_CUTOVER"].includes(t.status) && t.kind !== "data" && !(t.itemRef ?? "").startsWith("data:"))) return { ok: false as const, reason: "running" as const };
      const holder = await tx.migrationRun.findFirst({ where: { id: { not: i.runId }, opId: i.opId }, select: { id: true, status: true, opHistory: true } });
      if (holder && holder.status !== "ABORTED") return { ok: false as const, reason: "live-run" as const, run: holder.id, status: holder.status };
      // the run that gave the server back lets the operation go (it keeps it in its history), so the unique operation of a run can be this run's
      if (holder) await tx.migrationRun.update({ where: { id: holder.id }, data: { opId: null, ...(holder.opHistory.includes(i.opId) ? {} : { opHistory: { push: i.opId } }) } });
      // the abort of that run cancelled the operation (its migration token was revoked with it): a cancelled operation is refused by the env rewrite and the login repair
      if (op.cancelRequestedAt) await tx.bulkOperation.update({ where: { id: i.opId }, data: { cancelRequestedAt: null } });
      let moved = 0;
      if (i.fromOpId && i.fromOpId !== i.opId) {
        const have = new Map(op.tasks.filter((t) => !!t.itemRef).map((t) => [t.itemRef as string, t] as const));
        const incoming = await tx.bulkTask.findMany({ where: { opId: i.fromOpId }, select: { id: true, itemRef: true, status: true, resourceId: true } });
        for (const t of incoming) {
          if (!t.itemRef) continue;
          const mine = have.get(t.itemRef);
          // a repeat (the earlier import has the record, this one skipped it) stays where it is; anything else of the earlier operation gives way to the newer row
          if (mine && mine.status === "DONE" && !!mine.resourceId && !(t.status === "DONE" && !!t.resourceId)) continue;
          if (mine) await tx.bulkTask.delete({ where: { id: mine.id } });
          await tx.bulkTask.update({ where: { id: t.id }, data: { opId: i.opId } });
          moved++;
        }
      }
      return { ok: true as const, moved };
    });
  }

  async priorAutoDeployHeld(i: { heldRunId: string; opId: string }): Promise<string[]> {
    // the earlier run may itself have reused the import of a run before it (and, made before the ids were carried over, not recorded what that run
    // held): the chain of reuses is followed back to the run that switched push-to-deploy off, a few links at most
    const found = new Set<string>();
    const seen = new Set<string>();
    let runId: string | null = i.heldRunId;
    while (runId && !seen.has(runId) && seen.size < PRIOR_HOLD_DEPTH) {
      seen.add(runId);
      const step: { compensation: unknown } | null = await this.prisma.migrationRunStep.findUnique({ where: { runId_key: { runId, key: "IMPORT" } }, select: { compensation: true } });
      const comp = metaOf(step?.compensation);
      const held = comp.autoDeployHeld;
      if (Array.isArray(held)) for (const x of held) if (typeof x === "string") found.add(x);
      const reuse = metaOf(comp.reuse);
      runId = typeof reuse.run === "string" && reuse.opId === i.opId ? reuse.run : null;
    }
    const ids = [...found];
    if (!ids.length) return [];
    // only the apps of the operation the run uses: an id the earlier run held for another operation is not this run's to restore
    const mine = await this.prisma.bulkTask.findMany({ where: { opId: i.opId, status: "DONE", resourceType: "application", resourceId: { in: ids } }, select: { resourceId: true } });
    const own = new Set(mine.map((t) => t.resourceId as string));
    return ids.filter((id) => own.has(id));
  }

  async cancelOp(userId: string, opId: string): Promise<void> {
    await this.executor.cancel(userId, opId);
  }

  async rollbackOp(userId: string, opId: string, opts: RollbackOptions): Promise<void> {
    await this.executor.rollback(userId, opId, opts);
  }

  async opItems(userId: string, opId: string, applyInput?: Pick<RunApplyInput, "mapping" | "serviceChoices">): Promise<RunReport["items"]> {
    const snap = await this.opSnapshot(userId, opId);
    const left = applyInput ? leftOutRefs(applyInput) : new Set<string>();
    return snap.tasks
      .filter((t) => t.kind !== "volume" && !taskLeftOut(t.itemRef, left))
      .map((t) => {
        const outcome = t.status === "DONE" ? "moved" : t.status === "FAILED" || t.status === "FAILED_VERIFY" ? "failed" : "skipped";
        const kind = t.kind === "app" || t.kind === "database" || t.kind === "service" ? t.kind : (t.itemRef ?? "").startsWith("data:volume") ? "volume" : "database";
        return {
          kind,
          name: (t.name ?? t.itemRef ?? "").slice(0, 300),
          outcome,
          code: outcome === "moved" ? null : `import.task-${t.status.toLowerCase().replace(/_/g, "-")}`,
          evidence: "hub-verified" as const,
        };
      });
  }

  async opDataIntegrity(userId: string, runId: string, opId: string): Promise<RunReport["dataIntegrity"]> {
    const op = await this.prisma.bulkOperation.findUnique({ where: { id: opId }, include: { tasks: true } });
    if (!op || op.kind !== "import" || op.actorId !== userId) return []; // another user's op, or none: nothing is leaked
    const meta = metaOf(op.meta);
    const plan = meta.plan as { items?: unknown } | undefined;
    const dbIds = op.tasks.filter((t) => t.resourceType === "database" && t.resourceId).map((t) => t.resourceId as string);
    const [dbs, transfers, parity] = await Promise.all([
      dbIds.length ? this.prisma.database.findMany({ where: { id: { in: dbIds } }, select: { id: true, engine: true, name: true } }) : Promise.resolve([]),
      this.prisma.migrationVolumeTransfer.findMany({
        where: { opId, destType: { in: ["db-dump", "db-data"] } },
        select: { resourceId: true, destType: true, state: true, partsDone: true, rawBytesDone: true, rawBytesFinal: true, parts: { select: { idx: true, rawOffset: true, rawLen: true, rawSha256: true }, orderBy: { idx: "asc" } } },
      }),
      this.prisma.migrationRunCheck.findMany({ where: { runId, stepKey: "VERIFY", checkId: "db-logical-parity" }, select: { subject: true, status: true, evidence: true } }),
    ]);
    return buildDataIntegrity({
      tasks: op.tasks.map((t) => ({ itemRef: t.itemRef, kind: t.kind, status: t.status, resourceType: t.resourceType, resourceId: t.resourceId, result: t.result })),
      transfers,
      streamRefs: dbStreamModeRefs(meta),
      volumeRefs: dbVolumeModeRefs(plan?.items),
      parity: parity.map((p) => ({ subject: p.subject, status: p.status, evidence: p.evidence && typeof p.evidence === "object" && !Array.isArray(p.evidence) ? (p.evidence as Record<string, unknown>) : null })),
      engineOf: new Map(dbs.map((d) => [d.id, d.engine as string])),
      nameOf: new Map(dbs.map((d) => [d.id, d.name])),
    });
  }

  async mintCommand(userId: string, opId: string, hubBase: string, opts: { reissue: boolean; certs: boolean }) {
    const r = opts.reissue
      ? await this.executor.reissueMigrationToken(userId, opId, hubBase, { certs: opts.certs })
      : await this.executor.mintMigrationToken(userId, opId, hubBase, { certs: opts.certs });
    return { expiresAt: r.expiresAt, command: r.command, ...("commands" in r && r.commands ? { commands: r.commands } : {}) };
  }

  // ── REMAP_ENV ──

  async remapPending(userId: string, opId: string): Promise<boolean> {
    void userId;
    const row = await this.prisma.bulkOperation.findUnique({ where: { id: opId }, select: { meta: true } });
    const undo = metaOf(row?.meta).remapUndo as { undoneAt?: string } | undefined;
    return !!undo && !undo.undoneAt;
  }

  async remapPlan(userId: string, opId: string, opts: { inPlace?: boolean } = {}): Promise<RemapSummary> {
    const pub = await this.executor.remapEnvPlan(userId, opId);
    const apps = pub.apps as Array<{ name?: string; changes: unknown[]; needsManual: Array<{ key?: unknown; reason?: unknown }> }>;
    const rows = apps.flatMap((a, ai) => a.needsManual.map((n) => ({ ai, app: a.name ?? "", key: typeof n.key === "string" ? n.key : "", reason: typeof n.reason === "string" ? n.reason : "" })));
    // a takeover leaves a reference that already pointed across servers in Coolify exactly where it was: nothing changes for it, so it is shown but never asked about
    const info = opts.inPlace ? rows.filter((r) => IN_PLACE_INFO_REASONS.has(r.reason)) : [];
    const manual = rows.filter((r) => !info.includes(r));
    return {
      planHash: pub.planHash,
      appsToWrite: apps.filter((a) => a.changes.length > 0).length,
      needsManualKeys: manual.length,
      needsManualApps: new Set(manual.map((r) => r.ai)).size,
      manual: manual.filter((r) => r.key && r.app).slice(0, 100).map((r) => ({ app: r.app.slice(0, 120), key: r.key.slice(0, 120), reason: r.reason.slice(0, 60) })),
      ...(opts.inPlace ? { infoKeys: info.length } : {}),
    };
  }

  async remapApply(userId: string, opId: string, confirmToken: string): Promise<RemapApplyResult> {
    const r = await this.executor.remapEnvApply(userId, opId, confirmToken);
    return { applied: r.failed.length === 0, failed: r.failed.length, linkFailed: r.linkFailed.length };
  }

  async remapUndo(userId: string, opId: string): Promise<boolean> {
    return (await this.executor.remapEnvUndo(userId, opId)).undone;
  }

  // ── DEPLOY_DARK ──

  async appState(userId: string, appId: string): Promise<ResourceState> {
    void userId;
    const a = await this.prisma.application.findUnique({ where: { id: appId }, select: { status: true, name: true } });
    return a ? { exists: true, status: a.status, name: a.name } : { exists: false, status: "NEW", name: null };
  }

  async dbState(userId: string, dbId: string): Promise<ResourceState> {
    void userId;
    const d = await this.prisma.database.findUnique({ where: { id: dbId }, select: { status: true, name: true } });
    return d ? { exists: true, status: d.status, name: d.name } : { exists: false, status: "NEW", name: null };
  }

  async startDb(userId: string, dbId: string): Promise<ResourceState> {
    const op = await this.prisma.bulkTask.findFirst({ where: { resourceId: dbId, kind: "database", status: "DONE" }, select: { opId: true } });
    if (op) await pinDatabaseBeforeStart({ prisma: this.prisma, databases: this.dbs }, userId, op.opId, dbId);
    const v = await this.dbs.provision(userId, dbId);
    return { exists: true, status: v.status, name: v.name };
  }

  stopDb(userId: string, dbId: string): Promise<void> {
    return this.dbs.stop(userId, dbId);
  }

  stopApp(userId: string, appId: string): Promise<void> {
    return this.apps.stop(userId, appId);
  }

  async autoDeployState(userId: string, appId: string): Promise<boolean | null> {
    void userId;
    const a = await this.prisma.application.findUnique({ where: { id: appId }, select: { autoDeploy: true } });
    return a ? a.autoDeploy : null;
  }

  async commitPins(userId: string, opId: string): Promise<Array<{ appId: string; commit: string }>> {
    void userId;
    const tasks = await this.prisma.bulkTask.findMany({ where: { opId, status: "DONE", resourceType: "application" }, select: { resourceId: true, result: true } });
    const out: Array<{ appId: string; commit: string }> = [];
    for (const t of tasks) {
      const pin = t.result && typeof t.result === "object" ? (t.result as { commitPin?: { commit?: unknown; release?: unknown } }).commitPin : undefined;
      if (t.resourceId && pin && pin.release === true && typeof pin.commit === "string" && /^[0-9a-f]{7,40}$/.test(pin.commit)) out.push({ appId: t.resourceId, commit: pin.commit });
    }
    return out;
  }

  releaseCommitPin(userId: string, appId: string, commit: string): Promise<boolean> {
    // the write goes through ApplicationsService (permission + audit); this adapter only reads Prisma
    return this.apps.releaseCommitPin(userId, appId, commit);
  }

  setAutoDeploy(userId: string, appId: string, enabled: boolean): Promise<void> {
    return this.apps.setAutoDeploy(userId, appId, enabled);
  }

  prebuild(userId: string, appId: string): Promise<{ built: boolean }> {
    return this.apps.prebuild(userId, appId).then((r) => ({ built: r.built }));
  }

  async pinImage(userId: string, appId: string, digest: string): Promise<{ pinned: boolean }> {
    const a = await this.prisma.application.findUnique({ where: { id: appId }, select: { source: true, image: true } });
    if (!a || a.source !== "IMAGE" || !a.image) return { pinned: false };
    const ref = pinnedImageRef(a.image, digest);
    if (!ref || ref === a.image) return { pinned: false };
    await this.apps.setSource(userId, appId, { image: ref });
    return { pinned: true };
  }

  pinExactImage(userId: string, target: ExactTarget): Promise<{ pinned: boolean; state: "pinned" | "same" | "refused" }> {
    return writeExactImage({ prisma: this.prisma, apps: this.apps, databases: this.dbs }, userId, target);
  }

  restoreExactImage(userId: string, target: ExactRestoreTarget): Promise<{ restored: boolean }> {
    return restoreSourceImage({ prisma: this.prisma, apps: this.apps, databases: this.dbs }, userId, target);
  }

  async deployments(appId: string, keyPrefix: string): Promise<DeploymentRef[]> {
    const rows = await this.prisma.deployment.findMany({
      where: { appId, idempotencyKey: { startsWith: keyPrefix } },
      select: { id: true, idempotencyKey: true, status: true, trigger: true, requestedBy: true },
      orderBy: { createdAt: "asc" },
    });
    return rows.map((r) => ({ id: r.id, key: r.idempotencyKey ?? "", status: r.status, trigger: r.trigger, requestedBy: r.requestedBy }));
  }

  async cancelDeployment(userId: string, appId: string, deploymentId: string): Promise<void> {
    await this.apps.cancelDeployment(userId, appId, deploymentId);
  }

  async deploy(userId: string, appId: string, key: string): Promise<DeploymentRef | null> {
    const d = await this.apps.deploy(userId, appId, undefined, key);
    return d ? { id: d.id, key: d.idempotencyKey ?? key, status: d.status, trigger: d.trigger, requestedBy: d.requestedBy } : null;
  }
}
