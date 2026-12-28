import { isReservedName } from "../deploy/reserved-names";
import { imageRegistryHost, registryUrlHost } from "./registry-host";
import { DEPLOY_LOGS_PER_APP, type SourceDeployment } from "./sources/coolify-map";
import { gitSourcesUsableBy } from "../git-sources/source-scope";
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, Optional, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { teamConfinement, teamHiddenByConfinement } from "../common/team-confinement";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { assertEdition } from "../common/edition";
import { AppSecretRefsService } from "../applications/app-secret-refs.service";
import { SecretProvidersService } from "../secret-providers/secret-providers.service";
import { TeamAccessService } from "../common/team-access.service";
import { MigratorService } from "../migrator/migrator.service";
import { ApplicationsService } from "../applications/applications.service";
import { DatabasesService } from "../databases/databases.service";
import { CryptoService } from "../crypto/crypto.service";
import { GitSourcesService } from "../git-sources/git-sources.service";
import { GitLinkResolverService, type GitLinkRow } from "./git-link-resolver.service";
import { ProjectsService } from "../projects/projects.service";
import type { CreateDatabaseInput } from "../databases/dto";
import { ImporterService } from "./importer.service";
import { LocalDockerSource } from "./sources/local-docker.source";
import { planImport, ns, ENV_RISK_UNRESOLVED, ENV_RISK_INVALID } from "./import-planner";
import { isLinkEnvKeyAllowed, isValidUserEnvKey } from "../common/env-key";
import { mapSourceEnvFlags } from "./env-auto-flags";
import { labelGate, type LabelGate } from "./label-gate";
import { mapBuildPack } from "./buildpack-map";
import { IMPORT_REASON_CODES, type ImportReasonCode } from "@tugra/shared";
import { why, type Reasoned, type Unmapped } from "./reason";
import { NOBODY, closedToVisitors } from "../common/nobody";
import { foreignAppToCreateInput, isRepolessDockerfile, repolessDockerfileProblem, foreignAppToIngressPlan, foreignAppToPostCreateConfig, foreignAppToVolumes, foreignDbToCreateInput } from "./apply-map";
import { MIGRATOR_ENGINES } from "./migrator-recipe";
import { seedTasks, deriveOpStatus, isAcked, isRunnable, skipReason, hasUnackedBlocker, type TaskSeed, type TaskStatus } from "./import-executor.logic";
import { MigrationTokenService } from "./migration-token.service";
import { assertSafeBase, buildMigrationCommand, buildMigrationCommands, buildMigrationCommandsTemplate, buildMigrationCommandTemplate } from "./migration-command";
import { cleanupOpStaging } from "./migration-staging";
import type { ForeignApp, ForeignDb, ForeignFleet, ForeignGitProvider, ForeignService, ServiceBundle } from "./foreign-fleet";
import { transformServiceCompose, type ServiceTransformResult } from "./import-service-map";
import { buildServiceChecklist, type ChecklistItem } from "./service-checklist";
import { validateImagePins, validateServiceChoices } from "./service-choices";
import { isExactPinFor } from "./exact-image";
import { buildDbLoginReadScript, isLoginEngine, loginFromRead, parseDbLoginRead } from "./coolify-db-login";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { stackImagesOf } from "./stack-images";
import { generatedOnlyTemplate } from "../templates/catalog";
import { composeProject } from "../deploy/compose-script";
import { createHash, randomBytes } from "node:crypto";
import { remapEnv, credsFromUrlForHost, type DbRemapTarget, type AppRemapTarget, type ServiceRemapTarget } from "./env-rewrite";
import { tokenizeDockerOptions } from "../deploy/deploy-script";
import type { DatabaseView } from "../databases/databases.service";

import { SetBasicAuthSchema } from "../applications/dto";
import type { ImportSource, FetchedDbCredentials, SourceAppExtras } from "./import-source";
import { REMOTE_SOURCE_KINDS, isRemoteSourceKind, type ImportApplyInput, type RemoteSourceKind, type ServiceChoice } from "./dto";
import { ImportMappingService } from "./import-mapping.service";
import { hasServerMap, placementFor, serverRefOfItemRef, unplacedRefs } from "./server-map";
import { assertPlacementTargetReady } from "./placement-target";
import { planChanged } from "./import-errors";
import { teamMapViolations } from "./team-map-guard";
import { sourceEnvKeys as sourceEnvKeysOf, type EffectiveItem, type ResolvedMapping, type SecretBinding } from "./import-mapping";
import { isValidDbImage, slug as dbSlug } from "../databases/databases.service";
import { resolveImage, type DbCredentials } from "../databases/database-script";
import { VX_DATA_PREFIX, isVxDataTask, vxEnabled } from "./volume-stream/vx-constants";
import { VxApplyService } from "./volume-stream/vx-apply.service";

const CONCURRENCY = 5;

/**
 * What an import carries from the source, as a number. A task made by this release says so in its result (`carry`); a task made before it
 * has no mark, which means "created without the basic-auth gate, limits, ports, health check, run options, hooks, host-name aliases and the routing options (path, compression, canonical host)".
 * 4: an app's custom network aliases as Coolify stores them (a JSON array), which carry 3 read as no alias at all.
 * 5: the builder's own install / build / start commands, git submodules and Git LFS, which carry 4 left behind.
 * {@link ImportExecutorService.backfillCarry} brings such a task up to this number.
 */
export const IMPORT_CARRY_VERSION = 5;

const STALE_RUNNING_MS = 10 * 60_000; // a RUNNING task older than this is treated as a dead worker's leftover
/** Source kinds that create FRESH Tugra resources (copy-mode): rollback REMOVES them, and only these may
 *  migrate data. local-docker is NOT here — it adopts live containers in place (rollback un-adopts). */
const COPY_MODE_KINDS = new Set<string>(REMOTE_SOURCE_KINDS);

/** The env-remap host-shape gate per source. CapRover internal hosts are `srv-captain--<app>`. Dokploy internal hosts are the resource `appName` (e.g.
 *  `diesdigital-db-58tvyg`: hyphens/underscores, not uuid-shaped). Coolify/local-docker pass NOTHING so the
 *  engine's uuid default applies and their output stays byte-identical. The shape only gates which bare
 *  values are considered a host; a rewrite still requires an exact match to a known oldHost. */
export const DOKPLOY_HOST_SHAPE = /^[a-z0-9][a-z0-9_-]{5,62}$/i;
/** CapRover internal hosts are always `srv-captain--<app>`. */
export const CAPROVER_HOST_SHAPE = /^srv-captain--[a-z0-9][a-z0-9-]*$/i;
const remapHostShapeFor = (sourceKind: string | undefined): RegExp | undefined =>
  sourceKind === "dokploy" ? DOKPLOY_HOST_SHAPE : sourceKind === "caprover" ? CAPROVER_HOST_SHAPE : undefined;
/** A DB_IDENT_RE-safe database name derived from a display name (fallback when the source has no database name). */
const safeDbIdent = (name: string): string => name.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 63) || "app";
/** The tag a carried database is created with (R2): deterministic for this op and item, 31 characters of `[a-z0-9-]`, so a retry finds the row. */
const carryMarker = (opId: string, itemRef: string): string => `import-${createHash("sha256").update(`${opId}|${itemRef}`).digest("hex").slice(0, 24)}`;
const msg = (e: unknown): string => (e instanceof Error ? e.message : "failed");
/** The private network a single-service import joins: `svc-<app name slug>` (a DNS label, at most 63 chars), or undefined. */
function privateNetworkName(appName: string): string | undefined {
  const slug = appName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 58).replace(/-+$/g, "");
  return slug ? `svc-${slug}` : undefined;
}

/** Sources whose variables are imported STRICTLY: an unresolved/invalid key blocks (ackably) instead of being
 *  silently dropped. Dokploy/local keep their lenient behaviour (byte-identical). */
const STRICT_ENV_KINDS = new Set<string>(["coolify", "dokploy"]);

export { isAcked };

/**
 * Opt-in extensions of {@link ImportExecutorService.rollback} for a RUN-owned import (P7 guided migration). Absent = the
 * original behaviour, byte for byte.
 */
export interface RollbackOptions {
  /**
   * Deployments whose idempotency key starts with `migrun:<runId>:` were created by this run's DEPLOY_DARK step, not by a
   * person: they no longer count as "redeployed since import", so those apps are torn down like never-deployed ones.
   */
  runOwnedDeployments?: { runId: string };
  /**
   * Also remove DATA-BEARING resources (an app whose volume data was restored, a database that was started, restored or
   * backed up) - but only those whose exact display name is listed in `dataConfirmNames` (typed by the operator).
   */
  includeData?: boolean;
  dataConfirmNames?: readonly string[];
}

/**
 * What a caller inside the hub says about an apply (never a request body).
 *  - `keepConsent`: see {@link ImportExecutorService.apply}.
 *  - `inPlace`: the databases are taken over on the machine they run on, with their data: each is created with the login of the container Coolify
 *    runs, read from that container's own environment on the host, because the data directory only knows that login. Without it a database gets
 *    the source's login when the source can tell (Dokploy, CapRover) and a fresh one otherwise, which is right for a copy.
 */
export interface ApplyOpts {
  keepConsent?: boolean;
  inPlace?: boolean;
}

/** Engines whose data carries users apart from the login a database is created with (a copy does not bring them). */
const ROLE_ENGINES: ReadonlySet<string> = new Set(["POSTGRES", "MYSQL", "MARIADB", "MONGO"]);
/** What a back-fill set: the carried app fields (the limits, health check, run options, hooks and network aliases) and the ingress ones (published ports, the basic-auth gate, path routing / compression / canonical host). */
const BACKFILL_POST_FIELDS: ReadonlySet<string> = new Set(["limits", "healthcheck", "dockerOptions", "deployHooks", "networkAliases", "gpus"]);
const BACKFILL_INGRESS_FIELDS: ReadonlySet<string> = new Set(["extraPorts", "basicAuth", "domainOptions"]);

/** The outcome of {@link ImportExecutorService.backfillCarry}. `session` / `consent` / `source`: the source could not be read again (nothing was changed). Names and counts only. */
export interface CarryBackfill {
  state: "current" | "carried" | "blocked" | "failed" | "session" | "consent" | "source";
  carried: number;
  /** Apps whose basic-auth gate could not be carried (named, never a value). */
  blocked: Array<{ name: string; field: string }>;
  failed: string[];
}

interface CarryTask {
  kind: string;
  status: string;
  resourceId: string | null;
  result: unknown;
}

/** A finished app or database task that was made before the current carry. */
const carryOf = (t: Pick<CarryTask, "result">): number | undefined => {
  const carry = typeof t.result === "object" && t.result ? (t.result as { carry?: unknown }).carry : undefined;
  return typeof carry === "number" ? carry : undefined;
};

const isStaleCarry = (t: CarryTask): boolean => {
  if (t.status !== "DONE" || !t.resourceId || (t.kind !== "app" && t.kind !== "database")) return false;
  const carry = carryOf(t);
  return carry === undefined || carry < IMPORT_CARRY_VERSION;
};

const taskLabel = (t: { itemRef: string | null; result: unknown }): string => {
  const name = typeof t.result === "object" && t.result ? (t.result as { name?: unknown }).name : undefined;
  return (typeof name === "string" && name ? name : t.itemRef ?? "").slice(0, 80);
};

/** "KEY1, KEY2 (+M more)" — names only, never values. */
const keyList = (keys: string[], cap: number): string => (keys.length > cap ? `${keys.slice(0, cap).join(", ")} (+${keys.length - cap} more)` : keys.join(", "));

/**
 * Applies an import plan, persisted as a BulkOperation(kind="import") with one typed task per plan item so
 * progress survives the request and can be polled, cancelled, or rolled back. Two modes:
 *  - local-docker: in-place ADOPTION via {@link MigratorService.adopt} (re-inspects + renames under Tugra).
 *  - coolify: COPY-mode — each app is created fresh on a target server from its resolved spec + secrets,
 *    and each database is provisioned as an empty resource (its DATA is restored later by the migrator).
 * Volume items are still recorded as skipped (they are declared on / restored with their owner). No secret
 * VALUES are ever stored on a task or returned.
 */
/** Does the Tugra database answer to the source's own name (its network aliases hold it, case-insensitively)? */
export function keepsSourceName(aliases: readonly string[] | null | undefined, oldHost: string): boolean {
  const want = oldHost.trim().toLowerCase();
  return want.length > 0 && (aliases ?? []).some((a) => a.trim().toLowerCase() === want);
}

@Injectable()
export class ImportExecutorService {
  private readonly logger = new Logger(ImportExecutorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly migrator: MigratorService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly importer: ImporterService,
    private readonly apps: ApplicationsService,
    private readonly dbs: DatabasesService,
    private readonly migrationTokens: MigrationTokenService,
    private readonly crypto: CryptoService,
    private readonly gitSources: GitSourcesService,
    private readonly projects: ProjectsService,
    private readonly gitLinkResolver: GitLinkResolverService,
    // Trailing + optional: the mapping-free construction (and every pre-existing spec) is unchanged.
    private readonly mappings?: ImportMappingService,
    @Optional() private readonly vxApply?: VxApplyService,
    // The host's own words about a Coolify database container (an in-place import reads its login there). Absent in specs that never import in place.
    @Optional() private readonly agentWs?: AgentWsServer,
    // Values read from a secret store instead of copied (a mapping that binds them).
    @Optional() private readonly secretStores?: SecretProvidersService,
    @Optional() private readonly secretRefs?: AppSecretRefsService,
  ) {}

  /**
   * `keepConsent`: a guided run applies through here too, and its runs, retries and promotion share one import session and its one consent
   * for secret values. The consent then ends with the session (or when the run that holds it is over), not with each apply.
   */
  apply(userId: string, input: ImportApplyInput, opts: ApplyOpts = {}): Promise<{ opId: string; mappingApplied?: boolean }> {
    return input.sourceKind === "local-docker" ? this.applyLocalDocker(userId, input) : this.applyRemote(userId, input, opts);
  }

  /** Re-discover + re-plan, enforce the reviewed plan via planHash, then persist + fan out the adoptions. */
  private async applyLocalDocker(userId: string, input: Extract<ImportApplyInput, { sourceKind: "local-docker" }>): Promise<{ opId: string }> {
    const source = new LocalDockerSource(this.migrator, userId, input.serverId);
    const fleet = await source.discover(); // enforces apps:config + blanks env values
    const plan = planImport(fleet, { sourceKind: "local-docker", targetServerId: input.serverId });
    if (plan.planHash !== input.planHash) {
      throw planChanged();
    }
    await this.assertNoInflight(input.serverId);
    const seeds = seedTasks(plan, fleet);
    const op = await this.createOp(userId, "local-docker", input.serverId, plan.planHash, { plan });

    const byId = new Map<string, TaskSeed>();
    for (const s of seeds) {
      const task = await this.prisma.bulkTask.create({
        data: {
          opId: op.id,
          serverId: input.serverId,
          kind: s.kind,
          itemRef: s.itemRef,
          status: s.run ? "PENDING" : "SKIPPED",
          dependsOn: s.dependsOn,
          output: s.run ? null : s.skipReason,
          result: { name: s.name }, // the proposed/source name — secret-free; merged with appId on success
          compensation: s.adopt ? { originalName: s.adopt.originalName } : undefined,
        },
      });
      if (s.run && s.adopt) byId.set(task.id, s);
    }
    await this.audit.log({ actor: userId, action: "import.apply", target: op.id, meta: { sourceKind: "local-docker", serverId: input.serverId, run: byId.size, total: seeds.length } });
    void this.fanout(op.id, [...byId.keys()], (taskId) => this.runAdopt(taskId, input.serverId, userId, byId.get(taskId)!)).catch(() => undefined);
    return { opId: op.id };
  }

  /** Copy a remote fleet's apps onto a target Tugra server: per app, resolve its secrets and create it. */
  private async applyRemote(userId: string, input: Extract<ImportApplyInput, { sourceKind: RemoteSourceKind }>, opts: ApplyOpts = {}): Promise<{ opId: string; mappingApplied: boolean }> {
    const { source, session } = await this.importer.openSession(userId, input.sessionId, input.sourceKind); // session ownership + team authz + kind pin
    try {
      // An agent session needs the owner's consent for its secrets standing NOW (403 `consent_required`, nothing created); other sources have no such step.
      await source.beginApply?.();
      const fleet = await source.discover();
      const plan = planImport(fleet, { sourceKind: input.sourceKind, ...(input.dbDataModes && Object.keys(input.dbDataModes).length ? { dbDataModes: input.dbDataModes } : {}) });
      if (plan.planHash !== input.planHash) {
        throw planChanged();
      }
      // Per-service choices are validated against the FRESHLY re-planned service items: an unknown itemRef, volume key or
      // member name is a 400 BEFORE any op or task row is written (a choice can only narrow or rename, never add).
      const serviceChoices = validateServiceChoices(fleet, plan.items, input.serviceChoices);
      // The exact image of an app or a database (what the source runs); NOT part of the plan hash. A bad key is a 400 here, before anything is created.
      const imagePins = validateImagePins(plan.items, input.imagePins);
      const stackImages = stackImagesOf(fleet);
      // Authorize the TARGET server up front (fail fast with 403/404, before taking the per-server lock or
      // writing any op/task rows) — openSession only vouches for the session's team, not the import target.
      const server = await this.prisma.server.findUnique({ where: { id: input.targetServerId } });
      if (!server) throw new NotFoundException("target server not found");
      await this.access.requirePermission(userId, server.teamId, "apps:config");
      assertPlacementTargetReady(server);
      await this.assertNoInflight(input.targetServerId);
      // Multi-host placement (grup-7): every mapped target is a server of the same team, authorised and idle like the default.
      const serverMap = hasServerMap(input.serverMap) ? input.serverMap : undefined;
      const mapTargets = await this.authorizePlacementTargets(userId, server.teamId, input.targetServerId, serverMap);
      // A service may be placed on a different server by its choice: each distinct target is re-authorised (same team as
      // the op) and gets its own in-flight check.
      const svcTargets = await this.authorizeServiceTargets(userId, server.teamId, input.targetServerId, serviceChoices, mapTargets);

      // Editable mapping: resolve + validate BEFORE anything is created (fail closed — a refusal here has created
      // nothing: no git source, no project, no op row). `res` is undefined on the legacy no-mapping path, which
      // then follows the original code byte-identically.
      const res = this.mappings
        ? await this.mappings.resolveForApply(userId, session, fleet, plan, server, {
            mapping: input.mapping,
            mappingHash: input.mappingHash,
            reconcile: input.reconcile,
            ignoreStoredMapping: input.ignoreStoredMapping,
            environmentId: input.environmentId,
            acks: input.acks,
            serverMap,
          })
        : undefined;
      const effByRef = new Map((res?.effective ?? []).map((e) => [e.itemRef, e]));
      // Values read from a secret store. A guided move and a takeover compare and realign values with the source, so they do not bind:
      // refused before anything is created, never a quiet copy.
      const bindings = (res?.effective ?? []).filter((e) => e.status === "pending" && (e.secrets || e.passwordFrom));
      const stackBindings = Object.values(serviceChoices).filter((c) => !c.skip).reduce((n, c) => n + Object.keys(c.secrets ?? {}).length, 0);
      const boundValues = stackBindings + bindings.reduce((n, e) => n + Object.keys(e.secrets ?? {}).length + (e.passwordFrom ? 1 : 0), 0);
      if (boundValues) {
        if (opts.keepConsent || opts.inPlace) throw new UnprocessableEntityException({ statusCode: 422, message: "a guided move cannot read values from a secret store: remove the secret store choices, and bind the variables on the app once it runs here (the binding can require that the stored value is the one in use)", code: "import.secret_bindings_guided" });
        assertEdition("pro");
      }
      const gitNameByRef = res ? new Map(res.gitSources.map((g) => [g.ref, g.name])) : undefined;
      // The owner's Coolify team to Tugra team mapping holds here too, not only on the screens: a left-out Coolify team is never moved and a
      // mapped one only lands in its own Tugra team. Refused before anything is created (an excluded or skipped item places nothing).
      const teamIssues = teamMapViolations(fleet, session.teamMap, server.teamId, (ref) => effByRef.get(ref)?.include !== false && !serviceChoices[ref]?.skip);
      if (teamIssues.leftOut.length) {
        throw new UnprocessableEntityException({ statusCode: 422, message: "some items belong to a Coolify team that was left out of the move", code: "import.team_left_out", count: teamIssues.leftOut.length });
      }
      if (teamIssues.wrongTeam.length) {
        throw new UnprocessableEntityException({ statusCode: 422, message: "some items belong to a Coolify team that was mapped to another Tugra team than the target server's", code: "import.team_mismatch", count: teamIssues.wrongTeam.length });
      }

      // Item lookups by itemRef (fleet-only, so they can be built before the op row exists).
      const svcByRef = new Map(fleet.services.map((sv) => [ns("service", sv.serverRef, sv.sourceRef), sv]));
      const appByRef = new Map(fleet.apps.map((a) => [`app:${a.serverRef ?? "_"}:${a.sourceRef}`, a]));
      const dbByRef = new Map(fleet.databases.map((d) => [`database:${d.serverRef ?? "_"}:${d.sourceRef}`, d]));
      /** The source server of a plan item (the Coolify server uuid), undefined when its placement is unknown. */
      const sourceServerOf = (itemRef: string): string | undefined => appByRef.get(itemRef)?.serverRef ?? dbByRef.get(itemRef)?.serverRef ?? svcByRef.get(itemRef)?.serverRef;
      // Fail closed: with a non-empty serverMap, an item whose source server the map does not place would silently land on the
      // default server. Refused before ANYTHING is created, git sources and projects included (an excluded item places nothing; a service with its own
      // explicit target server, or skipped by choice, is placed or dropped by that choice).
      if (serverMap) {
        const unplaced = unplacedRefs(
          serverMap,
          plan.items
            .filter((i) => {
              if (i.kind !== "app" && i.kind !== "database" && i.kind !== "service") return false;
              if (effByRef.get(i.itemRef)?.include === false) return false;
              const c = i.kind === "service" ? serviceChoices[i.itemRef] : undefined;
              return !(c?.skip || c?.targetServerId);
            })
            // an item whose source server is unknown is unplaced too (`_`), unless the map lists that entry
            .map((i) => sourceServerOf(i.itemRef)),
        );
        if (unplaced.length) {
          throw new UnprocessableEntityException({ statusCode: 422, message: "some source servers are not in the serverMap", code: "import.server_unmapped", servers: unplaced.slice(0, 20), count: unplaced.length });
        }
      }

      // Carry each discovered GitHub App into a Tugra GitSource on the TARGET team (credentials flow
      // source → memory → GitSourcesService, encrypted at rest; never a task/plan/log). Done BEFORE the op row so
      // any skipped-provider warning is persisted with it; per-provider failures degrade, never abort the import.
      const { gitSourceByRef, warnings: providerWarnings } = await this.carryGitProviders(userId, server.teamId, source, fleet.gitProviders ?? [], gitNameByRef);

      // Repo-visibility link resolution (D7): per git app, which connected source can actually see the repo. Computed
      // ONCE here (before the op row, so a failure note persists with it). A resolver failure degrades to "no links":
      // the apps are created unlinked and the task notes say so; it never aborts the import and never guesses.
      let gitLinks: ReadonlyMap<string, GitLinkRow> = new Map();
      try {
        gitLinks = await this.gitLinkResolver.resolve(server.teamId, fleet.apps);
      } catch {
        providerWarnings.push("git: repository visibility could not be checked - git apps are created unlinked; link them afterwards from the import timeline");
      }

      // Mirror the source's project → environment tree on the TARGET team (find-or-create by name, so a re-import
      // reuses it). Also before the op row, so the created names + any degrade warning persist with it. A source
      // with no tree (Coolify) skips this and keeps the single input.environmentId.
      // Under a mapping the tree is built from the RESOLVED groups instead (only the projects/environments a
      // runnable item uses; a failure is a hard error, never a silent degrade — perm.projects was checked).
      const tree = res ? await this.buildMappedTree(userId, server.teamId, fleet, res, input.mapping?.projects ?? {}, serviceChoices, (sv) => typeof sv.composeFile === "string" && typeof source.fetchServiceBundle === "function" && plan.items.find((i) => i.itemRef === ns("service", sv.serverRef, sv.sourceRef))?.proposed.verdict !== "skipped") : await this.buildImportTree(userId, server.teamId, fleet);
      const opWarnings = [
        ...providerWarnings,
        ...tree.warnings,
        ...(res?.conflicts.some((c) => c.code === "gitsource.exists_not_renamed") ? ["a git source for a GitHub App already exists on the target team — its name was kept (a rename applies on create only)"] : []),
      ];

      const op = await this.createOp(userId, input.sourceKind, input.targetServerId, plan.planHash, {
        sessionId: input.sessionId,
        plan,
        ...(serverMap ? { serverMap } : {}),
        ...(opWarnings.length ? { warnings: opWarnings } : {}),
        ...(tree.summary.length ? { projects: tree.summary } : {}),
        // Audit trail of what the operator acknowledged (codes + itemRefs only — never a variable name or value).
        ...(input.acks?.length ? { acks: input.acks } : {}),
        // Coolify services (uuid + name only) so the env-remap preview can flag a value that still points at an old
        // service host (e.g. MinIO) instead of leaving it silently unchanged. Not a secret.
        ...(input.sourceKind === "coolify" && fleet.services.length
          ? { services: fleet.services.map((sv) => ({ itemRef: ns("service", sv.serverRef, sv.sourceRef), name: sv.name.slice(0, 120), oldHost: sv.sourceRef })) }
          : {}),
        // The databases of this op keep Coolify's login (see ApplyOpts.inPlace): the env remap then swaps hosts only. A flag, never a value.
        ...(opts.inPlace === true ? { inPlace: true } : {}),
        // Secret-free: names, hostnames, volume policies. Never a value.
        ...(Object.keys(serviceChoices).length ? { serviceChoices } : {}),
        // The image of every member of every stack (names and refs only): the host report matches them to the source's running containers to record the exact image.
        ...(stackImages.length ? { stackImages } : {}),
        ...(res ? { mapping: mappingSnapshot(res, input.reconcile === true) } : {}),
      });
      // Idempotency: skip app refs a prior op already imported onto this target (and whose app still exists),
      // so a re-apply after a partial/cancelled run does not create duplicate Tugra apps.
      const already = await this.alreadyImported(input.targetServerId, plan.items.map((i) => i.itemRef), op.id);

      // Idempotency per placement target: a service placed on another server is matched against THAT server's prior imports.
      const alreadyOnTarget = new Map<string, Set<string>>([[input.targetServerId, already]]);
      for (const t of mapTargets) {
        if (alreadyOnTarget.has(t)) continue;
        alreadyOnTarget.set(t, await this.alreadyImported(t, plan.items.map((i) => i.itemRef), op.id));
      }
      for (const t of svcTargets) {
        if (alreadyOnTarget.has(t)) continue;
        alreadyOnTarget.set(t, await this.alreadyImported(t, plan.items.filter((i) => i.kind === "service").map((i) => i.itemRef), op.id));
      }
      // Per task, the exact work to run. Apps are copied; databases are provisioned as empty resources
      // (their DATA is restored later by the migrator) so a destResourceId exists to restore INTO.
      // Volume items stay SKIPPED here — a volume is DECLARED (empty) inside its owning app's task; its DATA
      // is not copied by this import yet.
      const runners = new Map<string, () => Promise<void>>();
      const reconcile = input.reconcile === true;
      for (const item of plan.items) {
        const app = item.kind === "app" ? appByRef.get(item.itemRef) : undefined;
        const db = item.kind === "database" ? dbByRef.get(item.itemRef) : undefined;
        const service = item.kind === "service" ? svcByRef.get(item.itemRef) : undefined;
        const choice = item.kind === "service" ? serviceChoices[item.itemRef] : undefined;
        // targetFor(item): the service choice's own target, else the serverMap entry of the item's source server, else the op's
        // default target. A volume item follows its owner's source server (its itemRef carries it).
        const targetServerId = choice?.targetServerId ?? placementFor(input.targetServerId, serverMap, sourceServerOf(item.itemRef) ?? serverRefOfItemRef(item.itemRef));
        const dup = (alreadyOnTarget.get(targetServerId) ?? already).has(item.itemRef);
        const hasBlocker = hasUnackedBlocker(item, input.acks);
        const serviceRunnable = !!service && !choice?.skip && item.proposed.verdict !== "skipped" && typeof service.composeFile === "string" && typeof source.fetchServiceBundle === "function";
        const eff = effByRef.get(item.itemRef); // set only under a mapping
        const excluded = !!eff && !eff.include;
        // An already-imported item with mapped drift is reconciled ONLY behind the explicit flag; its task is
        // SKIPPED at the end (never DONE), so rollback and the idempotency scan stay blind to it.
        const reconciles = !!eff && dup && !excluded && reconcile && !!eff.drift?.length;
        // App/database items use the exact predicate the mapping resolver previews with; the service branch is local.
        const runnable = !excluded && (isRunnable(item, app, db, dup, input.acks) || (item.kind === "service" && !dup && !hasBlocker && serviceRunnable));
        const baseReason =
          item.kind === "service" && !dup && !hasBlocker
            ? choice?.skip
              ? "skipped by your choice"
              : item.proposed.verdict === "skipped"
                ? "this service is not imported (see its plan note)"
                : "this source cannot read the service's variables"
            : skipReason(item, db, dup, input.acks);
        const reason = excluded
          ? "excluded by mapping"
          : eff && dup && eff.drift?.length && !reconcile
            ? `${baseReason}; mapping not applied (${eff.drift.join(", ")}) — enable reconcile`
            : baseReason;
        const task = await this.prisma.bulkTask.create({
          data: {
            opId: op.id,
            serverId: targetServerId,
            kind: item.kind,
            itemRef: item.itemRef,
            status: runnable || reconciles ? "PENDING" : "SKIPPED",
            dependsOn: item.dependsOn,
            output: runnable || reconciles ? null : reason,
            result: eff ? { name: eff.name, sourceName: item.name, mapped: true } : { name: item.name },
          },
        });
        // The resource's own source environment when the tree resolved it; else the single selected environment.
        // Under a mapping the resolved (project, environment) of THIS item wins.
        const environmentId = (item.kind === "service" ? choice?.environmentId : undefined) ?? tree.envByItemRef?.get(item.itemRef) ?? resolveTreeEnvironment(tree.envByRef, app ?? db ?? service) ?? tree.envBySourceService?.get(item.itemRef) ?? input.environmentId;
        // Ack codes that actually cover a risk THIS item carries (an ack for a code the plan never raised for it grants nothing).
        const ackedCodes = new Set(item.risks.filter((r) => isAcked(input.acks, item.itemRef, r.code)).map((r) => r.code));
        if (reconciles && eff) runners.set(task.id, () => this.runReconcile(task.id, userId, eff, tree.envByItemRef?.get(item.itemRef)));
        else if (runnable && service) runners.set(task.id, () => this.runCopyService(task.id, source, service, userId, targetServerId, input.sourceKind, environmentId, choice));
        else if (runnable && app) runners.set(task.id, () => this.runCopyApp(task.id, source, app, userId, targetServerId, input.sourceKind, environmentId, gitSourceByRef, ackedCodes, gitLinks, eff, imagePins[item.itemRef], opts.inPlace === true));
        else if (runnable && db) runners.set(task.id, () => this.runCreateDb(task.id, source, db, userId, targetServerId, environmentId, eff, imagePins[item.itemRef], opts.inPlace === true));
      }
      await this.audit.log({
        actor: userId,
        action: "import.apply",
        target: op.id,
        meta: { sourceKind: input.sourceKind, serverId: input.targetServerId, run: runners.size, total: plan.items.length, ...(res ? { mappingHash: res.mappingHash, ...res.counts, reconcile } : {}), ...(boundValues ? { secretBindings: boundValues } : {}) },
      });
      void this.fanout(op.id, [...runners.keys()], (taskId) => runners.get(taskId)!())
        .catch(() => undefined)
        .finally(async () => {
          // The import is over: an agent session ends the owner's consent for its secrets here (and forgets every value it read),
          // unless a guided run asked to keep it for the runs that follow on the same session.
          await (opts.keepConsent ? source.finishApply?.({ keepConsent: true }) : source.finishApply?.())?.catch(() => undefined);
          await source.close(); // close only once the async fan-out is done with the client
        });
      // The op row exists: keep the applied mapping as the editable profile for the next run (best effort).
      if (res && input.mapping && input.saveMapping !== false) await this.mappings!.markApplied(userId, session, op.id, input.mapping);
      return { opId: op.id, mappingApplied: !!res };
    } catch (e) {
      // Any failure before the fan-out is handed the source → close it here (the fan-out's finally won't run).
      await source.close();
      throw e;
    }
  }

  /** Authorise every distinct placement target a service choice names: it must exist, belong to the SAME team as the op's
   *  target, grant the actor `apps:config`, and have no import in flight. Returns the distinct extra targets. */
  /**
   * Multi-host placement targets (the serverMap values other than the default): each must exist, belong to the SAME team as the
   * default target, grant the caller `apps:config`, and have no import in flight. Returns the distinct extra targets (sorted).
   * Authorised up front, before any op or task row is written.
   */
  private async authorizePlacementTargets(userId: string, teamId: string, opTarget: string, serverMap: Readonly<Record<string, string>> | undefined): Promise<string[]> {
    const targets = [...new Set(Object.values(serverMap ?? {}).filter((t) => t !== opTarget))].sort();
    for (const t of targets) {
      const srv = await this.prisma.server.findUnique({ where: { id: t } });
      if (!srv) throw new NotFoundException("target server not found");
      if (srv.teamId !== teamId) throw new ForbiddenException("every server in the serverMap must be in the same team as the import target");
      await this.access.requirePermission(userId, srv.teamId, "apps:config");
      assertPlacementTargetReady(srv);
      await this.assertNoInflight(t);
    }
    return targets;
  }

  private async authorizeServiceTargets(userId: string, teamId: string, opTarget: string, choices: Record<string, ServiceChoice>, alreadyAuthorized: readonly string[] = []): Promise<string[]> {
    const done = new Set(alreadyAuthorized);
    const targets = [...new Set(Object.values(choices).map((c) => c.targetServerId).filter((t): t is string => !!t && t !== opTarget && !done.has(t)))].sort();
    for (const t of targets) {
      const srv = await this.prisma.server.findUnique({ where: { id: t } });
      if (!srv) throw new NotFoundException("target server not found");
      if (srv.teamId !== teamId) throw new ForbiddenException("a service target must be in the same team as the import target");
      await this.access.requirePermission(userId, srv.teamId, "apps:config");
      assertPlacementTargetReady(srv);
      await this.assertNoInflight(t);
    }
    return targets;
  }

  /**
   * Copy ONE Coolify service onto the target as a STOPPED Tugra compose app. The source's own raw compose is rewritten by the
   * pure transform; secrets are carried (never regenerated); nothing is deployed. Order matters:
   *  1. everything that can fail the item is decided BEFORE anything is created (secrets, safety gate, config files, name),
   *     so a retry can never duplicate an app;
   *  2. once the app exists, every further step is best-effort with its own try/catch and a FIXED note (the orphan-app rule).
   * Task rows, audit rows and logs carry names and counts only, never a value or a file's content.
   */
  private async runCopyService(taskId: string, source: ImportSource, svc: ForeignService, userId: string, targetServerId: string, sourceKind: RemoteSourceKind, environmentId: string | undefined, choice: ServiceChoice | undefined): Promise<void> {
    if (!(await this.claim(taskId))) return;
    const fail = (output: string) => this.prisma.bulkTask.update({ where: { id: taskId }, data: { status: "FAILED", output, finishedAt: new Date() } });
    try {
      // 1. Secrets + files (server-side only). A source that throws is a FIXED message (a client error can echo a body).
      let bundle: ServiceBundle | undefined;
      try {
        bundle = await source.fetchServiceBundle?.(svc.sourceRef);
      } catch {
        await fail("service variables could not be read from the source — retry the import");
        return;
      }
      const res = transformServiceCompose({ svc, raw: svc.composeFile ?? "", bundle: { values: bundle?.values ?? {}, files: bundle?.files }, choice });
      if (res.gate !== "ok") {
        await fail(`the compose is refused by the safety gate (${res.gate.code}) — it is never carried or overridden`);
        return;
      }
      if (res.verdict === "skipped" && res.neededFiles.length === 0) {
        await fail("this service has nothing Tugra can import");
        return;
      }
      // Variables read from a secret store: not copied, and not missing when the source cannot give them.
      const bindings = Object.entries(choice?.secrets ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
      const bound = new Set(bindings.map(([k]) => k));
      const missingEnv = res.missingEnv.filter((k) => !bound.has(k));
      if (missingEnv.length) {
        await fail(`service variables unavailable${sourceKind === "coolify" ? " — the Coolify token needs read:sensitive" : ""} (missing: ${missingEnv.slice(0, 10).join(", ")}${missingEnv.length > 10 ? ", …" : ""})`);
        return;
      }
      if (res.neededFiles.length) {
        await fail(`config files are needed from the source and could not be read (${res.neededFiles.slice(0, 10).join(", ")})`);
        return;
      }
      // 2. Name: the source's own (or the operator's). A clash is a hard failure, never an auto-suffix.
      const name = choice?.name ?? svc.name;
      const server = await this.prisma.server.findUnique({ where: { id: targetServerId }, select: { teamId: true, publicIp: true } });
      if (!server) {
        await fail("target server not found");
        return;
      }
      const clash = await this.prisma.application.findFirst({ where: { teamId: server.teamId, name }, select: { id: true } });
      if (clash) {
        await fail("an app with this name already exists — rename it in the import screen");
        return;
      }
      if (bindings.length) {
        // read now, before the app exists: a reference that cannot be read creates nothing
        try {
          await this.checkBoundVariables(userId, targetServerId, false, bindings, new Set([...Object.keys(res.env), ...res.missingEnv]), undefined);
        } catch (e) {
          await fail(msg(e));
          return;
        }
        for (const k of bound) delete res.env[k];
      }
      // 3. Create: a synthetic compose ForeignApp through the SAME mapper every import uses. serviceImport leaves the domain
      //    unset and exposeMode none. deploy:false, tags imported + coolify-service. The template link is logo/search only.
      const domainRows = res.domains.map((d) => ({ host: d.hostname, https: true, port: d.port, serviceRef: d.service, primary: false }));
      const synthetic: ForeignApp = { sourceRef: svc.sourceRef, name, kind: "compose", buildPack: "dockercompose", composeFile: res.compose, domains: domainRows };
      const mappedFlags = mapSourceEnvFlags(res.env, bundle?.flags, "COMPOSE");
      const tpl = svc.templateSlug && generatedOnlyTemplate(svc.templateSlug) && !generatedOnlyTemplate(svc.templateSlug)!.web ? svc.templateSlug : undefined;
      const createInput = foreignAppToCreateInput(synthetic, res.env, { serverId: targetServerId, environmentId, sourceTag: sourceKind === "coolify" ? "coolify-service" : sourceKind, serviceImport: true, templateSlug: tpl }, bundle?.flags, mappedFlags);
      for (const k of bound) delete createInput.env?.[k];
      const created = await this.apps.create(userId, createInput); // re-checks apps:config on the TARGET team and the safety gate
      if (bindings.length) {
        try {
          await this.bindVariables(userId, created, bindings);
        } catch (e) {
          await fail(msg(e));
          return;
        }
      }

      // 4. Best-effort steps, each in its own try/catch (FIXED notes, never the error text).
      const unmapped: Array<{ field: string; reason: string }> = [];
      const steps: Array<{ name: string; status: string }> = [{ name: "prepare", status: "DONE" }, { name: "create", status: "DONE" }];
      const domains = { applied: 0, unmapped: [] as Array<{ field: string; reason: string }> };
      // A service with a gate in its proxy labels gets no public name before the app is closed: the labels are not carried.
      const gated = res.domains.some((d) => res.gated.includes(d.service));
      const closed = gated && (await this.closeToVisitors(userId, created.id, []));
      if (gated) {
        const w = why(closed ? "access_control_closed" : "access_control_no_domains");
        unmapped.push({ field: "accessControl", reason: w.reason });
        res.dropped.push({ field: "accessControl", reason: w.reason, level: "warn" });
      }
      try {
        const plan = foreignAppToIngressPlan(synthetic, { noPrimary: true });
        domains.unmapped.push(...plan.unmapped);
        if (gated && !closed) steps.push({ name: "domains", status: "FAILED" });
        else if (plan.serviceDomains.length) {
          await this.apps.setServiceDomains(userId, created.id, plan.serviceDomains);
          domains.applied = plan.serviceDomains.length;
        }
        if (!gated || closed) steps.push({ name: "domains", status: "DONE" });
      } catch {
        domains.unmapped.push({ field: "serviceDomains", reason: "Tugra rejected the service domains — set them in the app's domain settings" });
        steps.push({ name: "domains", status: "FAILED" });
      }
      let configMounts = 0;
      if (res.configMounts.length) {
        try {
          await this.apps.setConfigMountsForImport(userId, created.id, res.configMounts);
          configMounts = res.configMounts.length;
          steps.push({ name: "config-files", status: "DONE" });
        } catch {
          unmapped.push({ field: "configMounts", reason: "Tugra rejected the config files — add them in the app's config files" });
          steps.push({ name: "config-files", status: "FAILED" });
        }
      }
      // D2 = B: an internal-only single-service stack stays PRIVATE: it joins a hub-owned network under a stable alias, so
      // dependents attach to it instead of a public Traefik domain. Never a public domain, never auto-wired to dependents.
      let network: { network: string; alias: string; sourceNames?: string[] } | undefined;
      const internalOnly = res.domains.length === 0 && !res.hold && res.membersKept.length === 1;
      if (internalOnly && choice?.privateNetwork !== false) {
        const member = res.membersKept[0];
        const net = privateNetworkName(name);
        const alias = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(member) && member.length <= 63 && !isReservedName(member) ? member : undefined;
        // the member also answers to the source's own container name (Coolify: `<member>-<service uuid>`), so a dependent whose value
        // already names it keeps that value exactly as it is (a move never has to rewrite a working variable)
        const own = sourceKind === "coolify" ? `${member}-${svc.sourceRef}`.toLowerCase() : "";
        const sourceNames = alias && own !== alias && own.length <= 63 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(own) ? [own] : [];
        try {
          if (!net || !alias) throw new Error("no usable network name");
          await this.apps.setComposeNetworks(userId, created.id, [{ network: net, service: member, aliases: [alias, ...sourceNames] }]);
          network = { network: net, alias, ...(sourceNames.length ? { sourceNames } : {}) };
        } catch {
          unmapped.push({ field: "composeNetworks", reason: "the private network could not be set up — attach it in the app's network settings" });
        }
      }
      steps.push({ name: "volumes", status: res.volumes.length ? "PENDING_DATA" : "SKIPPED" }, { name: "done", status: "DONE" });

      const outcome = { network, targetIp: server.publicIp ?? undefined };
      const checklist: ChecklistItem[] = buildServiceChecklist(svc, res, choice, outcome);
      const result = {
        kind: "service",
        name: created.name,
        appId: created.id,
        members: res.membersKept,
        dropped: res.dropped.map(({ level: _level, ...d }) => d),
        // sourceMembers: the services that had a container at the source, so the data step asks for one that can lead it to the volume
        ...(svc.composeSource ? { composeSource: svc.composeSource, sourceMembers: (svc.members ?? []).map((m) => m.name) } : {}),
        configMounts,
        unresolvedEnv: bundle?.unresolved.filter((k) => !bound.has(k)).length ?? 0,
        ...(bound.size ? { boundEnvKeys: [...bound] } : {}),
        serviceDomains: domains,
        ...(network ? { privateNetwork: network } : {}),
        volumes: res.volumes.map((v) => ({ key: v.key, dockerName: `${composeProject({ id: created.id })}_${v.key}`, policy: v.policy, dataPlane: v.dataPlane, state: "pending-data", mounts: v.mounts.map((m) => ({ service: m.service, path: m.path })) })),
        hold: res.hold,
        checklist,
      };
      const notes = [domains.unmapped.length ? `domains not carried: ${domains.unmapped.map((u) => u.field).join(", ")}` : undefined, unmapped.length ? `not carried: ${unmapped.map((u) => u.field).join(", ")}` : undefined, mappedFlags.warnings.length ? `env flags not carried: ${mappedFlags.warnings.join("; ")}` : undefined].filter(Boolean).join("; ");
      await this.prisma.bulkTask.update({
        where: { id: taskId },
        data: {
          status: "DONE",
          resourceType: "application",
          resourceId: created.id,
          result: { ...result, ...(unmapped.length ? { unmapped } : {}) } as unknown as Prisma.InputJsonValue,
          steps,
          ...(notes ? { output: notes } : {}),
          finishedAt: new Date(),
        },
      });
      await this.audit.log({ actor: userId, action: "import.service.copy", target: created.id, meta: { name: created.name, members: res.membersKept.length, volumes: res.volumes.length, configMounts, unresolvedEnv: bundle?.unresolved.length ?? 0, ...(bound.size ? { secretBindings: bound.size } : {}) } });
    } catch (e) {
      // A create failure surfaces our own (validation/gate) message; anything else is a FIXED text (a Prisma/transport error can echo data).
      await fail(e instanceof HttpException ? msg(e).slice(0, 300) : "the service could not be created");
    }
  }

  /**
   * Build the target project/environment tree for a fleet that carries one (Dokploy): per source project,
   * {@link ProjectsService.findOrCreateForImport} (idempotent by name) → projectRef → (environmentRef → Tugra
   * environmentId). Per-project failures (e.g. the caller lacks `projects` on the target team) DEGRADE: that
   * project's resources simply stay on the selected environment and a FIXED warning (never an error message) is
   * recorded. `summary` holds names only (no ids of secrets, no values) for op.meta.
   */
  private async buildImportTree(userId: string, teamId: string, fleet: ForeignFleet): Promise<ImportTree> {
    const tree: ImportTree = { envByRef: new Map(), summary: [], warnings: [] };
    for (const p of fleet.projects ?? []) {
      try {
        const r = await this.projects.findOrCreateForImport(userId, teamId, {
          name: p.name,
          description: p.description,
          tags: p.tags,
          environments: p.environments.map((e) => ({ name: e.name, isDefault: e.isDefault })),
        });
        const byEnvRef = new Map<string, string>();
        for (const e of p.environments) {
          const id = r.environments[e.name.trim().slice(0, 80)];
          if (id) byEnvRef.set(e.ref, id);
        }
        tree.envByRef.set(p.ref, byEnvRef);
        tree.summary.push({ project: p.name, projectCreated: r.created, environments: Object.keys(r.environments), environmentsCreated: r.createdEnvironments });
      } catch {
        tree.warnings.push(`project "${p.name}" could not be created on the target team (needs the projects permission) — its resources go to the selected environment`);
      }
    }
    return tree;
  }

  /**
   * Mapped variant of {@link buildImportTree}: find-or-create exactly the (project, environment) groups the
   * RESOLVED mapping uses (runnable items and reconcile moves) — no empty source projects — and return the
   * environment id per itemRef. A failure THROWS (before the op row exists): the resolve already checked the
   * `projects` permission, so a silent degrade onto another environment would be a misplaced import.
   */
  private async buildMappedTree(userId: string, teamId: string, fleet: ForeignFleet, res: ResolvedMapping, projectRenames: Record<string, { name?: string; environments?: Record<string, string> }>, serviceChoices: Record<string, ServiceChoice>, serviceRunnable: (svc: ForeignService) => boolean): Promise<ImportTree> {
    const tree: ImportTree = { envByRef: new Map(), summary: [], warnings: [], envByItemRef: new Map(), envBySourceService: new Map() };
    // Source descriptions/tags are carried only for a project the tree itself placed items into (by effective name).
    const treeNames = new Set(res.effective.filter((e) => e.origin.placement === "tree" && e.project).map((e) => e.project as string));
    const meta = new Map<string, { description?: string; tags: string[] }>();
    for (const p of fleet.projects ?? []) {
      const name = projectRenames[p.ref]?.name?.normalize("NFC").trim() || p.name;
      if (treeNames.has(name)) meta.set(name, { description: p.description, tags: p.tags });
    }
    for (const g of res.projects) {
      const r = await this.projects.findOrCreateForImport(userId, teamId, {
        name: g.name,
        description: meta.get(g.name)?.description,
        tags: meta.get(g.name)?.tags,
        environments: g.environments.map((n) => ({ name: n, isDefault: n === "production" })),
      });
      for (const e of res.effective) {
        if (e.project === g.name && e.environment && r.environments[e.environment]) tree.envByItemRef!.set(e.itemRef, r.environments[e.environment]);
      }
      tree.summary.push({ project: g.name, projectCreated: r.created, environments: Object.keys(r.environments), environmentsCreated: r.createdEnvironments });
    }
    await this.placeMappedServices(userId, teamId, fleet, projectRenames, serviceChoices, serviceRunnable, tree);
    return tree;
  }

  /**
   * Services are not mapping items (their placement is the service choice's own), so under a mapping they follow their
   * Coolify project/environment, with the mapping's project and environment renames applied. A service whose choice names an
   * environment, or that the operator skips, is left alone. A failure throws, like the apps and databases of
   * {@link buildMappedTree}.
   */
  private async placeMappedServices(userId: string, teamId: string, fleet: ForeignFleet, renames: Record<string, { name?: string; environments?: Record<string, string> }>, serviceChoices: Record<string, ServiceChoice>, serviceRunnable: (svc: ForeignService) => boolean, tree: ImportTree): Promise<void> {
    const projectByRef = new Map((fleet.projects ?? []).map((p) => [p.ref, p]));
    const nfc = (v: string | undefined) => v?.normalize("NFC").trim();
    for (const svc of fleet.services ?? []) {
      const itemRef = ns("service", svc.serverRef, svc.sourceRef);
      const choice = serviceChoices[itemRef];
      if (choice?.skip || choice?.environmentId || !serviceRunnable(svc)) continue;
      const project = svc.projectRef ? projectByRef.get(svc.projectRef) : undefined;
      const env = project?.environments.find((e) => e.ref === svc.environmentRef);
      if (!project || !env) continue;
      const projectName = nfc(renames[project.ref]?.name) || project.name;
      const envName = nfc(renames[project.ref]?.environments?.[env.ref]) || env.name;
      // Like an app or database under a mapping, a failure throws (before the op row exists): the resolve already checked the
      // `projects` permission, so a silent degrade onto the selected environment would be a misplaced import.
      const r = await this.projects.findOrCreateForImport(userId, teamId, { name: projectName, description: project.description, tags: project.tags, environments: [{ name: envName, isDefault: env.isDefault }] });
      const id = r.environments[envName.slice(0, 80)];
      if (id) tree.envBySourceService!.set(itemRef, id);
      if (r.created || r.createdEnvironments.length) tree.summary.push({ project: projectName, projectCreated: r.created, environments: Object.keys(r.environments), environmentsCreated: r.createdEnvironments });
    }
  }

  /** Upsert each discovered GitHub App into a Tugra GitSource on `teamId`, returning providerRef → gitSourceId.
   *  Idempotent (keyed by (teamId, appId) in GitSourcesService), so a retry reuses the rows. A provider with no
   *  resolvable private key / appId, or whose upsert fails (e.g. the caller lacks `integrations` on the team),
   *  is SKIPPED with a warning — its apps fall back to the unlinked path. Warnings are FIXED strings built from
   *  the provider ref only: never an error message (a Prisma/validation error can echo the submitted data) and
   *  never a credential. */
  private async carryGitProviders(
    userId: string,
    teamId: string,
    source: ImportSource,
    providers: ForeignGitProvider[],
    /** Mapped names (providerRef → name) under an editable mapping; applied at CREATE only (upsertForImport never renames). */
    nameByRef?: ReadonlyMap<string, string>,
  ): Promise<{ gitSourceByRef: Map<string, string>; warnings: string[] }> {
    const gitSourceByRef = new Map<string, string>();
    const warnings: string[] = [];
    for (const p of providers) {
      const label = `git provider ${p.ref.slice(0, 64)}`;
      try {
        const { values } = await source.fetchSecrets(`gitProvider:${p.ref}`);
        if (!values.privateKey) {
          warnings.push(`${label}: no private key could be read from the source — its apps are left unlinked`);
          continue;
        }
        if (!p.appId) {
          warnings.push(`${label}: the GitHub App id is unknown — its apps are left unlinked`);
          continue;
        }
        const id = await this.gitSources.upsertForImport(userId, teamId, {
          name: nameByRef?.get(p.ref) ?? (p.appName || p.appSlug || `GitHub App ${p.appId}`),
          appId: p.appId,
          privateKey: values.privateKey,
          installationId: p.installationId || undefined,
          appSlug: p.appSlug || undefined,
          htmlUrl: p.htmlUrl || undefined,
          clientId: values.clientId || undefined,
          clientSecret: values.clientSecret || undefined,
          webhookSecret: values.webhookSecret || undefined,
        });
        gitSourceByRef.set(p.ref, id);
      } catch {
        warnings.push(`${label}: could not be carried into a Tugra git source — its apps are left unlinked`);
      }
    }
    return { gitSourceByRef, warnings };
  }

  /** Source refs already imported onto `serverId` by a PRIOR op whose created app/database still exists →
   *  skip on re-apply (so a retry after a partial/cancelled run never creates a duplicate app or DB). */
  private async alreadyImported(serverId: string, itemRefs: string[], excludeOpId: string): Promise<Set<string>> {
    const prior = await this.prisma.bulkTask.findMany({
      where: { itemRef: { in: itemRefs }, status: "DONE", resourceType: { in: ["application", "database"] }, serverId, opId: { not: excludeOpId } },
      select: { itemRef: true, resourceId: true, resourceType: true },
    });
    if (!prior.length) return new Set();
    const idsOf = (type: string) => prior.filter((p) => p.resourceType === type && p.resourceId).map((p) => p.resourceId as string);
    const appIds = idsOf("application");
    const dbIds = idsOf("database");
    const liveApps = new Set(appIds.length ? (await this.prisma.application.findMany({ where: { id: { in: appIds } }, select: { id: true } })).map((a) => a.id) : []);
    const liveDbs = new Set(dbIds.length ? (await this.prisma.database.findMany({ where: { id: { in: dbIds } }, select: { id: true } })).map((d) => d.id) : []);
    const out = new Set<string>();
    for (const p of prior) {
      if (!p.itemRef || !p.resourceId) continue;
      const live = p.resourceType === "database" ? liveDbs : liveApps;
      if (live.has(p.resourceId)) out.add(p.itemRef);
    }
    return out;
  }

  /** One import per target server at a time (a small check-then-create window remains; create/adopt guards back it). */
  private async assertNoInflight(serverId: string): Promise<void> {
    const live = { status: { in: ["PENDING", "RUNNING"] as Array<"PENDING" | "RUNNING"> } };
    const inflight =
      (await this.prisma.bulkOperation.findFirst({
        where: { kind: "import", meta: { path: ["serverId"], equals: serverId }, tasks: { some: live } },
        select: { id: true },
      })) ??
      // multi-host: an op whose DEFAULT server is another one can still have tasks placed on this server
      (await this.prisma.bulkOperation.findFirst({
        where: { kind: "import", tasks: { some: { serverId, ...live } } },
        select: { id: true },
      }));
    if (inflight) throw new ConflictException("an import for this server is already in progress");
  }

  private createOp(userId: string, sourceKind: string, serverId: string, planId: string, extra: Record<string, unknown> = {}) {
    return this.prisma.bulkOperation.create({
      data: { actorId: userId, command: "", kind: "import", planId, meta: { sourceKind, serverId, ...extra } },
    });
  }

  private async fanout(opId: string, taskIds: string[], run: (taskId: string) => Promise<void>): Promise<void> {
    let i = 0;
    const worker = async () => {
      while (i < taskIds.length) {
        const taskId = taskIds[i++]; // no await between read+increment → safe on the event loop
        try {
          const op = await this.prisma.bulkOperation.findUnique({ where: { id: opId }, select: { cancelRequestedAt: true } });
          if (op?.cancelRequestedAt) {
            await this.prisma.bulkTask.update({ where: { id: taskId }, data: { status: "CANCELLED", finishedAt: new Date() } });
            continue;
          }
          await run(taskId);
        } catch {
          // A DB/transport error on one task must not kill the worker or the sibling tasks. The stale-RUNNING
          // reaper in loadOwnedOp settles anything stuck, and the op can be retried.
        }
      }
    };
    const n = Math.min(CONCURRENCY, taskIds.length) || 0;
    await Promise.all(Array.from({ length: n }, () => worker()));
  }

  /** Atomically claim a task PENDING→RUNNING; 0 rows → a concurrent cancel already took it, so skip. */
  private async claim(taskId: string): Promise<boolean> {
    const claimed = await this.prisma.bulkTask.updateMany({ where: { id: taskId, status: "PENDING" }, data: { status: "RUNNING", startedAt: new Date() } });
    return claimed.count > 0;
  }

  private async runAdopt(taskId: string, serverId: string, userId: string, seed: TaskSeed): Promise<void> {
    if (!(await this.claim(taskId))) return;
    try {
      const app = await this.migrator.adopt(userId, serverId, { container: seed.adopt!.container, name: seed.name });
      await this.prisma.bulkTask.update({
        where: { id: taskId },
        data: { status: "DONE", resourceType: "application", resourceId: app.id, result: { name: app.name, appId: app.id }, finishedAt: new Date() },
      });
    } catch (e) {
      await this.prisma.bulkTask.update({ where: { id: taskId }, data: { status: "FAILED", output: msg(e), finishedAt: new Date() } });
    }
  }

  /** The team of the target server: a bound store must be one of its own. */
  private async teamOfServer(serverId: string): Promise<string> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId }, select: { teamId: true } });
    if (!server) throw new NotFoundException("target server not found");
    return server.teamId;
  }

  /**
   * The gates of the variables an app reads from a secret store, before it exists. Each reference is read once and the value dropped.
   * A value from a store is only set at run time: a build-only variable is refused, a build and run time one is named in the note.
   * Messages carry names, never a value.
   */
  private async checkBoundVariables(userId: string, targetServerId: string, builds: boolean, bindings: Array<[string, SecretBinding]>, known: ReadonlySet<string>, flags: Record<string, { buildTime?: boolean; runtime?: boolean }> | undefined): Promise<string | undefined> {
    if (!this.secretStores || !this.secretRefs) throw new Error("no app was created: secret stores are not available");
    const teamId = await this.teamOfServer(targetServerId);
    const runTimeOnly: string[] = [];
    for (const [key, from] of bindings) {
      if (!isLinkEnvKeyAllowed(key)) throw new Error(`no app was created: ${key} is a reserved name and cannot be read from a secret store`);
      if (!known.has(key)) throw new Error(`no app was created: the source has no variable ${key} to read from a secret store`);
      if (builds && flags?.[key]?.buildTime) {
        if (flags[key].runtime === false) throw new Error(`no app was created: ${key} is used at build time only, and a value from a secret store is only set at run time`);
        runTimeOnly.push(key);
      }
      try {
        await this.secretStores.readOnce(userId, teamId, from);
      } catch (e) {
        throw new Error(`no app was created: ${key}: ${msg(e)}`);
      }
    }
    return runTimeOnly.length ? `set at run time only, not during the build (read from a secret store): ${keyList(runTimeOnly, 20)}` : undefined;
  }

  /** Bind the variables of a just created app, through the same service as a hand binding. All of them or no app. */
  private async bindVariables(userId: string, app: { id: string; name: string }, bindings: Array<[string, SecretBinding]>): Promise<void> {
    try {
      for (const [envVar, from] of bindings) await this.secretRefs!.create(userId, app.id, { providerId: from.providerId, remoteKey: from.remoteKey, envVar });
    } catch (e) {
      const why = msg(e);
      try {
        await this.apps.remove(userId, app.id);
      } catch {
        throw new Error(`the secret store binding of "${app.name}" failed (${why}) and the new app could not be removed: delete it before you import again`);
      }
      throw new Error(`no app was created: the secret store binding of "${app.name}" failed (${why})`);
    }
  }

  private async runCopyApp(taskId: string, source: ImportSource, app: ForeignApp, userId: string, targetServerId: string, sourceKind: RemoteSourceKind, environmentId?: string, gitSourceByRef: ReadonlyMap<string, string> = new Map(), ackedCodes: ReadonlySet<string> = new Set(), gitLinks: ReadonlyMap<string, GitLinkRow> = new Map(), eff?: EffectiveItem, exactImage?: string, inPlace = false): Promise<void> {
    if (!(await this.claim(taskId))) return;
    try {
      const fetched = await source.fetchSecrets(app.sourceRef); // real env values (server-side only)
      const { unresolved } = fetched;
      let { values, flags } = fetched;
      // the NAMES the source app has (never a value), kept so the verification report can compare them with the target's
      const sourceEnvKeys = Object.keys(values).sort().slice(0, 500);
      // variables the mapping reads from a secret store: they are not copied, and not counted as missing
      const bindings = Object.entries(eff?.secrets ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
      const bound = new Set(bindings.map(([k]) => k));
      const known = new Set([...Object.keys(values), ...unresolved.map((u) => u.key), ...sourceEnvKeysOf(app)]);
      // STRICT ENV (Coolify, Dokploy): never create an app that silently lacks variables. Keys that are not valid env names are
      // dropped here (this closes the importer's bypass of the zod env-key check), and any unresolved/invalid key that
      // the operator did not acknowledge for THIS item fails the task BEFORE apps.create: no row exists, so a retry can
      // never duplicate. Names only in the message/result; values appear nowhere.
      let unresolvedKeys: string[] = [];
      let droppedInvalid: string[] = [];
      if (STRICT_ENV_KINDS.has(sourceKind)) {
        const clean: Record<string, string> = Object.create(null);
        for (const [k, v] of Object.entries(values)) {
          if (isValidUserEnvKey(k)) clean[k] = v;
          else droppedInvalid.push(k);
        }
        droppedInvalid = [...new Set([...droppedInvalid, ...(fetched.invalidKeys ?? [])])].sort();
        if (droppedInvalid.length) {
          values = clean;
          if (flags) {
            const kept: NonNullable<typeof flags> = Object.create(null);
            for (const k of Object.keys(flags)) if (isValidUserEnvKey(k)) kept[k] = flags[k];
            flags = kept;
          }
        }
        unresolvedKeys = [...new Set(unresolved.map((u) => u.key))].filter((k) => !bound.has(k)).sort();
        const missing = [
          ...(unresolvedKeys.length && !ackedCodes.has(ENV_RISK_UNRESOLVED) ? unresolvedKeys : []),
          ...(droppedInvalid.length && !ackedCodes.has(ENV_RISK_INVALID) ? droppedInvalid : []),
        ];
        if (missing.length) throw new Error(`env not carried: ${keyList(missing, 20)}`);
      }
      const link = gitLinks.get(app.sourceRef);
      const gitSourceId = await this.resolveGitSourceId(targetServerId, app, gitSourceByRef, link);
      // An SSH GitHub URL that a connected installation covers is created as its https twin (an App token never
      // authenticates ssh). A COPY: the shared fleet object is never mutated.
      const createApp: ForeignApp = link?.status === "linked" && link.rewriteUrl && app.git ? { ...app, git: { ...app.git, url: link.rewriteUrl } } : app;
      // Every bound reference is read now, before the app exists: one that cannot be read creates nothing.
      const buildOnlyNote = bindings.length ? await this.checkBoundVariables(userId, targetServerId, mapBuildPack(app).source === "GIT", bindings, known, flags) : undefined;
      const copied: Record<string, string> = bound.size ? Object.fromEntries(Object.entries(values).filter(([k]) => !bound.has(k))) : values;
      const copiedFlags: typeof flags = bound.size && flags ? Object.fromEntries(Object.entries(flags).filter(([k]) => !bound.has(k))) : flags;
      // Flags that could not be carried are reported by key name (never silently dropped); mapped once, used for both.
      const mappedFlags = mapSourceEnvFlags(copied, copiedFlags, mapBuildPack(app).source);
      // A Dockerfile app with no repository is nothing but its text: read and checked BEFORE the app exists.
      const early = isRepolessDockerfile(app) ? await this.readExtras(source, app) : undefined;
      if (isRepolessDockerfile(app)) {
        const problem = repolessDockerfileProblem(early?.dockerfile);
        if (problem) throw new Error(`no app was created: ${problem}`);
      }
      const createInput = foreignAppToCreateInput(createApp, copied, { serverId: targetServerId, environmentId, sourceTag: sourceKind, gitSourceId, ...(eff ? { name: eff.name } : {}), ...(early?.dockerfile ? { inlineDockerfile: early.dockerfile } : {}) }, copiedFlags, mappedFlags);
      // (what the source's runtime added under a bound name is not copied either)
      for (const k of bound) delete createInput.env?.[k];
      const flagWarnings = mappedFlags.warnings;
      // The exact image the source runs, when one was given for this app and it is a pin of the app's own image (never another repository).
      if (exactImage && createInput.source === "IMAGE" && createInput.image && isExactPinFor(createInput.image, exactImage)) createInput.image = exactImage;
      const created = await this.apps.create(userId, createInput); // re-checks apps:config on the TARGET team; deploy:false
      if (bindings.length) await this.bindVariables(userId, created, bindings);
      // Declare the app's volumes as EMPTY named mounts (their DATA is copied by a later slice). Best-effort,
      // mirroring resolveGitSourceId: a failure here must NEVER reach the outer catch, or it would leave an
      // orphan app with a FAILED task and no resourceId → a retry (alreadyImported trusts only DONE + live
      // resource) would create a DUPLICATE app. setVolumes is a whole-column replace → idempotent on retry.
      const mapped = foreignAppToVolumes(app);
      let volumes: { declared: number; skipped: number; mounts: { path: string; name: string }[]; skippedReasons: { path: string; reason: string }[]; error?: string } | undefined;
      if (mapped.volumes.length || mapped.skipped.length) {
        volumes = {
          declared: mapped.volumes.length,
          skipped: mapped.skipped.length,
          mounts: mapped.volumes.map((v) => ({ path: v.path, name: v.name })), // destination slug for the data slice; no host paths, no secrets
          skippedReasons: mapped.skipped.map((s) => ({ path: s.mountPath.slice(0, 200), reason: s.reason })),
        };
        if (mapped.volumes.length) {
          try {
            await this.apps.setVolumes(userId, created.id, mapped.volumes);
          } catch (e) {
            volumes.declared = 0;
            volumes.error = msg(e);
          }
        }
      }
      // Post-create config the create schema cannot carry (build target, watch paths, auto-deploy, limits, exec-form
      // command, replicas). Same best-effort contract as setVolumes: a setter failure NEVER reaches the outer catch.
      const extras = early ?? (await this.readExtras(source, app)); // never throws; secret text stays in memory, source → setter
      const postCreate = await this.applyPostCreateConfig(userId, created.id, app, targetServerId, extras);
      // R36: the first build is the commit the source runs, not the branch head of move day (never for an in-place takeover: nothing is built)
      const pin = inPlace ? undefined : await this.applyCommitPin(userId, created.id, app);
      // Ingress beyond create's one primary domain + guessed port (extra domains, path routing, compose service
      // domains, raw published ports). Same best-effort, never-throw contract as applyPostCreateConfig.
      const ingress = await this.applyIngress(userId, created.id, app, source);
      // Mapped container alias: a stable DNS name on the Tugra network, via the existing setNetworks (which already
      // refuses swarm/compose/raw --network/reserved/taken). Same never-throw contract as the setters above — a
      // throw after the app row exists would orphan it and a retry would duplicate it.
      const alias = eff?.containerAlias ? await this.applyAlias(userId, created.id, eff.containerAlias) : undefined;
      // The source's deployment history, kept read-only on the new app (who deployed which commit, when). Never throws.
      const history = await this.archiveHistory(source, sourceKind, app, created.id, Object.values(values));
      // A registry image pulls with the team's login for that registry when the team has one (the source server was logged in to it).
      const pullLogin = await this.linkPullRegistry(userId, created.id, app);
      // Push-to-deploy keeps what the repository trusts: the deploy key already on it and its webhook's secret. Never throws.
      const push = await this.carryPushCredentials(userId, created.id, app, source);
      // Surface a declare FAILURE or skipped mounts on the task itself (the view renders `output` as the task
      // message) — otherwise a silently-empty app contradicts the plan's "a volume is declared" promise. A clean
      // declare (or a no-volume app) leaves `output` unset, so those rows stay byte-identical to before.
      const volNote =
        volumes && (volumes.error || volumes.skipped > 0)
          ? `volumes: ${volumes.declared} declared${volumes.skipped ? `, ${volumes.skipped} skipped (${[...new Set(mapped.skipped.map((s) => s.reason))].sort().join(", ")})` : ""}${volumes.error ? `; declare FAILED: ${volumes.error}` : ""}`
          : undefined;
      const cfgNote = postCreate.unmapped.length
        ? `config not carried: ${postCreate.unmapped.map((u) => u.field).join(", ")}`
        : undefined;
      const ingressNote = ingress.unmapped.length
        ? `ingress not carried: ${ingress.unmapped.map((u) => u.field).join(", ")}`
        : undefined;
      const flagNote = flagWarnings.length ? `env flags not carried: ${flagWarnings.join("; ")}` : undefined;
      const notCarriedKeys = [...unresolvedKeys, ...droppedInvalid.filter((k) => !unresolvedKeys.includes(k))];
      const envNote = notCarriedKeys.length ? `env not carried (acknowledged): ${keyList(notCarriedKeys, 20)}` : undefined;
      const git = link ? await this.gitOutcome(created.id, link, push.deployKey) : undefined;
      const aliasNote = alias && !alias.applied ? `container alias not applied: ${alias.reason}` : undefined;
      const historyNote = history.failed
        ? "deployment history could not be read from the source"
        : history.logsMissing === "no_consent"
          ? "deployment history kept without build logs: allow reading secret values for this import to keep them"
          : history.logsMissing === "unread"
            ? "deployment history kept, but its build logs could not be read from the source"
            : history.logsMissing === "too_large"
              ? "some build logs were too large to keep; their deployments are listed without a log"
              : undefined;
      const pullNote = pullLogin === "failed" ? "the team's registry login could not be set on this app: set it in the app's credentials" : undefined;
      const pushNote = push.webhookSecret ? "push webhook: the secret is kept; in the repository's webhook settings change only the URL to this app's deploy webhook (app → Git)" : undefined;
      const note = [volNote, cfgNote, ingressNote, flagNote, envNote, buildOnlyNote, aliasNote, git?.note, pin?.note, historyNote, pullNote, pushNote].filter(Boolean).join("; ") || undefined;
      await this.prisma.bulkTask.update({
        where: { id: taskId },
        data: {
          status: "DONE",
          resourceType: "application",
          resourceId: created.id,
          // count only — never the values; `volumes` omitted entirely for an app with no mounts (byte-identical to before)
          result: { name: created.name, ...(eff ? { sourceName: app.name, mapped: true } : {}), appId: created.id, carry: IMPORT_CARRY_VERSION, unresolvedEnv: unresolved.filter((u) => !bound.has(u.key)).length, ...(bound.size ? { boundEnvKeys: [...bound] } : {}), ...(alias ? { aliasApplied: alias.applied } : {}), ...(unresolvedKeys.length ? { unresolvedKeys: unresolvedKeys.slice(0, 50) } : {}), ...(droppedInvalid.length ? { droppedInvalidKeys: droppedInvalid.slice(0, 50) } : {}), ...(sourceEnvKeys.length ? { sourceEnvKeys } : {}), ...(git ? { git: git.result } : {}), ...(pin?.commit ? { commitPin: { commit: pin.commit, release: pin.release } } : {}), ...(volumes ? { volumes } : {}), ...(postCreate.applied.length || postCreate.unmapped.length ? { postCreate: { applied: postCreate.applied, unmapped: postCreate.unmapped } } : {}), ...(postCreate.aliases ? { networkAliases: postCreate.aliases } : {}), ...(ingress.applied.length || ingress.unmapped.length ? { ingress } : {}), ...(history.kept ? { deployHistory: history.kept, deployLogs: history.logs } : {}), ...(pullLogin === "set" ? { pullLogin: true } : {}), ...(push.webhookSecret || push.deployKey ? { push: { webhookSecret: push.webhookSecret, deployKey: push.deployKey } } : {}) },
          ...(note ? { output: note } : {}),
          finishedAt: new Date(),
        },
      });
    } catch (e) {
      await this.prisma.bulkTask.update({ where: { id: taskId }, data: { status: "FAILED", output: msg(e), finishedAt: new Date() } });
    }
  }

  /**
   * Keep the source's past deployments of this app read-only on the created app, with the build logs of the newest (the app's values masked). Idempotent per source
   * deployment id. NEVER throws: a history that cannot be read is a note on the task, never a failed app.
   */
  private async archiveHistory(source: ImportSource, sourceKind: string, app: ForeignApp, appId: string, knownValues: readonly string[] = []): Promise<{ kept: number; failed: boolean; logs: number; logsMissing?: NonNullable<SourceDeployment["logMissing"]> }> {
    if (!source.fetchDeployHistory) return { kept: 0, failed: false, logs: 0 };
    try {
      const rows = (await source.fetchDeployHistory(app.sourceRef)).slice(0, 1000);
      if (!rows.length) return { kept: 0, failed: false, logs: 0 };
      // the newest logs are kept, with every value the app runs with masked (a build can echo one)
      const withLog = (d: SourceDeployment, i: number): string | null => (i < DEPLOY_LOGS_PER_APP && d.log ? maskKnownValues(d.log, knownValues) : null);
      const missing = rows.slice(0, DEPLOY_LOGS_PER_APP).map((d) => d.logMissing).filter((x): x is NonNullable<SourceDeployment["logMissing"]> => !!x);
      const r = await this.prisma.archivedDeployment.createMany({
        data: rows.map((d, i) => ({
          appId,
          source: sourceKind,
          sourceRef: d.ref,
          status: d.status,
          commitSha: d.commitSha ?? null,
          commitMessage: d.commitMessage ?? null,
          trigger: d.trigger ?? null,
          pullRequest: d.pullRequest ?? null,
          startedAt: d.startedAt,
          finishedAt: d.finishedAt ?? null,
          log: withLog(d, i),
          logCut: !!withLog(d, i) && d.logCut === true,
        })),
        skipDuplicates: true,
      });
      // the most telling reason first: no consent covers every log, a failed read most of them, a too-large one only itself
      const logsMissing = (["no_consent", "unread", "too_large"] as const).find((w) => missing.includes(w));
      return { kept: r.count, failed: false, logs: rows.filter((d, i) => withLog(d, i) !== null).length, ...(logsMissing ? { logsMissing } : {}) };
    } catch {
      return { kept: 0, failed: true, logs: 0 };
    }
  }

  /**
   * Keep what the app's repository already trusts for push-to-deploy (see ImportSource.fetchPushCredentials): the webhook secret, so the
   * repository's webhook only needs the new URL, and (opt-in) the deploy key, so an SSH repository clones with the key that is already on
   * it. Only for a git app. The values go source -> setter -> encrypted column; the result is two booleans. NEVER throws.
   */
  private async carryPushCredentials(userId: string, appId: string, app: ForeignApp, source: ImportSource): Promise<{ webhookSecret: boolean; deployKey: boolean }> {
    if (!source.fetchPushCredentials || !app.git?.url) return { webhookSecret: false, deployKey: false };
    try {
      const creds = await source.fetchPushCredentials(app.sourceRef);
      if (!creds?.webhookSecret && !creds?.deployKey) return { webhookSecret: false, deployKey: false };
      const r = await this.apps.adoptPushCredentials(userId, appId, creds);
      return { webhookSecret: r.webhookSecret, deployKey: !!r.deployKey };
    } catch {
      return { webhookSecret: false, deployKey: false };
    }
  }

  /** An image app whose registry the team has a login for pulls with it. NEVER throws. `none` = not an image app, or no login for its registry. */
  private async linkPullRegistry(userId: string, appId: string, app: ForeignApp): Promise<"set" | "none" | "failed"> {
    if (!app.image || app.kind !== "image") return "none";
    try {
      const target = await this.prisma.application.findUnique({ where: { id: appId }, select: { teamId: true } });
      if (!target?.teamId) return "none";
      const host = imageRegistryHost(app.image);
      const regs = await this.prisma.registry.findMany({ where: { teamId: target.teamId }, select: { id: true, url: true }, orderBy: { createdAt: "asc" } });
      const reg = regs.find((r) => registryUrlHost(r.url) === host);
      if (!reg) return "none";
      await this.apps.usePullRegistry(userId, appId, reg.id);
      return "set";
    } catch {
      return "failed";
    }
  }

  /**
   * R36: pin a git app's builds to the commit the source runs (its own commit pin, kept for good, or the commit of its last finished
   * deployment, which the run releases once the move is done so a push deploys the branch again). Best-effort like the other setters:
   * NEVER throws; a failure is a fixed note and the app builds the branch head.
   */
  private async applyCommitPin(userId: string, appId: string, app: ForeignApp): Promise<{ commit?: string; release: boolean; note?: string } | undefined> {
    const sha = app.git?.commit ?? app.git?.runningCommit;
    if (!sha || !app.git?.url || !/^[0-9a-f]{7,40}$/.test(sha)) return undefined;
    const release = !app.git.commit;
    try {
      // the column only (the app was just created from this git source): nothing else of its source changes
      const r = await this.prisma.application.updateMany({ where: { id: appId, source: { in: ["GIT", "COMPOSE"] }, gitUrl: { not: null } }, data: { gitCommit: sha } });
      if (r.count !== 1) throw new Error("not a git app");
      void userId;
      return { commit: sha, release, note: release ? `git: the first build is commit ${sha.slice(0, 12)}, the one the source runs; the branch is followed again after the move` : `git: builds are pinned to commit ${sha.slice(0, 12)}, as on the source` };
    } catch {
      return { release, note: "git: the commit the source runs could not be pinned, so the first build is the branch head" };
    }
  }

  /** Set a mapped container alias through the existing setNetworks. NEVER throws; a failure is a fixed reason. */
  private async applyAlias(userId: string, appId: string, alias: string): Promise<{ applied: boolean; reason?: "reserved" | "taken" | "unsupported" | "other" }> {
    try {
      await this.apps.setNetworks(userId, appId, { containerAlias: alias });
      return { applied: true };
    } catch (e) {
      return { applied: false, reason: aliasFailureReason(e) };
    }
  }

  /**
   * Reconcile ONE already-imported item with its mapped name / environment / alias through the existing in-place
   * methods (each re-checks authz). Behind the explicit `reconcile` flag only. Each step is individually
   * try/catch and NEVER throws; failures become fixed notes. The task ends SKIPPED (never DONE) with the
   * resource ids for display, so rollback (acts on DONE application tasks) and the idempotency scan (DONE only)
   * stay blind to it: an earlier op's resource can never be removed through a reconcile.
   */
  private async runReconcile(taskId: string, userId: string, eff: EffectiveItem, envId: string | undefined): Promise<void> {
    if (!(await this.claim(taskId))) return;
    const id = eff.existing?.resourceId;
    const isDb = eff.existing?.resourceType === "database";
    const done: string[] = [];
    const notes: string[] = [];
    const step = async (field: "name" | "environment" | "containerAlias", fn: () => Promise<unknown>) => {
      try {
        await fn();
        done.push(field);
      } catch {
        notes.push(`${field} not reconciled`);
      }
    };
    try {
      if (id) {
        const drift = new Set(eff.drift ?? []);
        if (drift.has("name")) await step("name", () => (isDb ? this.dbs.rename(userId, id, eff.name) : this.apps.rename(userId, id, eff.name)));
        if (drift.has("environment")) {
          if (envId) await step("environment", () => (isDb ? this.dbs.setEnvironment(userId, id, envId) : this.apps.setEnvironment(userId, id, envId)));
          else notes.push("environment not reconciled");
        }
        if (drift.has("containerAlias") && !isDb) await step("containerAlias", () => this.apps.setNetworks(userId, id, { containerAlias: eff.containerAlias ?? null }));
      }
      const output = `already imported onto this server in a previous run; reconciled: ${done.join(", ") || "nothing"}${notes.length ? `; ${notes.join("; ")}` : ""}`;
      await this.prisma.bulkTask.update({
        where: { id: taskId },
        data: {
          status: "SKIPPED",
          ...(eff.existing ? { resourceType: eff.existing.resourceType, resourceId: eff.existing.resourceId } : {}),
          output,
          result: { name: eff.name, sourceName: eff.sourceName, mapped: true, reconciled: done },
          finishedAt: new Date(),
        },
      });
    } catch (e) {
      await this.prisma.bulkTask.update({ where: { id: taskId }, data: { status: "FAILED", output: msg(e), finishedAt: new Date() } });
    }
  }

  /** The Tugra GitSource an imported app is created linked to. Two disjoint paths:
   *  - an app that cloned through a SPECIFIC source GitHub App (`gitProviderRef`, Dokploy): link only to that exact
   *    carried source (re-verified on the TARGET team + installed). Absent/un-installed => UNLINKED, never a guess;
   *  - everything else: the repo-visibility resolution (`link.status === "linked"`), which only proves a source that
   *    can actually see the repo. The old "exactly one installed source" heuristic is gone (D7).
   *  Best-effort: never throws (a lookup failure just means no auto-link). */
  private async resolveGitSourceId(targetServerId: string, app: ForeignApp, gitSourceByRef: ReadonlyMap<string, string> = new Map(), link?: GitLinkRow): Promise<string | undefined> {
    if (!app.gitProviderRef) return link?.status === "linked" ? link.sourceId : undefined;
    if (app.git?.provider !== "github") return undefined;
    try {
      const server = await this.prisma.server.findUnique({ where: { id: targetServerId }, select: { teamId: true } });
      if (!server) return undefined;
      // This app cloned through a SPECIFIC GitHub App at the source. Link only to that exact carried source
      // (re-verified on the target team + installed). If it is absent or un-installed, stay UNLINKED.
      const carried = gitSourceByRef.get(app.gitProviderRef);
      if (!carried) return undefined;
      const row = await this.prisma.gitSource.findFirst({ where: { id: carried, ...gitSourcesUsableBy(server.teamId), installationId: { not: null } }, select: { id: true } });
      return row ? row.id : undefined;
    } catch {
      return undefined;
    }
  }

  /** The per-task git outcome (status + source NAME + the app's PUBLIC deploy key) and its note. Never a credential.
   *  Best-effort: a failed deploy-key read degrades the note, it never throws (the app row already exists). */
  private async gitOutcome(appId: string, link: GitLinkRow, keyCarried = false): Promise<{ result: { status: GitLinkRow["status"]; sourceName?: string; rewritten?: boolean; deployKeyPublic?: string; deployKeyCarried?: boolean }; note: string }> {
    const result: { status: GitLinkRow["status"]; sourceName?: string; rewritten?: boolean; deployKeyPublic?: string; deployKeyCarried?: boolean } = { status: link.status };
    if (link.sourceName) result.sourceName = link.sourceName;
    if (link.rewriteUrl) result.rewritten = true;
    if (link.status === "linked") return { result, note: `git: linked to "${link.sourceName ?? "source"}"${link.rewriteUrl ? " (ssh URL converted to https)" : ""}` };
    if (link.status === "public_ok") return { result, note: "git: public repository, cloned without a connected source" };
    if (link.status === "ssh_deploy_key") {
      let pub: string | undefined;
      try {
        const row = await this.prisma.application.findUnique({ where: { id: appId }, select: { gitSshPublicKey: true } });
        pub = row?.gitSshPublicKey ?? undefined; // PUBLIC key only; the private key never leaves the encrypted column
      } catch {
        pub = undefined;
      }
      if (pub) result.deployKeyPublic = pub;
      // the source's own deploy key was kept: the repository already trusts it, nothing to add
      if (keyCarried) return { result: { ...result, deployKeyCarried: true }, note: "git: SSH repository, cloned with the deploy key the source used (already on the repository)" };
      return { result, note: pub ? `git: SSH deploy key generated - add this PUBLIC key to the repo: ${pub}` : "git: SSH deploy key generated - copy its public key from the app's Git settings and add it to the repo" };
    }
    return { result, note: `git: NOT LINKED (${link.status}) - a private repo will fail its first clone; connect a GitHub source then use Re-check` };
  }

  /** Re-read the app's container labels / inline Dockerfile text from the source (secret-capable, in memory only).
   *  Returns `undefined` (old path, byte-identical output) unless the source offers `fetchAppExtras`, the app carries
   *  the discover-time marker, and it is not a compose app. NEVER throws: a failed read must not reach runCopyApp's
   *  outer catch (an orphan app + FAILED task would make a retry create a duplicate, see the setters' comment), so it
   *  becomes a FIXED unmapped note — never the error text (it can carry a URL). */
  private async readExtras(source: ImportSource, app: ForeignApp): Promise<SourceAppExtras | undefined> {
    if (!source.fetchAppExtras || !app.sourceExtras) return undefined;
    // a compose app is read for its deploy commands only, and only when the service they run in is known
    const compose = mapBuildPack(app).source === "COMPOSE";
    if (compose && !(app.sourceExtras.hooks && app.composeHookService)) return undefined;
    try {
      const extras = await source.fetchAppExtras(app.sourceRef);
      return compose && extras ? { ...(extras.hooks ? { hooks: extras.hooks } : {}), unmapped: [] } : extras;
    } catch {
      return { unmapped: [{ field: "sourceExtras", ...why("extras_read_failed") }] };
    }
  }

  /** Apply {@link foreignAppToPostCreateConfig} through the ApplicationsService setters. Best-effort and idempotent
   *  (every setter is a whole-value replace): each failure is recorded and NEVER thrown. The returned summary is
   *  field NAMES + fixed reasons only — never values (an exec-form command can embed credentials). */
  private async applyPostCreateConfig(
    userId: string,
    appId: string,
    app: ForeignApp,
    targetServerId: string,
    extras?: SourceAppExtras,
    only?: ReadonlySet<string>,
  ): Promise<{ applied: string[]; unmapped: Unmapped[]; aliases?: Array<{ from: string; to: string }> }> {
    const applied: string[] = [];
    let aliases: Array<{ from: string; to: string }> | undefined;
    const cfg = foreignAppToPostCreateConfig(app, extras);
    // `only`: a back-fill sets just these fields on an app that already exists (never push-to-deploy, which the run switched off on purpose)
    const unmapped = only ? cfg.unmapped.filter((u) => only.has(u.field)) : [...cfg.unmapped];
    const run = async (field: string, fn: () => Promise<unknown>, reason: Reasoned = why("setting_rejected")) => {
      if (only && !only.has(field)) return;
      try {
        await fn();
        applied.push(field);
      } catch {
        unmapped.push({ field, ...reason });
      }
    };
    if (cfg.build) {
      await run("build", () => this.apps.setBuild(userId, appId, cfg.build!));
      if (cfg.build.inlineDockerfile && !only) {
        // setBuild is one call: it either carried the text or was rejected (`build` is then in `unmapped`, and the
        // inline text is named separately so the failure says which field was lost).
        if (applied.includes("build")) applied.push("inlineDockerfile");
        else unmapped.push({ field: "inlineDockerfile", ...why("inline_dockerfile_rejected") });
      }
      if (cfg.build.gitSubmodules && !only) {
        if (applied.includes("build")) applied.push("gitSubmodules");
        else unmapped.push({ field: "gitSubmodules", ...why("dokploy_submodules") });
      }
      if ((cfg.build.nixpacksInstallCmd || cfg.build.nixpacksBuildCmd || cfg.build.nixpacksStartCmd) && !only) {
        if (applied.includes("build")) applied.push("buildCommands");
        else unmapped.push({ field: "buildCommands", ...why("build_commands") });
      }
      if (cfg.build.gitLfs && !only) {
        if (applied.includes("build")) applied.push("gitLfs");
        else unmapped.push({ field: "gitLfs", ...why("git_lfs") });
      }
    }
    if (cfg.buildArgs) await run("buildCommands", () => this.apps.setBuildArgs(userId, appId, cfg.buildArgs!), why("build_commands"));
    if (cfg.composeSubmodules) await run("gitSubmodules", () => this.apps.setSource(userId, appId, { gitSubmodules: true }), why("dokploy_compose_submodules"));
    if (cfg.customLabels) await run("customLabels", () => this.apps.setCustomLabels(userId, appId, cfg.customLabels!));
    if (cfg.accessControl) {
      await run("accessControl", () => this.apps.setDomainOptions(userId, appId, cfg.accessControl!), why("access_control_dropped"));
      if (!applied.includes("accessControl") && !only) {
        const lost = unmapped.pop()!;
        // what the plan said of a gate that was then refused no longer holds ("closed", "carried"): one line says how the app is now
        for (let i = unmapped.length - 1; i >= 0; i--) if (unmapped[i].field === "accessControl") unmapped.splice(i, 1);
        unmapped.push((await this.closeToVisitors(userId, appId, unmapped)) ? { field: lost.field, ...why("access_control_closed") } : lost);
      }
    }
    // the labels could not be read, so whether they limit who can open the app is not known (a compose app's labels are in its file)
    if (!only && app.sourceExtras?.labels && mapBuildPack(app).source !== "COMPOSE" && extras?.unmapped.some((u) => u.reasonCode === "extras_read_failed" || u.reasonCode === "labels_unparsable")) {
      unmapped.push({ field: "accessControl", ...why((await this.closeToVisitors(userId, appId, unmapped)) ? "access_control_unread" : "access_control_unread_open") });
    }
    if (cfg.watchPaths) await run("watchPaths", () => this.apps.setWatchPaths(userId, appId, cfg.watchPaths!));
    if (cfg.autoDeploy !== undefined) await run("autoDeploy", () => this.apps.setAutoDeploy(userId, appId, cfg.autoDeploy!));
    if (cfg.limits) await run("limits", () => this.apps.setLimits(userId, appId, cfg.limits!));
    if (cfg.healthCheck) await run("healthcheck", () => this.apps.setHealthCheck(userId, appId, cfg.healthCheck!), why("healthcheck_invalid"));
    if (cfg.restartPolicy) await run("restartPolicy", () => this.apps.setRestartPolicy(userId, appId, cfg.restartPolicy!.restartPolicy, cfg.restartPolicy!.maxRetries));
    if (cfg.dockerOptions) await run("dockerOptions", () => this.apps.setDockerOptions(userId, appId, cfg.dockerOptions!), why("docker_options_rejected"));
    if (cfg.deployHooks) {
      const { before, after, service } = cfg.deployHooks;
      await run("deployHooks", () => (service ? this.apps.setDeployHooks(userId, appId, before, after, service) : this.apps.setDeployHooks(userId, appId, before, after)), why("deploy_hooks_rejected"));
    }
    if (cfg.gpus && (!only || only.has("gpus"))) {
      // a swarm service takes no GPUs, and the limits setter would store the value without a word; a back-fill never writes over a value it finds or cannot read
      const row = await this.prisma.application.findUnique({ where: { id: appId }, select: { clusterId: true, gpus: true } }).catch(() => null);
      if (only && (!row || row.gpus)) unmapped.push({ field: "gpus", ...why("coolify_gpu_kept") });
      else if (row?.clusterId) unmapped.push({ field: "gpus", ...why("coolify_gpu_cluster") });
      else await run("gpus", () => this.apps.setLimits(userId, appId, { gpus: cfg.gpus }));
    }
    if (cfg.containerCommand) await run("containerCommand", () => this.apps.setContainerCommand(userId, appId, cfg.containerCommand!));
    if (cfg.networkAliases) {
      await run("networkAliases", () => this.apps.setNetworkAliases(userId, appId, cfg.networkAliases!.map((a) => a.to)));
      if (applied.includes("networkAliases")) aliases = cfg.networkAliases; // the remap reads them back from the task result
    }
    if (cfg.replicas !== undefined && !only) {
      // Replicas map to setClusterConfig, which CONVERTS the app into a swarm service (re-homes its domain, pins
      // a stateful app to the cluster manager instead of the chosen target server, and needs apps:deploy + a
      // registry) — far too surprising to apply silently during an import. Carry it as unmapped; the planner
      // surfaces replicas as an explicit choice (next slice).
      unmapped.push({ field: "replicas", ...why("replicas") });
    }
    return { applied, unmapped, ...(aliases ? { aliases } : {}) };
  }

  /** Apply {@link foreignAppToIngressPlan} through the ApplicationsService setters, in order: extra domains →
   *  path options → corrected container port → raw published ports → compose service domains. Best-effort like
   *  {@link applyPostCreateConfig}: a setter failure is recorded as `unmapped` and NEVER thrown (a throw would
   *  orphan the created app and a retry would duplicate it). The two replace-set host lists fall back to
   *  one-by-one on a batch rejection, so a single clashing hostname costs only itself. Summary = field names,
   *  hostnames and port numbers + fixed reasons — never an env/credential value. */
  private async applyIngress(
    userId: string,
    appId: string,
    app: ForeignApp,
    source: ImportSource,
    only?: ReadonlySet<string>,
  ): Promise<{ applied: string[]; unmapped: Unmapped[] }> {
    const applied: string[] = [];
    let plan: ReturnType<typeof foreignAppToIngressPlan>;
    try {
      plan = foreignAppToIngressPlan(app);
    } catch {
      return { applied, unmapped: [{ field: "ingress", ...why("ingress_uninterpretable") }] };
    }
    // `only`: a back-fill sets just these fields (published ports, the basic-auth gate) on an app that already exists
    const unmapped = only ? plan.unmapped.filter((u) => only.has(u.field.split(/[ :]/)[0])) : [...plan.unmapped];
    const rejected = why("setting_rejected");
    const run = async (field: string, fn: () => Promise<unknown>, reason: Reasoned = rejected) => {
      if (only && !only.has(field)) return;
      try {
        await fn();
        applied.push(field);
      } catch {
        // FIXED reason only — never the error text (it could echo a credential).
        unmapped.push({ field, ...reason });
      }
    };
    /** Replace-set list: try it whole; if rejected, rebuild it item by item (each call replaces the whole set,
     *  so the growing prefix is valid) and report only the items Tugra refuses. */
    const runList = async <T>(field: string, items: T[], label: (t: T) => string, set: (items: T[]) => Promise<unknown>) => {
      if (!items.length || (only && !only.has(field))) return;
      try {
        await set(items);
        applied.push(field);
        return;
      } catch {
        /* fall through to per-item */
      }
      const kept: T[] = [];
      for (const it of items) {
        try {
          await set([...kept, it]);
          kept.push(it);
        } catch {
          unmapped.push({ field: `${field}:${label(it)}`, ...rejected });
        }
      }
      if (kept.length) applied.push(field);
    };
    await runList("extraDomains", plan.extraDomains, (h) => h, (hosts) => this.apps.setExtraDomains(userId, appId, hosts));
    // a back-fill also clears a canonical-host redirect the mapping no longer carries (setDomainOptions skips undefined, so it is an explicit null)
    const domainOptions = only?.has("domainOptions") ? { domainRedirect: null, ...plan.domainOptions } : plan.domainOptions;
    if (domainOptions) await run("domainOptions", () => this.apps.setDomainOptions(userId, appId, domainOptions));
    if (plan.containerPort !== undefined) await run("containerPort", () => this.apps.setContainerPort(userId, appId, plan.containerPort!));
    await runList("extraPorts", plan.extraPorts, (p) => `${p.hostPort}/${p.protocol}`, (ports) => this.apps.setExtraPorts(userId, appId, ports));
    await runList("serviceDomains", plan.serviceDomains, (r) => r.hostname, (rows) => this.apps.setServiceDomains(userId, appId, rows));
    if (plan.redirects?.length) await run("redirects", () => this.apps.setRedirects(userId, appId, plan.redirects!));
    // Basic-auth: the fleet carries usernames only; the passwords are fetched server-side here, bcrypt-hashed by
    // setBasicAuth, and never persisted/returned in plaintext. Any failure (no creds / read error) is an unmapped
    // 'basicAuth' with a FIXED reason — a password-gated app must be re-protected before cutover.
    if (app.basicAuth?.users?.length) {
      let dropped = 0;
      await run(
        "basicAuth",
        async () => {
          const creds = await source.fetchBasicAuthCredentials?.(app.sourceRef);
          if (!creds || !creds.length) throw new Error("no basic-auth credentials");
          // Only credentials Tugra can faithfully store (an htpasswd-unsafe username would corrupt the whole
          // auth line); keep each valid one so the app stays gated, and report the rest.
          const seenUsers = new Set<string>();
          const usable = creds.filter((c) => {
            const ok = !seenUsers.has(c.user) && SetBasicAuthSchema.safeParse({ users: [c] }).success;
            if (ok) seenUsers.add(c.user);
            return ok;
          });
          dropped = creds.length - usable.length;
          if (!usable.length) throw new Error("no storable basic-auth credentials");
          // Enforce the controller's per-app cap (SetBasicAuthSchema caps users at 20); setBasicAuth does not revalidate.
          const capped = usable.slice(0, 20);
          dropped += usable.length - capped.length;
          await this.apps.setBasicAuth(userId, appId, capped);
        },
        why("basic_auth_not_carried"),
      );
      const lost = unmapped.find((u) => u.field === "basicAuth");
      if (lost && !only && (await this.closeToVisitors(userId, appId, unmapped))) Object.assign(lost, why("basic_auth_closed"));
      if (dropped > 0) unmapped.push({ field: "basicAuth users", ...why("basic_auth_users_dropped") });
    }
    return { applied, unmapped };
  }

  /**
   * A new app whose gate could not be set must not arrive open to everyone: no visitor gets in until its owner decides. The IP list it was
   * already given is replaced by this, so it is named in `notes`: the owner puts it back when the rest of the gate is set. Never throws.
   */
  private async closeToVisitors(userId: string, appId: string, notes: Unmapped[]): Promise<boolean> {
    let had: string[] = [];
    try {
      had = (await this.prisma.application.findUnique({ where: { id: appId }, select: { ipAllowlist: true } }))?.ipAllowlist ?? [];
    } catch {
      // not known what it had: closing it matters more than naming it
    }
    if (closedToVisitors(had)) return true;
    try {
      await this.apps.setDomainOptions(userId, appId, { ipAllowlist: [NOBODY] });
      if (had.length) notes.push({ field: `ipAllowlist (${had.slice(0, 50).join(", ")})`, ...why("ip_allowlist_set_aside") });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The login of the Coolify database container on the box this op places it on, from the container's own environment (see coolify-db-login):
   * the ground truth of an in-place takeover, because the data directory was initialised with exactly that. `undefined` when it cannot be read
   * (the agent is away, the container is stopped or gone, a value it needs is missing): the caller then asks the source, and refuses the database
   * when neither can say. Never throws, never returns a value in a message.
   */
  private async readCoolifyLogin(serverId: string, db: ForeignDb): Promise<FetchedDbCredentials | undefined> {
    if (!this.agentWs || !isLoginEngine(db.engine) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(db.sourceRef)) return undefined;
    let out: string;
    try {
      out = (await this.agentWs.sendCommand(serverId, buildDbLoginReadScript([{ ref: db.sourceRef, engine: db.engine }]), "deploy", 60_000)).output;
    } catch {
      return undefined;
    }
    const r = loginFromRead(db.engine, parseDbLoginRead(out, [db.sourceRef])?.get(db.sourceRef));
    if (!r.ok) return undefined;
    return { user: r.login.user, password: r.login.password, database: r.login.database, ...(r.login.rootPassword ? { rootPassword: r.login.rootPassword } : {}) };
  }

  /**
   * The login a database is created with: the one it HAS at the source. In an in-place takeover the container's own environment first (the
   * data was initialised with it), then what the source says (the REST API with `read:sensitive`, the agent's sealed read). A Coolify
   * database whose login neither can give STOPS the import with a fixed message naming the database: a made-up login would not open the
   * data (in place) or would rotate the credentials of every app that uses it (a copy), and a move never rotates anything. Only a source
   * that has no way to read a login at all (local Docker, a pasted compose) still falls back to a fresh one, with a note.
   */
  private async resolveDbLogin(source: ImportSource, db: ForeignDb, targetServerId: string, inPlace: boolean): Promise<FetchedDbCredentials | undefined> {
    let carried: FetchedDbCredentials | undefined;
    if (inPlace) carried = await this.readCoolifyLogin(targetServerId, db);
    if (!carried?.password) {
      try {
        carried = (await source.fetchDbCredentials?.(db.sourceRef)) ?? undefined;
      } catch {
        throw new Error(`could not read the login of the database "${db.name.slice(0, 80)}" at the source - retry the import`);
      }
    }
    if (!carried?.password && source.kind === "coolify" && db.engine !== "LIBSQL" && db.engine !== "UNKNOWN") {
      throw new Error(
        `could not read the login (user, password, database name) of the Coolify database "${db.name.slice(0, 80)}": a move keeps it and never makes a new one. Allow reading secret values for this import (a read:sensitive token, or the consent on the agent path) and retry the import`,
      );
    }
    return carried;
  }

  /** Provision an empty Tugra database for a discovered source DB (deploy:false — the record is created,
   *  the container + DATA come later). Records the sourceRef→destResourceId mapping so the migrator can
   *  restore into it. When the source can supply the DB's REAL credentials (source.fetchDbCredentials) they are
   *  carried — together with the VERBATIM image and the published host port — through
   *  DatabasesService.createForImport, so a migrated app reconnects with the SAME password. The credentials flow
   *  source → memory → DatabasesService (encrypted at rest) only: the task result/output carries flags and fixed
   *  strings, never a value. Without credentials it falls back to a freshly minted password + a warning. */
  private async runCreateDb(taskId: string, source: ImportSource, db: ForeignDb, userId: string, targetServerId: string, environmentId?: string, eff?: EffectiveItem, exactImage?: string, inPlace = false): Promise<void> {
    if (!(await this.claim(taskId))) return;
    try {
      // The exact image the source runs (what its container reports): the database keeps it instead of the engine's stock tag. A pin of
      // another repository than the source's own image, or a ref the database gate would refuse, is ignored.
      const dbImage = exactImage && isValidDbImage(exactImage) && (!db.image || isExactPinFor(db.image, exactImage)) ? exactImage : db.image;
      const engine = db.engine as CreateDatabaseInput["engine"]; // PROVISIONABLE_ENGINES-gated before enqueue
      // A source that HAS the method and THROWS (a transient / permission read error) fails the task, never a fresh password the retry would keep
      // as DONE; the error text is FIXED (a raw client error could echo the response body, which carries the password).
      // The real login of the database at the source (see resolveDbLogin): never a fresh one for a Coolify database.
      const carried = await this.resolveDbLogin(source, db, targetServerId, inPlace);
      const notes: string[] = [];
      // The password read from a secret store instead of the source's: read before anything is created.
      const stored = eff?.passwordFrom ? await this.readBoundPassword(userId, targetServerId, eff.passwordFrom) : undefined;
      // R22: a PostgreSQL database whose source expects TLS (sslmode=require) is created serving TLS, or its clients are refused.
      const wantsTls = engine === "POSTGRES" && !!db.tls;
      let created: DatabaseView;
      let flags: { credentialsCarried: boolean; imageCarried?: boolean; hostPortCarried?: boolean };
      // MySQL / MariaDB source that only has a root password (a CapRover root-only database): that IS the login, as root
      const login = carried?.password ? carried : carried?.rootPassword && (engine === "MYSQL" || engine === "MARIADB") ? { ...carried, user: carried.user || "root", password: carried.rootPassword, rootPassword: undefined } : undefined;
      if (login?.password) {
        // The host port is carried only when valid and not already published by another Tugra database on the
        // target server (a clash would keep the container from starting) — otherwise dropped with a note.
        let hostPort: number | undefined;
        if (db.externalPort !== undefined) {
          if (Number.isInteger(db.externalPort) && db.externalPort >= 1 && db.externalPort <= 65535) {
            const taken = await this.prisma.database.findFirst({ where: { serverId: targetServerId, hostPort: db.externalPort }, select: { id: true } });
            if (taken) notes.push(`host port ${db.externalPort} is already used by another database on this server — not published; set one in Tugra`);
            else hostPort = db.externalPort;
          } else {
            notes.push("the source host port is invalid — not published");
          }
        }
        try {
          created = await this.dbs.createForImport(userId, {
            name: eff?.name ?? db.name,
            serverId: targetServerId,
            engine,
            version: db.version,
            image: dbImage, // verbatim; createForImport validates it as a shell-safe OCI ref and gates it behind apps:config
            username: login.user || db.credentials?.username || "tugra",
            password: stored?.password ?? login.password,
            database: login.database || db.credentials?.database || safeDbIdent(db.name),
            // a root password that was the login's own follows it to the stored one
            ...(login.rootPassword && !(stored && login.rootPassword === login.password) ? { rootPassword: login.rootPassword } : {}),
            hostPort,
            environmentId,
            ...(wantsTls ? { ssl: true } : {}),
            // R31: a Coolify Redis / KeyDB without a config file runs with `--appendonly yes`; the copy keeps it (an in-place takeover keeps the whole command)
            ...(db.appendOnly && !inPlace ? { appendOnly: true } : {}),
          });
        } catch (e) {
          // a user or database name Tugra cannot start a container with is a refusal that names the database, never a quiet fresh login
          if (e instanceof BadRequestException) throw new Error(`the login of the database "${db.name.slice(0, 80)}" cannot be carried as it is (${msg(e).slice(0, 80)}): a move never changes it, so the import stops here`);
          throw e;
        }
        flags = { credentialsCarried: !stored, imageCarried: !!dbImage, hostPortCarried: hostPort !== undefined };
        if (stored) notes.push("the password is the one read from the secret store, not the source's: apply the env remap or update the apps' connection strings");
      } else {
        const input: CreateDatabaseInput = { name: eff?.name ?? db.name, serverId: targetServerId, engine, version: db.version, environmentId };
        // Under a mapping the internal identifier is PINNED to what the un-renamed import would have produced
        // (slug of the SOURCE name) or the mapped override — a display rename never changes it.
        const identifier = eff ? eff.dbIdentifier ?? dbSlug(db.name).slice(0, 63) : dbSlug(db.name).slice(0, 63);
        // A custom image (pgvector, timescaledb, a Valkey tag) is the database the app was built for: a stock image would start without its
        // extension and a restore that needs it would fail. It is kept even when the credentials are not carried, with a fresh password.
        const customImage = !!dbImage && dbImage !== resolveImage(engine, db.version);
        if (customImage) {
          created = await this.dbs.createForImport(userId, {
            name: input.name,
            serverId: targetServerId,
            engine,
            version: db.version,
            image: dbImage,
            username: "tugra",
            password: stored?.password ?? randomBytes(24).toString("base64url"),
            database: identifier,
            environmentId,
            ...(wantsTls ? { ssl: true } : {}),
            ...(db.appendOnly && !inPlace ? { appendOnly: true } : {}),
          });
        } else {
          if (stored) input.passwordFrom = eff!.passwordFrom;
          created = eff ? await this.dbs.createPinned(userId, input, { database: identifier }) : await this.dbs.create(userId, input); // re-checks `databases` on the TARGET team; no deploy
          // a NEW database: the flag is read at its first provision
          if (db.appendOnly && !inPlace && (engine === "REDIS" || engine === "KEYDB")) await this.prisma.database.update({ where: { id: created.id }, data: { appendOnly: true } });
        }
        flags = { credentialsCarried: false, ...(customImage ? { imageCarried: true } : {}) };
        notes.push(stored ? "DB credentials not carried — the password is the one read from the secret store; rewire the app DB_PASSWORD" : "DB credentials not carried — fresh password minted; rewire the app DB_PASSWORD");
        if (wantsTls && !customImage) {
          try {
            await this.dbs.setSsl(userId, created.id, true); // a NEW database: the flag is read at its first provision
          } catch {
            notes.push("TLS was not enabled on the database - apps that require sslmode=require will not connect until it is");
          }
        }
      }
      // which store, never the location or the value
      if (stored) await this.audit.log({ actor: userId, action: "import.db_password_from_store", target: created.id, meta: { providerId: stored.providerId } });
      // Carry the DB's hard CPU/memory limits. Best-effort, like the app post-create setters: the DB row already
      // exists with its resourceId, so a setLimits failure must NOT fail the task (a retry would skip the DB).
      if (db.limits && (db.limits.memoryMb !== undefined || db.limits.cpus !== undefined)) {
        try {
          await this.dbs.setLimits(userId, created.id, { memoryMb: db.limits.memoryMb ?? null, cpus: db.limits.cpus ?? null });
        } catch {
          notes.push("the CPU/memory limit was not applied — set it on the Tugra database");
        }
      }
      // The name Coolify's container answered to (its resource uuid) stays valid: published as a network alias of the Tugra container, so a connection
      // string that still holds it (a config file, a tool outside the apps) resolves. Best-effort like the limits: the row exists, a failure is a fixed note.
      if (db.hostInternal && db.hostInternal === db.sourceRef) {
        try {
          await this.dbs.setNetworkAliases(userId, created.id, [db.hostInternal]);
        } catch {
          notes.push("the source host name was not kept as a network alias - connections that still use it need the new host name");
        }
      }
      // Carry the custom config file (Coolify *_conf) as the database's config-file mount. Best-effort like the limits above: the
      // row exists, so a failure is a FIXED note (the text can hold secrets, so it is never echoed) and never fails the task.
      let configFile = false;
      if (db.hasConfigFile) {
        try {
          const text = await source.fetchDbConfigFile?.(db.sourceRef, db.engine);
          if (text === undefined) {
            notes.push("the source's custom config file could not be read (the Coolify token needs read:sensitive) - add it on the Tugra database");
          } else {
            await this.dbs.setConfigFile(userId, created.id, text);
            configFile = true;
          }
        } catch (e) {
          notes.push(e instanceof BadRequestException ? `the custom config file was not carried (${msg(e).slice(0, 120)}) - add it on the Tugra database` : "the custom config file was not carried - add it on the Tugra database");
        }
      }
      await this.prisma.bulkTask.update({
        where: { id: taskId },
        data: {
          status: "DONE",
          resourceType: "database",
          resourceId: created.id,
          result: { name: created.name, ...(eff ? { sourceName: db.name, mapped: true } : {}), databaseId: created.id, carry: IMPORT_CARRY_VERSION, ...flags, ...(stored ? { passwordFromStore: true } : {}), ...(wantsTls ? { tls: true } : {}), ...(configFile ? { configFile: true } : {}) }, // flags only — never a credential value
          ...(notes.length ? { output: notes.join("; ") } : {}),
          finishedAt: new Date(),
        },
      });
    } catch (e) {
      await this.prisma.bulkTask.update({ where: { id: taskId }, data: { status: "FAILED", output: msg(e), finishedAt: new Date() } });
    }
  }

  /** The password of an imported database from a secret store, held to the limits of a database created by hand. */
  private async readBoundPassword(userId: string, targetServerId: string, from: SecretBinding): Promise<{ password: string; providerId: string }> {
    if (!this.secretStores) throw new Error("secret stores are not available");
    const { value, provider } = await this.secretStores.readOnce(userId, await this.teamOfServer(targetServerId), from);
    if (value.length < 8) throw new Error("the secret is too short for a database password (at least 8 characters)");
    if (value.length > 256) throw new Error("the secret is too long for a database password (at most 256 characters)");
    return { password: value, providerId: provider.id };
  }

  /**
   * R2: bind a database CONTAINER the source API does not list to a NEW database plan item of this op. A Tugra database is created on
   * `targetServerId` (fresh credentials; the source password is never read by the hub: the migrator reads it from the container on the
   * source host when it dumps) and the op gets a finished `database` task for `database:<host>:<container>`, shaped like the task of
   * any listed database, so the data lane, the verify step and the env remap (which maps the container name to the new host) treat it
   * the same. The environment is the one the op's own resources went to. Idempotent per item: a finished task answers `created:false`;
   * a task a failed attempt left without a database is reused. The op must be the actor's and not rolled back or cancelled.
   */
  async carryUnlistedDb(userId: string, opId: string, db: ForeignDb, targetServerId: string): Promise<{ itemRef: string; created: boolean }> {
    const op = await this.loadOwnedOp(userId, opId, { reapData: false });
    const meta = typeof op.meta === "object" && op.meta ? (op.meta as { rolledBackAt?: string; sourceKind?: string }) : {};
    if (meta.sourceKind !== "coolify") throw new ConflictException("only a Coolify import can carry a database the source does not list");
    if (meta.rolledBackAt || op.cancelRequestedAt) throw new ConflictException("the import operation was cancelled or rolled back");
    if (!(MIGRATOR_ENGINES as readonly string[]).includes(db.engine)) throw new BadRequestException(`${db.engine} cannot be carried: the migrator cannot dump it`);
    const itemRef = ns("database", db.serverRef, db.sourceRef);
    const existing = op.tasks.find((t) => t.itemRef === itemRef);
    if (existing?.status === "DONE" && existing.resourceId) return { itemRef, created: false };
    if (existing && (existing.resourceId || existing.status === "RUNNING")) throw new ConflictException("the database of this item is being created");
    const server = await this.prisma.server.findUnique({ where: { id: targetServerId }, select: { teamId: true } });
    if (!server) throw new NotFoundException("target server not found");
    await this.access.requirePermission(userId, server.teamId, "databases");
    // the environment the op's own resources went to (a created database or app of the op), else the team default (createCore)
    const sibling = op.tasks.find((t) => t.status === "DONE" && !!t.resourceId && (t.resourceType === "database" || t.resourceType === "application"));
    const env = sibling?.resourceId
      ? sibling.resourceType === "database"
        ? await this.prisma.database.findUnique({ where: { id: sibling.resourceId }, select: { environmentId: true } })
        : await this.prisma.application.findUnique({ where: { id: sibling.resourceId }, select: { environmentId: true } })
      : null;
    const task = existing
      ? await this.prisma.bulkTask.update({ where: { id: existing.id }, data: { status: "RUNNING", output: null, startedAt: new Date(), finishedAt: null } })
      : await this.prisma.bulkTask.create({
          data: { opId, serverId: targetServerId, kind: "database", itemRef, status: "RUNNING", dependsOn: [], result: { name: db.name, carried: true }, startedAt: new Date() },
        });
    try {
      // The row is created WITH an op-scoped marker (one insert), and looked up by it first: a crash between the insert and the task update
      // below leaves a RUNNING task with no resourceId, and the retry must adopt that row, never create a second one nobody tracks.
      const marker = carryMarker(opId, itemRef);
      const earlier = await this.dbs.findMarked(targetServerId, marker);
      const created = earlier ?? (await this.dbs.createMarked(userId, foreignDbToCreateInput(db, { serverId: targetServerId, environmentId: env?.environmentId ?? undefined }), marker));
      await this.prisma.bulkTask.update({
        where: { id: task.id },
        data: { status: "DONE", resourceType: "database", resourceId: created.id, result: { name: created.name, databaseId: created.id, carried: true, credentialsCarried: false }, finishedAt: new Date() },
      });
      await this.dbs.dropMarker(created.id, marker).catch((e) => this.logger.warn(`carry marker of ${created.id} not removed: ${msg(e)}`));
      await this.audit.log({ actor: userId, action: "import.unlisted_db_carried", target: opId, meta: { itemRef, engine: db.engine, databaseId: created.id, ...(earlier ? { adopted: true } : {}) } });
      return { itemRef, created: true };
    } catch (e) {
      await this.prisma.bulkTask.update({ where: { id: task.id }, data: { status: "FAILED", output: msg(e), finishedAt: new Date() } });
      throw e;
    }
  }

  /** Poll an operation's progress. Scoped to its creator. Returns a redacted view (no compensation blobs). */
  async status(userId: string, opId: string) {
    const op = await this.loadOwnedOp(userId, opId);
    await this.assertOpTeam(userId, op);
    return toStatusView(op);
  }

  /**
   * The creator still works on the team the import went to, and this call may see that team: a token given to one team reads nothing of an
   * import into another one, and somebody who left the team reads no more of it. A server that is gone leaves only the creator's own report,
   * which a call bound to one team cannot place and so does not get.
   */
  private async assertOpTeam(userId: string, op: { meta: unknown }): Promise<void> {
    const serverId = typeof op.meta === "object" && op.meta ? (op.meta as { serverId?: string }).serverId : undefined;
    const server = serverId ? await this.prisma.server.findUnique({ where: { id: serverId }, select: { teamId: true } }) : null;
    if (server ? teamHiddenByConfinement(server.teamId) : !!teamConfinement.getStore()) throw new NotFoundException("import operation not found");
    if (server) await this.access.requirePermission(userId, server.teamId, "apps:config");
  }

  /** Request cancellation: flip the cooperative flag and mark any not-yet-started tasks CANCELLED. */
  async cancel(userId: string, opId: string) {
    const op = await this.loadOwnedOp(userId, opId);
    await this.assertOpTeam(userId, op);
    if (!op.cancelRequestedAt) {
      await this.prisma.bulkOperation.update({ where: { id: opId }, data: { cancelRequestedAt: new Date() } });
    }
    await this.prisma.bulkTask.updateMany({
      where: { opId, status: "PENDING" },
      data: { status: "CANCELLED", finishedAt: new Date() },
    });
    await this.audit.log({ actor: userId, action: "import.cancel", target: opId });
    // A cancelled import is abandoned → kill any live migration token so a copied command stops working.
    await this.migrationTokens.revoke(opId, userId).catch((e) => this.logger.warn(`migration-token revoke failed for ${opId}: ${msg(e)}`));
    await cleanupOpStaging(opId).catch(() => undefined); // reclaim any staged migration artifacts
    return this.status(userId, opId);
  }

  /**
   * Undo an operation's completed work: local-docker un-adopts (rename the container back + drop the record);
   * coolify copy-mode removes each created app. Never while the fan-out is still running, and never an app the
   * user has (re)deployed since import — that is no longer in its as-imported state, so we leave it.
   */
  async rollback(userId: string, opId: string, opts: RollbackOptions = {}) {
    const op = await this.loadOwnedOp(userId, opId);
    const taskName = (t: { result: unknown }): string | undefined => (typeof t.result === "object" && t.result ? (t.result as { name?: string }).name : undefined);
    // A data-bearing resource is removed ONLY when the operator asked for data removal AND typed its exact name.
    const dataAllowed = (t: { result: unknown }): boolean => {
      const name = taskName(t);
      return opts.includeData === true && !!name && (opts.dataConfirmNames ?? []).includes(name);
    };
    if (deriveOpStatus(op.tasks.map((t) => t.status as TaskStatus)) === "RUNNING") {
      throw new ConflictException("the import is still running — cancel it and wait for it to stop before rolling back");
    }
    const meta = typeof op.meta === "object" && op.meta ? (op.meta as { sourceKind?: string; serverId?: string }) : {};
    const serverId = meta.serverId;
    const sourceKind = meta.sourceKind;
    if (!serverId) throw new ConflictException("operation has no target server to roll back");
    // Primary authz gate (destructive): the per-app unadopt/remove re-checks too (defence in depth).
    const server = await this.prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "apps:config");

    // Mark the op rolled-back BEFORE teardown so minting/validation is blocked for the whole window (a
    // best-effort revoke alone is not enough — this persistent marker is what assertCanMigrate + the token
    // guard's validate() honour, so even a missed revoke cannot resurrect a usable token).
    await this.prisma.bulkOperation.update({ where: { id: opId }, data: { meta: { ...meta, rolledBackAt: new Date().toISOString() } } });
    await this.migrationTokens.revoke(opId, userId).catch((e) => this.logger.warn(`migration-token revoke failed for ${opId}: ${msg(e)}`));

    // Apps whose volume DATA this migration touched (P3) must NOT be torn down: apps.remove runs
    // `docker volume rm`, which would silently destroy the migrated data. The data task stamps the owning
    // app's provisioning itemRef in result.appItemRef AT CLAIM TIME, so a DONE, FAILED, or stale-reaped data
    // task all carry it — a FAILED resync can leave the earlier good data intact (the import script stages to
    // a temp file BEFORE the wipe), and a mid-extract failure can leave partial data. Either way, never
    // auto-remove: collect every data task's appItemRef regardless of status, then skip those apps.
    const restoredDataApps = new Set<string>();
    const restoredDataDbs = new Set<string>();
    const dataTasks = op.tasks.filter((t) => t.kind === "data");
    // Streamed (v2) copies: a transfer that is APPLYING or DONE has written the destination volume, so its app/database is
    // protected exactly like a v1 restore; a COPYING/COPIED/FAILED one only holds staged parts on the target, which are
    // cleaned up instead of blocking the rollback.
    const vxData = dataTasks.filter((t) => typeof t.result === "object" && t.result && (t.result as { vx?: boolean }).vx === true);
    const transfers = vxData.length ? await this.prisma.migrationVolumeTransfer.findMany({ where: { opId } }) : [];
    const transferOf = new Map(transfers.map((t) => [`data:${t.itemRef}`, t]));
    for (const dt of dataTasks) {
      const res = typeof dt.result === "object" && dt.result ? (dt.result as { appItemRef?: string; databaseItemRef?: string; vx?: boolean }) : {};
      if (res.vx === true) {
        const tr = dt.itemRef ? transferOf.get(dt.itemRef) : undefined;
        if (tr && (tr.state === "APPLYING" || tr.state === "DONE")) {
          if (res.appItemRef) restoredDataApps.add(res.appItemRef);
          if (res.databaseItemRef) restoredDataDbs.add(res.databaseItemRef);
        } else if (tr) {
          await this.vxApply?.cleanupTarget(tr.id, tr.targetServerId).catch(() => false);
          await this.prisma.migrationVolumeTransfer.updateMany({ where: { id: tr.id, state: { in: ["PENDING", "COPYING", "COPIED", "FAILED"] } }, data: { state: "ABORTED", runId: null, error: "the import was rolled back" } });
        }
        continue;
      }
      if (res.appItemRef) restoredDataApps.add(res.appItemRef);
    }

    const done = op.tasks.filter((t) => t.status === "DONE" && t.resourceType === "application" && t.resourceId);
    for (const t of done) {
      const appId = t.resourceId!;
      const app = await this.prisma.application.findUnique({ where: { id: appId }, select: { id: true } });
      if (!app) {
        await this.prisma.bulkTask.update({ where: { id: t.id }, data: { status: "ROLLED_BACK", output: "app already removed", finishedAt: new Date() } });
        continue;
      }
      if (t.itemRef && restoredDataApps.has(t.itemRef) && !dataAllowed(t)) {
        await this.prisma.bulkTask.update({ where: { id: t.id }, data: { output: "rollback skipped: app volume data was restored by this migration — remove it manually if intended" } });
        continue;
      }
      const runPrefix = opts.runOwnedDeployments ? `migrun:${opts.runOwnedDeployments.runId}:` : null;
      const foreignDeployments = await this.prisma.deployment.count({
        where: runPrefix ? { appId, OR: [{ idempotencyKey: null }, { NOT: { idempotencyKey: { startsWith: runPrefix } } }] } : { appId },
      });
      if (foreignDeployments > 0) {
        await this.prisma.bulkTask.update({ where: { id: t.id }, data: { output: "rollback skipped: app has been (re)deployed since import — remove it manually if intended" } });
        continue;
      }
      try {
        if (COPY_MODE_KINDS.has(sourceKind ?? "")) {
          await this.apps.remove(userId, appId); // a copy-mode import creates a fresh Tugra app → full teardown
        } else {
          const originalName = typeof t.compensation === "object" && t.compensation ? (t.compensation as { originalName?: string }).originalName : undefined;
          if (!originalName) {
            await this.prisma.bulkTask.update({ where: { id: t.id }, data: { output: "rollback skipped: original container name not recorded" } });
            continue;
          }
          await this.migrator.unadopt(userId, serverId, appId, originalName);
        }
        await this.prisma.bulkTask.update({ where: { id: t.id }, data: { status: "ROLLED_BACK", finishedAt: new Date() } });
      } catch (e) {
        await this.prisma.bulkTask.update({ where: { id: t.id }, data: { output: `rollback failed: ${msg(e)}` } });
      }
    }
    // Databases provisioned by this import (coolify copy-mode) are freshly created empty records → tear
    // them down too, so a rollback leaves nothing behind. (local-docker never creates database tasks.)
    const doneDbs = op.tasks.filter((t) => t.status === "DONE" && t.resourceType === "database" && t.resourceId);
    for (const t of doneDbs) {
      const dbId = t.resourceId!;
      const existing = await this.prisma.database.findUnique({ where: { id: dbId }, select: { id: true, status: true } });
      if (!existing) {
        await this.prisma.bulkTask.update({ where: { id: t.id }, data: { status: "ROLLED_BACK", output: "database already removed", finishedAt: new Date() } });
        continue;
      }
      if (t.itemRef && restoredDataDbs.has(t.itemRef) && !dataAllowed(t)) {
        await this.prisma.bulkTask.update({ where: { id: t.id }, data: { output: "rollback skipped: database data was copied by this migration — remove it manually if intended" } });
        continue;
      }
      // NEVER destroy a DB that has left its as-provisioned EMPTY state: dbs.remove does `docker rm -f`
      // + `docker volume rm`, so once the DB has been started (status != NEW) or had data restored/backed
      // up into it (the whole point — the migrator restores INTO it), teardown would be irreversible data
      // loss. Mirror the app guard: skip and leave it for explicit manual removal (keep status DONE).
      const used =
        existing.status !== "NEW" ||
        (await this.prisma.restore.count({ where: { databaseId: dbId } })) > 0 ||
        (await this.prisma.backup.count({ where: { databaseId: dbId } })) > 0;
      if (used && !dataAllowed(t)) {
        await this.prisma.bulkTask.update({ where: { id: t.id }, data: { output: "rollback skipped: database has been provisioned/restored since import — remove it manually if intended" } });
        continue;
      }
      try {
        await this.dbs.remove(userId, dbId);
        await this.prisma.bulkTask.update({ where: { id: t.id }, data: { status: "ROLLED_BACK", finishedAt: new Date() } });
      } catch (e) {
        await this.prisma.bulkTask.update({ where: { id: t.id }, data: { output: `rollback failed: ${msg(e)}` } });
      }
    }
    await this.audit.log({ actor: userId, action: "import.rollback", target: opId, meta: { serverId, count: done.length + doneDbs.length } });
    await cleanupOpStaging(opId).catch(() => undefined); // the imported resources are gone → drop any staged artifacts
    return toStatusView(await this.loadOwnedOp(userId, opId)); // authorized above
  }

  /**
   * Mint a one-time migration token for this op so the untrusted SOURCE host can stream its volume/DB data
   * to the hub. Refuses (409) if a token is already live — use {@link reissueMigrationToken} to rotate — so
   * an accidental double-click never invalidates a command the host may already hold. The returned command
   * is shown ONCE: the token is hashed at rest and unrecoverable afterwards.
   */
  async mintMigrationToken(userId: string, opId: string, base: string, opts: { certs?: boolean } = {}) {
    const op = await this.loadOwnedOp(userId, opId);
    await this.assertCanMigrate(userId, op);
    assertSafeBase(base); // fail fast on an unsafe hub URL BEFORE a token is minted (none left behind on 400)
    await this.captureHubBase(opId, op.meta, base);
    const { token, expiresAt } = await this.migrationTokens.issue(opId);
    await this.auditTokenOrElseRevoke(userId, opId, "import.migration_token.mint", expiresAt);
    return { opId, token, expiresAt, command: buildMigrationCommand(token, base, opts), ...(vxEnabled() ? { commands: buildMigrationCommands(token, base) } : {}) };
  }

  /** Rotate the migration token: revoke the old and mint a new one atomically (works with or without a prior token). */
  async reissueMigrationToken(userId: string, opId: string, base: string, opts: { certs?: boolean } = {}) {
    const op = await this.loadOwnedOp(userId, opId);
    await this.assertCanMigrate(userId, op);
    assertSafeBase(base);
    await this.captureHubBase(opId, op.meta, base);
    const { token, expiresAt } = await this.migrationTokens.reissue(opId);
    await this.auditTokenOrElseRevoke(userId, opId, "import.migration_token.reissue", expiresAt);
    return { opId, token, expiresAt, command: buildMigrationCommand(token, base, opts), ...(vxEnabled() ? { commands: buildMigrationCommands(token, base) } : {}) };
  }

  /** Record the configured hub address the command was made for (the ingest path reads the configuration itself). */
  private async captureHubBase(opId: string, meta: unknown, base: string): Promise<void> {
    const m = typeof meta === "object" && meta ? (meta as Record<string, unknown>) : {};
    await this.prisma.bulkOperation.update({ where: { id: opId }, data: { meta: { ...m, hubBase: base } } });
  }

  /** The hash is committed before this runs, so if the audit write fails we must not leave an orphan live
   *  credential the caller never received — best-effort revoke it and surface the error so a retry works. */
  private async auditTokenOrElseRevoke(userId: string, opId: string, action: string, expiresAt: Date): Promise<void> {
    try {
      await this.audit.log({ actor: userId, action, target: opId, meta: { expiresAt } });
    } catch (e) {
      await this.migrationTokens.revoke(opId, userId).catch(() => undefined);
      throw e;
    }
  }

  /** Read-only migration state + a command TEMPLATE. Never returns the live token (hashed at rest): the UI
   *  captures the real command from the mint/reissue response once, then shows active/expiresAt + Reissue. */
  async migrateCommand(userId: string, opId: string, base: string, opts: { certs?: boolean } = {}) {
    const op = await this.loadOwnedOp(userId, opId);
    await this.assertOpTeam(userId, op);
    const meta = typeof op.meta === "object" && op.meta ? (op.meta as { rolledBackAt?: string }) : {};
    const expiresAt = op.migrationTokenExpiresAt;
    const active = !!op.migrationTokenHash && !!expiresAt && expiresAt.getTime() > Date.now() && !op.cancelRequestedAt && !meta.rolledBackAt;
    return { opId, active, expiresAt: active ? expiresAt : null, commandTemplate: buildMigrationCommandTemplate(base, opts), ...(vxEnabled() ? { commandsTemplate: buildMigrationCommandsTemplate(base) } : {}) };
  }

  /**
   * A database of this op whose record was created with ANOTHER login than the one its data has (an older release minted a fresh one for every
   * Coolify database): set the record to `login` (the data's own: Coolify's, read from its container), mark the op's task as carrying the source
   * login, and, when the env remap already ran, take it back and apply it again so the apps get their original user, password and database name
   * back and only the host changes. Config only: no container is started or stopped here and no data is touched (the caller stopped a container a
   * failed try left up). IDEMPOTENT and RESUMABLE: the task keeps `loginRepair: "pending"` until the apps are in order, so a retry after any crash
   * continues; a database that already has the login with the apps in order answers `same` and writes nothing. Values live in memory only; the
   * audit rows and the task name fields and counts, never a value. `staleApps` = apps whose env still holds the password the record had before.
   */
  async alignDatabaseLogin(userId: string, opId: string, databaseId: string, login: DbCredentials): Promise<{ result: "same" | "aligned" | "failed"; staleApps: number }> {
    const op = await this.loadOwnedOp(userId, opId, { reapData: false });
    const task = op.tasks.find((t) => t.resourceType === "database" && t.resourceId === databaseId && t.status === "DONE");
    const before = await this.dbs.readLogin(databaseId);
    if (!task || !before) return { result: "failed", staleApps: 0 };
    // an engine with a password only (Redis family) has no user or database name to give: the record's own stand in, so nothing differs on them
    login = { ...login, username: login.username || before.username, database: login.database || before.database };
    const set = await this.dbs.setLogin(userId, databaseId, login);
    if (set === "running") return { result: "failed", staleApps: 0 };
    const res = (typeof task.result === "object" && task.result ? task.result : {}) as Record<string, unknown>;
    const needsRepair = res.credentialsCarried !== true || res.loginRepair === "pending";
    if (set === "same" && !needsRepair) return { result: "same", staleApps: 0 };
    // recorded BEFORE the apps are touched: a crash from here on leaves a pending repair the next call continues
    await this.prisma.bulkTask.update({ where: { id: task.id }, data: { result: { ...res, credentialsCarried: true, loginRepair: "pending" } as Prisma.InputJsonValue } });
    const again = await this.remapEnvReapply(userId, opId);
    if (again === "failed") return { result: "failed", staleApps: 0 };
    const remapRepaired = again === "applied";
    // what the apps hold now: not the password this record had before (the one a fresh login minted)
    let staleApps = 0;
    if (before.password !== login.password) {
      for (const t of op.tasks) {
        if (t.status !== "DONE" || t.resourceType !== "application" || !t.resourceId) continue;
        try {
          if (Object.values(await this.apps.getEnv(userId, t.resourceId)).some((v) => typeof v === "string" && v.includes(before.password))) staleApps += 1;
        } catch {
          staleApps += 1; // an env that cannot be read cannot be shown to be in order
        }
      }
    }
    if (staleApps === 0) await this.prisma.bulkTask.update({ where: { id: task.id }, data: { result: { ...res, credentialsCarried: true, loginRepair: "done" } as Prisma.InputJsonValue } });
    const fields = (["username", "password", "database", "rootPassword"] as const).filter((k) => (before[k] ?? null) !== (login[k] ?? null));
    await this.audit.log({ actor: userId, action: "import.db_login_aligned", target: opId, meta: { databaseId, fields, remapRepaired, staleApps } });
    return { result: set === "set" || remapRepaired || needsRepair ? "aligned" : "same", staleApps };
  }

  /**
   * Take an applied env remap back and apply it again, so what an app's variables hold is rewritten from the values they have NOW, and only to the
   * databases, services and apps this import made. `nothing` = no remap is applied (or the plan has nothing to rewrite): nothing changed. `failed` =
   * the undo or the apply did not complete (a retry continues from the record).
   */
  async remapEnvReapply(userId: string, opId: string, between?: () => Promise<void>): Promise<"applied" | "nothing" | "failed"> {
    if (!hasPendingRemap(await this.freshMeta(opId))) {
      await between?.();
      return "nothing";
    }
    const undone = (await this.remapEnvUndo(userId, opId)).undone;
    // after the undo (it puts every rewritten variable back to the value it had at the apply: the wrong one too) and before the plan, which reads the values as they are then
    let failure: unknown = null;
    try {
      await between?.();
    } catch (e) {
      failure = e;
    }
    let res: "applied" | "nothing" | "failed" = "failed";
    if (undone) {
      try {
        const plan = await this.remapEnvPlan(userId, opId);
        await this.remapEnvApply(userId, opId, plan.planHash);
        res = "applied";
      } catch (e) {
        // a plan with nothing to rewrite is not a failure (the apps need no change); anything else leaves the repair pending
        res = e instanceof ConflictException && /nothing to apply/.test(e.message) ? "nothing" : "failed";
      }
    }
    if (failure !== null) throw failure;
    return res;
  }

  /**
   * How many apps and databases of this import were made before the current carry (see {@link IMPORT_CARRY_VERSION}) and still lack what
   * Coolify runs them with. 0 for an op of another source, a rolled-back op, or an op that is up to date. Reads task rows only.
   */
  async carryPending(opId: string): Promise<number> {
    const op = await this.prisma.bulkOperation.findUnique({ where: { id: opId }, select: { kind: true, meta: true, tasks: { select: { kind: true, status: true, resourceId: true, result: true } } } });
    if (!op || op.kind !== "import") return 0;
    const meta = (typeof op.meta === "object" && op.meta ? op.meta : {}) as { sourceKind?: string; rolledBackAt?: string };
    if (meta.sourceKind !== "coolify" || meta.rolledBackAt) return 0;
    return op.tasks.filter((t) => isStaleCarry(t)).length;
  }

  /**
   * Bring the apps and databases of an import that was made before this release up to what Coolify runs them with: the basic-auth gate,
   * resource limits, published ports, health check, custom run options, deploy hooks, the host names other apps use (network aliases) and the routing options (path, compression, canonical host).
   * Only those fields are set, whole-value and idempotent, on the resources that already exist; the source is read again through the
   * run's session (an agent session needs the owner's consent for secrets to stand). A task is marked `carry` only when everything it needed
   * was set; an app whose gate cannot be carried is reported as `blocked` and left unmarked, because moving it without its gate would open it
   * to everyone. Names, field names and counts only: never a value.
   */
  async backfillCarry(userId: string, input: { opId: string; sessionId: string | null }): Promise<CarryBackfill> {
    const op = await this.loadOwnedOp(userId, input.opId, { reapData: false });
    const meta = (typeof op.meta === "object" && op.meta ? op.meta : {}) as { sourceKind?: string; serverId?: string; rolledBackAt?: string };
    const stale = op.tasks.filter((t) => isStaleCarry(t));
    const out: CarryBackfill = { state: "current", carried: 0, blocked: [], failed: [] };
    if (meta.sourceKind !== "coolify" || meta.rolledBackAt || stale.length === 0) return out;
    if (!input.sessionId || !isRemoteSourceKind(meta.sourceKind)) return { ...out, state: "session" };
    let opened: Awaited<ReturnType<ImporterService["openSession"]>>;
    try {
      opened = await this.importer.openSession(userId, input.sessionId, meta.sourceKind, { renew: false });
    } catch {
      return { ...out, state: "session" };
    }
    const { source } = opened;
    try {
      try {
        await source.beginApply?.();
      } catch {
        return { ...out, state: "consent" };
      }
      const fleet = await source.discover();
      const appByRef = new Map(fleet.apps.map((a) => [ns("app", a.serverRef, a.sourceRef), a]));
      const dbByRef = new Map(fleet.databases.map((d) => [ns("database", d.serverRef, d.sourceRef), d]));
      for (const task of stale) {
        const label = taskLabel(task);
        const res = (typeof task.result === "object" && task.result ? task.result : {}) as Record<string, unknown>;
        const id = task.resourceId as string;
        try {
          // carry 3 had everything but an app's custom network aliases and carry 4 everything but what its build needs: only the missing part is
          // set again (a database has none to set)
          const from = carryOf(task) ?? 0;
          const done =
            task.kind === "app"
              ? await this.backfillApp(userId, id, appByRef.get(task.itemRef ?? "") ?? (fleet.apps.some((a) => task.itemRef?.endsWith(`:${a.sourceRef}`)) ? "unread" : undefined), task.serverId ?? meta.serverId ?? "", source, from)
              : from >= 3
                ? { applied: [], unmapped: [] }
                : await this.backfillDb(userId, id, dbByRef.get(task.itemRef ?? ""));
          if (done.blocked) out.blocked.push({ name: label, field: done.blocked });
          else if (done.failed) out.failed.push(label);
          else {
            const note = [done.applied.length ? `carried from Coolify: ${done.applied.join(", ")}` : "", done.unmapped.length ? `not carried: ${done.unmapped.join(", ")}` : ""].filter(Boolean).join("; ");
            await this.prisma.bulkTask.update({
              where: { id: task.id },
              // the aliases set are recorded like an import records them: the env remap reads them from the task result
              data: { result: { ...res, carry: IMPORT_CARRY_VERSION, carriedLater: { applied: done.applied, unmapped: done.unmapped }, ...("aliases" in done && done.aliases ? { networkAliases: done.aliases } : {}) } as Prisma.InputJsonValue, ...(note ? { output: [task.output, note].filter(Boolean).join("; ") } : {}) },
            });
            out.carried += 1;
          }
        } catch {
          out.failed.push(label);
        }
      }
    } catch {
      return { ...out, state: "source" };
    } finally {
      await source.finishApply?.({ keepConsent: true })?.catch(() => undefined);
      await source.close();
    }
    await this.audit.log({ actor: userId, action: "import.carry_backfill", target: input.opId, meta: { carried: out.carried, blocked: out.blocked.length, failed: out.failed.length } });
    out.state = out.blocked.length > 0 ? "blocked" : out.failed.length > 0 ? "failed" : "carried";
    return out;
  }

  /**
   * The fields a back-fill sets on an existing app: what this release newly carries. Never push-to-deploy or labels; of the build only
   * what the record lacks. `from` is the carry the task was made with: 3 lacks the custom network aliases and the build part, 4 the build part
   * alone, so nothing else the record has (set by hand since the import, too) is touched.
   */
  private async backfillApp(
    userId: string,
    appId: string,
    app: ForeignApp | "unread" | undefined,
    serverId: string,
    source: ImportSource,
    from = 0,
  ): Promise<{ applied: string[]; unmapped: string[]; blocked?: string; failed?: true; aliases?: Array<{ from: string; to: string }> }> {
    if (app === "unread") return { applied: [], unmapped: [], failed: true }; // the source has it, but its server's list could not be read
    // gone from the source since: from carry 3 on only names and build settings can be missing, before it the gate can
    if (!app) return from >= 3 ? { applied: [], unmapped: ["build settings (the app is no longer on the source)"] } : { applied: [], unmapped: [], failed: true };
    const build = await this.backfillBuild(userId, appId, app);
    if (!build) return { applied: [], unmapped: [], failed: true };
    const gate = await this.backfillLabelGate(userId, appId, app, source, from);
    if (!gate) return { applied: [], unmapped: [], failed: true };
    if (gate === "lost") return { applied: [], unmapped: [], blocked: "accessControl" };
    build.applied.push(...gate.applied);
    build.unmapped.push(...gate.unmapped);
    if (from >= 4) return build;
    if (from === 3) {
      const names = await this.backfillCustomAliases(userId, appId, app);
      return { ...names, applied: [...names.applied, ...build.applied], unmapped: [...names.unmapped, ...build.unmapped] };
    }
    // a gate that cannot be read stops the move of this app: it would arrive open to everyone
    if (app.basicAuth?.unreadable) return { applied: [], unmapped: [], blocked: "basicAuth" };
    // a compose app's hooks and an app's GPU settings are not back-filled: either may have been set by hand since the import
    const extras = mapBuildPack(app).source === "COMPOSE" ? undefined : await this.readExtras(source, app);
    if (extras?.unmapped.some((u) => u.field === "sourceExtras")) return { applied: [], unmapped: [], failed: true };
    const post = await this.applyPostCreateConfig(userId, appId, { ...app, gpu: undefined }, serverId, extras, BACKFILL_POST_FIELDS);
    const ingress = await this.applyIngress(userId, appId, app, source, BACKFILL_INGRESS_FIELDS);
    if (ingress.unmapped.some((u) => u.field === "basicAuth")) return { applied: [], unmapped: [], blocked: "basicAuth" };
    return { applied: [...post.applied, ...ingress.applied, ...build.applied], unmapped: [...[...post.unmapped, ...ingress.unmapped].map((u) => u.field), ...build.unmapped], ...(post.aliases ? { aliases: post.aliases } : {}) };
  }

  /**
   * The gate a Coolify app has in its proxy labels, for a record that has none: set when Tugra can say the same, `"lost"` when it cannot (the
   * app is held: taken over, it would be open to everyone). A record with a gate of any kind is its owner's answer. `undefined`: not readable now.
   */
  private async backfillLabelGate(userId: string, appId: string, app: ForeignApp, source: ImportSource, from: number): Promise<{ applied: string[]; unmapped: string[] } | "lost" | undefined> {
    const none = { applied: [], unmapped: [] };
    if (!app.sourceExtras?.labels) return none;
    const extras = await this.readExtras(source, app);
    const garbled = !!extras?.unmapped.some((u) => u.reasonCode === "labels_unparsable"); // whether they hold a gate is not known
    if (!extras?.labels?.length && !garbled) return extras?.unmapped.some((u) => u.field === "sourceExtras") ? undefined : none;
    const { lost, ...gate }: LabelGate = garbled ? { lost: "gate" } : labelGate(extras!.labels!, !!app.basicAuth);
    if (!gate.ipAllowlist && !gate.forwardAuth && !lost) return none;
    try {
      const row = await this.prisma.application.findUnique({ where: { id: appId }, select: { forwardAuth: true, ipAllowlist: true, basicAuthUsers: true } });
      if (!row || row.forwardAuth || row.ipAllowlist?.length) return none;
      const password = (from < 3 && !!app.basicAuth) || (Array.isArray(row.basicAuthUsers) && row.basicAuthUsers.length > 0);
      if (lost === "gate" && !password) return "lost";
      const unmapped = lost ? ["accessControl"] : [];
      if (!gate.ipAllowlist && !gate.forwardAuth) return { applied: [], unmapped };
      await this.apps.setDomainOptions(userId, appId, gate);
      return { applied: ["accessControl"], unmapped };
    } catch {
      return undefined;
    }
  }

  /**
   * What the next build of an existing app needs and its record lacks: the commands the source's builder runs, git submodules, Git LFS. A value
   * the record has stays, and so does an app that was given another build type since. `undefined`: refused (a deploy is running), to be tried
   * again, because a build without them is not the app the source runs.
   */
  private async backfillBuild(userId: string, appId: string, app: ForeignApp): Promise<{ applied: string[]; unmapped: string[] } | undefined> {
    const cfg = foreignAppToPostCreateConfig(app);
    const unmapped = cfg.unmapped.some((u) => u.field === "buildCommands") ? ["buildCommands"] : [];
    const want = cfg.build;
    if (!cfg.buildArgs && !cfg.composeSubmodules && !want?.gitSubmodules && !want?.gitLfs && !want?.nixpacksInstallCmd && !want?.nixpacksBuildCmd && !want?.nixpacksStartCmd) return { applied: [], unmapped };
    const applied: string[] = [];
    try {
      const row = await this.prisma.application.findUnique({
        where: { id: appId },
        select: {
          source: true, buildType: true, baseDirectory: true, dockerfilePath: true, dockerBuildTarget: true, inlineDockerfile: true, buildCommand: true, outputDir: true,
          nixpacksInstallCmd: true, nixpacksBuildCmd: true, nixpacksStartCmd: true, gitSubmodules: true, gitLfs: true,
        },
      });
      if (!row) return { applied, unmapped: [] }; // deleted since: nothing left to build
      if (cfg.composeSubmodules && row.source === "COMPOSE" && !row.gitSubmodules) {
        await this.apps.setSource(userId, appId, { gitSubmodules: true });
        applied.push("gitSubmodules");
      }
      if (row.source !== "GIT") return { applied, unmapped };
      if (cfg.buildArgs && row.buildType === "RAILPACK") {
        const have = await this.apps.getBuildArgs(userId, appId);
        if (Object.keys(cfg.buildArgs).some((k) => !(k in have))) {
          await this.apps.setBuildArgs(userId, appId, { ...cfg.buildArgs, ...have });
          applied.push("buildCommands");
        }
      }
      if (want && row.buildType === want.buildType) {
        const commands = want.buildType === "NIXPACKS" ? (["nixpacksInstallCmd", "nixpacksBuildCmd", "nixpacksStartCmd"] as const).filter((k) => want[k] && !row[k]) : [];
        const subs = !!want.gitSubmodules && !row.gitSubmodules;
        const lfs = !!want.gitLfs && !row.gitLfs;
        if (commands.length || subs || lfs) {
          // setBuild replaces the settings of the build type as a whole: what the record has goes back with it
          const kept =
            row.buildType === "NIXPACKS"
              ? { nixpacksInstallCmd: row.nixpacksInstallCmd, nixpacksBuildCmd: row.nixpacksBuildCmd, nixpacksStartCmd: row.nixpacksStartCmd }
              : row.buildType === "DOCKERFILE"
                ? { dockerfilePath: row.dockerfilePath, dockerBuildTarget: row.dockerBuildTarget, inlineDockerfile: row.inlineDockerfile }
                : row.buildType === "STATIC"
                  ? { buildCommand: row.buildCommand, outputDir: row.outputDir }
                  : {};
          await this.apps.setBuild(userId, appId, {
            buildType: want.buildType,
            baseDirectory: row.baseDirectory,
            ...kept,
            ...Object.fromEntries(commands.map((k) => [k, want[k]])),
            ...(subs ? { gitSubmodules: true } : {}),
            ...(lfs ? { gitLfs: true } : {}),
          });
          if (commands.length) applied.push("buildCommands");
          if (subs) applied.push("gitSubmodules");
          if (lfs) applied.push("gitLfs");
        }
      }
      return { applied, unmapped };
    } catch {
      return undefined;
    }
  }

  /**
   * A carry-3 app's custom network aliases (`api.internal`), which that carry read as none. An app with none on the source is not written at all;
   * otherwise the names it lacks are ADDED to what its record has (its Coolify uuid, a name set by hand since), never put in their place.
   */
  private async backfillCustomAliases(userId: string, appId: string, app: ForeignApp): Promise<{ applied: string[]; unmapped: string[]; aliases?: Array<{ from: string; to: string }> }> {
    if (!app.networkAliases?.length) return { applied: [], unmapped: [] };
    const cfg = foreignAppToPostCreateConfig(app);
    const unmapped = cfg.unmapped.some((u) => u.field === "networkAliases") ? ["networkAliases"] : [];
    const pairs = cfg.networkAliases ?? [];
    if (pairs.length === 0) return { applied: [], unmapped };
    try {
      const row = await this.prisma.application.findUnique({ where: { id: appId }, select: { networkAliases: true } });
      const have = row?.networkAliases ?? [];
      const want = [...new Set([...have, ...pairs.map((p) => p.to)])];
      if (want.length === have.length) return { applied: [], unmapped, aliases: pairs };
      await this.apps.setNetworkAliases(userId, appId, want);
      return { applied: ["networkAliases"], unmapped, aliases: pairs };
    } catch {
      return { applied: [], unmapped: ["networkAliases"] };
    }
  }

  /** A database's carried settings: its limits and the host name Coolify's container answered to. */
  private async backfillDb(userId: string, dbId: string, db: ForeignDb | undefined): Promise<{ applied: string[]; unmapped: string[]; blocked?: string; failed?: true }> {
    if (!db) return { applied: [], unmapped: [], failed: true };
    const applied: string[] = [];
    const unmapped: string[] = [];
    if (db.limits && (db.limits.memoryMb !== undefined || db.limits.cpus !== undefined)) {
      try {
        await this.dbs.setLimits(userId, dbId, { memoryMb: db.limits.memoryMb ?? null, cpus: db.limits.cpus ?? null });
        applied.push("limits");
      } catch {
        unmapped.push("limits");
      }
    }
    if (db.hostInternal && db.hostInternal === db.sourceRef) {
      try {
        await this.dbs.setNetworkAliases(userId, dbId, [db.hostInternal]);
        applied.push("networkAliases");
      } catch {
        unmapped.push("networkAliases");
      }
    }
    return { applied, unmapped };
  }

  /**
   * READ-ONLY env-remap preview (S4d-2). For a settled Coolify copy-mode import, propose how each migrated
   * app's env should be rewritten so it points at its new Tugra database instead of the old Coolify host.
   * It writes NOTHING: it decrypts each app's env + each DB's connection facts server-side, runs the pure
   * {@link remapEnv} engine, and returns a SECRET-MASKED diff + a planHash the apply (a later slice) will
   * confirm against. The per-DB mode reflects REALITY: if the Tugra DB's current credentials already match
   * the ones the app's own URL carries (a createForImport provision), only the host is swapped (preserve);
   * otherwise the whole connection is rewritten to the fresh Tugra credentials (rotate) and a split
   * credential var it cannot confirm is reported for manual review — never a half-rewrite.
   */
  async remapEnvPlan(userId: string, opId: string) {
    const { pub } = await this.computeRemapPlan(userId, opId);
    return pub;
  }

  /**
   * The shared remap computation behind BOTH the preview and the apply. It returns the exact secret-free
   * public plan (incl. the planHash) the preview surfaces AND an internal `writes` list carrying the RAW new
   * values — which is NEVER returned to a client. Computing both from one pass guarantees the diff the
   * operator confirmed and the bytes the apply writes can never diverge, and that the planHash the apply
   * re-derives is identical to the one the preview showed.
   */
  private async computeRemapPlan(userId: string, opId: string) {
    const op = await this.loadOwnedOp(userId, opId, { reapData: false }); // never kill an in-flight restore
    await this.assertCanMigrate(userId, op); // coolify copy-mode, settled, creator still holds apps:config
    const meta = op.meta as {
      serverId: string;
      sourceKind?: string;
      services?: Array<{ itemRef: string; name: string; oldHost: string }>;
      serviceChoices?: Record<string, ServiceChoice>;
      plan?: { items?: Array<{ itemRef?: unknown; kind?: unknown; proposed?: { serviceDomains?: unknown } }> };
      inPlace?: boolean;
    };
    const hostShape = remapHostShapeFor(meta.sourceKind);
    const baseServices = meta.sourceKind === "coolify" && Array.isArray(meta.services) ? meta.services.filter((sv) => sv && typeof sv.oldHost === "string" && typeof sv.itemRef === "string") : undefined;
    // Source service to Tugra resource map: a service this op imported (DONE) carries where it runs, its private alias and its
    // public hostnames (with the operator's renames), so an env value pointing at it can be rewritten instead of only reported.
    // what each imported service's compose app answers to on its private network NOW (an alias added after the import counts too)
    const svcAppIds = (baseServices ?? []).flatMap((sv) => op.tasks.filter((t) => t.itemRef === sv.itemRef && t.status === "DONE" && t.resourceType === "application" && !!t.resourceId).map((t) => t.resourceId as string));
    const liveNets = new Map<string, unknown>(
      svcAppIds.length ? (await this.prisma.application.findMany({ where: { id: { in: svcAppIds } }, select: { id: true, composeNetworks: true } })).map((r) => [r.id, r.composeNetworks]) : [],
    );
    const sourceServices: ServiceRemapTarget[] | undefined = baseServices?.map((sv) => this.serviceRemapTarget(sv, op.tasks, meta, liveNets));
    const server = await this.prisma.server.findUnique({ where: { id: meta.serverId } });
    if (!server) throw new ConflictException("target server not found");
    await this.access.requirePermission(userId, server.teamId, "databases"); // reading DB credentials

    const skipped: Array<{ itemRef: string; kind: "database" | "application"; reason: string }> = [];
    const skippedDbHosts = new Set<string>(); // old hosts whose DB we could NOT load — surfaced per app, not silently clean

    // DONE app destinations → their decrypted env (writer-gated). Fetched first so a DB's mode can be
    // decided from the app URLs that reference it.
    const appEnvs: Array<{ itemRef: string; appId: string; name: string; env: Record<string, string> }> = [];
    const hiddenOf = new Map<string, Set<string>>(); // app id to its write-only variables: rewritten like the others, shown as names
    for (const t of op.tasks) {
      if (t.status !== "DONE" || t.resourceType !== "application" || !t.resourceId || !t.itemRef) continue;
      let env: Record<string, string>;
      try {
        env = await this.apps.getEnv(userId, t.resourceId);
      } catch {
        skipped.push({ itemRef: t.itemRef, kind: "application", reason: "not-accessible" });
        continue;
      }
      const r = typeof t.result === "object" && t.result ? (t.result as { name?: string }) : {};
      appEnvs.push({ itemRef: t.itemRef, appId: t.resourceId, name: r.name ?? t.itemRef, env });
    }

    // The Tugra side of every migrated app and database (multi-host: which server each runs on; TLS state; whether the app can
    // join a private service network). One query each, read-only.
    const appRows = appEnvs.length
      ? await this.prisma.application.findMany({ where: { id: { in: appEnvs.map((a) => a.appId) } }, select: { id: true, serverId: true, clusterId: true, source: true, composeAdopt: true, dockerOptions: true, dbNetwork: true, isPreview: true, writeOnlyEnv: true } })
      : [];
    for (const r of appRows) hiddenOf.set(r.id, new Set(r.writeOnlyEnv ?? []));
    const appRowById = new Map(appRows.map((r) => [r.id, r]));
    const dbRowIds = op.tasks.filter((t) => t.status === "DONE" && t.resourceType === "database" && !!t.resourceId).map((t) => t.resourceId as string);
    const dbRows = dbRowIds.length ? await this.prisma.database.findMany({ where: { id: { in: dbRowIds } }, select: { id: true, serverId: true, status: true, ssl: true, networkAliases: true } }) : [];
    const dbRowById = new Map(dbRows.map((r) => [r.id, r]));

    // DONE database destinations → their Tugra connection facts (writer view decrypts the creds). A DB we
    // cannot load (deleted / no creds visible) is SKIPPED but recorded, never aborts the whole preview.
    const dbInfos: Array<{ itemRef: string; oldHost: string; dv: DatabaseView }> = [];
    for (const t of op.tasks) {
      if (t.status !== "DONE" || t.resourceType !== "database" || !t.resourceId || !t.itemRef) continue;
      const oldHost = sourceRefOf(t.itemRef);
      if (!oldHost) {
        skipped.push({ itemRef: t.itemRef, kind: "database", reason: "bad-itemref" });
        continue;
      }
      let dv: DatabaseView;
      try {
        dv = await this.dbs.get(userId, t.resourceId);
      } catch {
        skipped.push({ itemRef: t.itemRef, kind: "database", reason: "not-accessible" });
        skippedDbHosts.add(oldHost);
        continue;
      }
      if (!dv.canWrite || !dv.internalHost) {
        skipped.push({ itemRef: t.itemRef, kind: "database", reason: "no-credentials" });
        skippedDbHosts.add(oldHost);
        continue;
      }
      dbInfos.push({ itemRef: t.itemRef, oldHost, dv });
    }

    // Decide each DB's mode from reality. Gather the old creds from EVERY app URL that points at it: preserve
    // only when there is exactly ONE distinct credential set across all apps AND it matches the Tugra DB's
    // current creds; a mismatch, or apps that disagree, falls to rotate (every URL rewritten to the one Tugra
    // credential) and leaves the old identity ambiguous so split vars are reported, never half-rewritten.
    const DB_NAME_ENGINES = new Set(["POSTGRES", "MYSQL", "MARIADB"]); // engines whose URL path is the db-name (not a redis index / mongo params)
    // a carried database container keeps the name its operator gave it on the source (any `[A-Za-z0-9_-]` name, not only a uuid): the remap finds it by that name
    const carriedHosts = dbInfos.filter((d) => (op.tasks.find((t) => t.itemRef === d.itemRef)?.result as { carried?: unknown } | null | undefined)?.carried === true).map((d) => d.oldHost);
    // A copy carries the data under the database's own login (--no-owner --no-acl): a SECOND role an app signs in as (another user in its URL)
    // does not exist on the new database. Named per app and database (never a value) so the operator is told before the move, not by a
    // failing login. An in-place takeover keeps the data directory with all its roles, so it needs none of this.
    const secondRoleApps = new Map<string, Set<string>>();
    const targets: DbRemapTarget[] = dbInfos.map(({ itemRef, oldHost, dv }) => {
      const carried = (op.tasks.find((t) => t.itemRef === itemRef)?.result as { credentialsCarried?: unknown } | null | undefined)?.credentialsCarried === true;
      if (meta.inPlace !== true && carried && ROLE_ENGINES.has(dv.engine)) {
        for (const a of appEnvs) {
          const other = Object.values(a.env).some((v) => {
            const c = credsFromUrlForHost(v, oldHost);
            return !!c?.user && c.user !== dv.username;
          });
          if (other) secondRoleApps.set(a.itemRef, (secondRoleApps.get(a.itemRef) ?? new Set<string>()).add(itemRef));
        }
      }
      const distinct = new Map<string, { user?: string; password?: string; database?: string }>();
      for (const a of appEnvs) {
        for (const v of Object.values(a.env)) {
          const c = credsFromUrlForHost(v, oldHost);
          if (c) distinct.set(`${c.user ?? ""}\u0000${c.password ?? ""}\u0000${c.database ?? ""}`, c);
        }
      }
      const rec = distinct.size === 1 ? [...distinct.values()][0] : undefined; // >1 distinct → ambiguous → undefined
      const preserve = !!rec && rec.user === dv.username && rec.password === dv.password && (rec.database === undefined || rec.database === dv.database);
      // A database created with the login it HAS at the source (credentialsCarried: Coolify's, Dokploy's, CapRover's, or the container's own in an
      // in-place takeover) is ONLY moved to its new host, whatever the apps' variables look like (a split variable, a second role in a URL):
      // user, password and database name stay exactly as they are. Rotation is for a database that was created with a fresh login.
      const carriedLogin = (op.tasks.find((t) => t.itemRef === itemRef)?.result as { credentialsCarried?: unknown } | null | undefined)?.credentialsCarried === true;
      return {
        itemRef,
        name: dv.name,
        engine: dv.engine,
        mode: carriedLogin || preserve ? "preserve" : "rotate",
        oldHost,
        // In place the database container keeps the name the source gave it (a Coolify uuid) as an alias on the same network, so the app's own
        // value already reaches it: it is left exactly as it was. A `tugra_db_<id>` name has underscores, which a strict host check (AdonisJS
        // env validation, a JDBC URL) refuses, so rewriting a value that already works could only break the app.
        newHost: meta.inPlace === true && keepsSourceName(dbRowById.get(dv.id)?.networkAliases, oldHost) ? oldHost : dv.internalHost!,
        newPort: dv.port,
        newUser: dv.username ?? "",
        newPassword: dv.password ?? "",
        newDatabase: dv.database ?? "",
        serverId: dv.serverId,
        ssl: dbRowById.get(dv.id)?.ssl === true,
        oldUser: rec?.user,
        // only pg/mysql/mariadb carry a db-NAME in the URL path; a redis /index or mongo params must not be
        // treated as a db-name (else a REDIS_DB=0 split var would be rewritten to the Tugra slug).
        oldDatabase: DB_NAME_ENGINES.has(dv.engine) ? rec?.database : undefined,
        oldPassword: rec?.password,
      };
    });
    const appTargets: AppRemapTarget[] = appEnvs.map((a) => {
      const task = op.tasks.find((t) => t.itemRef === a.itemRef);
      const res = typeof task?.result === "object" && task.result ? (task.result as { networkAliases?: unknown }) : {};
      const aliases = Array.isArray(res.networkAliases)
        ? (res.networkAliases as Array<{ from?: unknown; to?: unknown }>).filter((x): x is { from: string; to: string } => typeof x?.from === "string" && typeof x?.to === "string")
        : [];
      return {
        itemRef: a.itemRef,
        name: a.name,
        oldHost: sourceRefOf(a.itemRef) ?? "\u0000none",
        newHost: `tugra_${a.appId}`,
        ...(appRowById.get(a.appId) ? { serverId: appRowById.get(a.appId)!.serverId } : {}),
        ...(aliases.length ? { aliases } : {}),
      };
    });

    // Raw per-app rewrites ({key,newValue}) the apply writer sets — NEVER returned to a client (secret values).
    const writes: Array<{ appId: string; name: string; itemRef: string; entries: Array<{ key: string; newValue: string }>; joinNetworks: string[] }> = [];
    const tlsWanted = new Set<string>(); // PostgreSQL databases (itemRefs) a rewritten URL needs TLS on
    // Pass 1 (sync): run the pure engine per app; collect the public diff + the DBs each app references.
    const prepped = appEnvs.map((a) => {
      const row = appRowById.get(a.appId);
      // a classic docker-run app on a plain network can join a service's private network (the same rules setNetworks enforces)
      const canJoin = !!row && !row.clusterId && row.source !== "COMPOSE" && !row.isPreview && !tokenizeDockerOptions(row.dockerOptions).some((t) => /^(--network|--net)(=|$)/.test(t));
      const res = remapEnv(a.env, {
        dbs: targets,
        apps: appTargets.filter((at) => at.itemRef !== a.itemRef),
        ...(hostShape
          ? { hostShape, bareHostKeyGate: true }
          : { flagUnresolvedHosts: true, readableHosts: carriedHosts, ownedHosts: [...skippedDbHosts, ...(sourceRefOf(a.itemRef) ? [sourceRefOf(a.itemRef) as string] : [])] }), // R21: a Coolify uuid host no plan item owns is reported, never left as a dead host
        ...(sourceServices?.length ? { services: sourceServices } : {}),
        ...(row ? { appServerId: row.serverId, appCanJoinNetwork: canJoin } : {}),
      });
      const joinNetworks = [...new Set([...res.changes.map((c) => c.joinNetwork).filter((n): n is string => !!n), ...(res.keptServiceNetworks ?? [])])].sort();
      writes.push({ appId: a.appId, name: a.name, itemRef: a.itemRef, entries: res.changes.map((c) => ({ key: c.key, newValue: c.newValue })), joinNetworks });
      for (const t of res.tlsNeeded ?? []) tlsWanted.add(t);
      const needsManual = res.needsManual.map((n) => ({ key: n.key, reason: n.reason, targetItemRef: n.target }));
      const roleDbs = [...(secondRoleApps.get(a.itemRef) ?? [])].sort();
      if (roleDbs.length) needsManual.push({ key: "(db-role)", reason: "db-role-missing", targetItemRef: roleDbs[0] });
      // A variable read from a secret store is not in the app env, so nothing above saw it: its value may still name the source's
      // database. Named (never read here) whenever this op moved a database.
      if (dbInfos.length || skippedDbHosts.size) {
        const bound = (op.tasks.find((t) => t.itemRef === a.itemRef)?.result as { boundEnvKeys?: unknown } | null | undefined)?.boundEnvKeys;
        for (const key of Array.isArray(bound) ? bound : []) {
          if (typeof key === "string" && !Object.hasOwn(a.env, key)) needsManual.push({ key, reason: "secret-store-bound", targetItemRef: undefined });
        }
      }
      // A value that references a DB we could NOT load looks "unchanged" but actually needs this DB — surface
      // it so an app is never shown as cleanly remapped while a referenced destination was skipped.
      let unchangedCount = res.unchanged.length;
      if (skippedDbHosts.size) {
        for (const key of res.unchanged) {
          const v = a.env[key];
          if ([...skippedDbHosts].some((h) => v.includes(h))) {
            needsManual.push({ key, reason: "target-unavailable", targetItemRef: undefined });
            unchangedCount--;
          }
        }
      }
      // The migrated DBs this app's automatic rewrites point at — the apps that may need the DB network.
      // In place a database that keeps the source's name needs no rewrite, but the app still connects to it by that name, which
      // only resolves on the database network: such an app must join it exactly like one whose value was rewritten.
      const refDbs = [...new Set([...res.changes.filter((c) => c.target.kind === "database").map((c) => c.target.itemRef), ...(res.keptDbRefs ?? [])])].sort();
      return {
        itemRef: a.itemRef,
        appId: a.appId,
        name: a.name,
        changes: res.changes.map((c) => ({
          key: c.key,
          rule: c.rule,
          targetItemRef: c.target.itemRef,
          targetName: c.target.name,
          targetKind: c.target.kind,
          ...(hiddenOf.get(a.appId)?.has(c.key) ? { oldMasked: "***", newMasked: "***" } : { oldMasked: c.oldMasked, newMasked: c.newMasked }),
          confidence: c.confidence,
        })),
        unchangedCount,
        needsManual,
        refDbs,
        joinNetworks,
        // the imported services this app depends on (key + service itemRef + internal|public): which services must run for it to verify
        serviceLinks: (res.serviceLinks ?? []).map((l) => ({ key: l.key, targetItemRef: l.target, via: l.via })),
        tlsDbs: [...new Set(res.tlsNeeded ?? [])],
      };
    });

    // R22: databases that need TLS before a rewritten sslmode=require URL can connect. A database that has not started (NEW,
    // STOPPED, FAILED) simply gets the flag; a running one gets it too but must be restarted by hand (reported per app).
    const tlsPlan = [...tlsWanted].sort().map((itemRef) => {
      const t = targets.find((x) => x.itemRef === itemRef);
      const dbId = op.tasks.find((x) => x.itemRef === itemRef)?.resourceId ?? "";
      const status = dbRowById.get(dbId)?.status ?? "NEW";
      return { itemRef, name: t?.name ?? itemRef, dbId, state: status === "RUNNING" || status === "PROVISIONING" ? ("restart" as const) : ("enable" as const) };
    });
    const tlsRestart = new Set(tlsPlan.filter((t) => t.state === "restart").map((t) => t.itemRef));

    // S4d-4 link eligibility (best-effort preview; setDbNetwork re-validates authoritatively at apply). An app
    // whose rewrites point at a migrated DB may also need to join the node-local DB network (tugra-net) so it
    // resolves tugra_db_<id>. Eligible only for a co-located classic topology; an ineligible app still gets its
    // env rewritten but is flagged needs-manual (it won't connect until networking is wired by hand).
    const candidateIds = prepped.filter((p) => p.refDbs.length > 0).map((p) => p.appId);
    const rowById = appRowById; // the app rows read above (one query for the whole preview)
    // Exposure disclosure: a linked app can reach EVERY managed DB on ITS server (tugra-net is shared per host), and
    // libSQL has no auth — count/flag them so the operator confirms an informed blast radius. Multi-host: counted per the
    // app's own server. Only queried when there IS a candidate app (nothing references a DB otherwise).
    const candidateServerIds = [...new Set(candidateIds.map((id) => rowById.get(id)?.serverId ?? server.id))];
    const serverDbs = candidateIds.length
      ? await this.prisma.database.findMany({ where: { serverId: { in: candidateServerIds }, teamId: server.teamId }, select: { serverId: true, engine: true } })
      : [];
    const dbsOnServer = (serverId: string) => serverDbs.filter((d) => (d.serverId ?? server.id) === serverId);
    // The Tugra server a referenced database runs on (unknown = the op's default target).
    const dbServerOf = (itemRef: string) => targets.find((t) => t.itemRef === itemRef)?.serverId ?? server.id;

    const links: Array<{ appId: string; eligible: boolean; dbNetworkPrior: boolean }> = [];
    const apps = prepped.map((p) => {
      const { refDbs, tlsDbs, ...pubApp } = p;
      let dbNetwork: { willLink: boolean; reason?: string; databases: string[]; serverDbCount: number; hasUnauthEngine: boolean } | null = null;
      if (refDbs.length > 0) {
        const row = rowById.get(p.appId);
        const onServer = dbsOnServer(row?.serverId ?? server.id);
        const serverDbCount = onServer.length;
        const hasUnauthEngine = onServer.some((d) => d.engine === "LIBSQL");
        let reason: string | undefined;
        if (!row) reason = "app-unavailable";
        else if (row.clusterId) reason = "swarm";
        else if (row.source === "COMPOSE" && row.composeAdopt) reason = "compose-adopted";
        else if (refDbs.some((r) => dbServerOf(r) !== row.serverId)) reason = "cross-host"; // the DB is not on the app's own server
        else if (tokenizeDockerOptions(row.dockerOptions).some((t) => /^(--network|--net)(=|$)/.test(t))) reason = "dockerOptions-network";
        else if (serverDbCount === 0) reason = "no-database"; // mirror setDbNetwork's guard so preview + gate agree
        const eligible = reason === undefined;
        links.push({ appId: p.appId, eligible, dbNetworkPrior: !!row?.dbNetwork });
        dbNetwork = { willLink: eligible, reason, databases: refDbs, serverDbCount, hasUnauthEngine };
        if (!eligible) pubApp.needsManual.push({ key: "(db-network)", reason: "dbnet-unsupported-topology", targetItemRef: undefined });
      }
      // A database that must serve TLS but is already running has to be restarted by hand for the new setting to apply.
      for (const t of tlsDbs) if (tlsRestart.has(t)) pubApp.needsManual.push({ key: "(db-tls)", reason: "db-tls-restart", targetItemRef: t });
      return { ...pubApp, dbNetwork };
    });

    // A canonical, SECRET-FREE planHash — the confirmToken the apply step re-computes + requires. It covers the
    // diff AND the link decision (willLink + referenced DBs + the server's DB count), so a drift in the network
    // link set — not just the env diff — forces the operator to re-review (apply returns 409).
    const canonical = JSON.stringify({
      opId,
      apps: apps
        .map((a) => ({
          id: a.appId,
          c: a.changes.map((c) => [c.key, c.rule, c.targetItemRef, c.newMasked]).sort(),
          l: a.dbNetwork ? [a.dbNetwork.willLink, a.dbNetwork.databases, a.dbNetwork.serverDbCount, a.dbNetwork.hasUnauthEngine] : null,
          // multi-host additions: absent (so the hash is byte-identical) when an app joins no service network
          ...(a.joinNetworks.length ? { j: a.joinNetworks } : {}),
        }))
        .sort((x, y) => x.id.localeCompare(y.id)),
      ...(tlsPlan.length ? { t: tlsPlan.map((t) => [t.itemRef, t.state]) } : {}),
    });
    const planHash = createHash("sha256").update(canonical).digest("hex");

    const pub = {
      opId,
      planHash,
      databases: targets.map((t) => ({ itemRef: t.itemRef, name: t.name, engine: t.engine, mode: t.mode })),
      skipped,
      apps,
      // R22: the PostgreSQL databases that will be switched to TLS (`enable`) or must be restarted for it (`restart`)
      ...(tlsPlan.length ? { tls: tlsPlan.map((t) => ({ itemRef: t.itemRef, name: t.name, state: t.state })) } : {}),
      note: "read-only preview — nothing has been changed; review the diff, then apply (a confirm-gated step) to write it",
    };
    return { op, pub, writes, links, tlsPlan };
  }

  /** The source service as the remap engine sees it: identity plus, when this op imported it, where it runs, its private alias
   *  and its public hostnames (with the operator's renames). A service the op did not import stays identity-only (report-only). */
  private serviceRemapTarget(
    sv: { itemRef: string; name: string; oldHost: string },
    tasks: Array<{ status: string; itemRef?: string | null; kind?: string; serverId?: string; resourceType: string | null; resourceId: string | null; result?: unknown }>,
    meta: { serviceChoices?: Record<string, ServiceChoice>; plan?: { items?: Array<{ itemRef?: unknown; proposed?: { serviceDomains?: unknown } }> } },
    liveNets: ReadonlyMap<string, unknown> = new Map(),
  ): ServiceRemapTarget {
    const base: ServiceRemapTarget = { itemRef: sv.itemRef, name: sv.name, oldHost: sv.oldHost };
    const t = tasks.find((x) => x.itemRef === sv.itemRef && x.status === "DONE" && x.resourceType === "application" && !!x.resourceId);
    if (!t) return base;
    const result = typeof t.result === "object" && t.result ? (t.result as { privateNetwork?: { network?: unknown; alias?: unknown; sourceNames?: unknown } }) : {};
    const pn = result.privateNetwork;
    let privateAlias: ServiceRemapTarget["privateAlias"] = pn && typeof pn.network === "string" && typeof pn.alias === "string" ? { network: pn.network, alias: pn.alias } : undefined;
    if (privateAlias) {
      // a source name counts only while the service really answers to it on that network: the recorded one, or one on the live attachment
      const own = (n: string): boolean => n === sv.oldHost.toLowerCase() || n.endsWith(`-${sv.oldHost.toLowerCase()}`);
      const live = Array.isArray(liveNets.get(t.resourceId as string)) ? (liveNets.get(t.resourceId as string) as Array<{ network?: unknown; aliases?: unknown }>) : [];
      const onNet = live.filter((x) => x?.network === privateAlias!.network).flatMap((x) => (Array.isArray(x.aliases) ? x.aliases.filter((a): a is string => typeof a === "string") : [])).map((a) => a.toLowerCase());
      const sourceNames = [...new Set(onNet.filter((a) => a !== privateAlias!.alias && own(a)))].sort();
      if (sourceNames.length) privateAlias = { ...privateAlias, sourceNames };
    }
    const planItem = meta.plan?.items?.find((i) => i.itemRef === sv.itemRef);
    const rows = Array.isArray(planItem?.proposed?.serviceDomains) ? (planItem!.proposed!.serviceDomains as Array<{ host?: unknown }>) : [];
    const renames = meta.serviceChoices?.[sv.itemRef]?.hostnameMap ?? {};
    const publicHosts = [...new Set(rows.map((r) => r.host).filter((h): h is string => typeof h === "string"))].map((host) => {
      const to = Object.prototype.hasOwnProperty.call(renames, host) ? renames[host] : undefined;
      return to && to !== host ? { host, rename: to } : { host };
    });
    return { ...base, ...(t.serverId ? { serverId: t.serverId } : {}), ...(privateAlias ? { privateAlias } : {}), ...(publicHosts.length ? { publicHosts } : {}) };
  }

  /**
   * Apply the previewed env-remap (S4d-3) — the FIRST write of the remap flow, fully confirm-gated. It
   * re-computes the SAME plan the preview showed and REFUSES (409) unless `confirmToken` equals that fresh
   * planHash, so any change to the source or the apps' env since the operator reviewed it aborts the write
   * rather than applying a stale diff. For a RELIABLE one-call undo it snapshots every app's prior env
   * (encrypted at rest, same key as everything else — no new exposure) and PERSISTS that undo record BEFORE
   * the first write, as an atomic compare-and-set on op.meta (so two overlapping applies can never both
   * commit and clobber the baseline, and sibling meta keys are never lost to a stale overwrite). Each app's
   * rewrites are then MERGED into a FRESH read of its env (unrelated keys preserved) via the writer-gated
   * {@link ApplicationsService.setEnv}; because the undo record is already committed, even a mid-loop write
   * failure stays fully reversible. Guards: a prior un-undone apply, and a plan with no automatic rewrites,
   * are both refused. Env changes take effect on an app's NEXT deploy — the response says so per app.
   */
  async remapEnvApply(userId: string, opId: string, confirmToken: string) {
    const { op, pub, writes, links, tlsPlan } = await this.computeRemapPlan(userId, opId);
    if (pub.planHash !== confirmToken) {
      throw new ConflictException("the plan has changed since you reviewed it — re-open the preview and confirm the new plan");
    }
    if (hasPendingRemap(op.meta)) {
      throw new ConflictException("an env-remap has already been applied for this import — undo it first to re-apply");
    }
    // Apps the preview judged eligible to ALSO join the DB network → appId -> its prior dbNetwork flag (for undo).
    const linkPrior = new Map(links.filter((l) => l.eligible).map((l) => [l.appId, l.dbNetworkPrior]));
    // An app with nothing to rewrite still has work when it must join the DB network: in place, a database that keeps the
    // source's name is reached by the very value the app already holds, but only on that network.
    const toWrite = writes.filter((w) => w.entries.length > 0 || w.joinNetworks.length > 0 || linkPrior.get(w.appId) === false);
    if (toWrite.length === 0) {
      throw new ConflictException("nothing to apply — the preview proposed no automatic rewrites");
    }

    // 1) Snapshot each target's CURRENT env first (fresh, writer-gated). An app we cannot read now (deleted or
    //    no longer writable since the plan) is skipped+reported — never written, never half-snapshotted.
    const undoApps: Array<{ appId: string; name: string; priorEnc: string; keys: string[]; dbNetworkPrior?: boolean; networksAdded?: string[] }> = [];
    const targets: Array<{ appId: string; name: string; prior: Record<string, string>; entries: Array<{ key: string; newValue: string }>; joinNetworks: string[]; networksPrior: string[] }> = [];
    const unprepared: Array<{ appId: string; name: string }> = [];
    for (const w of toWrite) {
      let prior: Record<string, string>;
      try {
        prior = await this.apps.getEnv(userId, w.appId);
      } catch {
        unprepared.push({ appId: w.appId, name: w.name });
        continue;
      }
      // Record a link-reversal in the undo snapshot ONLY when the apply actually flips the flag (prior false →
      // true). If the app was ALREADY linked (prior true), the apply is a no-op on the flag, so undo must not
      // touch it — and recording only the false case means undo only ever calls setDbNetwork(false), the
      // guard-free direction that cannot throw a topology error and strand the record. Committed before any write.
      const linkEntry = linkPrior.get(w.appId) === false ? { dbNetworkPrior: false } : {};
      // A service-endpoint rewrite also joins the app to the service's private network. Undo removes ONLY the networks this apply
      // adds (those the app did not have yet), never rewrites the whole list: like the env revert, later edits are kept.
      const networksPrior = w.joinNetworks.length ? ((await this.prisma.application.findUnique({ where: { id: w.appId }, select: { networks: true } }))?.networks ?? []) : [];
      const networksAdded = w.joinNetworks.filter((n) => !networksPrior.includes(n));
      undoApps.push({ appId: w.appId, name: w.name, priorEnc: this.crypto.encrypt(JSON.stringify(prior)), keys: w.entries.map((e) => e.key), ...linkEntry, ...(networksAdded.length ? { networksAdded } : {}) });
      targets.push({ appId: w.appId, name: w.name, prior, entries: w.entries, joinNetworks: w.joinNetworks, networksPrior });
    }
    if (targets.length === 0) {
      throw new ConflictException("no apps could be prepared for the remap (deleted or no longer writable)");
    }

    // 2) COMMIT the undo record BEFORE any write, as an atomic compare-and-set on op.meta (see casMeta): it
    //    applies only if meta is still what the guard just saw, so two overlapping applies can never both
    //    commit an undo record, and sibling meta keys (hubBase/rolledBackAt) are never lost to a stale write.
    // R22: the PostgreSQL databases this apply switches to TLS (only those still off, read fresh): undo switches exactly those back.
    const dbSsl: Array<{ dbId: string; name: string }> = [];
    for (const t of tlsPlan) {
      if (!t.dbId) continue;
      const cur = await this.prisma.database.findUnique({ where: { id: t.dbId }, select: { ssl: true } });
      if (cur && cur.ssl !== true) dbSsl.push({ dbId: t.dbId, name: t.name });
    }
    const before = await this.freshMeta(opId);
    if (hasPendingRemap(before)) {
      throw new ConflictException("another env-remap apply is in progress or already applied — re-open the preview");
    }
    await this.casMeta(opId, before, { ...before, remapUndo: { appliedAt: new Date().toISOString(), planHash: pub.planHash, apps: undoApps, ...(dbSsl.length ? { dbSsl } : {}) } });

    // 3) Write. The undo record already covers every target, so a per-app failure here stays reversible. Each
    //    write MERGES onto a FRESH read of the app's env, so an edit landing since the snapshot is preserved.
    //    For an eligible app we then ALSO link the DB network — setDbNetwork re-validates (the authoritative
    //    gate); a link failure is reported but never discards the successful env write.
    const appliedApps: Array<{ appId: string; name: string; written: number; keys: string[]; needsRedeploy: boolean; linked: boolean }> = [];
    const failed: Array<{ appId: string; name: string }> = [...unprepared];
    const linkFailed: Array<{ appId: string; name: string }> = [];
    // TLS comes first: a URL that says sslmode=require must never be written while its database cannot serve TLS. A failure here
    // stops the whole write (the record above already covers it, so undo stays exact).
    const tlsFailed: Array<{ appId: string; name: string }> = [];
    for (const d of dbSsl) {
      try {
        await this.dbs.setSsl(userId, d.dbId, true);
      } catch {
        tlsFailed.push({ appId: d.dbId, name: d.name });
      }
    }
    if (tlsFailed.length) failed.push(...tlsFailed);
    for (const t of tlsFailed.length ? [] : targets) {
      try {
        if (t.entries.length) {
          const current = await this.apps.getEnv(userId, t.appId); // fresh — unrelated edits since the snapshot kept
          const next = { ...current };
          for (const e of t.entries) next[e.key] = e.newValue;
          await this.apps.setEnv(userId, t.appId, next); // writer-gated + audited + encrypted at rest
        }
        let linked = false;
        if (linkPrior.has(t.appId)) {
          try {
            await this.apps.setDbNetwork(userId, t.appId, true); // re-validates topology; takes effect next deploy
            linked = true;
          } catch {
            linkFailed.push({ appId: t.appId, name: t.name }); // env is written; only the network link failed
          }
        }
        if (t.joinNetworks.length) {
          try {
            await this.apps.setNetworks(userId, t.appId, { networks: [...new Set([...t.networksPrior, ...t.joinNetworks])] }); // takes effect next deploy
          } catch {
            if (!linkFailed.some((f) => f.appId === t.appId)) linkFailed.push({ appId: t.appId, name: t.name }); // env is written; only the service network failed
          }
        }
        appliedApps.push({ appId: t.appId, name: t.name, written: t.entries.length, keys: t.entries.map((e) => e.key), needsRedeploy: true, linked });
      } catch {
        failed.push({ appId: t.appId, name: t.name }); // reversible via undo — the snapshot was committed above
      }
    }
    await this.audit.log({ actor: userId, action: "import.remap_env.apply", target: opId, meta: { applied: appliedApps.map((a) => ({ appId: a.appId, keys: a.keys, linked: a.linked })), failed: failed.map((f) => f.appId), linkFailed: linkFailed.map((f) => f.appId), ...(dbSsl.length ? { tlsEnabled: dbSsl.map((d) => d.dbId) } : {}) } });
    return {
      opId,
      applied: failed.length === 0 && linkFailed.length === 0,
      planHash: pub.planHash,
      apps: appliedApps,
      failed,
      linkFailed,
      note: "env rewritten to point at the new Tugra databases (eligible apps also joined the DB network) — redeploy each app for the changes to take effect; an undo is available",
    };
  }

  /**
   * Reverse a {@link remapEnvApply} (S4d-3): revert the keys the remap rewrote back to the snapshot taken
   * before it wrote them. For each app it fresh-reads the CURRENT env and reverts ONLY the remapped keys
   * (restoring a key's prior value, or deleting it if it was absent before), so env edits made after the
   * apply are kept — never a blind whole-env replace. The record is marked consumed ONLY when every app
   * restored: an app that no longer exists is dropped (nothing to restore), while a transient per-app
   * failure keeps that app in the record (un-undone) so undo can be retried and a re-apply stays blocked.
   * Reuses the preview/apply gate (assertCanMigrate → apps:config); refuses (409) when nothing is applied.
   */
  async remapEnvUndo(userId: string, opId: string) {
    const op = await this.loadOwnedOp(userId, opId, { reapData: false });
    await this.assertCanMigrate(userId, op);
    const before = metaObj(op.meta); // the meta `undo` is read from — also the compare-and-set precondition below
    const undo = readRemapUndo(before);
    if (!undo || undo.undoneAt || (!undo.apps?.length && !undo.dbSsl?.length)) {
      throw new ConflictException("nothing to undo — no env-remap has been applied for this import");
    }
    const restored: Array<{ appId: string; name: string }> = [];
    const terminal: Array<{ appId: string; name: string; reason: string }> = []; // can never be restored → dropped, not retried forever
    const stillFailed: typeof undo.apps = []; // a TRANSIENT failure — kept so undo can be retried
    for (const a of undo.apps ?? []) {
      let prior: Record<string, string>;
      try {
        prior = JSON.parse(this.crypto.decrypt(a.priorEnc)) as Record<string, string>;
      } catch {
        terminal.push({ appId: a.appId, name: a.name, reason: "snapshot-unreadable" }); // corrupt ciphertext — retrying can't help
        continue;
      }
      try {
        const current = await this.apps.getEnv(userId, a.appId);
        const next = { ...current };
        for (const k of a.keys ?? Object.keys(prior)) {
          if (Object.prototype.hasOwnProperty.call(prior, k)) next[k] = prior[k];
          else delete next[k]; // the remap had ADDED this key — reverting means removing it
        }
        await this.apps.setEnv(userId, a.appId, next); // key-scoped revert — post-apply edits to other keys kept
        // Reverse the DB-network link too (only for an app the apply linked) — restore its prior flag.
        if (a.dbNetworkPrior !== undefined) await this.apps.setDbNetwork(userId, a.appId, a.dbNetworkPrior);
        // ...and the service networks the apply added: take those (and only those) off the app's CURRENT list, so networks the
        // operator added after the apply stay
        if (a.networksAdded?.length) {
          const row = await this.prisma.application.findUnique({ where: { id: a.appId }, select: { networks: true } });
          if (!row) throw new NotFoundException("application not found");
          const left = (row.networks ?? []).filter((n) => !a.networksAdded!.includes(n));
          if (left.length !== (row.networks ?? []).length) await this.apps.setNetworks(userId, a.appId, { networks: left });
        }
        restored.push({ appId: a.appId, name: a.name });
      } catch (e) {
        if (e instanceof NotFoundException) terminal.push({ appId: a.appId, name: a.name, reason: "app-deleted" });
        else if (e instanceof ForbiddenException) terminal.push({ appId: a.appId, name: a.name, reason: "not-writable" });
        else stillFailed.push(a); // transient (e.g. a DB blip) — keep for a retry
      }
    }
    // TLS the apply switched on goes back off (a database that is gone or no longer writable can never be restored: dropped).
    const sslPending: NonNullable<RemapUndoRecord["dbSsl"]> = [];
    for (const d of undo.dbSsl ?? []) {
      try {
        await this.dbs.setSsl(userId, d.dbId, false);
      } catch (e) {
        if (e instanceof NotFoundException) terminal.push({ appId: d.dbId, name: d.name, reason: "database-deleted" });
        else if (e instanceof ForbiddenException) terminal.push({ appId: d.dbId, name: d.name, reason: "not-writable" });
        else sslPending.push(d);
      }
    }
    // Consume the record ONLY when nothing transient remains: a terminal app (deleted/unwritable/corrupt) is
    // dropped so a re-apply is never blocked forever; a transient app is kept (un-undone) so undo can retry.
    // On full consumption the encrypted priorEnc snapshots are dropped from meta (hygiene — no secret lingers).
    const transient = stillFailed.length > 0 || sslPending.length > 0;
    const after = {
      ...before,
      remapUndo: transient
        ? { ...undo, apps: stillFailed, ...(sslPending.length ? { dbSsl: sslPending } : { dbSsl: undefined }), partialUndoAt: new Date().toISOString() }
        : { appliedAt: undo.appliedAt, planHash: undo.planHash, undoneAt: new Date().toISOString(), apps: [] },
    };
    await this.casMeta(opId, before, after);
    await this.audit.log({ actor: userId, action: "import.remap_env.undo", target: opId, meta: { restored: restored.map((r) => r.appId), terminal: terminal.map((t) => ({ appId: t.appId, reason: t.reason })), failed: stillFailed.map((f) => f.appId) } });
    return {
      opId,
      undone: !transient,
      apps: restored,
      failed: [...terminal.map((t) => ({ appId: t.appId, name: t.name })), ...stillFailed.map((f) => ({ appId: f.appId, name: f.name })), ...sslPending.map((f) => ({ appId: f.dbId, name: f.name }))],
      note: transient
        ? "reverted the remapped keys for the apps that could be written; some remain pending (a transient failure) — retry undo"
        : "reverted the remapped keys to the pre-remap snapshot (other env edits kept); redeploy to apply the reverted env",
    };
  }

  /** Re-read op.meta from the DB as a fresh mutable object, so a remap commit merges onto the CURRENT meta
   *  (never a stale copy that would lose a sibling key like hubBase/rolledBackAt). */
  private async freshMeta(opId: string): Promise<Record<string, unknown>> {
    const row = await this.prisma.bulkOperation.findUnique({ where: { id: opId }, select: { meta: true } });
    return metaObj(row?.meta);
  }

  /** Compare-and-set op.meta: write `after` ONLY while the row's meta still equals `before` (Postgres jsonb
   *  value equality — order-independent). A concurrent writer that changed meta first makes this match no row
   *  (count 0) → 409, so two overlapping remap applies/undos can never both commit and clobber the baseline. */
  private async casMeta(opId: string, before: Record<string, unknown>, after: Record<string, unknown>): Promise<void> {
    const claim = await this.prisma.bulkOperation.updateMany({
      where: { id: opId, meta: { equals: before as Prisma.InputJsonValue } },
      data: { meta: after as Prisma.InputJsonValue },
    });
    if (claim.count !== 1) {
      throw new ConflictException("the operation was modified concurrently — re-open the preview and confirm again");
    }
  }

  /**
   * A migration token authorizes an untrusted host to stream DATA into the op's provisioned resources, so
   * minting is gated to the one state where that is meaningful AND safe: a COPY-mode (coolify) import whose
   * apply has settled with at least one real destination (a DONE app/db resource), that has not been
   * cancelled or rolled back, and whose creator still holds apps:config on the target team. local-docker
   * adopts live containers in place (no empty dest to restore into), a still-running apply has no dest yet,
   * and a rolled-back op's resources are gone — none may mint. (Removing the spec's backwards "finished →
   * 409" gate was right; this replaces it with the correct positive condition.)
   */
  private async assertCanMigrate(
    userId: string,
    op: { meta: unknown; cancelRequestedAt: Date | null; tasks: Array<{ status: string; kind?: string; itemRef?: string | null; resourceType: string | null; resourceId: string | null }> },
  ): Promise<void> {
    const meta = typeof op.meta === "object" && op.meta ? (op.meta as { sourceKind?: string; serverId?: string; rolledBackAt?: string }) : {};
    if (!COPY_MODE_KINDS.has(meta.sourceKind ?? "")) throw new ConflictException("only a copy-mode (remote-source) import can migrate data");
    if (op.cancelRequestedAt) throw new ConflictException("operation was cancelled");
    if (meta.rolledBackAt) throw new ConflictException("operation was rolled back");
    if (!meta.serverId) throw new ConflictException("operation has no target server");
    // A streamed volume copy runs for hours: it must not stop the owner from reissuing the token that resumes it.
    if (deriveOpStatus(op.tasks.filter((t) => !isVxDataTask(t)).map((t) => t.status as TaskStatus)) === "RUNNING") {
      throw new ConflictException("the import is still running — wait for it to finish before migrating data");
    }
    const hasDest = op.tasks.some((t) => t.status === "DONE" && (t.resourceType === "application" || t.resourceType === "database") && !!t.resourceId);
    if (!hasDest) throw new ConflictException("the import provisioned no resources to migrate data into");
    const server = await this.prisma.server.findUnique({ where: { id: meta.serverId } });
    if (!server) throw new ConflictException("target server not found");
    await this.access.requirePermission(userId, server.teamId, "apps:config");
  }

  /**
   * Load an op for the migration INGEST path (authenticated by the migration token, not a user session, so it
   * takes actorId instead of userId and does NO permission call — the ingest service re-authorizes per item).
   * Same reaper + ownership + copy-mode eligibility as the mint gate, but tolerant of in-flight `data` tasks
   * (the restore we are driving): it blocks only while the APPLY provisioning (app/db tasks) is still running.
   */
  async loadIngestOp(opId: string, actorId: string) {
    // Reap stale APPLY tasks only — never a `data` task: this runs on every ingest request (incl. status
    // polls), and a legit long restore must not be killed mid-flight (the restore claim handles its own
    // stale-takeover, and S6 adds a heartbeat/longer threshold for data tasks).
    await this.prisma.bulkTask.updateMany({
      where: { opId, kind: { not: "data" }, status: "RUNNING", startedAt: { lt: new Date(Date.now() - STALE_RUNNING_MS) } },
      data: { status: "FAILED", output: "stale: no completion signal (the worker stopped before finishing)", finishedAt: new Date() },
    });
    const op = await this.prisma.bulkOperation.findUnique({ where: { id: opId }, include: { tasks: { orderBy: { itemRef: "asc" } } } });
    if (!op || op.kind !== "import") throw new NotFoundException("import operation not found");
    if (op.actorId !== actorId) throw new ForbiddenException("not your operation");
    const meta = typeof op.meta === "object" && op.meta ? (op.meta as { sourceKind?: string; serverId?: string; rolledBackAt?: string }) : {};
    if (!COPY_MODE_KINDS.has(meta.sourceKind ?? "")) throw new ConflictException("only a copy-mode (remote-source) import can migrate data");
    if (op.cancelRequestedAt) throw new ConflictException("operation was cancelled");
    if (meta.rolledBackAt) throw new ConflictException("operation was rolled back");
    if (!meta.serverId) throw new ConflictException("operation has no target server");
    // Only the provisioning tasks gate readiness; a RUNNING `data` task is the ingest in progress, not the apply.
    const provisioning = op.tasks.filter((t) => t.kind !== "data").map((t) => t.status as TaskStatus);
    if (deriveOpStatus(provisioning) === "RUNNING") throw new ConflictException("the import is still running — wait for it to finish before migrating data");
    if (!op.tasks.some((t) => t.status === "DONE" && (t.resourceType === "application" || t.resourceType === "database") && !!t.resourceId)) {
      throw new ConflictException("the import provisioned no resources to migrate data into");
    }
    return op;
  }

  /** The owned import op for the SSL/DNS cutover module (read-mostly: never reaps an in-flight `data` restore). */
  async ownedOpForCutover(userId: string, opId: string) {
    return this.loadOwnedOp(userId, opId, { reapData: false });
  }

  private async loadOwnedOp(userId: string, opId: string, opts: { reapData?: boolean } = {}) {
    // Lazily settle tasks stuck RUNNING past the stale threshold — a worker that died or a hub restart mid-
    // adopt would otherwise leave the operation reading RUNNING forever and block rollback. Bounded: only
    // touches genuinely-stale rows (the adopt path's own timeouts are well under a minute). `reapData:false`
    // (used by the read-only remap preview) leaves in-flight `data` restore tasks alone, so a preview can
    // never kill a long migration the way a mutating caller's reaper would.
    const reapData = opts.reapData !== false;
    await this.prisma.bulkTask.updateMany({
      where: {
        opId,
        ...(reapData ? {} : { kind: { not: "data" } }),
        // A streamed volume copy (data:volume:*) runs for hours: ONLY its own heartbeat sweep (VxRecoveryService) may
        // settle it, never this 10-minute reaper. (OR keeps rows with a NULL itemRef reapable: SQL NOT(NULL) is NULL.)
        OR: [{ itemRef: null }, { NOT: { itemRef: { startsWith: VX_DATA_PREFIX } } }],
        status: "RUNNING",
        startedAt: { lt: new Date(Date.now() - STALE_RUNNING_MS) },
      },
      data: { status: "FAILED", output: "stale: no completion signal (the worker stopped before finishing)", finishedAt: new Date() },
    });
    const op = await this.prisma.bulkOperation.findUnique({
      where: { id: opId },
      include: { tasks: { orderBy: { itemRef: "asc" } } },
    });
    if (!op || op.kind !== "import") throw new NotFoundException("import operation not found");
    if (op.actorId !== userId) throw new ForbiddenException("not your operation");
    return op;
  }
}

/** The target project/environment tree built for one import apply (see {@link ImportExecutorService.buildImportTree}). */
interface ImportTree {
  envByRef: Map<string, Map<string, string>>; // source projectRef → (source environmentRef → Tugra environmentId)
  summary: Array<{ project: string; projectCreated: boolean; environments: string[]; environmentsCreated: string[] }>;
  warnings: string[];
  /** Under an editable mapping: itemRef → the Tugra environmentId its resolved (project, environment) maps to. */
  envByItemRef?: Map<string, string>;
  /** Under an editable mapping: service itemRef → the Tugra environmentId its (renamed) source project/environment maps to. */
  envBySourceService?: Map<string, string>;
}

/** The secret-free snapshot of the applied mapping stored on op.meta: names and placement only, so later profile
 *  edits never affect an in-flight or finished op. */
function mappingSnapshot(res: ResolvedMapping, reconcile: boolean) {
  return {
    hash: res.mappingHash,
    renamed: res.counts.renamed,
    moved: res.counts.moved,
    excluded: res.counts.excluded,
    aliased: res.counts.aliased,
    reconcile,
    effective: res.effective.map((e) => ({ itemRef: e.itemRef, name: e.name, sourceName: e.sourceName, project: e.project, environment: e.environment })),
  };
}

/** A fixed reason (never the error text) for a container alias the apply could not set. */
function aliasFailureReason(e: unknown): "reserved" | "taken" | "unsupported" | "other" {
  const m = e instanceof Error ? e.message : "";
  if (/reserved/i.test(m)) return "reserved";
  if (/already in use|alias already/i.test(m)) return "taken";
  if (/compose|swarm|clustered|preview|--network|aren't supported|not supported/i.test(m)) return "unsupported";
  return "other";
}

/** The Tugra environmentId for a resource's source project/environment, or undefined when it carries no
 *  (resolvable) refs — Coolify / local-docker, or a Dokploy resource with no ref — so the caller falls back to
 *  the single selected environment. */
function resolveTreeEnvironment(envByRef: ReadonlyMap<string, ReadonlyMap<string, string>>, res: { projectRef?: string; environmentRef?: string } | undefined): string | undefined {
  if (!res?.projectRef || !res.environmentRef) return undefined;
  return envByRef.get(res.projectRef)?.get(res.environmentRef);
}

/** The encrypted env-remap undo record stashed on op.meta by {@link ImportExecutorService.remapEnvApply}. */
interface RemapUndoRecord {
  appliedAt?: string;
  undoneAt?: string;
  partialUndoAt?: string;
  planHash?: string;
  apps?: Array<{ appId: string; name: string; priorEnc: string; keys?: string[]; dbNetworkPrior?: boolean; networksAdded?: string[] }>;
  /** Databases this apply switched to TLS (they were off): undo switches them back. */
  dbSsl?: Array<{ dbId: string; name: string }>;
}

/** A Prisma Json value as a fresh mutable object ({} when null/absent), safe to merge onto. */
function metaObj(meta: unknown): Record<string, unknown> {
  return typeof meta === "object" && meta ? { ...(meta as Record<string, unknown>) } : {};
}

/** The op's remap undo record, or undefined. */
function readRemapUndo(meta: unknown): RemapUndoRecord | undefined {
  const m = typeof meta === "object" && meta ? (meta as { remapUndo?: RemapUndoRecord }) : {};
  return m.remapUndo;
}

/** True when a remap has been applied and not yet fully undone — the re-apply guard. */
function hasPendingRemap(meta: unknown): boolean {
  const undo = readRemapUndo(meta);
  return !!undo && !undo.undoneAt;
}

/** The source-side reference (a Coolify resource uuid) from an itemRef `<kind>:<serverRef|_>:<sourceRef>`
 *  (import-planner ns()). Everything after the 2nd ':' — kind-agnostic (database: / app:). */
function sourceRefOf(itemRef: string): string | undefined {
  const i1 = itemRef.indexOf(":");
  if (i1 < 0) return undefined;
  const i2 = itemRef.indexOf(":", i1 + 1);
  if (i2 < 0) return undefined;
  const ref = itemRef.slice(i2 + 1);
  return ref.length ? ref : undefined;
}

/** Defensively read a persisted `{applied, unmapped}` summary: arrays of strings / {field, reason} strings only (plus a
 *  known `reasonCode` and its string/number `reasonParams` when present), anything else is dropped. Rows persisted before
 *  the codes existed have none and keep their English `reason`. Undefined when absent or malformed. */
function readApplyReport(v: unknown): { applied: string[]; unmapped: Unmapped[] } | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as { applied?: unknown; unmapped?: unknown };
  const applied = Array.isArray(r.applied) ? r.applied.filter((x): x is string => typeof x === "string") : [];
  const unmapped: Unmapped[] = Array.isArray(r.unmapped)
    ? r.unmapped
        .filter((u): u is Record<string, unknown> & { field: string; reason: string } => !!u && typeof u === "object" && typeof (u as { field?: unknown }).field === "string" && typeof (u as { reason?: unknown }).reason === "string")
        .map((u) => {
          const code = (IMPORT_REASON_CODES as readonly unknown[]).includes(u.reasonCode) ? (u.reasonCode as ImportReasonCode) : undefined;
          const params = u.reasonParams && typeof u.reasonParams === "object" ? Object.fromEntries(Object.entries(u.reasonParams).filter(([, x]) => typeof x === "string" || typeof x === "number")) : undefined;
          return { field: u.field, reason: u.reason, ...(code ? { reasonCode: code } : {}), ...(code && params && Object.keys(params).length ? { reasonParams: params as Record<string, string | number> } : {}) };
        })
    : [];
  return { applied, unmapped };
}

/** Defensively read a persisted list of key NAMES: strings only, capped. Undefined when absent/empty. */
function readNameList(v: unknown, cap = 50): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string").slice(0, cap).map((x) => x.slice(0, 128));
  return out.length ? out : undefined;
}

const GIT_STATUSES = new Set(["linked", "public_ok", "needs_source", "ambiguous", "ssh_deploy_key", "unsupported_host", "unknown"]);
/** Defensively read a task's persisted git outcome (status + source NAME + the PUBLIC deploy key only). */
function readGitResult(v: unknown): { status: string; sourceName?: string; rewritten?: boolean; deployKeyPublic?: string; deployKeyCarried?: boolean } | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as { status?: unknown; sourceName?: unknown; rewritten?: unknown; deployKeyPublic?: unknown; deployKeyCarried?: unknown };
  if (typeof r.status !== "string" || !GIT_STATUSES.has(r.status)) return undefined;
  return {
    status: r.status,
    ...(typeof r.sourceName === "string" ? { sourceName: r.sourceName.slice(0, 120) } : {}),
    ...(r.rewritten === true ? { rewritten: true } : {}),
    ...(r.deployKeyCarried === true ? { deployKeyCarried: true } : {}),
    ...(typeof r.deployKeyPublic === "string" && /^ssh-[a-z0-9-]+ [A-Za-z0-9+/=]+/.test(r.deployKeyPublic) ? { deployKeyPublic: r.deployKeyPublic.slice(0, 600) } : {}),
  };
}

/** The secret-free summary of an applied SERVICE task, read defensively from the persisted result: only the known fields,
 *  only strings / numbers / booleans / arrays of them. Undefined for a non-service task. */
export interface ServiceTaskView {
  members: string[];
  dropped: Unmapped[];
  configMounts: number;
  serviceDomains: { applied: number; unmapped: Array<{ field: string; reason: string }> };
  privateNetwork?: { network: string; alias: string };
  volumes: Array<{ key: string; dockerName: string; policy: string; dataPlane: string; state: string }>;
  hold: boolean;
  checklist: Array<{ kind: string; severity: "info" | "warn"; params: Record<string, string | number | string[]> }>;
  /** The ordered steps the task recorded (prepare, create, domains, config-files, volumes, done) with their state. */
  steps: Array<{ name: string; status: string }>;
}
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const reasons = (v: unknown): Array<{ field: string; reason: string }> =>
  Array.isArray(v) ? v.filter((u): u is { field: string; reason: string } => !!u && typeof u === "object" && typeof (u as { field?: unknown }).field === "string" && typeof (u as { reason?: unknown }).reason === "string").map((u) => ({ field: u.field, reason: u.reason })) : [];
function readServiceResult(v: unknown, steps?: unknown): ServiceTaskView | undefined {
  if (!v || typeof v !== "object" || (v as { kind?: unknown }).kind !== "service") return undefined;
  const r = v as Record<string, unknown>;
  const sd = (r.serviceDomains && typeof r.serviceDomains === "object" ? r.serviceDomains : {}) as { applied?: unknown; unmapped?: unknown };
  const pn = r.privateNetwork as { network?: unknown; alias?: unknown } | undefined;
  const volumes = Array.isArray(r.volumes)
    ? r.volumes
        .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
        .map((x) => ({ key: String(x.key ?? ""), dockerName: String(x.dockerName ?? ""), policy: String(x.policy ?? ""), dataPlane: String(x.dataPlane ?? ""), state: String(x.state ?? "") }))
    : [];
  const checklist = Array.isArray(r.checklist)
    ? r.checklist
        .filter((x): x is { kind: string; severity: string; params: Record<string, unknown> } => !!x && typeof x === "object" && typeof (x as { kind?: unknown }).kind === "string")
        .map((x) => ({
          kind: x.kind,
          severity: (x.severity === "warn" ? "warn" : "info") as "info" | "warn",
          params: Object.fromEntries(Object.entries(x.params && typeof x.params === "object" ? x.params : {}).filter(([, val]) => typeof val === "string" || typeof val === "number" || (Array.isArray(val) && val.every((e) => typeof e === "string")))) as Record<string, string | number | string[]>,
        }))
    : [];
  return {
    members: strs(r.members),
    dropped: readApplyReport({ unmapped: r.dropped })?.unmapped ?? [],
    configMounts: typeof r.configMounts === "number" ? r.configMounts : 0,
    serviceDomains: { applied: typeof sd.applied === "number" ? sd.applied : 0, unmapped: reasons(sd.unmapped) },
    ...(pn && typeof pn.network === "string" && typeof pn.alias === "string" ? { privateNetwork: { network: pn.network, alias: pn.alias } } : {}),
    volumes,
    hold: r.hold === true,
    checklist,
    steps: Array.isArray(steps) ? steps.filter((x): x is { name: string; status: string } => !!x && typeof x === "object" && typeof (x as { name?: unknown }).name === "string" && typeof (x as { status?: unknown }).status === "string").map((x) => ({ name: x.name, status: x.status })) : [],
  };
}

/** Shape the owned operation into a secret-free status view (internal compensation is not exposed). Includes
 *  the persisted plan snapshot so a failed/partial import's full picture survives for a post-mortem. */
export function toStatusView(op: {
  id: string;
  planId: string | null;
  meta: unknown;
  cancelRequestedAt: Date | null;
  createdAt: Date;
  tasks: Array<{
    itemRef: string | null;
    kind: string;
    status: string;
    resourceType: string | null;
    resourceId: string | null;
    result: unknown;
    output: string | null;
    startedAt: Date | null;
    finishedAt: Date | null;
  }>;
}) {
  // Streamed volume copies (hours) are shown on their own panel; they must not keep the IMPORT reading "running" (which would
  // hide the post-import steps while the data moves). v1 data tasks (short restores) keep counting exactly as before.
  const counted = op.tasks.filter((t) => !isVxDataTask(t));
  const statuses = counted.map((t) => t.status as TaskStatus);
  const count = (s: TaskStatus) => statuses.filter((x) => x === s).length;
  const meta = typeof op.meta === "object" && op.meta ? (op.meta as { sourceKind?: string; serverId?: string; plan?: unknown }) : {};
  return {
    id: op.id,
    sourceKind: meta.sourceKind ?? null,
    serverId: meta.serverId ?? null,
    planHash: op.planId,
    // The secret-free plan captured at apply time — the durable record of what the import discovered +
    // intended, independent of any later re-discovery. Null for legacy ops that predate this.
    plan: meta.plan ?? null,
    status: deriveOpStatus(statuses),
    cancelRequested: !!op.cancelRequestedAt,
    createdAt: op.createdAt,
    totals: {
      total: counted.length,
      done: count("DONE"),
      failed: count("FAILED") + count("FAILED_VERIFY"),
      skipped: count("SKIPPED"),
      running: count("RUNNING"),
      pending: count("PENDING"),
      cancelled: count("CANCELLED"),
      rolledBack: count("ROLLED_BACK"),
    },
    tasks: op.tasks.map((t) => {
      const res = typeof t.result === "object" && t.result ? (t.result as { name?: string; sourceName?: string; mapped?: boolean; unresolvedEnv?: number; unresolvedKeys?: unknown; droppedInvalidKeys?: unknown; git?: unknown; postCreate?: unknown; ingress?: unknown }) : null;
      return {
        itemRef: t.itemRef,
        kind: t.kind,
        name: res?.name ?? null,
        // Under an editable mapping: the source-side name and a marker (additive; absent without a mapping).
        ...(typeof res?.sourceName === "string" ? { sourceName: res.sourceName } : {}),
        ...(res?.mapped === true ? { mapped: true } : {}),
        status: t.status,
        resourceType: t.resourceType,
        resourceId: t.resourceId,
        message: t.output,
        // Count only (never values): >0 means the app was created with some env vars unresolved — fix before deploy.
        unresolvedEnv: typeof res?.unresolvedEnv === "number" ? res.unresolvedEnv : undefined,
        // Strict-env (Coolify): the NAMES of the variables the app was created without (acknowledged). Never values.
        unresolvedKeys: readNameList(res?.unresolvedKeys),
        droppedInvalidKeys: readNameList(res?.droppedInvalidKeys),
        // Git link outcome of a git app (status, source name, public deploy key). Undefined for other tasks.
        git: readGitResult(res?.git),
        // What the app could not carry (field NAMES + fixed reasons only, never values). Undefined for a task without it.
        postCreate: readApplyReport(res?.postCreate),
        ingress: readApplyReport(res?.ingress),
        ...(res && (res as { kind?: unknown }).kind === "service" ? { service: readServiceResult(res, (t as { steps?: unknown }).steps) } : {}),
        startedAt: t.startedAt,
        finishedAt: t.finishedAt,
      };
    }),
  };
}

/**
 * Mask every value the app runs with in a kept build log (a build can echo one). Short values (under 6 characters: `true`, a port) would
 * mask ordinary words and stay; the longest are masked first, so one value inside another is masked whole.
 */
export function maskKnownValues(text: string, values: readonly string[]): string {
  const vs = [...new Set(values.filter((v) => typeof v === "string" && v.length >= 6))].sort((a, b) => b.length - a.length);
  let out = text;
  for (const v of vs) if (out.includes(v)) out = out.split(v).join("********");
  return out;
}
