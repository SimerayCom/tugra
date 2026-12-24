import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma, Role } from "@prisma/client";
import {
  TAKEOVER_PHASES,
  type RunInPlaceView,
  type TakeoverBoxReason,
  type TakeoverBoxWarning,
  type TakeoverCertState,
  type TakeoverCoolifyApiState,
  type TakeoverCoolifyControl,
  type TakeoverCoolifySideView,
  type EnvIntegrityApp,
  type EnvIntegrityReport,
  type EnvRepairResult,
  type TakeoverDbLoginField,
  type TakeoverDbVerifyReason,
  type TakeoverFailureCode,
  type TakeoverIssueCode,
  type TakeoverPhase,
  type TakeoverPhaseView,
  type TakeoverProxyConfigView,
  type TakeoverStatus,
  type TakeoverView,
} from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { CUTOVER_HOSTNAME_RE, PROBE_PATH_RE } from "../cutover/cutover.logic";
import { buildProxyStopScript, containerName, type ComposeNetworkRow } from "../deploy/deploy-script";
import { APPS_NETWORK, isUserNetworkNameAllowed } from "../deploy/network-names";
import { dbContainerName, managedEnvNames, type DbEngine } from "../databases/database-script";
import { sourceProof, tugraServes, type SourceProof } from "./inplace-source";
import { UNREADABLE_SURFACE_MS, type SourceNote } from "./source-note";
import { blockingFiles, buildCatchallInstallScript, buildCatchallRemoveScript, buildErrorPageInstallScript, buildProxyConfigReadScript, parseProxyConfig, type ProxyConfig } from "./proxy-dynamic";
import { classifyEnv, hashDiffering } from "./env-integrity";
import { isTugraName, namesHost, namesSameResources, ownHostsIn, type OwnScope } from "./env-guard";
import { buildDbRunSpecReadScript, liveDiff, parseDbRunSpecRead, specFromRead, type DbRunSpec } from "../databases/db-run-spec";
import { APPENV_MAX_NAMES, appRuntimeDiff, buildAppEnvValuesScript, buildAppRunReadScript, carryOf, commitOfImage, envToLearn, newSalt, parseAppEnvValues, parseAppRunRead, secretEnvDiffering, type AppRuntime } from "./app-runtime";
import { buildDbLoginReadScript, isLoginEngine, loginDiff, loginFromRead, loginOfStored, parseDbLoginRead, type DbLogin, type LoginField } from "../importer/coolify-db-login";
import { ControlError, coolifyRefOf } from "../importer/sources/coolify-control";
import {
  aliasesOf,
  buildDbClientsScript,
  buildGuardInstallScript,
  buildGuardReadScript,
  buildGuardRemoveScript,
  buildImagePinCheckScript,
  buildImagePinScript,
  buildImageUnpinScript,
  buildLocalTagCheckScript,
  buildLocalTagScript,
  buildLocalUntagScript,
  buildPinCheckScript,
  buildPinScript,
  buildUnpinScript,
  ctrOfIp,
  dbProxyOf,
  hasBackgroundSignal,
  holdersOf,
  itemOfCtr,
  cleanDetail,
  readBoxCensusReport,
  parseDbClients,
  parseGuardInstall,
  parseGuardRead,
  parseGuardRemove,
  parseImagePins,
  parseLocalTags,
  parsePins,
  portHolders,
  strandedCoolify,
  type BoxCensus,
  type BoxCtr,
  type CensusItem,
} from "./inplace-guard";
import type { CoolifySettingsPort, PinExactTarget } from "./inplace-world";
import { exactImageFor, isDigestPinned, localExactRef, type LocalExactKind } from "../importer/exact-image";
import { buildSourceInspectScript, buildSourceStartScript, buildSourceStateScript, buildSourceStopScript, parseSourceInspect, parseStartOutput, parseStateOutput, parseStopOutput } from "../migration-runs/steps/data/source-control/source-scripts";
import type { CoolifyProxySnapshot } from "../migration-runs/steps/cutover/proxy-swap";
import { inspectSourceProxy, reverseSwapOnHost, stopSourceProxy, swapHostState, targetPublishesWeb } from "../migration-runs/steps/cutover/swap-runtime";
import {
  CERT_BATCH,
  CERT_MAX_ATTEMPTS,
  certExhausted,
  adoptTagFor,
  canGiveBack,
  canTakeoverTransition,
  cleanCommit,
  ctrsOf,
  hasCtrs,
  isWorker,
  stopCtrs,
  domainsOf,
  certWorkLeft,
  checkOf,
  isVerified,
  overdueFallbacks,
  pathsOf,
  certDue,
  keepable,
  ordersByDomain,
  registeredDomain,
  ORDER_BUDGET,
  judgeProbe,
  bindsToCarry,
  mapDbMounts,
  mapMounts,
  sameImageRef,
  swapGate,
  ambiguousRoute,
  EVIDENCE_FRESH_MS,
  hasBaseline,
  toItemView,
  type TakeoverItem,
} from "./inplace-plan";
import { DARK_FINAL_BUDGET_MS, DARK_MIN_LOOK_MS, DARK_READY_BUDGET_MS, DARK_VERIFY_BUDGET_MS, compareWhenReady, conclusive, isHealthy, sumChecks, type DarkProber, type DarkHostOutcome, type DarkFail } from "./dark-readiness";
import { validateHostMounts } from "../deploy/docker-options-safety";

/** Would the app's own host-folder setting take this mount (absolute paths, no docker socket, no protected system path)? */
const acceptsHostMount = (m: { hostPath: string; containerPath: string; readOnly: boolean }): boolean => {
  try {
    validateHostMounts([m]);
    return true;
  } catch {
    return false;
  }
};
import {
  buildAdoptImageScript,
  buildAppReadyScript,
  buildContainerDetailScript,
  buildDbFingerprintScript,
  buildFallbackInstallScript,
  buildFallbackRemoveScript,
  buildInPlaceProbeScript,
  buildNewCertCheckScript,
  buildRestartPolicyScript,
  buildVolumeAliasScript,
  checkLevelOf,
  isFingerprintEngine,
  isNewLetsEncryptCert,
  parseDbFingerprint,
  parseAdopt,
  parseAppReady,
  parseAlias,
  parseContainerDetail,
  parseFallbackInstall,
  parseInPlaceProbe,
  parseNewCertCheck,
  parsePolicy,
  sameDatabase,
  dbBeforeReason,
  dbVerifyReason,
  type CtrDetail,
  type DbFingerprint,
  type DbTarget,
  type ProbeResult,
  type ProbeVia,
  type RecordedCtr,
} from "./inplace-scripts";
import { buildMemoryReadScript, copyFits, parseMemoryRead } from "./inplace-memory";
import { INPLACE_WORLD, type InPlaceWorld, type OpService } from "./inplace-world";
import { buildImageIdsScript, buildServiceDetailScript, buildServiceReadyScript, buildServiceVolumeScript, parseImageIds, parseServiceDetail, parseServiceReady, type ServiceVolumeAlias } from "./inplace-service-scripts";
import { engineOfImage, judgeReady, mapNetworks, mapServiceMounts, memberLevel, memberSame, parseServiceCompose, sameNetworkRows, serviceRoutes, startOrder, type MemberProbe, type ServiceCtrFacts, type ServiceMemberRecord } from "./inplace-service";
import type { HostContext } from "../common/host-exec";
import type { GiveBackInput, PlanInput, SwapInput } from "./dto";
import type { InPlaceRunPort, RunTakeoverState } from "./inplace-run";

const OWNER_ONLY: Role[] = [Role.OWNER];
const HOST_T = 60_000;
/** A database fingerprint counts every table exactly (read-only): a 30 GB table takes minutes, so it gets its own budget, not the 60 s of a host read. */
export const DB_FINGERPRINT_T = 300_000;
/** Time for one batch of probes: each host is fetched up to twice at 10 s, plus slack. */
const probeTimeout = (n: number): number => Math.min(600_000, 15_000 + n * 2 * 10_000);
const PROBE_CHUNK = 10;
/** How long a database that was just started on its data gets to accept a connection (crash recovery, a first start) before it counts as not ready; the one Coolify still runs gets a short one. */
const DB_READY_SECS = 120;
const DB_READY_SECS_RUNNING = 15;
/** The failure of a database that does not look the same after the switch, by what was read. */
const DB_FAILURE: Record<TakeoverDbVerifyReason, TakeoverFailureCode> = { login_failed: "database_login_failed", not_ready: "database_not_ready", differs: "database_rows_differ", persistence_differs: "database_persistence_differs", runtime_differs: "database_runtime_differs", unreadable: "database_unreadable" };
const LOGIN_FIELD: Record<LoginField, TakeoverDbLoginField> = { user: "user", password: "password", database: "database", root_password: "root_password" };
/** How long a service's containers are waited for to be ready (polls of 5 s, two minutes). */
const READY_POLLS = 24;
const READY_POLL_MS = 5_000;
/** How long one call waits for Tugra's copy of an app to be running and healthy (polls of 5 s; the run's poll loop calls again after that). */
const APP_READY_POLLS = 12;
/** An app whose container is still not up this long after it was started is reported as not ready (the test fails: it will not come up by itself). */
const APP_READY_DEADLINE_MS = 5 * 60_000;
/** A short pause once an app is up, before it is judged (a server that listens a moment after its container turned healthy). */
const SETTLE_MS = 5_000;
/**
 * How long a domain that answers differently through Tugra keeps being tested again before the test fails, counted from when the app was up.
 * Inside one call a domain is waited for until it answers ({@link DARK_READY_BUDGET_MS}) and then compared up to {@link DARK_MISMATCH_ATTEMPTS} times
 * (see dark-readiness.ts); the run's poll loop calls again until this window is over.
 */
const TEST_WINDOW_MS = 3 * 60_000;
/** How long a new certificate is waited for per domain (polls of 5 s). */
const CERT_POLLS = 12;
const CERT_POLL_MS = 5_000;

interface Row {
  id: string;
  teamId: string;
  serverId: string;
  actorId: string;
  sessionId: string | null;
  runId: string | null;
  status: string;
  tempPort: number | null;
  plan: Prisma.JsonValue;
  rollback: Prisma.JsonValue;
  items: Prisma.JsonValue;
  giveBackAvailable: boolean;
  failureCode: string | null;
  /** What the takeover did on Coolify's side and what blocks the switch (see {@link SideDoc}); absent on a row made before. */
  coolifySide?: Prisma.JsonValue;
  phase?: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}

/**
 * What the takeover did on Coolify's side so Coolify can never start a second copy, recorded BEFORE each change so the give-back puts it back:
 * the settings switched off through Coolify's API (with what they were), the guard on the box, the volumes pinned. And what was found to stand
 * in the way of the switch (blockers) or worth saying (warnings). Names, uuids and fixed words only.
 */
interface SideDoc {
  guard: "off" | "on" | "failed";
  api: TakeoverCoolifyApiState;
  changes: Array<{ what: TakeoverCoolifyControl; kind: "application" | "service" | "database"; uuid: string; task?: string; name: string; state: "pending" | "off" | "failed" | "restored" }>;
  hits: Array<{ name: string; at: string }>;
  pins: string[];
  /** Local images (by id) kept in use by a Tugra pin: the exact image of every item, so no cleanup can delete it and no pull is ever needed. */
  imagePins: string[];
  /** The Tugra-owned local tags given to exact images (id and tag), removed at the give-back. */
  localTags: Array<{ id: string; tag: string }>;
  blockers: Array<{ name: string; reason: TakeoverBoxReason }>;
  warnings: Array<{ name: string; reason: TakeoverBoxWarning }>;
  holder?: string;
  /** What the give-back could not start again: Coolify's recorded container of these items is gone (names). */
  gone?: string[];
  /** What the timer and the verify pass found of Coolify's side while the takeover is SWAPPED (see {@link SourceNote}). */
  source?: SourceNote;
}
const emptySide = (): SideDoc => ({ guard: "off", api: "none", changes: [], hits: [], pins: [], imagePins: [], localTags: [], blockers: [], warnings: [] });

/**
 * Issues a "Try again" may clear: the login, the settings, the yardstick or the data alias of an item could not be done, an app could not be made to run
 * like Coolify's container (or Coolify's could not be read), or a build failed, and the cause may be fixed since.
 */
const RETRY_FIXABLE: ReadonlySet<TakeoverIssueCode> = new Set<TakeoverIssueCode>(["db_login_unreadable", "db_login_unaligned", "db_spec_unreadable", "db_spec_unaligned", "db_verify_failed", "prepare_failed", "volume_alias_failed", "volume_pin_failed", "image_pin_failed", "adopt_failed", "app_runtime_differs", "app_runtime_unreadable", "env_foreign_host", "service_env_unreadable", "service_env_differs", "rebuild_failed"]);

/** What the box looked like at one moment: the census and, per database item, the addresses of its live clients (null = not read). */
interface BoxLook {
  census: BoxCensus | null;
  /** Why the census is null: the part that failed and the first line of its error. */
  censusWhy?: string;
  clients: Map<string, string[] | null>;
}

/** What was found at plan time and is never changed: the Coolify proxy that will be stopped. Names and ids only. */
interface PlanDoc {
  opId: string;
  serverName: string;
  proxy: CoolifyProxySnapshot;
  /** What Coolify's proxy serves from its own files and options, read at the plan and again at the swap. */
  proxyConfig?: TakeoverProxyConfigView;
}

/** How far an app's container was made to run like Coolify's: `changed` = the record (carry, variables, kept names) was written, so a copy made before it is out of date. */
interface AppRuntimeResult {
  state: "same" | "unreadable" | "unaligned";
  flags?: string[];
  changed?: boolean;
  /** `unaligned` because a variable names a host of another project's resource (`flags` = `env:<NAME>`): never kept, never carried, the owner repairs it. */
  foreign?: boolean;
}

/** The read as the view keeps it: names, hosts and counts; a read that failed is `unread` (never taken as "nothing there"). */
const proxyConfigView = (c: ProxyConfig | null): TakeoverProxyConfigView => (c ? { files: c.files, extraFlags: c.extraFlags, catchall: c.catchall } : { unread: true, files: [], extraFlags: [], catchall: null });
/** The files that keep the swap from starting, as one short line for the owner: `nas.yaml (nas.example.com, files.example.com)`. */
const blockingLine = (c: TakeoverProxyConfigView): string =>
  c.unread ? "" : blockingFiles(c as ProxyConfig).map((f) => (f.routers.length ? `${f.file} (${[...new Set(f.routers.flatMap((r) => r.hosts))].join(", ")})` : f.certs > 0 ? `${f.file} (${f.certs} certificate${f.certs === 1 ? "" : "s"})` : f.file)).join("; ").slice(0, 300);

/** How many keys are foreign / other and how many apps could not be read, over the apps of a report. */
function integrityCounts(apps: readonly EnvIntegrityApp[]): { foreign: number; other: number; empty: number; unreadable: number } {
  const count = (cls: string): number => apps.reduce((n, a) => n + a.keys.filter((k) => k.class === cls).length, 0);
  return { foreign: count("foreign"), other: count("other"), empty: count("empty"), unreadable: apps.filter((a) => a.state === "unreadable").length };
}

/** What has been done to the box, written BEFORE each effect so a crash still leaves the way back. */
interface Rollback {
  bindBefore: string;
  proxyBefore: "running" | "stopped" | "absent" | "unknown";
  darkStarted: boolean;
  exclusiveStopped: boolean;
  swapStarted: boolean;
  /** A test of the domains has begun and not finished (it was interrupted, or is running): no earlier pass stands, and the switch is refused until a test completes. */
  testOpen?: boolean;
  /** The latest test ran to its end (written by the same write as its verdicts). A row without it was left by an older hub, or by a test that never finished: it counts as untested. */
  testDone?: boolean;
  /** The latest test ended with domains still undecided (it ran out of time): the next one goes on from what was settled, within {@link EVIDENCE_FRESH_MS}. */
  testPartial?: boolean;
  /** The latest check after the switch ran out of time with domains still pending: the next pass goes on from what was settled. */
  finalPartial?: boolean;
}

type UndoResult = { ok: true; networksLeft: number } | { ok: false; step: string };

/** The exact image a container runs (registry digests, version label), as the host reported it; nothing when it reported none (an older host, a locally built image). */
/** The image reference an item runs (what a refusal names): its container's, or the first member's. Never an id, never a login. */
const imageNameOf = (i: TakeoverItem | undefined): string => (i?.container?.image ?? i?.members?.[0]?.container.image ?? "").slice(0, 120);
/** An image reference the host script reads by name (one that is not this is never asked about). */
const TAG_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const exactOf = (d: { repoDigests?: string[]; imageVersion?: string }): { repoDigests?: string[]; imageVersion?: string } => ({ ...(d.repoDigests?.length ? { repoDigests: d.repoDigests } : {}), ...(d.imageVersion ? { imageVersion: d.imageVersion } : {}) });

const exactParts = (c: { repoDigests?: string[]; imageVersion?: string }): { repoDigests?: string[]; version?: string } => ({ ...(c.repoDigests?.length ? { repoDigests: c.repoDigests } : {}), ...(c.imageVersion ? { version: c.imageVersion } : {}) });

/** A plain app (not a database, not a service, not one that is switched rather than tested alongside) whose container has to be up before its domains are judged. */
const needsReadyGate = (i: TakeoverItem): boolean => (i.kind === undefined || i.kind === "app") && !i.exclusive && !i.afterSwitch;

/** The same reading of a host (both statuses, both bodies and where it redirects to: a redirect that now goes elsewhere is another answer)? */
const sameProbe = (a: ProbeResult, b: ProbeResult): boolean => a.status === b.status && a.status2 === b.status2 && a.hash === b.hash && a.hash2 === b.hash2 && (a.location ?? null) === (b.location ?? null);

const emptyRollback = (): Rollback => ({ bindBefore: "public", proxyBefore: "unknown", darkStarted: false, exclusiveStopped: false, swapStarted: false });

/** Do these two lists hold the same names, whatever the order? */
const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");
const unprocessable = (code: string, extra: Record<string, unknown> = {}): UnprocessableEntityException => new UnprocessableEntityException({ statusCode: 422, message: code, code, ...extra });

/** The proxy states `inspectSourceProxy` can refuse with, as the codes the owner sees. */
const PROXY_REFUSAL: Record<string, string> = {
  "control-plane": "takeover_control_plane",
  absent: "takeover_proxy_absent",
  name: "takeover_proxy_identity",
  image: "takeover_proxy_identity",
  ports: "takeover_proxy_identity",
  unreadable: "takeover_proxy_unreadable",
};

const recorded = (i: TakeoverItem): RecordedCtr => {
  const c = i.container as NonNullable<TakeoverItem["container"]>;
  return { id: c.id, name: c.name, image: c.image };
};
const recordedFull = (i: TakeoverItem) => ({ ...recorded(i), ports: "", itemRef: i.itemRef });

/**
 * Take a server over in place (Coolify hub takeover, lane F), one app container at a time and the proxy last:
 *
 *  1. plan   - read what Coolify runs on the box (read-only) and which Tugra app each container belongs to,
 *  2. test   - adopt the image Coolify already built, start Tugra's copy next to it where the data allows, start Tugra's proxy with no
 *              published port, and test every domain by Host header against what Coolify answered (status and content hash),
 *  3. swap   - only when every test passed and the owner typed the server's name: apps that share data with Coolify's copy are switched
 *              (Coolify's stopped, Tugra's started on the same data), Coolify's certificates are put in place as a fallback, Coolify's
 *              proxy is stopped and Tugra's takes the ports; every domain is checked again,
 *  4. verify - for each domain the fallback is taken away and a NEW Let's Encrypt certificate is waited for; if it does not come the
 *              fallback goes back and the domain is not marked done,
 *  5. give back - one step reverses everything above: Tugra's copies stop, Coolify's containers and proxy start as they were.
 *
 * Nothing is built (unless the owner chose it for an app), copied or deleted. Team OWNER only, every action audited with counts and codes;
 * no environment value, key or certificate leaves the host. The Coolify containers, images and volumes are only stopped and started, never removed.
 */
@Injectable()
export class CoolifyInPlaceService implements InPlaceRunPort {
  private readonly active = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    @Inject(INPLACE_WORLD) private readonly world: InPlaceWorld,
  ) {}

  // ───────────────────────────── plan ─────────────────────────────

  async plan(userId: string, input: PlanInput, link: { runId?: string } = {}): Promise<TakeoverView> {
    const server = await this.world.server(input.serverId);
    if (!server) throw new NotFoundException("server-not-found");
    await this.requireOwner(userId, server.teamId);
    if (server.status !== "ONLINE") throw unprocessable("takeover_server_offline");
    if (!server.capabilities.includes("deploy")) throw unprocessable("takeover_capability");
    // A takeover that was only planned changed nothing on the box: planning again (say, with another rebuild choice) replaces it instead of
    // being refused because of it. A run's takeover is the run's: it is never replaced from here.
    if (!link.runId) {
      const replaced = await this.prisma.coolifyTakeover.deleteMany({ where: { serverId: server.id, status: "PLANNED", runId: null } });
      if (replaced.count > 0) await this.audit.log({ actor: userId, action: "coolify.takeover.replan", target: server.id, meta: { replaced: replaced.count } });
    }
    // the guided run that carries this takeover holds the server itself: it is not "another" holder
    if (await this.world.serverBusy(server.id, link.runId)) throw new ConflictException("takeover_server_busy");

    const opApps = await this.world.opApps(input.opId, server.teamId, server.id);
    if (!opApps) throw new NotFoundException("op-not-found");
    const opDbs = (await this.world.opDatabases(input.opId, server.teamId, server.id)) ?? [];
    const opSvcs = (await this.world.opServices(input.opId, server.teamId, server.id)) ?? [];
    if (opApps.length === 0 && opDbs.length === 0 && opSvcs.length === 0) throw unprocessable("takeover_no_apps");
    const known = new Set(opApps.map((a) => a.itemRef));
    for (const r of input.rebuild) if (!known.has(r)) throw unprocessable("takeover_unknown_item", { itemRef: r });

    const proxy = await inspectSourceProxy(this.host, server.id);
    if (!proxy.ok) throw unprocessable(PROXY_REFUSAL[proxy.code] ?? "takeover_proxy_identity", { reason: proxy.code });
    if (!proxy.snapshot.running) throw unprocessable("takeover_proxy_not_running");
    // Tugra's proxy is started with no published port for the test. If it already runs here on a real bind (behind a front proxy, say), restarting
    // it would take the apps it serves down, so the takeover does not start; a proxy that is already dark (bind none) is harmless to restart.
    if (await this.tugraProxyInUse(userId, server)) throw unprocessable("takeover_tugra_proxy_in_use");

    // a guided run carries the owner's rebuild choice from its start: an app that shares writable data with Coolify's copy cannot be built beside it,
    // so there the run keeps Coolify's image (marked, never silent) instead of failing after the owner already pressed start
    // the whole box, read once (best effort here: the switch reads it again and refuses when it cannot): the names a database answers to
    const census = await this.census(server.id);
    const items = await this.readItems(server.teamId, server.id, opApps, new Set(input.rebuild), opDbs, opSvcs, link.runId !== undefined, census);
    // what Coolify's proxy serves from its own files (routes to other services, certificates, the unknown-host answer): names and hosts only
    const proxyConfig = proxyConfigView(await this.run(server.id, buildProxyConfigReadScript(proxy.snapshot.containerId), parseProxyConfig, { hostNamespaces: true }));
    const doc: PlanDoc = { opId: input.opId, serverName: server.name, proxy: proxy.snapshot, proxyConfig };
    const row = await this.prisma.coolifyTakeover.create({
      data: {
        teamId: server.teamId,
        serverId: server.id,
        actorId: userId,
        ...(link.runId ? { runId: link.runId } : {}),
        status: "PLANNED",
        plan: doc as unknown as Prisma.InputJsonValue,
        rollback: emptyRollback() as unknown as Prisma.InputJsonValue,
        items: items as unknown as Prisma.InputJsonValue,
        giveBackAvailable: true,
      },
    });
    await this.audit.log({ actor: userId, action: "coolify.takeover.plan", target: row.id, meta: { serverId: server.id, ...(link.runId ? { runId: link.runId } : {}), apps: items.filter((i) => i.kind !== "database" && i.kind !== "service").length, databases: items.filter((i) => i.kind === "database").length, services: items.filter((i) => i.kind === "service").length, skipped: items.filter((i) => i.state === "skipped").length, rebuild: items.filter((i) => i.buildMode === "rebuild-verify").length } });
    return this.fresh((row as Row).id);
  }

  /**
   * Tugra's own proxy already publishes ports on this server (or cannot be asked): the dark start of the test would take what it serves down.
   * An app here locked to Cloudflare counts too, whatever the proxy's state: the dark proxy is reached only through Coolify's, so the lock
   * would refuse every visitor (a read that fails counts as in use).
   */
  private async tugraProxyInUse(userId: string, server: { id: string; proxyBind?: string }): Promise<boolean> {
    const locked = await this.world.lockedAppNames(server.id).catch(() => null);
    if (locked === null || locked.length > 0) return true;
    const tugraProxy = await this.world.proxyStatus(userId, server.id).catch(() => "unknown" as const);
    return server.proxyBind !== "none" && (tugraProxy === "running" || tugraProxy === "unknown");
  }

  /**
   * Why planning an in-place takeover of this server would be refused for a reason that is known before anything is made: another takeover or
   * run holds the server, or Tugra's own proxy already serves apps on it. Read-only. The guided-run campaign asks it before it creates a run, so
   * a refused wave is said at the placement and not at DEPLOY_DARK after the import already made its records. Null = nothing known against it.
   */
  async startRefusal(userId: string, serverId: string): Promise<"takeover_server_busy" | "takeover_tugra_proxy_in_use" | null> {
    const server = await this.world.server(serverId);
    if (!server) return null;
    if (await this.world.serverBusy(server.id)) return "takeover_server_busy";
    return (await this.tugraProxyInUse(userId, server)) ? "takeover_tugra_proxy_in_use" : null;
  }

  /** What Coolify runs for each app of the op, mapped to the Tugra app. Read-only on the host. Apps that cannot be taken over are kept, marked skipped, with the reasons. */
  private async readItems(teamId: string, serverId: string, apps: ReadonlyArray<{ appId: string; itemRef: string; containerPrefix?: string; commitSha?: string | null }>, rebuild: ReadonlySet<string>, dbs: ReadonlyArray<{ databaseId: string; itemRef: string }> = [], svcs: readonly OpService[] = [], declineExclusive = false, census: BoxCensus | null = null): Promise<TakeoverItem[]> {
    const withRef = [...apps.map((a) => ({ itemRef: a.itemRef, containerPrefix: a.containerPrefix })), ...dbs.map((d) => ({ itemRef: d.itemRef, containerPrefix: undefined })), ...svcs.map((x) => ({ itemRef: x.itemRef, containerPrefix: undefined }))].filter((a) => coolifyRefOf(a.itemRef));
    let found: ReturnType<typeof parseSourceInspect> = [];
    // what docker keeps starting again (its app or database crashes), or holds paused, is in use, not gone: it is left out under its own reason, so that the check before
    // the switch still counts what depends on it (`container_absent` says nothing runs there, and nothing is held back for that)
    const held = new Map<string, "container_restarting" | "container_paused">();
    const heldByName = new Map<string, "container_restarting" | "container_paused">();
    if (withRef.length > 0) {
      try {
        const targets = withRef.map((a) => ({ itemRef: a.itemRef, ...(a.containerPrefix ? { containerPrefix: a.containerPrefix } : {}) }));
        const r = await this.world.exec(serverId, buildSourceInspectScript(targets), HOST_T);
        const all = parseSourceInspect(r.output, targets);
        found = all.filter((c) => c.state === "running");
        for (const c of all) {
          if (c.state !== "restarting" && c.state !== "paused") continue;
          const why = c.state === "paused" ? "container_paused" : "container_restarting";
          held.set(c.itemRef, why);
          heldByName.set(c.name.replace(/^\//, ""), why);
        }
      } catch {
        throw unprocessable("takeover_host_unreadable");
      }
    }
    const byRef = new Map<string, typeof found>();
    for (const c of found) byRef.set(c.itemRef, [...(byRef.get(c.itemRef) ?? []), c]);
    const svcRefs = new Set(svcs.map((x) => x.itemRef));
    const single = [...byRef.entries()].flatMap(([ref, l]) => (l.length === 1 && !svcRefs.has(ref) ? [l[0]] : []));
    let detail = new Map<string, CtrDetail>();
    if (single.length > 0) {
      const r = await this.world.exec(serverId, buildContainerDetailScript(single.map((c) => ({ id: c.id, name: c.name, image: c.image }))), HOST_T);
      const parsed = parseContainerDetail(r.output, single.map((c) => c.id));
      if (!parsed) throw unprocessable("takeover_host_unreadable");
      detail = parsed;
    }

    const items: TakeoverItem[] = [];
    for (const a of apps) {
      let app = await this.world.app(a.appId);
      if (!app || app.teamId !== teamId || app.serverId !== serverId) continue;
      // the host folders Coolify's container mounts are on this same machine: the Tugra app takes them where they are (see bindsToCarry)
      const one = byRef.get(a.itemRef);
      const d0 = one && one.length === 1 ? detail.get(one[0].id) : undefined;
      const carry = d0 ? bindsToCarry(d0, app, acceptsHostMount) : null;
      if (carry) {
        await this.world.carryAppHostMounts(app.id, carry.hostMounts, carry.dropVolumePaths);
        app = (await this.world.app(a.appId)) ?? app;
      }
      const hosts = [...new Set(app.hosts.map((h) => h.trim().toLowerCase()).filter((h) => CUTOVER_HOSTNAME_RE.test(h)))];
      const base: TakeoverItem = {
        itemRef: a.itemRef,
        name: app.name,
        buildMode: rebuild.has(a.itemRef) ? "rebuild-verify" : "reuse-image",
        domains: hosts.map((host) => ({ host, ...(app.paths?.[host] && PROBE_PATH_RE.test(app.paths[host]) ? { path: app.paths[host] } : {}), tempCheck: "pending" as const, finalCheck: "pending" as const, cert: "pending" as const })),
        appId: app.id,
        uuid: coolifyRefOf(a.itemRef)?.uuid ?? "",
        ...(a.containerPrefix ? { containerPrefix: a.containerPrefix } : {}),
        commitSha: cleanCommit(a.commitSha),
        container: null,
        volumes: [],
        binds: 0,
        exclusive: false,
        adoptDeploymentId: null,
        adoptTag: null,
        rebuildDeploymentId: null,
        state: "planned",
        issues: [],
        baseline: {},
        fallbackSerial: {},
        fallbackAt: {},
        certAttempts: {},
      };
      const skip = (...issues: TakeoverItem["issues"]): void => {
        items.push({ ...base, state: "skipped", issues });
      };
      const list = byRef.get(a.itemRef) ?? [];
      if (list.length === 0) {
        skip(held.get(a.itemRef) ?? "container_absent");
        continue;
      }
      const d = list.length === 1 ? detail.get(list[0].id) : undefined;
      if (!d) {
        skip("container_changed");
        continue;
      }
      // Coolify's proxy also forwards TCP or UDP to it (custom labels): Tugra's app domains serve HTTP only, so that traffic would stop at the swap
      if (d.nonHttpRoute) {
        skip("app_route_unsupported");
        continue;
      }
      const m = mapMounts(d, app);
      if (m.issues.length > 0) {
        skip(...m.issues);
        continue;
      }
      let declined = false;
      if (rebuild.has(a.itemRef) && m.exclusive) {
        if (!declineExclusive) throw unprocessable("takeover_rebuild_needs_side_by_side", { itemRef: a.itemRef });
        declined = true;
      }
      // an app with no domain has nothing to probe, and a rebuild is built and started beside Coolify's copy: a worker would run twice. It reuses the image.
      if (rebuild.has(a.itemRef) && hosts.length === 0) declined = true;
      // the commit Coolify built, from its image tag (`<uuid>:<commit>`) when the plan carried none: the adopted deployment and SOURCE_COMMIT keep it
      const commitSha = base.commitSha ?? cleanCommit(commitOfImage(list[0].image, base.uuid));
      items.push({ ...base, commitSha, ...(hosts.length === 0 ? { ready: "pending" as const } : {}), ...(declined ? { buildMode: "reuse-image" as const, rebuildDeclined: true } : {}), container: { id: list[0].id, name: list[0].name, image: list[0].image, restart: d.restart, imageId: d.imageId, ...exactOf(d) }, volumes: m.volumes, binds: m.binds, ...(m.bindPaths.length ? { bindPaths: m.bindPaths } : {}), exclusive: m.exclusive });
    }
    const dbItems = await this.readDbItems(teamId, serverId, dbs, byRef, detail, held);
    items.push(...dbItems);
    items.push(...(await this.readServiceItems(teamId, serverId, svcs, byRef, held, heldByName)));
    await this.markAfterSwitch(items, census);
    return items;
  }

  /**
   * The databases the import created on the box, mapped to the containers Coolify runs for them. Always switched (their data is shared with
   * Coolify's container), never tested alongside. One that cannot be taken over is kept, marked skipped, with the reason.
   */
  private async readDbItems(teamId: string, serverId: string, dbs: ReadonlyArray<{ databaseId: string; itemRef: string }>, byRef: ReadonlyMap<string, Array<{ id: string; name: string; image: string }>>, detail: ReadonlyMap<string, CtrDetail>, held: ReadonlyMap<string, "container_restarting" | "container_paused">): Promise<TakeoverItem[]> {
    const out: TakeoverItem[] = [];
    for (const d of dbs) {
      const db = await this.world.database(d.databaseId);
      if (!db || db.teamId !== teamId || db.serverId !== serverId) continue;
      const base: TakeoverItem = {
        itemRef: d.itemRef,
        name: db.name,
        kind: "database",
        buildMode: "reuse-image",
        domains: [],
        appId: db.id,
        uuid: coolifyRefOf(d.itemRef)?.uuid ?? "",
        commitSha: null,
        container: null,
        volumes: [],
        binds: 0,
        exclusive: true,
        engine: db.engine,
        ...(db.hostPort ? { hostPort: db.hostPort } : {}),
        adoptDeploymentId: null,
        adoptTag: null,
        rebuildDeploymentId: null,
        state: "planned",
        issues: [],
        baseline: {},
        fallbackSerial: {},
        fallbackAt: {},
        certAttempts: {},
      };
      const skip = (issue: TakeoverItem["issues"][number]): void => {
        out.push({ ...base, state: "skipped", issues: [issue] });
      };
      if (!isFingerprintEngine(db.engine)) {
        skip("db_engine_unsupported");
        continue;
      }
      const list = byRef.get(d.itemRef) ?? [];
      if (list.length === 0) {
        skip(held.get(d.itemRef) ?? "container_absent");
        continue;
      }
      const dt = list.length === 1 ? detail.get(list[0].id) : undefined;
      if (!dt) {
        skip("container_changed");
        continue;
      }
      // a record an earlier takeover of this box already pinned to Coolify's exact image (its own local tag, kept after a give-back) is that image
      if (!sameImageRef(db.image, list[0].image) && db.image !== localExactRef("database", db.id, dt.imageId)) {
        skip("db_image_differs");
        continue;
      }
      const m = mapDbMounts(dt, db);
      if (m.issues.length > 0) {
        out.push({ ...base, state: "skipped", issues: m.issues });
        continue;
      }
      out.push({ ...base, verify: { level: checkLevelOf(db.engine), state: "pending" }, container: { id: list[0].id, name: list[0].name, image: list[0].image, restart: dt.restart, imageId: dt.imageId, ...exactOf(dt) }, volumes: m.volumes });
    }
    return out;
  }

  /**
   * The compose services the import created on the box, mapped to the containers Coolify runs for them. Every container of the service
   * becomes a member: a Tugra container of the compose app on the same image (checked by the image's id, not its tag), on the same data
   * (volumes and host folders aliased, no copy) and on the same network names. A service whose containers do not map one to one is left out
   * whole, with the reasons: switching half a stack would be worse than switching none. Read-only on the host.
   */
  private async readServiceItems(teamId: string, serverId: string, svcs: readonly OpService[], byRef: ReadonlyMap<string, Array<{ id: string; name: string; image: string }>>, held: ReadonlyMap<string, "container_restarting" | "container_paused">, heldByName: ReadonlyMap<string, "container_restarting" | "container_paused">): Promise<TakeoverItem[]> {
    const out: TakeoverItem[] = [];
    for (const s of svcs) {
      const svc = await this.world.service(s.appId);
      if (!svc || svc.teamId !== teamId || svc.serverId !== serverId) continue;
      const hosts = [...new Set(svc.hosts.map((h) => h.trim().toLowerCase()).filter((h) => CUTOVER_HOSTNAME_RE.test(h)))];
      const base: TakeoverItem = {
        itemRef: s.itemRef,
        name: svc.name,
        kind: "service",
        buildMode: "reuse-image",
        domains: hosts.map((host) => ({ host, tempCheck: "pending" as const, finalCheck: "pending" as const, cert: "pending" as const })),
        appId: svc.id,
        uuid: coolifyRefOf(s.itemRef)?.uuid ?? "",
        commitSha: null,
        container: null,
        volumes: [],
        binds: 0,
        exclusive: false,
        members: [],
        project: svc.project,
        adoptDeploymentId: null,
        adoptTag: null,
        rebuildDeploymentId: null,
        state: "planned",
        issues: [],
        baseline: {},
        fallbackSerial: {},
        fallbackAt: {},
        certAttempts: {},
      };
      const skip = (...issues: TakeoverItem["issues"]): void => {
        out.push({ ...base, state: "skipped", issues });
      };
      const compose = svc.usable ? parseServiceCompose(svc.composeFile) : null;
      if (!compose) {
        skip("service_compose_unsupported");
        continue;
      }
      const list = byRef.get(s.itemRef) ?? [];
      if (list.length === 0) {
        skip(held.get(s.itemRef) ?? "container_absent");
        continue;
      }
      let facts: ReturnType<typeof parseServiceDetail> = null;
      try {
        facts = parseServiceDetail((await this.world.exec(serverId, buildServiceDetailScript(list.map((c) => ({ id: c.id, name: c.name, image: c.image }))), HOST_T)).output, list);
      } catch {
        facts = null;
      }
      if (!facts) throw unprocessable("takeover_host_unreadable");
      if (list.some((c) => !facts?.has(c.id))) {
        skip("container_changed");
        continue;
      }
      // every container maps to a compose service of the Tugra app, once, and every compose service has its container
      const issues = new Set<TakeoverItem["issues"][number]>();
      const byService = new Map<string, ServiceCtrFacts[]>();
      for (const f of facts.values()) {
        if (!f.service || !(f.service in compose)) issues.add("service_member_unmapped");
        else byService.set(f.service, [...(byService.get(f.service) ?? []), f]);
      }
      for (const l of byService.values()) if (l.length > 1) issues.add("service_member_ambiguous");
      for (const k of Object.keys(compose)) if (!byService.has(k)) issues.add(heldByName.get(`${k}-${s.itemRef.split(":").pop()}`) ?? "service_member_absent"); // Coolify names a part `<compose service>-<service uuid>`
      if (issues.size > 0) {
        skip(...issues);
        continue;
      }
      const order = startOrder(compose);
      // the same image: the one the compose runs the service on must be, by id, the one Coolify's container runs
      const images = order.map((k) => compose[k].image);
      if (images.some((i) => i === null || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/.test(i))) {
        skip("service_image_differs");
        continue;
      }
      // the image of a container whose tag has moved on since (or that names no digest) is kept by a Tugra-owned local tag of its id at the test
      let exclusive = false;
      const members: ServiceMemberRecord[] = [];
      for (const k of order) {
        const f = (byService.get(k) as ServiceCtrFacts[])[0];
        const m = mapServiceMounts(f.mounts, compose[k], svc.composeVolumes);
        for (const i of m.issues) issues.add(i);
        if (m.exclusive || f.published > 0) exclusive = true; // shared writable data, or a host port the two copies would fight for
        const engine = engineOfImage(f.image);
        members.push({
          service: k,
          container: { id: f.id, name: f.name, image: f.image, restart: f.restart, imageId: f.imageId, ...exactOf(f) },
          composeImage: compose[k].image as string,
          volumes: m.volumes,
          binds: m.binds,
          ...(engine ? { engine } : {}),
          ready: "pending",
        });
      }
      const nets = mapNetworks(members.map((m) => ({ service: m.service, container: m.container, networks: (byService.get(m.service) as ServiceCtrFacts[])[0].networks })), svc.networks, base.uuid);
      for (const i of nets.issues) issues.add(i);
      // the domains Coolify's proxy routes to the containers (their labels say it; a Coolify service's own row can be empty): Tugra serves the same
      const routes = serviceRoutes(order.map((k) => ({ service: k, routes: (byService.get(k) as ServiceCtrFacts[])[0].routes })), svc.serviceDomains);
      for (const i of routes.issues) issues.add(i);
      const domains = [...new Set([...base.domains.map((d) => d.host), ...routes.hosts.filter((h) => CUTOVER_HOSTNAME_RE.test(h))])].map((host) => ({ host, tempCheck: "pending" as const, finalCheck: "pending" as const, cert: "pending" as const }));
      if (issues.size > 0) {
        out.push({ ...base, domains, state: "skipped", issues: [...issues] });
        continue;
      }
      out.push({ ...base, domains, members, exclusive, ...(sameNetworkRows(nets.rows, svc.networks) ? {} : { networksWanted: nets.rows }), ...(routes.wanted ? { routesWanted: routes.wanted } : {}) });
    }
    return out;
  }

  /**
   * Every way an app names a database: Tugra's container name, Coolify's uuid, the other names Coolify's container answers to on its networks, and the
   * host port it is published on (an app that reaches it by the server's address and the public port). One list for every judgement of the takeover.
   */
  private dbNeedles(dbs: TakeoverItem[], census: BoxCensus | null): string[] {
    return [
      ...new Set(
        dbs.flatMap((i) => {
          const ctr = census && i.container ? census.ctrs.find((c) => c.id === (i.container as NonNullable<TakeoverItem["container"]>).id) : undefined;
          return [dbContainerName({ id: i.appId }), ...(i.uuid ? [i.uuid] : []), ...(ctr ? aliasesOf(ctr) : []), ...(i.hostPort ? [`:${i.hostPort}`] : [])];
        }),
      ),
    ];
  }

  /**
   * Every way an app names a service: Coolify's uuid of it, the names of its containers, its compose service names and the other names its containers
   * answer to. A name shorter than 4 characters ("db", "web") is in too many values to say anything and is left out.
   */
  private serviceNeedles(svc: TakeoverItem, census: BoxCensus | null): string[] {
    const names = [
      ...(svc.uuid ? [svc.uuid] : []),
      ...(svc.members ?? []).flatMap((m) => {
        const ctr = census?.ctrs.find((c) => c.id === m.container.id);
        return [m.container.name, m.service, ...(ctr ? aliasesOf(ctr) : [])];
      }),
      ...(svc.networksWanted ?? []).flatMap((r) => r.aliases),
    ];
    return [...new Set(names.filter((n) => n.length >= 4))];
  }

  /** The apps (kept in the takeover) that talk to a service (kept in it), by the app's environment; an environment that cannot be read counts as talking to every one. */
  private async serviceLinks(items: TakeoverItem[], census: BoxCensus | null): Promise<Array<{ app: TakeoverItem; svcs: TakeoverItem[] }>> {
    const svcs = items.filter((i) => i.kind === "service" && i.state !== "skipped");
    if (svcs.length === 0) return [];
    const out: Array<{ app: TakeoverItem; svcs: TakeoverItem[] }> = [];
    for (const app of items.filter((i) => i.kind !== "database" && i.kind !== "service" && i.state !== "skipped")) {
      const hit: TakeoverItem[] = [];
      for (const svc of svcs) if ((await this.world.appMentions(app.appId, this.serviceNeedles(svc, census))) !== false) hit.push(svc);
      if (hit.length > 0) out.push({ app, svcs: hit });
    }
    return out;
  }

  /** The user networks Tugra's copy of these services sits on (the rows the takeover applies at the switch, or the ones the service already has): where their names resolve. */
  private async serviceNetworkNames(svcs: readonly TakeoverItem[]): Promise<string[]> {
    const names = new Set<string>();
    for (const svc of svcs) {
      const rows = svc.networksWanted ?? (await this.world.service(svc.appId).catch(() => null))?.networks ?? [];
      for (const r of rows) if (r.network !== APPS_NETWORK && isUserNetworkNameAllowed(r.network)) names.add(r.network);
    }
    return [...names];
  }

  /**
   * On Coolify an app and a service meet on Coolify's shared network, which is not carried: under Tugra a service sits on its own networks and the
   * app on the proxy's. So an app that talks to a service joins the service's networks, through its own record (config only: its container is made
   * from the record when it starts, at the test beside Coolify's copy or at the switch). What it had is recorded BEFORE the change and put back by
   * the give-back. An app that cannot take networks is left alone: the box judgement names it.
   */
  private async joinServiceNets(userId: string, row: Row, items: TakeoverItem[], census: BoxCensus | null): Promise<void> {
    for (const { app, svcs } of await this.serviceLinks(items, census)) {
      const want = await this.serviceNetworkNames(svcs);
      if (want.length === 0) continue;
      const cur = await this.world.appNetworks(app.appId).catch(() => null);
      if (!cur?.settable) continue;
      const next = [...new Set([...cur.networks, ...want])];
      if (next.length === cur.networks.length) continue;
      if (app.networksPrior === undefined) {
        app.networksPrior = cur.networks;
        await this.saveItems(row.id, items);
      }
      try {
        await this.world.setAppNetworks(userId, app.appId, next);
      } catch {
        // a refusal that changed nothing leaves nothing to put back; the box judgement names the app
        if (sameSet((await this.world.appNetworks(app.appId).catch(() => null))?.networks ?? [], app.networksPrior)) {
          delete app.networksPrior;
          await this.saveItems(row.id, items);
        }
      }
    }
  }

  /**
   * The apps (kept in the takeover, classic or not) that reach a database taken over in place by a NAME (Tugra's container name, Coolify's uuid, the
   * other names Coolify's container answered to). In place such a database keeps those names only on the server's database network, so the app must be
   * on it. An app that reaches it by the server's address and the public port does not need it; an environment that cannot be read is judged elsewhere.
   */
  private async dbNameUsers(items: TakeoverItem[], census: BoxCensus | null): Promise<TakeoverItem[]> {
    const dbs = items.filter((i) => i.kind === "database" && i.state !== "skipped");
    if (dbs.length === 0) return [];
    const names = this.dbNeedles(dbs, census).filter((n) => !n.startsWith(":"));
    const out: TakeoverItem[] = [];
    for (const app of items.filter((i) => (i.kind === undefined || i.kind === "app") && i.state !== "skipped")) {
      if ((await this.world.appMentions(app.appId, names)) === true) out.push(app);
    }
    return out;
  }

  /**
   * An app that reaches a database by name joins the database network through its own record, before its copy is made (the env remap links it; this
   * also covers a run whose remap was applied before that, or an app the remap could not link). What it had is recorded BEFORE the change and taken
   * back by the give-back. An app that cannot take the network is left alone: the box judgement names it.
   */
  private async joinDbNet(userId: string, row: Row, items: TakeoverItem[], census: BoxCensus | null): Promise<void> {
    for (const app of await this.dbNameUsers(items, census)) {
      const cur = await this.world.appDbNetwork(app.appId).catch(() => null);
      if (!cur || cur.on || !cur.settable) continue;
      if (app.dbNetworkPrior === undefined) {
        app.dbNetworkPrior = false;
        await this.saveItems(row.id, items);
      }
      try {
        await this.world.setAppDbNetwork(userId, app.appId, true);
      } catch {
        // a refusal that changed nothing leaves nothing to take back; the box judgement names the app
        if ((await this.world.appDbNetwork(app.appId).catch(() => null))?.on !== true) {
          delete app.dbNetworkPrior;
          await this.saveItems(row.id, items);
        }
      }
    }
  }

  /**
   * An app that talks to a database that is taken over cannot be tested alongside: the database is not there for Tugra's copy until the
   * switch. Judged from the app's environment (names only, never values kept); an environment that cannot be read counts as talking to it.
   */
  private async markAfterSwitch(items: TakeoverItem[], census: BoxCensus | null = null): Promise<void> {
    // an app or a service with no domain (a worker, a cron runner, a bot) is never started beside Coolify's copy: it would run twice, and what it does
    // (jobs, messages) would be done twice. It is stopped on Coolify's side and started under Tugra at the switch, like one that talks to a switched database.
    for (const i of items) {
      if (i.kind !== "database" && i.state !== "skipped" && !i.exclusive && i.domains.length === 0) {
        i.afterSwitch = true;
        i.switchReason = "no_domain";
      }
    }
    const dbs = items.filter((i) => i.kind === "database" && i.state !== "skipped");
    if (dbs.length > 0) {
      const needles = this.dbNeedles(dbs, census);
      for (const i of items) {
        if (i.kind === "database" || i.state === "skipped" || i.exclusive || i.afterSwitch) continue;
        const m = await this.world.appMentions(i.appId, needles);
        if (m !== false) {
          i.afterSwitch = true;
          i.switchReason = "database";
        }
      }
    }
    // the same for a service that is switched (it shares data with Coolify's copy, or has no domain): it is not there for Tugra's copy of an app until
    // the switch, so an app that talks to it is started after it
    const svcs = items.filter((i) => i.kind === "service" && i.state !== "skipped" && (i.exclusive || i.afterSwitch));
    for (const svc of svcs) {
      const needles = this.serviceNeedles(svc, census);
      for (const i of items) {
        if (i.kind === "database" || i.kind === "service" || i.state === "skipped" || i.exclusive || i.afterSwitch) continue;
        if ((await this.world.appMentions(i.appId, needles)) !== false) {
          i.afterSwitch = true;
          i.switchReason = "service";
        }
      }
    }
    // an app that does work on its own besides answering requests (a queue, a scheduler, a mailer: told by the NAMES of its variables) is never run next to
    // Coolify's copy either: the work would be done twice. It is switched, and checked right after the switch.
    for (const i of items) {
      if (i.kind === "database" || i.state === "skipped" || i.exclusive || i.afterSwitch || !this.world.appEnvKeys) continue;
      const keys = await this.world.appEnvKeys(i.appId).catch(() => null);
      if (keys === null || hasBackgroundSignal(keys)) {
        i.afterSwitch = true;
        i.switchReason = "background";
      }
    }
  }

  // ───────────────────────────── test ─────────────────────────────

  /** Coolify's proxy files, read now and kept on the plan: a file added, fixed or removed since the last read counts at every test and at the switch. */
  private async readProxyConfig(row: Row, serverId: string): Promise<TakeoverProxyConfigView> {
    const pc = proxyConfigView(await this.run(serverId, buildProxyConfigReadScript(this.planOf(row).proxy.containerId), parseProxyConfig, { hostNamespaces: true }));
    await this.prisma.coolifyTakeover.update({ where: { id: row.id }, data: { plan: { ...this.planOf(row), proxyConfig: pc } as unknown as Prisma.InputJsonValue } });
    (row.plan as unknown as PlanDoc).proxyConfig = pc;
    return pc;
  }

  /**
   * Prepare Tugra's side and test it. Idempotent: it may be pressed again after a fix. Nothing on the box's public ports changes: Tugra's
   * proxy is started with no published port and answers on its own bridge address. A takeover that failed before the swap is tested again from here.
   */
  async test(userId: string, id: string): Promise<TakeoverView> {
    return this.testRow(userId, id, false);
  }

  /** `viaRun`: the guided run that carries the takeover is the caller (the standalone endpoint refuses a takeover a live run drives). */
  private async testRow(userId: string, id: string, viaRun: boolean): Promise<TakeoverView> {
    return this.exclusive(id, async () => {
      const { row, server } = await this.acting(userId, id);
      if (!viaRun) await this.requireStandalone(row);
      this.requireTransition(row.status, "TESTING");
      if (portsOwnedByTugra(row)) throw new ConflictException("takeover_already_swapped");
      const items = this.itemsOf(row);
      if (items.some((i) => i.state === "given-back")) throw new ConflictException("takeover_plan_again"); // it was reversed: plan a new one
      // Coolify redeployed an app since the plan (the owner keeps pushing): the containers the plan recorded are gone, every later test would read them
      // as unreadable and skip the app forever. A guided run puts the takeover back and plans again (runPrepare); this endpoint says so, before touching anything
      if (!viaRun && (await this.sourceRedeployed(row.serverId, items))) throw new ConflictException({ statusCode: 409, message: "takeover_source_redeployed", code: "takeover_source_redeployed" });
      const rb = this.rollbackOf(row);
      // The test begins by taking back what an earlier test passed, in ONE write with the marker that a test is open: if this one is interrupted (a
      // refusal, an error, the hub restarting) no old pass is left standing for the switch, and a test that completes writes its verdicts and its
      // failure code together
      const resume = rb.testPartial === true; // the last call ran out of time before every host was settled: this one goes on from there
      rb.testOpen = true;
      rb.testDone = false;
      for (const i of items) for (const d of i.domains) if (d.tempCheck === "ok") d.tempCheck = "pending";
      await this.prisma.coolifyTakeover.update({ where: { id: row.id }, data: { status: "TESTING", failureCode: null, items: items as unknown as Prisma.InputJsonValue, rollback: rb as unknown as Prisma.InputJsonValue } });
      row.status = "TESTING";

      if (!rb.darkStarted) {
        // recorded before the effect: whatever happens next, the give-back knows what the proxy was
        rb.bindBefore = server.proxyBind;
        rb.proxyBefore = await this.world.proxyStatus(userId, server.id).catch(() => "unknown" as const);
        await this.saveRollback(row.id, rb);
        await this.world.setProxyBind(server.id, "none");
        await this.world.startProxy(userId, server.id);
        rb.darkStarted = true;
        await this.saveRollback(row.id, rb);
      }

      // the proxy Coolify runs now: one recreated since the plan (an update, the owner) has another id, and the switch refuses until a test took it over
      const proxyNow = await inspectSourceProxy(this.host, server.id);
      if (proxyNow.ok && proxyNow.snapshot.running && proxyNow.snapshot.containerId !== this.planOf(row).proxy.containerId) {
        await this.prisma.coolifyTakeover.update({ where: { id: row.id }, data: { plan: { ...this.planOf(row), proxy: proxyNow.snapshot } as unknown as Prisma.InputJsonValue } });
        (row.plan as unknown as PlanDoc).proxy = proxyNow.snapshot;
      }
      // what Coolify's proxy serves from its own files, as it is now: a read kept from the plan would judge a file the owner has fixed or removed since
      await this.readProxyConfig(row, server.id);

      // "Try again" after a fix: an item that was left out for a cause the owner can fix (a login that could not be read or set, settings that could
      // not be carried, a yardstick or a data alias that could not be made) is looked at again from the start, with nothing of the old attempt kept
      if (this.replanFixable(items)) await this.saveItems(row.id, items);
      // who talks to each database RIGHT NOW (live sessions, by address): an app found among them is never run next to Coolify's copy, whatever its
      // environment says (a host address and a public port, a name built at run time); one already running alongside is stopped first
      const look = await this.look(server.id, items);
      await this.markClients(userId, row, items, look);
      // an app prepared by an earlier test is compared with Coolify's container again: its record may lack what this hub carries now
      await this.realignPrepared(userId, row, items);
      // an app that talks to a service is put on the service's network before its copy is made (see joinServiceNets)
      await this.joinServiceNets(userId, row, items, look.census);
      // and an app that reaches a database by name is put on the database network (see joinDbNet)
      await this.joinDbNet(userId, row, items, look.census);
      let failure: TakeoverFailureCode | null;
      try {
        for (const item of items) {
          // the page says which item the test is on: a database's login is aligned first, an app is started beside Coolify
          if (item.state === "planned") await this.setPhase(row.id, item.kind === "database" ? "aligning" : "starting", { name: item.name });
          if (item.state === "planned") await this.prepare(userId, row, items, item);
        }
        // what on the box the switch would leave without its address or its database, found now (and again right before the switch)
        await this.judgeBox(row, items, look, await this.settingsApi(row));
        // an environment that names another project's resource blocks the test, by name
        await this.guardEnv(userId, row, items);
        const live = items.filter((i) => i.state !== "skipped");
        await this.setPhase(row.id, "testing", { count: domainsOf(live).length });
        failure = await this.measure(server.id, live, resume);
      } finally {
        await this.setPhase(row.id, null);
      }
      const active = items.filter((i) => i.state !== "skipped");
      rb.testOpen = false;
      rb.testDone = true;
      // undecided: a domain still waiting for its answer, or any routed domain (an app that starts at the switch included) whose Coolify answer was not read
      rb.testPartial = active.some((i) => (!i.exclusive && !i.afterSwitch && i.domains.some((d) => d.tempCheck === "pending")) || (i.state === "prepared" && i.domains.some((d) => !hasBaseline(i, d.host))));
      await this.prisma.coolifyTakeover.update({ where: { id: row.id }, data: { items: items as unknown as Prisma.InputJsonValue, failureCode: failure, rollback: rb as unknown as Prisma.InputJsonValue } });
      await this.audit.log({ actor: userId, action: "coolify.takeover.test", target: row.id, meta: { apps: active.length, ready: active.filter((i) => i.state === "prepared").length, domains: domainsOf(items).length, failure } });
      return this.fresh(row.id);
    });
  }

  /**
   * Is a container the plan recorded no longer the one Coolify runs (a push deploy or a Redeploy replaced it, or it was removed)? Read the way the
   * switch reads them (identity of id, name and image). Only for a takeover nothing of which is switched. A host that cannot be read is not "gone".
   */
  private async sourceRedeployed(serverId: string, items: TakeoverItem[]): Promise<boolean> {
    const recorded = items.filter((i) => i.state !== "given-back" && hasCtrs(i)).flatMap((i) => ctrsOf(i));
    if (recorded.length === 0) return false;
    const here = await this.run(serverId, buildContainerDetailScript(recorded.map((c) => ({ id: c.id, name: c.name, image: c.image }))), (o) => parseContainerDetail(o, recorded.map((c) => c.id)));
    if (!here) throw unprocessable("takeover_host_unreadable");
    return recorded.some((c) => !here.has(c.id));
  }

  /** An app Tugra can make from Coolify's image: the ones whose record is compared with Coolify's container (a build runs with its own settings). */
  private realignable = (i: TakeoverItem): boolean => i.kind !== "database" && i.kind !== "service" && i.buildMode === "reuse-image" && i.state === "prepared";

  /**
   * Every prepared app is made to run like Coolify's container again at each test (idempotent: nothing differs, nothing is read or written). A record that
   * was prepared by an earlier hub lacks what this one carries (the variables Coolify's deploy added, ...), and an app that starts at the switch is
   * otherwise first compared when Coolify's containers are already stopped. A copy that runs beside Coolify's is stopped and made again from the new
   * record; one that starts at the switch has no container yet, the record carries it; one that cannot be aligned is left out, by name.
   */
  private async realignPrepared(userId: string, row: Row, items: TakeoverItem[]): Promise<void> {
    const save = () => this.saveItems(row.id, items);
    let dirty = false;
    for (const item of items.filter(this.realignable)) {
      const rt = await this.alignAppRuntime(userId, row, item);
      if (rt.state === "same" && !rt.changed) continue;
      dirty = true;
      if (item.startedAt) {
        await this.world.stopApp(userId, item.appId);
        delete item.startedAt;
        delete item.readyAt;
      }
      if (rt.state !== "same") {
        await this.runtimeSkip(item, rt, save);
        continue;
      }
      if (item.exclusive || item.afterSwitch) continue; // no container yet: the record carries it
      item.state = "planned";
      delete item.spec;
      for (const d of item.domains) {
        d.tempCheck = "pending";
        delete d.check;
      }
    }
    if (dirty) await save();
  }

  /**
   * Keep the exact image the source runs in the record the import created (see `InPlaceWorld.pinExact`), BEFORE anything of the item is
   * aliased or started, so nothing Tugra starts later can run a newer image than the source runs. Tugra runs every item on the EXACT image id
   * Coolify's container runs: the registry's own pin (`repo:tag@sha256:...`) when the image names one digest AND its tag still resolves to that
   * very image on the box; otherwise (no single digest, or the tag has moved on to a newer image since the container started) the image id gets a
   * Tugra-owned local tag (`localhost/tugra-exact/<kind>-<id>:<12 hex>`) and the record is written with that tag. `null` when it is kept (or nothing was to
   * be kept: a host that reported nothing, a world that cannot pin); `prepare_failed` when the record cannot take the image or the write failed
   * (the item is then left on Coolify, never started on whatever its record says); `image_pin_failed` when the local tag could not be made.
   */
  private async keepExactImages(userId: string, row: Row, items: TakeoverItem[], item: TakeoverItem): Promise<"prepare_failed" | "image_pin_failed" | null> {
    if (!this.world.pinExact) return null;
    try {
      const kind: LocalExactKind = item.kind === "database" ? "database" : item.kind === "service" ? "service" : "app";
      type Entry = { service?: string; ctr: NonNullable<TakeoverItem["container"]>; tagRef: string; local?: string };
      const entries: Entry[] = item.kind === "service" ? (item.members ?? []).map((m) => ({ service: m.service, ctr: m.container, tagRef: m.composeImage })) : item.container ? [{ ctr: item.container, tagRef: item.container.image }] : [];
      let wantLocal = entries.length > 0;
      if (kind === "app") {
        // an app Coolify built from git runs its adopted image (Tugra's own tag of it) and its record builds from git: there is no image to name
        const app = await this.world.app(item.appId);
        if ((app?.source !== undefined && app.source !== "IMAGE") || !!commitOfImage(item.container?.image ?? "", item.uuid)) wantLocal = false;
      }
      if (wantLocal) {
        const refs = [...new Set(entries.map((e) => e.tagRef).filter((r) => TAG_REF_RE.test(r)))];
        const ids = refs.length > 0 ? await this.run(row.serverId, buildImageIdsScript(refs), (o) => parseImageIds(o, refs)) : new Map<string, string>();
        if (!ids) return "prepare_failed";
        for (const e of entries) {
          if (isDigestPinned(e.ctr.image)) continue; // already an exact ref
          const digest = exactImageFor(e.ctr.image, e.ctr.repoDigests, e.ctr.imageVersion);
          // the registry's pin names the image the TAG resolves to: one digest, and the tag still resolves to the container's own image
          // (a tag the host cannot be asked about is not a moved one the registry pin could not name: no digest then means a local tag, never "unpinned")
          if (digest && (!TAG_REF_RE.test(e.tagRef) || ids.get(e.tagRef) === e.ctr.imageId)) continue;
          const ref = localExactRef(kind, item.appId, e.ctr.imageId);
          if (!ref) return "image_pin_failed";
          e.local = ref;
        }
        const tags = [...new Map(entries.filter((e) => e.local).map((e) => [e.local as string, { id: e.ctr.imageId, tag: e.local as string }])).values()];
        if (tags.length > 0) {
          // recorded BEFORE they are made: a tag made by a script that then fails (one of several, an unreadable answer) or a record that refuses
          // later is still one the give-back removes (it only ever takes a name that names that very image id)
          item.localTags = [...new Map([...(item.localTags ?? []), ...tags].map((t) => [t.tag, t])).values()];
          const side = this.sideOf(await this.rowOf(row.id));
          side.localTags = [...new Map([...side.localTags, ...tags].map((t) => [t.tag, t])).values()];
          await this.saveSide(row.id, side);
          const res = await this.run(row.serverId, buildLocalTagScript(tags), (o) => parseLocalTags(o, tags));
          if (!res || tags.some((t) => res.get(t.tag) !== "ok")) return "image_pin_failed";
        }
      }
      const withLocal = (c: Entry): Record<string, unknown> => ({ ...exactParts(c.ctr), ...(c.local ? { local: c.local } : {}) });
      const target: PinExactTarget =
        item.kind === "service"
          ? { kind: "service", id: item.appId, members: entries.map((e) => ({ service: e.service as string, image: e.ctr.image, ...withLocal(e) })) }
          : { kind, id: item.appId, image: entries[0]?.ctr.image ?? "", ...(entries[0] ? withLocal(entries[0]) : {}) } as PinExactTarget;
      if (entries.length === 0 && item.kind !== "service") return null;
      if ((await this.world.pinExact(userId, target)) === "refused") return "prepare_failed";
      const kept = entries.filter((e) => e.local);
      if (kept.length > 0) {
        const version = kept.length === 1 ? kept[0].ctr.imageVersion : undefined;
        item.exactImage = { via: "local", ...(version && /^[A-Za-z0-9][A-Za-z0-9._+~-]{0,63}$/.test(version) ? { version } : {}), ...(item.kind === "service" ? { members: kept.map((e) => e.service as string) } : {}) };
      } else delete item.exactImage;
      await this.saveItems(row.id, items);
      return null;
    } catch {
      return "prepare_failed";
    }
  }

  /** Adopt the image, alias the volumes and, when the data allows it, start Tugra's copy. A failure marks the app skipped with its reason; the rest go on. */
  private async prepare(userId: string, row: Row, items: TakeoverItem[], item: TakeoverItem): Promise<void> {
    const serverId = row.serverId;
    const save = () => this.saveItems(row.id, items);
    const skip = async (issue: TakeoverItem["issues"][number]): Promise<void> => {
      item.state = "skipped";
      item.issues = [...new Set([...item.issues, issue])];
      await save();
    };

    if (item.kind === "database") return this.prepareDb(row, items, item);
    if (item.kind === "service") return this.prepareService(userId, row, items, item);

    if (item.buildMode === "rebuild-verify") {
      if (!item.rebuildDeploymentId) {
        // Tugra's own build runs with the settings of Coolify's container too (its ulimits, capabilities, tmpfs, ...)
        const rt = await this.alignAppRuntime(userId, row, item);
        if (rt.state !== "same") return this.runtimeSkip(item, rt, save);
        item.rebuildDeploymentId = (await this.world.rebuild(userId, item.appId)).deploymentId;
        await save();
        return; // building: the next test reads how it went
      }
      const st = await this.world.deployState(item.rebuildDeploymentId);
      if (st === "FAILED") return skip("rebuild_failed");
      if (st === "SUCCESS") {
        item.state = "prepared";
        item.startedAt = this.world.now().toISOString();
        await save();
      }
      return;
    }

    const ctr = item.container;
    if (!ctr) return skip("container_absent");
    if (!item.adoptDeploymentId) {
      item.adoptDeploymentId = await this.world.createAdoptDeployment(item.appId, item.commitSha);
      item.adoptTag = adoptTagFor(item.appId, item.adoptDeploymentId);
      await save();
    }
    // by the id of the image the container RUNS, never by its tag's text: a tag that has moved on since names a newer image, and Tugra's copy would start on that one
    const adoptFrom = /^sha256:[0-9a-f]{64}$/.test(ctr.imageId) ? ctr.imageId : ctr.image;
    const adopt = await this.run(serverId, buildAdoptImageScript({ image: adoptFrom, tag: item.adoptTag as string }), parseAdopt);
    if (adopt !== "ok") {
      await this.world.dropAdoptDeployment(item.adoptDeploymentId).catch(() => undefined);
      item.adoptDeploymentId = null;
      item.adoptTag = null;
      return skip(adopt === "missing" ? "image_missing" : "adopt_failed");
    }
    const keptApp = await this.keepExactImages(userId, row, items, item);
    if (keptApp) return skip(keptApp);
    if (!(await this.pinImages(row, item, this.imageIdsOf(item)))) return skip("image_pin_failed");
    if (item.volumes.length > 0) {
      const targets = item.volumes.map((v) => v.to);
      const res = await this.run(serverId, buildVolumeAliasScript(item.volumes), (o) => parseAlias(o, targets));
      if (!res) return skip("volume_alias_failed");
      for (const t of targets) {
        const r = res.get(t);
        if (r === "foreign") return skip("volume_alias_foreign");
        if (r !== "created" && r !== "present") return skip("volume_alias_failed");
      }
      if (!(await this.pinVolumes(row, item, item.volumes.map((v) => v.from)))) return skip("volume_pin_failed");
    }
    // what Coolify's container runs with beyond the app's record is recorded on it first, so Tugra's container is created with exactly that
    const rt = await this.alignAppRuntime(userId, row, item);
    if (rt.state !== "same") return this.runtimeSkip(item, rt, save);
    // a copy the box has no memory for beside Coolify's container is not started next to it: it is switched instead (see inplace-memory.ts)
    // (only before its copy was started: a retried step must not count the copy's own memory against it)
    if (!item.exclusive && !item.afterSwitch && !item.startedAt && !(await this.copyFitsBeside(serverId, [ctr.id]))) {
      item.afterSwitch = true;
      item.switchReason = "memory";
    }
    // an app that shares data, or that talks to a database taken over with it, starts at the switch (the database is not there before)
    if (!item.exclusive && !item.afterSwitch) {
      const r = await this.world.runAdopted(userId, item.appId, item.adoptDeploymentId);
      if (!r.ok) return skip("prepare_failed");
      // once it runs, it is read back next to Coolify's and compared field by field: one that runs differently is stopped and left out, by name
      if (this.world.alignAppRunCarry) {
        const d = await this.appRuntimeCheck(serverId, item);
        if (!d || d.length > 0) {
          await this.world.stopApp(userId, item.appId).catch(() => undefined);
          return this.runtimeSkip(item, d ? { state: "unaligned", flags: d } : { state: "unreadable" }, save);
        }
        item.spec = { state: "same" };
      }
      item.startedAt = this.world.now().toISOString();
    }
    item.state = "prepared";
    await save();
  }

  /** Free memory on the box for a copy that uses what Coolify's container uses now; a box or a container that cannot be read is judged as before. */
  private async copyFitsBeside(serverId: string, containerIds: readonly string[]): Promise<boolean> {
    const read = await this.run(serverId, buildMemoryReadScript(containerIds), (o) => parseMemoryRead(o, containerIds));
    return copyFits(read) !== false;
  }

  /** The apps that talk to a service switched during the test (see prepareService): switched too, a copy running alongside stopped. */
  private async switchServiceDependents(userId: string, items: TakeoverItem[], svc: TakeoverItem): Promise<void> {
    const needles = this.serviceNeedles(svc, null);
    for (const i of items) {
      if (i.kind === "database" || i.kind === "service" || i.state === "skipped" || i.exclusive || i.afterSwitch) continue;
      if ((await this.world.appMentions(i.appId, needles)) === false) continue;
      if (i.state === "prepared" && i.startedAt) await this.world.stopApp(userId, i.appId).catch(() => undefined);
      i.afterSwitch = true;
      i.switchReason = "service";
      delete i.startedAt;
      delete i.readyAt;
      for (const d of i.domains) d.tempCheck = "pending";
    }
  }

  /**
   * A database: its Coolify volumes become aliases of the Tugra database's own volumes (no copy), and what Coolify's running container shows
   * is read once as the yardstick of the check after the switch. A database that cannot be read the way its engine is checked stays out: a
   * switch nobody could verify would be a guess.
   */
  private async prepareDb(row: Row, items: TakeoverItem[], item: TakeoverItem): Promise<void> {
    const save = () => this.saveItems(row.id, items);
    const skip = async (issue: TakeoverItem["issues"][number]): Promise<void> => {
      item.state = "skipped";
      item.issues = [...new Set([...item.issues, issue])];
      await save();
    };
    const ctr = item.container;
    if (!ctr || !isFingerprintEngine(item.engine ?? "")) return skip("container_absent");
    const keptDb = await this.keepExactImages(row.actorId, row, items, item);
    if (keptDb) return skip(keptDb);
    if (!(await this.pinImages(row, item, this.imageIdsOf(item)))) return skip("image_pin_failed");
    if (item.volumes.length > 0) {
      const targets = item.volumes.map((v) => v.to);
      const res = await this.run(row.serverId, buildVolumeAliasScript(item.volumes), (o) => parseAlias(o, targets));
      if (!res) return skip("volume_alias_failed");
      for (const t of targets) {
        const r = res.get(t);
        if (r === "foreign") return skip("volume_alias_foreign");
        if (r !== "created" && r !== "present") return skip("volume_alias_failed");
      }
      if (!(await this.pinVolumes(row, item, item.volumes.map((v) => v.from)))) return skip("volume_pin_failed");
    }
    // the login first, before anything is read as a yardstick: Tugra's record must start its container with the login Coolify's has
    const login = await this.alignLogin(row.actorId, row, item);
    item.login = login.state === "same" ? { state: "same", ...(login.fields?.length ? { fields: login.fields } : {}) } : login.state === "unreadable" ? { state: "unreadable" } : { state: "differs", ...(login.fields?.length ? { fields: login.fields } : {}) };
    if (login.state === "unreadable") return skip("db_login_unreadable");
    if (login.state === "unaligned") return skip("db_login_unaligned");
    // then what Coolify's container runs: Tugra's container is created with exactly that command and settings, whatever its record can express
    const spec = await this.alignSpec(row.actorId, row, item);
    item.spec = spec.state === "same" ? { state: "same" } : spec.state === "unreadable" ? { state: "unreadable" } : { state: "differs", ...(spec.flags?.length ? { flags: spec.flags } : {}) };
    if (spec.state === "unreadable") return skip("db_spec_unreadable");
    if (spec.state === "unaligned") return skip("db_spec_unaligned");
    if (!item.dbBefore) {
      const fps = await this.fingerprint(row.serverId, [{ engine: item.engine as DbTarget["engine"], ref: { kind: "recorded", ctr: recorded(item) } }], DB_READY_SECS_RUNNING);
      const fp = fps?.get(ctr.id);
      if (!fp || fp.state !== "ok") {
        item.verify = { level: checkLevelOf(item.engine as DbTarget["engine"]), state: "failed", reason: dbBeforeReason(fp) };
        return skip("db_verify_failed");
      }
      item.dbBefore = fp;
    }
    item.state = "prepared";
    await save();
  }

  /**
   * A service: the images are checked to still be the ones Coolify's containers run (by id), the volumes and host folders of every container
   * become the compose app's volumes (no copy), what a database-like container shows is read once as the yardstick, and the compose stack is
   * adopted as a deployment so the rollback path can run it. A service that shares no writable data and publishes no host port runs alongside
   * Coolify's and is checked to be up; one that does is started at the switch. A failure marks the service skipped with its reason.
   */
  private async prepareService(userId: string, row: Row, items: TakeoverItem[], item: TakeoverItem): Promise<void> {
    const serverId = row.serverId;
    const members = item.members ?? [];
    const save = () => this.saveItems(row.id, items);
    const skip = async (issue: TakeoverItem["issues"][number]): Promise<void> => {
      item.state = "skipped";
      item.issues = [...new Set([...item.issues, issue])];
      await save();
    };
    if (members.length === 0 || !item.project) return skip("container_absent");

    // 1. the exact images the containers run, by id: a tag that has moved on since (or an image with no digest) gets a Tugra-owned local tag of the
    // image the container runs, and the stored compose runs that, so a later redeploy never pulls a newer one
    const keptSvc = await this.keepExactImages(userId, row, items, item);
    if (keptSvc) return skip(keptSvc);
    if (!(await this.pinImages(row, item, this.imageIdsOf(item)))) return skip("image_pin_failed");

    // the keys and passwords Coolify's containers run with: the record starts the service with the same, or the service stays out, by name
    const env = await this.alignServiceEnv(userId, row, item);
    if (env.state !== "same") {
      item.spec = env.state === "unreadable" ? { state: "unreadable" } : { state: "differs", ...(env.flags?.length ? { flags: env.flags.slice(0, 20) } : {}) };
      return skip(env.state === "unreadable" ? "service_env_unreadable" : "service_env_differs");
    }

    // the domains Coolify's proxy routes to the service: the record routes the same ones (what it had is kept BEFORE the change, to put back)
    if (item.routesWanted) {
      if (item.routesBefore === undefined) {
        item.routesBefore = (await this.world.service(item.appId))?.serviceDomains ?? [];
        await save();
      }
      try {
        await this.world.setServiceDomains(userId, item.appId, item.routesWanted);
      } catch {
        return skip("service_route_refused");
      }
    }

    // 2. the data: every volume and folder of every container, aliased
    const byTarget = new Map<string, ServiceVolumeAlias>();
    for (const m of members) {
      for (const v of m.volumes) byTarget.set(v.to, { kind: "volume", from: v.from, to: v.to, project: item.project, key: v.key });
      for (const b of m.binds) byTarget.set(b.to, { kind: "bind", from: b.from, to: b.to, project: item.project, key: b.key });
    }
    if (byTarget.size > 0) {
      const targets = [...byTarget.keys()];
      const res = await this.run(serverId, buildServiceVolumeScript([...byTarget.values()]), (o) => parseAlias(o, targets));
      if (!res) return skip("volume_alias_failed");
      for (const t of targets) {
        const r = res.get(t);
        if (r === "foreign") return skip("volume_alias_foreign");
        if (r !== "created" && r !== "present") return skip("volume_alias_failed");
      }
      const named = [...byTarget.values()].filter((v) => v.kind === "volume").map((v) => v.from);
      if (named.length > 0 && !(await this.pinVolumes(row, item, named))) return skip("volume_pin_failed");
    }

    // 3. the yardstick of every database-like container, read once before anything changes
    const dbm = members.filter((m) => m.engine && !m.dbBefore);
    if (dbm.length > 0) {
      const fps = await this.fingerprint(serverId, dbm.map((m) => ({ engine: m.engine as DbTarget["engine"], ref: { kind: "recorded" as const, ctr: { id: m.container.id, name: m.container.name, image: m.container.image } } })));
      for (const m of dbm) {
        const fp = fps?.get(m.container.id);
        if (!fp || fp.state !== "ok") {
          m.dbVerify = { level: memberLevel(m), state: "failed", reason: dbBeforeReason(fp) };
          return skip("db_verify_failed");
        }
        m.dbBefore = fp;
        m.dbVerify = { level: memberLevel(m), state: "pending" };
      }
    }

    // 4. the compose stack adopted as a deployment, and (when nothing is shared, and the box has the memory for a second copy) started next to Coolify's
    if (!item.exclusive && !item.afterSwitch && !item.startedAt && !item.adoptDeploymentId && !(await this.copyFitsBeside(serverId, members.map((m) => m.container.id)))) {
      item.afterSwitch = true;
      item.switchReason = "memory";
      // an app that talks to this service is switched with it (the service is not there for Tugra's copy until the switch), as the plan
      // does for a service switched for any other reason; a copy already started alongside is stopped first
      await this.switchServiceDependents(userId, items, item);
    }
    if (!item.adoptDeploymentId) {
      try {
        item.adoptDeploymentId = await this.world.createAdoptComposeDeployment(item.appId);
      } catch {
        return skip("adopt_failed");
      }
      await save();
    }
    if (!item.exclusive && !item.afterSwitch) {
      const stop = (): Promise<void> => this.world.stopApp(userId, item.appId).catch(() => undefined);
      const r = await this.world.runAdopted(userId, item.appId, item.adoptDeploymentId);
      if (!r.ok) {
        await stop();
        return skip("prepare_failed");
      }
      const rd = await this.waitReady(serverId, item);
      // running next to Coolify's: each container is read back beside Coolify's and what differs is named on the member (a warning)
      if (rd.ok) await this.memberRuntimeCheck(serverId, item).catch(() => undefined);
      await save();
      if (!rd.ok) {
        await stop();
        return skip("prepare_failed");
      }
    }
    item.state = "prepared";
    await save();
  }

  /**
   * Wait for every container of Tugra's compose project to be up: running, healthy where it has a health check, and the same on two polls (a
   * container that crash-loops is "running" for an instant). Judged in start order. Marks each member `ok` or `failed`. A container that
   * exited ends the wait at once; otherwise it is waited for up to two minutes.
   */
  private async waitReady(serverId: string, item: TakeoverItem): Promise<{ ok: boolean; notReady: string[] }> {
    const members = item.members ?? [];
    const order = members.map((m) => m.service);
    let prev: MemberProbe[] | null = null;
    let verdict: { ready: boolean; notReady: string[]; dead: string[] } = { ready: false, notReady: order, dead: [] };
    for (let n = 0; n < READY_POLLS; n++) {
      const probes = await this.run(serverId, buildServiceReadyScript(item.project as string), parseServiceReady);
      if (probes) {
        verdict = judgeReady(prev, probes, order);
        prev = probes;
        if (verdict.ready || verdict.dead.length > 0) break;
      }
      await this.world.sleep(READY_POLL_MS);
    }
    for (const m of members) m.ready = verdict.notReady.includes(m.service) ? "failed" : "ok";
    return { ok: verdict.ready, notReady: verdict.notReady };
  }

  /**
   * A service runs from its compose file: what Coolify gave its containers beyond the file (capabilities, limits, extra hosts, tmpfs, its own
   * variables such as SERVICE_URL_* / SERVICE_FQDN_*) is not carried. Once Tugra's containers run, each is read back next to Coolify's in ONE
   * script (one salt) and compared field by field like an app (see appRuntimeDiff); the names of what differs are kept on the member, a
   * warning on the takeover and run pages. A member that could not be read is `unreadable` (never `same`).
   */
  private async memberRuntimeCheck(serverId: string, item: TakeoverItem): Promise<void> {
    const members = item.members ?? [];
    if (members.length === 0 || !item.project) return;
    const probes = await this.run(serverId, buildServiceReadyScript(item.project), parseServiceReady);
    const nameOf = (m: ServiceMemberRecord): string | undefined => probes?.find((p) => p.service === m.service)?.name;
    const targets: Array<{ id: string; name: string; image: string } | { name: string }> = [];
    for (const m of members) {
      const name = nameOf(m);
      if (name) targets.push({ id: m.container.id, name: m.container.name, image: m.container.image }, { name });
    }
    const refs = targets.map((t) => ("id" in t ? t.id : t.name));
    const reads = targets.length > 0 ? await this.run(serverId, buildAppRunReadScript(targets, newSalt()), (o) => parseAppRunRead(o, refs)) : null;
    for (const m of members) {
      const name = nameOf(m);
      const c = reads?.get(m.container.id);
      const t = name ? reads?.get(name) : undefined;
      if (!c?.ok || !t?.ok) {
        m.spec = { state: "unreadable" };
        continue;
      }
      // a folder Coolify bound is the same data under Tugra's bind volume on that folder
      const binds = new Map(m.binds.map((b) => [b.from, b.to]));
      const coolify = { ...c.rt, spec: { ...c.rt.spec, mounts: (c.rt.spec.mounts ?? []).map((x) => (x.type === "bind" && binds.has(x.source) ? { ...x, type: "volume" as const, source: binds.get(x.source)! } : x)) } };
      const d = appRuntimeDiff(coolify, t.rt, { volumes: m.volumes, coolifyName: m.container.name, service: true });
      m.spec = d.length > 0 ? { state: "differs", flags: d.slice(0, 20) } : { state: "same" };
    }
  }

  /** After the switch: did every database-like container answer the same through Tugra's container as Coolify's did before? Marks each. */
  private async verifyMemberDbs(serverId: string, item: TakeoverItem): Promise<boolean> {
    const dbm = (item.members ?? []).filter((m) => m.engine);
    if (dbm.length === 0) return true;
    const probes = await this.run(serverId, buildServiceReadyScript(item.project as string), parseServiceReady);
    const nameOf = (m: ServiceMemberRecord): string | undefined => probes?.find((p) => p.service === m.service)?.name;
    const targets: DbTarget[] = dbm.flatMap((m) => {
      const name = nameOf(m);
      return name ? [{ engine: m.engine as DbTarget["engine"], ref: { kind: "name" as const, name } }] : [];
    });
    // the engine of a member that was just (re)started gets the same bounded time to open as a standalone database, and a login the engine
    // refuses reads as such: the reason is kept (a fixed code) next to the member's name, like a standalone database's
    const after = targets.length > 0 ? await this.fingerprint(serverId, targets, DB_READY_SECS) : null;
    let ok = true;
    for (const m of dbm) {
      const name = nameOf(m);
      const fp = name ? after?.get(name) : undefined;
      const same = !!name && memberSame(m, fp);
      m.dbVerify = { level: memberLevel(m), state: same ? "ok" : "failed", ...(same ? {} : { reason: dbVerifyReason(m.dbBefore, fp) }) };
      if (!same) ok = false;
    }
    return ok;
  }

  /**
   * Start Tugra's copy of an item at the switch (Coolify's containers are stopped). An app starts through its adopted deployment. A service
   * first takes on the network attachments of Coolify's containers (so the names inside it, and the names other containers on Coolify's
   * network use, still resolve), then starts through its compose stack, is waited for member by member and has its databases checked. The
   * failure code, or null.
   */
  private async startItem(userId: string, row: Row, items: TakeoverItem[], serverId: string, item: TakeoverItem): Promise<TakeoverFailureCode | null> {
    if (item.kind !== "service") {
      // the container runs with the restart policy Coolify gave it; best effort (a refusal leaves Tugra's default, which is what Coolify sets too)
      if (item.container?.restart) await this.world.setRestartPolicy?.(userId, item.appId, item.container.restart).catch(() => undefined);
      const r = await this.world.runAdopted(userId, item.appId, item.adoptDeploymentId as string);
      if (!r.ok) return "exclusive_start_failed";
      // before anything is judged: does Tugra's container run exactly like Coolify's (stopped now, still readable)? One that does not puts everything back, by name
      if (this.world.alignAppRunCarry && item.buildMode === "reuse-image") {
        const d = await this.appRuntimeCheck(serverId, item);
        item.spec = !d ? { state: "unreadable" } : d.length > 0 ? { state: "differs", flags: d.slice(0, 20) } : { state: "same" };
        await this.saveItems(row.id, items);
        if (!d || d.length > 0) return "app_runtime_differs";
      }
      return null;
    }
    if (!(await this.joinNetworks(userId, row, items, item))) return "exclusive_start_failed";
    const r = await this.world.runAdopted(userId, item.appId, item.adoptDeploymentId as string);
    if (!r.ok) return "exclusive_start_failed";
    const rd = await this.waitReady(serverId, item);
    // how each of Tugra's containers runs next to Coolify's (stopped now, still readable): named on the member, a warning, never a rollback
    await this.memberRuntimeCheck(serverId, item).catch(() => undefined);
    await this.saveItems(row.id, items);
    if (!rd.ok) return "service_not_ready";
    const same = await this.verifyMemberDbs(serverId, item);
    await this.saveItems(row.id, items);
    return same ? null : "service_verify_failed";
  }

  /**
   * The compose app takes on the network names of Coolify's containers (what the app had is recorded BEFORE the change, so a crash still leaves
   * the way back). False when the hub refuses; a refusal that changed nothing leaves nothing to put back.
   */
  private async joinNetworks(userId: string, row: Row, items: TakeoverItem[], item: TakeoverItem): Promise<boolean> {
    if (!item.networksWanted) return true;
    if (item.networksBefore === undefined) {
      item.networksBefore = (await this.world.service(item.appId))?.networks ?? [];
      await this.saveItems(row.id, items);
    }
    try {
      await this.world.setComposeNetworks(userId, item.appId, item.networksWanted);
      return true;
    } catch {
      const now = (await this.world.service(item.appId).catch(() => null))?.networks;
      if (now && sameNetworkRows(now, item.networksBefore ?? [])) {
        item.networksBefore = undefined;
        await this.saveItems(row.id, items);
      }
      return false;
    }
  }

  /**
   * A service that ran next to Coolify's copy (no shared data) is settled at the switch: it takes on Coolify's network names, so they still
   * resolve once Coolify's containers are gone, and is recreated on them and waited for; its database-like containers are checked against
   * what Coolify's running ones show NOW (the test-time reading is stale). The failure code, or null.
   */
  private async settleAlongside(userId: string, row: Row, items: TakeoverItem[], serverId: string, item: TakeoverItem): Promise<TakeoverFailureCode | null> {
    if (item.networksWanted) {
      if (!(await this.joinNetworks(userId, row, items, item))) return "exclusive_start_failed";
      const r = await this.world.runAdopted(userId, item.appId, item.adoptDeploymentId as string);
      if (!r.ok) return "exclusive_start_failed";
      const rd = await this.waitReady(serverId, item);
      await this.memberRuntimeCheck(serverId, item).catch(() => undefined);
      await this.saveItems(row.id, items);
      if (!rd.ok) return "service_not_ready";
    }
    const dbm = (item.members ?? []).filter((m) => m.engine);
    if (dbm.length === 0) return null;
    const fresh = await this.fingerprint(serverId, dbm.map((m) => ({ engine: m.engine as DbTarget["engine"], ref: { kind: "recorded" as const, ctr: { id: m.container.id, name: m.container.name, image: m.container.image } } })));
    for (const m of dbm) {
      const fp = fresh?.get(m.container.id);
      if (!fp || fp.state !== "ok") {
        m.dbVerify = { level: memberLevel(m), state: "failed", reason: dbVerifyReason(null, fp) };
        await this.saveItems(row.id, items);
        return "service_verify_failed";
      }
      m.dbBefore = fp;
    }
    const same = await this.verifyMemberDbs(serverId, item);
    await this.saveItems(row.id, items);
    return same ? null : "service_verify_failed";
  }

  /** One look at the containers of every switched service: up and healthy, or not. Never waits, never changes anything. */
  private async checkMembers(serverId: string, items: TakeoverItem[]): Promise<void> {
    for (const i of items) {
      if (i.kind !== "service" || i.state !== "switched" || !i.project) continue;
      const probes = await this.run(serverId, buildServiceReadyScript(i.project), parseServiceReady);
      if (!probes) continue; // a look that could not be made says nothing
      for (const m of i.members ?? []) {
        const p = probes.filter((x) => x.service === m.service);
        m.ready = p.length > 0 && p.every((x) => x.state === "running" && (x.health === "healthy" || x.health === "none")) ? "ok" : "failed";
      }
    }
  }

  /** Read databases through the container's own environment (see {@link buildDbFingerprintScript}). `null` when the host could not be read. */
  private async fingerprint(serverId: string, targets: readonly DbTarget[], waitSecs = 0): Promise<Map<string, DbFingerprint> | null> {
    const refs = targets.map((t) => (t.ref.kind === "recorded" ? t.ref.ctr.id : t.ref.name));
    // the script waits up to `waitSecs` per database for the engine to open: the call outlives the sum of the waits
    return this.run(serverId, buildDbFingerprintScript(targets, { waitSecs }), (o) => parseDbFingerprint(o, refs), undefined, Math.min(600_000, DB_FINGERPRINT_T + waitSecs * 1000 * targets.length));
  }

  /**
   * The login of Coolify's container for a database item against the Tugra record, by hash. `same` = the record starts its container with
   * the login the data has; `differs` = it does not (the field NAMES that differ); `unreadable` = the container's login could not be read.
   * Nothing here keeps or returns a value.
   */
  private async loginState(row: Row, item: TakeoverItem): Promise<{ state: "same" | "differs" | "unreadable"; fields?: TakeoverDbLoginField[]; coolify?: DbLogin }> {
    const ctr = item.container;
    const engine = item.engine ?? "";
    if (!ctr || !isLoginEngine(engine)) return { state: "unreadable" };
    const reads = await this.run(row.serverId, buildDbLoginReadScript([{ ref: ctr.id, engine, name: ctr.name, image: ctr.image }]), (o) => parseDbLoginRead(o, [ctr.id]));
    const r = loginFromRead(engine, reads?.get(ctr.id));
    if (!r.ok) return { state: "unreadable" };
    const rec = await this.world.databaseLogin(item.appId);
    if (!rec) return { state: "unreadable" };
    const diff = loginDiff(engine, loginOfStored(rec), r.login);
    return diff.length === 0 ? { state: "same", coolify: r.login } : { state: "differs", fields: diff.map((f) => LOGIN_FIELD[f]), coolify: r.login };
  }

  /**
   * Make Tugra's record of a database start its container with the login Coolify's container has (the data directory only knows that one), and
   * the apps of the import keep the credentials they have: before anything of Coolify's is stopped. A record built with another login (a fresh
   * one a move of an older release minted) is set to Coolify's, the env remap that rewrote the apps to the fresh login is taken back and applied
   * again as a host-only change. Idempotent. `unaligned` leaves nothing started and nothing stopped; the caller refuses the database by name.
   */
  private async alignLogin(userId: string, row: Row, item: TakeoverItem): Promise<{ state: "same" | "unreadable" | "unaligned"; fields?: TakeoverDbLoginField[] }> {
    const first = await this.loginState(row, item);
    if (first.state === "unreadable" || !first.coolify) return { state: "unreadable" };
    const c = first.coolify;
    const res = await this.world.alignDatabaseLogin(userId, this.planOf(row).opId, item.appId, { username: c.user ?? "", password: c.password, database: c.database ?? "", ...(c.rootPassword ? { rootPassword: c.rootPassword } : {}) }).catch(() => null);
    if (!res || res.result === "failed" || res.staleApps > 0) return { state: "unaligned", ...(first.fields ? { fields: first.fields } : {}) };
    const again = await this.loginState(row, item);
    return again.state === "same" ? { state: "same", ...(first.fields ? { fields: first.fields } : {}) } : { state: again.state === "unreadable" ? "unreadable" : "unaligned", ...(again.fields ? { fields: again.fields } : {}) };
  }

  /**
   * Make Tugra's record of a database create its container with exactly what Coolify's container runs (command, entrypoint, every option, env, user,
   * health check, read-only mounts): read from the running container, recorded encrypted on the database, used whenever Tugra (re)creates it. Idempotent.
   * `unaligned` = it could not be recorded, or the container created from the record would still differ (`flags` = NAMES of what, never a value).
   * `unreadable` = Coolify's container could not be read. A world that cannot record one keeps Tugra's own command (the old behaviour).
   */
  private async alignSpec(userId: string, row: Row, item: TakeoverItem): Promise<{ state: "same" | "unreadable" | "unaligned"; flags?: string[]; spec?: DbRunSpec; imageId?: string }> {
    const ctr = item.container;
    if (!this.world.alignDatabaseRunSpec) return { state: "same" };
    if (!ctr) return { state: "unreadable" };
    const reads = await this.run(row.serverId, buildDbRunSpecReadScript([{ id: ctr.id, name: ctr.name, image: ctr.image }]), (o) => parseDbRunSpecRead(o, [ctr.id]));
    const read = reads?.get(ctr.id);
    const r = specFromRead(read);
    // the image id of Coolify's container is the yardstick of the image check after the start: a read that names none is not one to compare against
    if (!r.ok || !read?.imageId) return { state: "unreadable" };
    // a setting docker run cannot reproduce here (a fixed IP, GPUs, a shared namespace) keeps the database out by name, before anything is recorded
    if (r.spec.host?.unsupported?.length) return { state: "unaligned", flags: r.spec.host.unsupported.slice(0, 20) };
    // a database kept on a Tugra-owned local tag runs that image: the spec is recorded for it (it applies only to the image its record runs)
    const local = item.exactImage?.via === "local" ? localExactRef("database", item.appId, ctr.imageId) : null;
    const spec: DbRunSpec = local ? { ...r.spec, image: local } : r.spec;
    const res = await this.world.alignDatabaseRunSpec(userId, item.appId, spec).catch(() => null);
    if (!res || res.result === "refused") return { state: "unaligned" };
    return res.differs.length > 0 ? { state: "unaligned", flags: res.differs.slice(0, 20) } : { state: "same", spec, imageId: read.imageId };
  }

  /**
   * Read how Coolify's container of an app runs (Config, HostConfig, mounts, variables by salted hash) and record on Tugra's app what its record
   * cannot say itself (see deploy/run-carry.ts), so every container Tugra creates for it runs the same. `unaligned`: a setting a `docker run` here
   * cannot reproduce (`flags` names it) or the record could not be written; `unreadable`: Coolify's container could not be read. A world that cannot
   * record a carry compares nothing (the old behaviour).
   */
  private async alignAppRuntime(userId: string, row: Row, item: TakeoverItem): Promise<AppRuntimeResult> {
    if (!this.world.alignAppRunCarry) return { state: "same" };
    const ctr = item.container;
    if (!ctr) return { state: "unreadable" };
    const salt = newSalt();
    const reads = await this.run(row.serverId, buildAppRunReadScript([{ id: ctr.id, name: ctr.name, image: ctr.image }], salt), (o) => parseAppRunRead(o, [ctr.id]));
    const r = reads?.get(ctr.id);
    const app = await this.world.app(item.appId);
    if (!r?.ok || !app) return { state: "unreadable" };
    const { carry, unsupported } = carryOf(r.rt, { declaredPaths: [...app.volumes.map((v) => v.path), ...app.hostMounts.map((m) => m.containerPath)], coolifyName: ctr.name, commitSha: item.commitSha, image: ctr.image, uuid: item.uuid, hosts: app.hosts, branch: app.gitBranch ?? null, salt });
    // a refusal with nothing to name still names what failed ("carry"), so the page never says "differs from Coolify's: -"
    if (!carry) return { state: "unaligned", flags: unsupported.length > 0 ? unsupported.slice(0, 20) : ["carry"] };
    const res = await this.world.alignAppRunCarry(userId, item.appId, carry).catch(() => "refused" as const);
    if (res === "refused") return { state: "unaligned", flags: ["carry"] };
    // the variables Coolify's deploy put into the container that the app's record does not have (COOLIFY_FQDN, COOLIFY_URL, HOST, ...)
    const env = await this.alignAppEnv(userId, row, item, r.rt, carry.env ?? [], salt);
    return env.state === "same" ? { state: "same", changed: res === "set" || env.changed === true } : env;
  }

  /**
   * In place, Tugra's container runs exactly like Coolify's. Coolify's deploy puts variables into the container that are not in its API rows
   * (`COOLIFY_FQDN`, `COOLIFY_URL`, `HOST`, `PORT`, `COOLIFY_BRANCH`, `SERVICE_FQDN_*`, ...), so an import does not carry them. Every variable of
   * Coolify's container that the Tugra app's environment lacks is added to it with Coolify's exact value; one it has with another value is set to
   * Coolify's, except where the env remap rewrote a host to this takeover's own Tugra resource (the one allowed change: kept, and named on the item so
   * the comparison lets it pass). A value that names a host of another project's resource is never kept and never read over: the item is refused by name.
   * Values are read into memory, written to the app's encrypted environment and never logged, audited or put in a parameter: only NAMES are
   * recorded (on the item and in one audit row). Idempotent: when nothing differs nothing is read and nothing is written.
   */
  private async alignAppEnv(userId: string, row: Row, item: TakeoverItem, coolify: AppRuntime, carried: readonly string[], salt: string): Promise<AppRuntimeResult> {
    if (!this.world.appEnvMap || !this.world.carryAppEnv) return { state: "same" };
    const ctr = item.container;
    if (!ctr) return { state: "unreadable" };
    const have = await this.world.appEnvMap(item.appId);
    if (!have) return { state: "unreadable" };
    // what belongs to THIS takeover: the Tugra host names of its resources (the remap put them there) and Coolify's uuid of each item
    const own = await this.ownScope(row);
    const { fetch, verify, foreign } = envToLearn(coolify, have, { salt, carried: carried.map((e) => e.slice(0, e.indexOf("="))), own });
    const keep = new Set<string>();
    const foreignKeys = new Set(foreign);
    const set: Record<string, string> = {};
    const ask = [...fetch, ...verify];
    if (ask.length > 0) {
      const vals = await this.run(row.serverId, buildAppEnvValuesScript({ id: ctr.id, name: ctr.name, image: ctr.image }, ask), (o) => parseAppEnvValues(o, ctr.id, ask));
      if (!vals) return { state: "unreadable" };
      for (const k of ask) {
        const cv = vals.get(k);
        if (cv === undefined) return { state: "unreadable" };
        if (have[k] === cv) continue;
        if (!verify.includes(k)) {
          set[k] = cv;
        } else if (namesSameResources(cv, have[k], own)) {
          // the remap put this app's own Tugra resource there: the one allowed change
          keep.add(k);
        } else if (ownHostsIn(have[k], own.hosts).some(isTugraName)) {
          // it names a resource of this move that Coolify's value for THIS app does not: a neighbour's, never kept
          foreignKeys.add(k);
        } else {
          set[k] = cv;
        }
      }
      vals.clear();
    }
    const keptBefore = JSON.stringify(item.envKept ?? []);
    item.envKept = [...keep].sort().slice(0, 40);
    if (item.envKept.length === 0) delete item.envKept;
    const keptChanged = JSON.stringify(item.envKept ?? []) !== keptBefore;
    // a value that names another project's resource is never kept and never read over: the item is refused by those names, the owner repairs it
    const foreignNames = [...foreignKeys].sort().slice(0, 20);
    const blocked: AppRuntimeResult | null = foreignNames.length > 0 ? { state: "unaligned", foreign: true, flags: foreignNames.map((k) => `env:${k}`) } : null;
    if (blocked) await this.audit.log({ actor: userId, action: "coolify.takeover.env_foreign", target: row.id, meta: { app: item.name, keys: foreignNames } });
    const names = Object.keys(set).sort();
    if (names.length === 0) return blocked ?? { state: "same", changed: keptChanged };
    const res = await this.world.carryAppEnv(userId, item.appId, set).catch(() => "refused" as const);
    // `set` is gone from here: only the names stay
    for (const k of names) delete set[k];
    if (res === "refused") return { state: "unaligned", flags: names.slice(0, 20).map((k) => `env:${k}`) };
    if (res === "set") {
      item.envCarried = [...new Set([...(item.envCarried ?? []), ...names])].sort().slice(0, 60);
      await this.audit.log({ actor: userId, action: "coolify.takeover.env_carried", target: row.id, meta: { app: item.name, keys: names.slice(0, 60) } });
    }
    return blocked ?? { state: "same", changed: keptChanged || res === "set" };
  }

  /**
   * A service's containers must start with the keys and passwords Coolify's run with (a Meilisearch master key, a database password): the data and the
   * apps that use the service depend on them. Each container's credential variables (the names of {@link secretEnvDiffering}) are compared by salted hash
   * with the Tugra compose app's own environment; one the record has with another value is set to Coolify's exact value, like an app's variables are
   * (see alignAppEnv). Values are read into memory, written to the app's encrypted environment and never logged, audited or put in a parameter: only
   * NAMES are recorded. `unaligned`: two containers hold different values for one name, or the record could not take them.
   */
  private async alignServiceEnv(userId: string, row: Row, item: TakeoverItem): Promise<AppRuntimeResult> {
    if (!this.world.appEnvMap || !this.world.carryAppEnv) return { state: "same" };
    const members = item.members ?? [];
    if (members.length === 0) return { state: "same" };
    const salt = newSalt();
    const targets = members.map((m) => ({ id: m.container.id, name: m.container.name, image: m.container.image }));
    const reads = await this.run(row.serverId, buildAppRunReadScript(targets, salt), (o) => parseAppRunRead(o, targets.map((t) => t.id)));
    const have = await this.world.appEnvMap(item.appId);
    if (!reads || !have) return { state: "unreadable" };
    const set: Record<string, string> = {};
    const clash = new Set<string>();
    for (const t of targets) {
      const r = reads.get(t.id);
      if (!r?.ok) return { state: "unreadable" };
      const names = secretEnvDiffering(r.rt, have, salt);
      if (names.length === 0) continue;
      const vals = await this.run(row.serverId, buildAppEnvValuesScript(t, names), (o) => parseAppEnvValues(o, t.id, names));
      if (!vals) return { state: "unreadable" };
      for (const k of names) {
        const cv = vals.get(k);
        if (cv === undefined) return { state: "unreadable" };
        if (have[k] === cv) continue;
        if (k in set && set[k] !== cv) clash.add(k);
        set[k] = cv;
      }
    }
    const names = Object.keys(set).sort();
    if (clash.size > 0) {
      for (const k of names) delete set[k];
      return { state: "unaligned", flags: [...clash].sort().slice(0, 20).map((k) => `env:${k}`) };
    }
    if (names.length === 0) return { state: "same" };
    const res = await this.world.carryAppEnv(userId, item.appId, set).catch(() => "refused" as const);
    // `set` is gone from here: only the names stay
    for (const k of names) delete set[k];
    if (res === "refused") return { state: "unaligned", flags: names.slice(0, 20).map((k) => `env:${k}`) };
    if (res === "set") {
      item.envCarried = [...new Set([...(item.envCarried ?? []), ...names])].sort().slice(0, 60);
      await this.audit.log({ actor: userId, action: "coolify.takeover.env_carried", target: row.id, meta: { app: item.name, keys: names.slice(0, 60) } });
    }
    return { state: "same", changed: res === "set" };
  }

  // ───────────────────────────── environment integrity ─────────────────────────────

  /**
   * What belongs to THIS takeover, as a value may name it: the Tugra host names of its databases, services (compose app name and the network aliases
   * its record has or will get) and apps, and Coolify's uuid of each item. A value naming any other resource's host is another project's.
   */
  private async ownScope(row: Row): Promise<OwnScope> {
    const items = this.itemsOf(row);
    const hosts = new Set<string>();
    const owners: Record<string, string[]> = {};
    const own = (host: string, uuid: string): void => {
      hosts.add(host);
      if (uuid.length > 0) owners[host.toLowerCase()] = [...new Set([...(owners[host.toLowerCase()] ?? []), uuid])];
    };
    for (const i of items) {
      if (!i.appId) continue;
      own(i.kind === "database" ? dbContainerName({ id: i.appId }) : containerName({ id: i.appId }), i.uuid);
      if (i.kind === "service") {
        const rows = [...(i.networksWanted ?? []), ...(((await this.world.service(i.appId).catch(() => null))?.networks ?? []) as ComposeNetworkRow[])];
        for (const r of rows) for (const a of r.aliases) own(a, i.uuid);
      }
    }
    return { hosts: [...hosts], uuids: [...new Set(items.map((i) => i.uuid).filter((u) => u.length >= 8))], owners };
  }

  /**
   * Compare each app's Tugra environment with its own Coolify container (see {@link classifyEnv}), by salted hash, the exact values read in memory
   * only where a hash cannot judge. Read-only: nothing is written, no value is kept, logged or returned; only names and classes are. An app whose
   * container or record cannot be read is `unreadable`, never a pass. `only` limits the answer to those item refs (every app is still read: the
   * containers of the others are what a foreign value is compared with).
   */
  private async integrityOf(row: Row, items: readonly TakeoverItem[], only?: ReadonlySet<string>): Promise<EnvIntegrityApp[]> {
    if (!this.world.appEnvMap) return [];
    const apps = items.filter((i) => (i.kind === undefined || i.kind === "app") && i.container && i.appId && i.state !== "given-back");
    const salt = newSalt();
    const reads = new Map<string, AppRuntime>();
    for (const a of apps) {
      const c = a.container as NonNullable<TakeoverItem["container"]>;
      const r = await this.run(row.serverId, buildAppRunReadScript([{ id: c.id, name: c.name, image: c.image }], salt), (o) => parseAppRunRead(o, [c.id]));
      const rd = r?.get(c.id);
      if (rd?.ok) reads.set(a.itemRef, rd.rt);
    }
    const scope = await this.ownScope(row);
    const out: EnvIntegrityApp[] = [];
    for (const a of apps.filter((i) => !only || only.has(i.itemRef))) {
      const view = { itemRef: a.itemRef, name: a.name, appId: a.appId };
      const coolify = reads.get(a.itemRef);
      const have = coolify ? await this.world.appEnvMap(a.appId) : null;
      if (!coolify || !have) {
        out.push({ ...view, state: "unreadable", keys: [] });
        continue;
      }
      const c = a.container as NonNullable<TakeoverItem["container"]>;
      const exact = new Map<string, string>();
      let readable = true;
      // a value docker prints quoted or escaped (a quote, a backslash, a non-ASCII character) is one the hash cannot judge, and one that names a host of this move
      // is judged against Coolify's own value (it must name the same resource): only those are read, exactly
      const differing = hashDiffering(coolify, have, salt).filter((k) => /["\\]|[^\x20-\x7e]/.test(have[k]) || namesHost(have[k], scope.hosts));
      for (let n = 0; n < differing.length && readable; n += APPENV_MAX_NAMES) {
        const names = differing.slice(n, n + APPENV_MAX_NAMES);
        const vals = await this.run(row.serverId, buildAppEnvValuesScript({ id: c.id, name: c.name, image: c.image }, names), (o) => parseAppEnvValues(o, c.id, names));
        if (!vals) readable = false;
        else for (const [k, v] of vals) exact.set(k, v);
      }
      if (!readable) {
        out.push({ ...view, state: "unreadable", keys: [] });
        continue;
      }
      const others = [...reads].filter(([ref]) => ref !== a.itemRef).map(([, rt]) => rt);
      const keys = classifyEnv({ coolify, tugra: have, salt, others, scope, exact });
      exact.clear();
      out.push({ ...view, state: keys.length === 0 ? "ok" : "differs", keys });
    }
    return out;
  }

  /**
   * The test's last word on environments: an app that is still going to the switch with a variable that names another project's resource, or equals
   * another app's value on the box, is left out by name (`env_foreign_host`). Normally the carry has already refused or fixed it; this is the read that
   * does not depend on the carry having run.
   */
  private async guardEnv(userId: string, row: Row, items: TakeoverItem[]): Promise<void> {
    const prepared = items.filter((i) => i.state === "prepared" && (i.kind === undefined || i.kind === "app"));
    if (prepared.length === 0) return;
    const found = await this.integrityOf(row, items, new Set(prepared.map((i) => i.itemRef)));
    for (const f of found) {
      const bad = f.keys.filter((k) => k.class === "foreign");
      const item = items.find((i) => i.itemRef === f.itemRef);
      // an app the read could not judge is never a pass: it stays out of the switch by name until the next test reads it
      const unread = f.state === "unreadable";
      if (!item || (bad.length === 0 && !unread)) continue;
      const names = bad.map((k) => k.name).sort().slice(0, 20);
      if (item.startedAt) await this.world.stopApp(userId, item.appId).catch(() => undefined);
      delete item.startedAt;
      delete item.readyAt;
      item.spec = unread ? { state: "unreadable" } : { state: "differs", flags: names.map((k) => `env:${k}`) };
      item.state = "skipped";
      item.issues = [...new Set([...item.issues, unread ? ("app_runtime_unreadable" as const) : ("env_foreign_host" as const)])];
      if (!unread) await this.audit.log({ actor: userId, action: "coolify.takeover.env_foreign", target: row.id, meta: { app: item.name, keys: names } });
    }
  }

  private async latestRow(serverId: string, teamId: string): Promise<Row | null> {
    const rows = (await this.prisma.coolifyTakeover.findMany({ where: { serverId, teamId }, orderBy: { createdAt: "desc" }, take: 20 })) as Row[];
    return rows.find((r) => this.itemsOf(r).some((i) => i.state !== "given-back")) ?? null;
  }

  /**
   * The environment integrity of one server: every imported app's variables against its own Coolify container, classified (see {@link classifyEnv}).
   * Read-only; names only. A server with no takeover planned has nothing to compare (`none`).
   */
  async envIntegrity(userId: string, serverId: string): Promise<EnvIntegrityReport> {
    const server = await this.world.server(serverId);
    if (!server) throw new NotFoundException("server-not-found");
    await this.requireMember(userId, server.teamId);
    const readAt = this.world.now().toISOString();
    const row = await this.latestRow(serverId, server.teamId);
    if (!row) return { serverId, serverName: server.name, takeoverId: null, none: true, readAt, apps: [], foreign: 0, other: 0, empty: 0, unreadable: 0 };
    const apps = await this.integrityOf(row, this.itemsOf(row));
    return { serverId, serverName: server.name, takeoverId: row.id, readAt, apps, ...integrityCounts(apps) };
  }

  /**
   * Repair the environment of one app of the takeover: every variable classified `foreign` or `other` is set back to the value of the app's own Coolify
   * container (the carry path of {@link alignAppEnv}: read in memory, written to the app's encrypted environment, one audit row with NAMES), then the
   * import's env remap is applied again (only the resources of this import: the app's own databases and services), and the check reads the app again.
   * An app left out for `env_foreign_host` that is clean afterwards is planned again, so "Try again" takes it up.
   */
  async envRepair(userId: string, id: string, itemRef: string): Promise<EnvRepairResult> {
    return this.exclusive(id, async () => {
      const { row } = await this.acting(userId, id);
      if (portsOwnedByTugra(row)) throw new ConflictException("takeover_already_swapped");
      const items = this.itemsOf(row);
      const item = items.find((i) => i.itemRef === itemRef && (i.kind === undefined || i.kind === "app") && i.container && i.state !== "given-back");
      if (!item) throw new NotFoundException("takeover-item-not-found");
      const c = item.container as NonNullable<TakeoverItem["container"]>;
      const before = (await this.integrityOf(row, items, new Set([itemRef])))[0];
      if (!before || before.state === "unreadable") throw unprocessable("takeover_env_unreadable");
      const names = before.keys.filter((k) => k.class === "foreign" || k.class === "other").map((k) => k.name).slice(0, APPENV_MAX_NAMES);
      if (names.length > 0) {
        const vals = await this.run(row.serverId, buildAppEnvValuesScript({ id: c.id, name: c.name, image: c.image }, names), (o) => parseAppEnvValues(o, c.id, names));
        if (!vals || names.some((k) => !vals.has(k))) throw unprocessable("takeover_env_unreadable");
        const set: Record<string, string> = Object.fromEntries(names.map((k) => [k, vals.get(k) as string]));
        vals.clear();
        // The remap's undo puts every variable it rewrote back to the value it had when it was applied (the wrong one too), so the values are written
        // AFTER the undo and BEFORE the plan is made again: the plan then rewrites a host only to a resource of this import, from Coolify's own values.
        let res: "set" | "same" | "refused" = "refused";
        const carry = async (): Promise<void> => {
          res = (await this.world.carryAppEnv?.(userId, item.appId, set).catch(() => "refused" as const)) ?? "refused";
        };
        let again: "applied" | "nothing" | "failed";
        try {
          again = this.world.reapplyEnvRemap ? await this.world.reapplyEnvRemap(userId, this.planOf(row).opId, carry) : (await carry(), "nothing");
        } catch {
          again = "failed";
        }
        for (const k of names) delete set[k];
        if (res === "refused") throw unprocessable("takeover_env_repair_failed");
        await this.audit.log({ actor: userId, action: "coolify.takeover.env_repaired", target: row.id, meta: { app: item.name, keys: names } });
        if (again === "failed") throw unprocessable("takeover_env_repair_failed");
      }
      const after = (await this.integrityOf(row, items, new Set([itemRef])))[0];
      if (item.state === "skipped" && item.issues.includes("env_foreign_host") && after.state !== "unreadable" && !after.keys.some((k) => k.class === "foreign")) {
        if (this.replanFixable([item])) await this.saveItems(row.id, items);
      }
      return { itemRef, name: item.name, repaired: [...names].sort(), after };
    });
  }

  /** An app left out because it would not run exactly like Coolify's container: the names of what differs are on the item, never a value. */
  private async runtimeSkip(item: TakeoverItem, rt: AppRuntimeResult, save: () => Promise<unknown>): Promise<void> {
    item.spec = rt.state === "unreadable" ? { state: "unreadable" } : { state: "differs", ...(rt.flags?.length ? { flags: rt.flags.slice(0, 20) } : {}) };
    item.state = "skipped";
    item.issues = [...new Set([...item.issues, rt.state === "unreadable" ? ("app_runtime_unreadable" as const) : rt.foreign ? ("env_foreign_host" as const) : ("app_runtime_differs" as const)])];
    await save();
  }

  /**
   * Once Tugra's copy of an app runs: it and Coolify's container (running or stopped) are read in ONE script (one salt) and compared field by field
   * (see appRuntimeDiff). The names of what differs (empty = the same); `null` when either could not be read (never a pass).
   */
  private async appRuntimeCheck(serverId: string, item: TakeoverItem): Promise<string[] | null> {
    const ctr = item.container;
    if (!ctr) return null;
    const name = containerName({ id: item.appId });
    const reads = await this.run(serverId, buildAppRunReadScript([{ id: ctr.id, name: ctr.name, image: ctr.image }, { name }], newSalt()), (o) => parseAppRunRead(o, [ctr.id, name]));
    const c = reads?.get(ctr.id);
    const t = reads?.get(name);
    if (!c?.ok || !t?.ok) return null;
    // a variable whose value the env remap rewrote to a Tugra host is the one allowed difference
    const kept = new Set((item.envKept ?? []).map((k) => `env:${k}`));
    return appRuntimeDiff(c.rt, t.rt, { volumes: item.volumes, coolifyName: ctr.name }).filter((f) => !kept.has(f));
  }

  /**
   * Once Tugra's database containers RUN: each read back from the box and compared field by field with what Coolify's container ran (`coolify`, read
   * right before it stopped): command, options, env (by value, in memory), user, health check, mounts, ulimits, capabilities, limits, log driver. This is
   * what "runs exactly like Coolify's" means, never the record compared with itself. Returns the names of what differs per database (empty = the same);
   * a container that cannot be read is `null` (never a pass).
   */
  private async liveSpecCheck(serverId: string, dbs: TakeoverItem[], coolify: ReadonlyMap<string, DbRunSpec>, coolifyImages: ReadonlyMap<string, string>): Promise<Map<string, string[] | null>> {
    const out = new Map<string, string[] | null>();
    const want = dbs.filter((i) => coolify.has(i.appId));
    if (want.length === 0) return out;
    const names = want.map((i) => dbContainerName({ id: i.appId }));
    const reads = await this.run(serverId, buildDbRunSpecReadScript(names.map((name) => ({ name }))), (o) => parseDbRunSpecRead(o, names));
    for (const i of want) {
      const rd = reads?.get(dbContainerName({ id: i.appId }));
      const r = specFromRead(rd);
      // the image is compared by ID: Tugra's container runs the very image Coolify's does, whatever its tag says; one that cannot be told is a difference
      const image = !!rd?.imageId && coolifyImages.get(i.appId) === rd.imageId ? [] : ["image"];
      out.set(i.appId, r.ok ? [...liveDiff(coolify.get(i.appId)!, r.spec, managedEnvNames(i.engine as DbEngine)), ...image].slice(0, 20) : null);
    }
    return out;
  }

  /**
   * Is Tugra's copy of each plain app up? Judged like a service's containers: running, healthy where it has a health check and the same
   * on two polls 5 s apart, then a short settle. An app that is not up yet is not judged at all (its domains stay `pending`, saying it is
   * still starting); one whose container exited, or that has not come up long after it was started, is `not_ready` and fails. Recomputed
   * on every call, so a retry after a fix starts from what the box shows now.
   */
  private async settle(serverId: string, side: TakeoverItem[], deadline: number): Promise<void> {
    const gated = side.filter(needsReadyGate);
    const waiting = gated.filter((i) => !i.readyAt);
    if (waiting.length === 0) return;
    const nameOf = (i: TakeoverItem): string => containerName({ id: i.appId });
    const order = waiting.map(nameOf);
    const dead = new Set<string>();
    let prev: MemberProbe[] | null = null;
    let fresh = false;
    const left = (): number => deadline - this.world.mono();
    // the one deadline of the test call covers this wait too: an app not up when it ends is left for the next call (its start time is kept), never held for
    for (let n = 0; n < APP_READY_POLLS && left() >= DARK_MIN_LOOK_MS; n++) {
      const probes = await this.run(serverId, buildAppReadyScript(order), parseAppReady, undefined, Math.min(HOST_T, left()));
      if (left() < 0) break; // a look that came after the deadline is not used
      if (probes) {
        const cur: MemberProbe[] = probes.map((p) => ({ service: p.name, ...p }));
        const verdict = judgeReady(prev, cur, order);
        prev = cur;
        for (const i of waiting) {
          if (!i.readyAt && !verdict.notReady.includes(nameOf(i))) {
            i.readyAt = this.world.now().toISOString();
            fresh = true;
          }
        }
        for (const d of verdict.dead) dead.add(d);
        if (waiting.every((i) => i.readyAt || dead.has(nameOf(i)))) break;
      }
      await this.world.sleep(Math.min(READY_POLL_MS, Math.max(0, left())));
    }
    if (fresh) await this.world.sleep(Math.min(SETTLE_MS, Math.max(0, left())));
    const now = this.world.now().getTime();
    for (const i of waiting) {
      if (i.readyAt) continue;
      i.startedAt ??= this.world.now().toISOString();
      const over = dead.has(nameOf(i)) || now - new Date(i.startedAt).getTime() > APP_READY_DEADLINE_MS;
      for (const d of i.domains) {
        d.tempCheck = over ? "failed" : "pending";
        d.check = checkOf("not_ready", undefined, undefined);
      }
    }
  }

  /**
   * After the switch: is Tugra's copy of each app with no domain up? Judged like the apps beside Coolify's copy are before it: running, healthy
   * where it has a health check and the same on two polls 5 s apart (a crash-looping container is "running" for an instant). A container that
   * exited ends the wait for it at once. Marks each `ready` `ok` or `failed`; a look the host could not give counts as not ready, never as a pass.
   */
  private async waitWorkers(serverId: string, workers: TakeoverItem[]): Promise<void> {
    const nameOf = (i: TakeoverItem): string => containerName({ id: i.appId });
    const verdict = await this.pollUp(serverId, workers.map(nameOf), APP_READY_POLLS);
    for (const i of workers) i.ready = verdict.notReady.includes(nameOf(i)) ? "failed" : "ok";
  }

  /** Poll these containers (by name) until each is running, healthy where it has a health check and the same on two polls, or one exited, or the polls are used up. */
  private async pollUp(serverId: string, order: string[], polls: number): Promise<{ ready: boolean; notReady: string[]; dead: string[] }> {
    let prev: MemberProbe[] | null = null;
    let verdict: { ready: boolean; notReady: string[]; dead: string[] } = { ready: false, notReady: order, dead: [] };
    for (let n = 0; n < polls; n++) {
      const probes = await this.run(serverId, buildAppReadyScript(order), parseAppReady);
      if (probes) {
        const cur: MemberProbe[] = probes.map((p) => ({ service: p.name, ...p }));
        verdict = judgeReady(prev, cur, order);
        prev = cur;
        if (verdict.ready || verdict.dead.length > 0) break;
      }
      await this.world.sleep(READY_POLL_MS);
    }
    return verdict;
  }

  /**
   * What Coolify serves now (the yardstick, fetched twice so a page that changes every time is known) and, for the apps that run alongside,
   * what Tugra's proxy answers on its own address, once the app is up. A domain that does not pass is tested again with a growing pause, and
   * again on the run's next call, until the window after the app came up is over: only then it is `failed`, with what each side answered.
   * Returns a failure code when a probe could not run at all. An app still starting or building is left `pending`.
   */
  private async measure(serverId: string, active: TakeoverItem[], resume = false): Promise<TakeoverFailureCode | null> {
    const ready = active.filter((i) => i.state === "prepared");
    const all = [...new Set(ready.flatMap((i) => i.domains.map((d) => d.host)))];
    if (all.length === 0) return null;
    // a test that cannot be made says so on the domains it was meant to judge: an earlier pass must not stand for a test that did not happen
    const inconclusive = (): TakeoverFailureCode => {
      for (const i of ready.filter((x) => !x.exclusive && !x.afterSwitch)) {
        for (const d of i.domains) {
          if (d.tempCheck === "failed" || d.check) continue;
          d.tempCheck = "pending";
          d.check = checkOf("no_answer", i.baseline[d.host], undefined);
        }
      }
      return "probe_unavailable";
    };
    // ONE deadline for the whole call, from here: the first read of Coolify, the wait for the apps and the comparison all draw on it, because the
    // takeover is busy (a give-back is refused) until this returns. Every awaited read is checked against it before its result is used.
    // The deadline is on the monotonic clock (the system's time may jump); freshness of what was settled before is on the calendar, judged when it is used.
    const deadline = this.world.mono() + DARK_READY_BUDGET_MS;
    const late = (): boolean => this.world.mono() > deadline;
    const iso = (): string => this.world.now().toISOString();
    const fresh = (at: string | undefined): boolean => !!at && this.world.now().getTime() - Date.parse(at) < EVIDENCE_FRESH_MS;
    // a call that goes on from an earlier one that ran out of time reads again only what it has not read lately, so a fleet whose reads take longer
    // than one call's budget still gets through, call by call
    const haveBaseline = (h: string): boolean => resume && ready.some((i) => i.domains.some((d) => d.host === h) && fresh(i.baselineAt?.[h]) && isHealthy(i.baseline[h]));
    const toRead = all.filter((h) => !haveBaseline(h));
    let readNow: Record<string, ProbeResult> = {};
    if (toRead.length > 0) {
      const baseline = await this.probe(serverId, "coolify", toRead, true, pathsOf(ready), DARK_READY_BUDGET_MS);
      if ("fail" in baseline || late()) return inconclusive();
      readNow = baseline.hosts;
    }
    // what Coolify answers now is the yardstick; a live site that errors or does not answer at this moment does not replace a healthy answer read before.
    // A host the read did not reach (it ran out of time) is simply not read: nothing stands in for it.
    const baselineChanged = new Set<string>();
    for (const i of ready) {
      for (const d of i.domains) {
        const r = readNow[d.host];
        if (!r || !(isHealthy(r) || !isHealthy(i.baseline[d.host]))) continue;
        const before = i.baseline[d.host];
        if (before && isHealthy(before) && !sameProbe(before, r)) baselineChanged.add(d.host);
        i.baseline[d.host] = r;
        (i.baselineAt ??= {})[d.host] = iso();
      }
    }
    const side = ready.filter((i) => !i.exclusive && !i.afterSwitch);
    await this.settle(serverId, side, deadline);
    const judged = side.filter((i) => !needsReadyGate(i) || i.readyAt);
    const clock = iso();
    for (const i of judged) i.readyAt ??= clock; // a service was waited for already: its window starts now
    // a domain that passed in an earlier call of this same run of calls, lately, stands: it is not looked at again
    // (unless Coolify's own answer changed in this call: a pass is good against the answer it was made against)
    const restored = (d: { tempCheck: string; passedAt?: string; host: string }): boolean => resume && d.tempCheck === "ok" && fresh(d.passedAt) && !baselineChanged.has(d.host);
    if (resume) for (const i of judged) for (const d of i.domains) if (d.tempCheck !== "ok" && fresh(d.passedAt) && !baselineChanged.has(d.host)) {
      d.tempCheck = "ok";
      delete d.check;
    }
    const known: Record<string, ProbeResult> = {};
    for (const i of judged) for (const d of i.domains) if (i.baseline[d.host]) known[d.host] = i.baseline[d.host];
    const todo = [...new Set(judged.flatMap((i) => i.domains.filter((d) => !restored(d)).map((d) => d.host)))];
    const result = await compareWhenReady(this.darkProber(serverId, "tugra-dark", pathsOf(ready)), todo, known, { budgetMs: Math.max(0, deadline - this.world.mono()), requireBaseline: true });
    if ("fail" in result) return inconclusive();
    const now = this.world.now().getTime();
    for (const i of judged) {
      const within = now - new Date(i.readyAt as string).getTime() < TEST_WINDOW_MS;
      for (const d of i.domains) {
        const o = result.hosts[d.host];
        if (!o) continue;
        if (o.state === "same") {
          d.tempCheck = "ok";
          delete d.check;
          d.passedAt = iso();
          // the yardstick the copy was accepted against is the one the check after the switch holds it to (Coolify may have changed its page since the first read)
          if (o.baseline) i.baseline[d.host] = o.baseline;
          continue;
        }
        delete d.passedAt;
        // the last verdict and what it rests on, kept across calls: the owner sees "waited 19 times, compared 6 times", not a single look
        const checks = sumChecks(d.check?.checks, o.checks);
        d.check = { ...checkOf(o.reason, o.baseline ?? i.baseline[d.host], o.candidate), checks };
        if (o.baseline) i.baseline[d.host] = o.baseline;
        d.tempCheck = within || !conclusive(o, checks) ? "pending" : "failed";
      }
    }
    return null;
  }

  // ───────────────────────────── the whole box: never two writers ─────────────────────────────

  /** The census of the whole box (every container and volume), or null when it could not be read. */
  private async census(serverId: string): Promise<BoxCensus | null> {
    return (await this.censusRead(serverId)).census;
  }

  /** The census, and when it could not be read, which part failed and the first line of why (English, no secrets: it becomes the blocker's detail). */
  private async censusRead(serverId: string): Promise<{ census: BoxCensus | null; why: string }> {
    // read page by page when the box has more than one command may return (see readBoxCensus)
    let execWhy = "the agent could not run the command";
    const r = await readBoxCensusReport(
      (script) =>
        this.world.exec(serverId, script, HOST_T).then(
          (x) => x.output,
          (e: unknown) => {
            execWhy = `the agent could not run the command (${cleanDetail(e instanceof Error ? e.message : String(e), 80)})`;
            return null;
          },
        ),
      undefined,
      () => execWhy,
    );
    return r;
  }

  /** The items as the census matches Coolify containers to them. */
  private censusItems(items: readonly TakeoverItem[]): CensusItem[] {
    return items.flatMap((i) => {
      const ref = coolifyRefOf(i.itemRef);
      return ref ? [{ itemRef: i.itemRef, name: i.name, uuid: i.uuid || ref.uuid, kind: ref.kind, ...(i.containerPrefix ? { containerPrefix: i.containerPrefix } : {}), active: i.state !== "skipped" }] : [];
    });
  }

  /** The box now: its census and the live clients of every database that takes part (read inside Coolify's running container, addresses only). */
  private async look(serverId: string, items: readonly TakeoverItem[]): Promise<BoxLook> {
    const { census, why: censusWhy } = await this.censusRead(serverId);
    const dbs = items.filter((i) => i.kind === "database" && i.state !== "skipped" && !!i.container && isFingerprintEngine(i.engine ?? ""));
    const clients = new Map<string, string[] | null>();
    if (dbs.length > 0) {
      const ids = dbs.map((i) => (i.container as NonNullable<TakeoverItem["container"]>).id);
      const read = await this.run(serverId, buildDbClientsScript(dbs.map((i) => ({ ctr: recorded(i), engine: i.engine as DbTarget["engine"] }))), (o) => parseDbClients(o, ids), undefined, Math.min(600_000, HOST_T + 15_000 * ids.length));
      for (const i of dbs) clients.set(i.itemRef, read?.get((i.container as NonNullable<TakeoverItem["container"]>).id) ?? null);
    }
    return { census, ...(census ? {} : { censusWhy }), clients };
  }

  /**
   * An app or a service whose Coolify container is a live client of a database that is switched is never run next to Coolify's copy (it would keep
   * writing to Coolify's database through the test, and lose it at the switch): it is switched too, whatever its environment says. A copy already
   * started alongside by an earlier test is stopped, and its domains are checked after the switch instead.
   */
  private async markClients(userId: string, row: Row, items: TakeoverItem[], look: BoxLook): Promise<void> {
    if (!look.census) return;
    const ci = this.censusItems(items);
    let changed = false;
    for (const ips of look.clients.values()) {
      for (const ip of ips ?? []) {
        const c = ctrOfIp(look.census, ip);
        const owner = c ? itemOfCtr(c.name, ci) : null;
        const it = owner ? items.find((x) => x.itemRef === owner.itemRef) : undefined;
        if (!it || it.kind === "database" || it.state === "skipped" || it.exclusive || it.afterSwitch) continue;
        if (it.state === "prepared" && (it.startedAt || it.kind === "service")) await this.world.stopApp(userId, it.appId);
        it.afterSwitch = true;
        it.switchReason = "db_client";
        delete it.startedAt;
        delete it.readyAt;
        for (const d of it.domains) {
          d.tempCheck = "pending";
          delete d.check;
        }
        changed = true;
      }
    }
    if (changed) await this.saveItems(row.id, items);
  }

  /**
   * What on the box the switch would leave without its address or its database, and what would make Tugra's copy fail to start: Coolify containers
   * that are not part of the move but serve a domain (and previews, and a deploy that runs right now), containers outside the switch that are live
   * clients of a switched database, a left-out app that uses a switched database and a switched app that uses a left-out one, a host port another
   * container holds, and a database Coolify backs up that Tugra does not. Each is a blocker by name; saved on the takeover (the page and the review show it).
   */
  private async judgeBox(row: Row, items: TakeoverItem[], look: BoxLook, api: CoolifySettingsPort | null): Promise<SideDoc> {
    const side = this.sideOf(await this.rowOf(row.id));
    const blockers: SideDoc["blockers"] = [];
    const warnings: SideDoc["warnings"] = [];
    const census = look.census;
    const activeDbs = items.filter((i) => i.kind === "database" && i.state !== "skipped");
    if (!census) blockers.push({ name: (look.censusWhy ?? "").slice(0, 200), reason: "unreadable" });
    else {
      const ci = this.censusItems(items);
      blockers.push(...strandedCoolify(census, ci));
      for (const db of activeDbs) {
        for (const ip of look.clients.get(db.itemRef) ?? []) {
          const c = ctrOfIp(census, ip);
          if (!c) {
            warnings.push({ name: `${db.name} (${ip})`, reason: "external_client" });
            continue;
          }
          if (c.name.startsWith("tugra")) continue;
          const owner = itemOfCtr(c.name, ci);
          if (owner?.itemRef === db.itemRef) continue;
          // an item of the move is fine when it is switched with the database; one still tested alongside (it became a client since the test) is not
          const it = owner?.active ? items.find((x) => x.itemRef === owner.itemRef) : undefined;
          if (it && (it.kind === "database" || it.exclusive || it.afterSwitch)) continue;
          blockers.push({ name: c.name, reason: "uses_moved_db" });
        }
        if (db.hostPort) {
          const own = (c: BoxCtr): boolean => c.id === db.container?.id || c.name === `${db.uuid}-proxy` || c.name === dbContainerName({ id: db.appId });
          for (const h of portHolders(census, db.hostPort, new Set(census.ctrs.filter(own).map((c) => c.id)))) blockers.push({ name: h, reason: "port_held" });
        }
        // a host port Coolify's database container publishes ITSELF (its port mappings) that Tugra's copy would not publish: its clients would lose it
        const coolifyDb = db.container ? census.ctrs.find((c) => c.id === (db.container as NonNullable<TakeoverItem["container"]>).id) : undefined;
        for (const port of coolifyDb?.ports ?? []) if (port !== db.hostPort) blockers.push({ name: `${db.name} (${port})`, reason: "port_not_carried" });
      }
    }
    // who is connected to a database could not be read (its login, its engine, the agent): an app that reaches it by the server's address or its public
    // port would not be seen, so it is said, never taken as "nobody"
    for (const db of activeDbs) if (db.container && !look.clients.get(db.itemRef)) warnings.push({ name: db.name, reason: "clients_unread" });
    // an app tested next to Coolify's copy until the switch: what it does on its own that no variable name gives away (a scheduler or a queue inside the
    // app) runs twice for that time. Said for each one, so the owner can leave it out or stop it in Coolify first
    for (const i of items) if (i.kind !== "database" && i.state !== "skipped" && !i.exclusive && !i.afterSwitch && i.domains.length > 0) warnings.push({ name: i.name, reason: "tested_alongside" });
    // the environment, both ways: an app left under Coolify that uses a database that is switched, and a switched app that uses one left under Coolify
    // the same names as everywhere else, and an environment that cannot be read counts as using the database (like at the plan)
    const needlesOf = (dbs: TakeoverItem[]): string[] => this.dbNeedles(dbs, census);
    const leftDbs = items.filter((i) => i.kind === "database" && i.state === "skipped" && !i.issues.includes("container_absent"));
    for (const i of items) {
      if (i.kind === "database") continue;
      if (i.state === "skipped" && !i.issues.includes("container_absent") && activeDbs.length > 0 && (await this.world.appMentions(i.appId, needlesOf(activeDbs))) !== false) blockers.push({ name: i.name, reason: "uses_moved_db" });
      if (i.state !== "skipped" && leftDbs.length > 0 && (await this.world.appMentions(i.appId, needlesOf(leftDbs))) !== false) blockers.push({ name: i.name, reason: "db_left_out" });
    }
    // an app that talks to a switched service must be on the service's network, or it would lose the service (the shared network is not carried)
    for (const { app, svcs } of await this.serviceLinks(items, census)) {
      const want = await this.serviceNetworkNames(svcs);
      if (want.length === 0) continue;
      const cur = await this.world.appNetworks(app.appId).catch(() => null);
      if (!cur || !want.every((n) => cur.networks.includes(n))) blockers.push({ name: app.name, reason: "service_unreachable" });
    }
    // an app that reaches a database by name must be on the database network: in place the database keeps that name only there, so without it the app
    // loses its database at the switch (its own health check may still pass)
    for (const app of await this.dbNameUsers(items, look.census)) {
      if ((await this.world.appDbNetwork(app.appId).catch(() => null))?.on !== true) blockers.push({ name: app.name, reason: "db_unreachable" });
    }
    // an app that is switched and talks to a service left under Coolify (its keys or data could not be carried) would lose it: the shared network is not carried
    const leftSvcs = items.filter((i) => i.kind === "service" && i.state === "skipped" && !i.issues.includes("container_absent"));
    if (leftSvcs.length > 0) {
      const needles = [...new Set(leftSvcs.flatMap((s) => this.serviceNeedles(s, census)))];
      for (const i of items) if (i.kind !== "database" && i.kind !== "service" && i.state !== "skipped" && (await this.world.appMentions(i.appId, needles)) !== false) warnings.push({ name: i.name, reason: "service_left_out" });
    }
    // backups: after the switch Coolify's backup job finds its container stopped. A database Coolify backs up must have Tugra's backup first
    for (const db of activeDbs) {
      const tugra = this.world.databaseBackupOn ? await this.world.databaseBackupOn(db.appId).catch(() => false) : false;
      if (tugra) continue;
      let coolify: boolean | null = null;
      if (api && db.uuid) {
        try {
          coolify = (await api.databaseBackups(db.uuid)).some((b) => b.enabled);
        } catch (e) {
          coolify = e instanceof ControlError && e.code === "not-found" ? false : null;
        }
      }
      if (coolify === true) blockers.push({ name: db.name, reason: "db_backup_missing" });
      else warnings.push({ name: db.name, reason: "no_tugra_backup" });
    }
    const uniq = <T extends { name: string; reason: string }>(l: T[]): T[] => [...new Map(l.map((x) => [`${x.reason}|${x.name}`, x])).values()].slice(0, 50);
    side.blockers = uniq(blockers);
    side.warnings = uniq(warnings);
    await this.saveSide(row.id, side);
    return side;
  }

  /** Keep these Coolify volumes in use (a Tugra pin each) so neither Coolify's cleanup nor "Delete volumes" removes the data Tugra runs on. */
  private async pinVolumes(row: Row, item: TakeoverItem, volumes: readonly string[]): Promise<boolean> {
    const want = [...new Set(volumes)];
    if (want.length === 0) return true;
    const res = await this.run(row.serverId, buildPinScript(want), (o) => parsePins(o, want));
    if (!res || want.some((v) => res.get(v) !== "ok")) return false;
    item.pins = [...new Set([...(item.pins ?? []), ...want])];
    const side = this.sideOf(await this.rowOf(row.id));
    side.pins = [...new Set([...side.pins, ...want])];
    await this.saveSide(row.id, side);
    return true;
  }

  /**
   * Keep these local images (a Tugra pin each: a created, never started container of the exact image) so neither Coolify's Docker cleanup nor a
   * `docker image prune -a` can delete what Tugra runs, and Tugra never needs to pull it. `false` when an image is not on the box or cannot be pinned.
   */
  private async pinImages(row: Row, item: TakeoverItem, ids: readonly string[]): Promise<boolean> {
    const want = [...new Set(ids)];
    if (want.length === 0) return true;
    const res = await this.run(row.serverId, buildImagePinScript(want), (o) => parseImagePins(o, want));
    if (!res || want.some((v) => res.get(v) !== "ok")) return false;
    item.imagePins = [...new Set([...(item.imagePins ?? []), ...want])];
    const side = this.sideOf(await this.rowOf(row.id));
    side.imagePins = [...new Set([...side.imagePins, ...want])];
    await this.saveSide(row.id, side);
    return true;
  }

  /** The ids of the local images an item runs on: its container's, or those of every member of a service. */
  private imageIdsOf(i: TakeoverItem): string[] {
    return [...new Set([...(i.container ? [i.container.imageId] : []), ...(i.members ?? []).map((m) => m.container.imageId)])];
  }

  /** The Coolify data of an item: its volumes (by name) and its host folders. */
  private dataOf(i: TakeoverItem): { volumes: string[]; binds: string[] } {
    return {
      volumes: [...i.volumes.map((v) => v.from), ...(i.members ?? []).flatMap((m) => m.volumes.map((v) => v.from))],
      binds: [...(i.bindPaths ?? []), ...(i.members ?? []).flatMap((m) => m.binds.map((b) => b.from))],
    };
  }

  /** Is this container Tugra's own copy of the item (its container, a rolling deploy's twin, a member of its compose project)? */
  private isTugraOf(i: TakeoverItem, c: BoxCtr): boolean {
    if (i.kind === "database") return c.name === dbContainerName({ id: i.appId });
    if (i.kind === "service") return !!i.project && (c.name.startsWith(`${i.project}-`) || c.name.startsWith(`${i.project}_`));
    const n = containerName({ id: i.appId });
    return c.name === n || c.name === `${n}__rollout` || c.name === `${n}__prev`;
  }

  /**
   * Who uses the data of these items right now, besides (when `own`) Tugra's own copy of each: the names, sorted; null when the box could not be
   * read (never "nobody"). Asked right before Tugra's copy starts on the data (nobody may), right after (only Tugra's copy may) and before a give-back.
   */
  private async holders(serverId: string, list: readonly TakeoverItem[], own: boolean): Promise<string[] | null> {
    const census = await this.census(serverId);
    if (!census) return null;
    const out = new Set<string>();
    for (const i of list) {
      const d = this.dataOf(i);
      if (d.volumes.length === 0 && d.binds.length === 0) continue;
      // `own`: Tugra's copy of any item of this switch may write (two apps that shared a volume under Coolify share it under Tugra); nothing else may
      for (const h of holdersOf(census, d, own ? (c) => list.some((x) => this.isTugraOf(x, c)) : () => false)) out.add(h);
    }
    return [...out].sort();
  }

  /** The give-back's proof: no copy of Tugra's of these items still runs, and no Tugra container at all writes to their data. The name of what runs, "" when the box could not be read, or null. */
  private async stillRunning(serverId: string, list: readonly TakeoverItem[]): Promise<string | null> {
    const census = await this.census(serverId);
    if (!census) return "";
    for (const i of list) {
      const t = census.ctrs.find((c) => c.running && this.isTugraOf(i, c));
      if (t) return t.name;
    }
    for (const i of list) {
      // any copy of Tugra's (of this item or another) that still writes to the data: what the give-back must never start Coolify's next to. What wrote
      // there before the takeover, next to Coolify's own container, is the server as it was and is given back as it was
      const h = holdersOf(census, this.dataOf(i), (c) => !c.name.startsWith("tugra"));
      if (h.length > 0) return h[0];
    }
    return null;
  }

  /** Coolify's API for this takeover's settings (the token of its import session), or null. */
  private async settingsApi(row: Row): Promise<CoolifySettingsPort | null> {
    if (!this.world.coolifySettings) return null;
    return this.world.coolifySettings({ actorId: row.actorId, runId: row.runId, sessionId: row.sessionId }).catch(() => null);
  }

  /**
   * Switch off, through Coolify's API, what would make Coolify start or use a moved resource on its own: git-push auto-deploy of every moved app, the
   * scheduled tasks of every moved app and service, the scheduled backups of every moved database. Each change is recorded BEFORE it is made and given
   * back on the way back; a setting that was already off is not touched. A token that may not change settings stops here (`refused`): the guard on the
   * box still keeps Coolify's copies stopped, and the page lists what Coolify still has on.
   */
  private async handOver(row: Row, items: TakeoverItem[], api: CoolifySettingsPort | null): Promise<void> {
    const side = this.sideOf(await this.rowOf(row.id));
    if (side.api !== "none") return;
    if (!api) {
      side.api = "no_token";
      await this.saveSide(row.id, side);
      return;
    }
    let refused = false;
    let failed = false;
    const refusal = (e: unknown): boolean => e instanceof ControlError && (e.code === "forbidden" || e.code === "unauthorized");
    const change = async (c: Omit<SideDoc["changes"][number], "state">, fn: () => Promise<void>): Promise<void> => {
      const entry: SideDoc["changes"][number] = { ...c, state: refused ? "failed" : "pending" };
      side.changes.push(entry);
      if (refused) return;
      await this.saveSide(row.id, side);
      try {
        await fn();
        entry.state = "off";
      } catch (e) {
        entry.state = "failed";
        failed = true;
        if (refusal(e)) refused = true;
      }
      await this.saveSide(row.id, side);
    };
    /** A list that could not be read: what it would have switched off is named as not switched. */
    const unread = (e: unknown, c: Omit<SideDoc["changes"][number], "state">): void => {
      if (e instanceof ControlError && e.code === "not-found") return; // a Coolify without that endpoint has none of these
      if (refusal(e)) refused = true;
      failed = true;
      side.changes.push({ ...c, state: "failed" });
    };
    for (const i of items.filter((x) => x.state !== "skipped" && hasCtrs(x) && x.uuid)) {
      if (i.kind === "database") {
        try {
          for (const b of (await api.databaseBackups(i.uuid)).filter((x) => x.enabled)) await change({ what: "backup", kind: "database", uuid: i.uuid, task: b.uuid, name: i.name }, () => api.setDatabaseBackup(i.uuid, b.uuid, false));
        } catch (e) {
          unread(e, { what: "backup", kind: "database", uuid: i.uuid, name: i.name });
        }
        continue;
      }
      const kind = i.kind === "service" ? "service" : "application";
      if (kind === "application") {
        try {
          if ((await api.autoDeploy(i.uuid)) !== false) await change({ what: "auto_deploy", kind, uuid: i.uuid, name: i.name }, () => api.setAutoDeploy(i.uuid, false));
        } catch (e) {
          unread(e, { what: "auto_deploy", kind, uuid: i.uuid, name: i.name });
        }
      }
      try {
        for (const t of (await api.scheduledTasks(kind, i.uuid)).filter((x) => x.enabled)) await change({ what: "scheduled_task", kind, uuid: i.uuid, task: t.uuid, name: `${i.name}: ${t.name}`.slice(0, 120) }, () => api.setScheduledTask(kind, i.uuid, t.uuid as string, false));
      } catch (e) {
        unread(e, { what: "scheduled_task", kind, uuid: i.uuid, name: i.name });
      }
    }
    side.api = refused ? "refused" : failed ? "partial" : "done";
    await this.saveSide(row.id, side);
  }

  /** Give Coolify's settings back the way they were (only what the takeover switched off). One that cannot be given back stays listed as still off. */
  private async giveSettingsBack(row: Row): Promise<void> {
    const side = this.sideOf(await this.rowOf(row.id));
    const todo = side.changes.filter((c) => c.state === "off" || c.state === "pending");
    if (todo.length === 0) return;
    const api = await this.settingsApi(row);
    if (!api) return;
    for (const c of todo) {
      try {
        if (c.what === "auto_deploy") await api.setAutoDeploy(c.uuid, true);
        else if (c.what === "backup" && c.task) await api.setDatabaseBackup(c.uuid, c.task, true);
        else if (c.what === "scheduled_task" && c.task && c.kind !== "database") await api.setScheduledTask(c.kind, c.uuid, c.task, true);
        c.state = "restored";
      } catch {
        // stays "off": the page says to turn it back on in Coolify
      }
      await this.saveSide(row.id, side);
    }
  }

  /** The Coolify resources the guard keeps stopped: every item whose Coolify copy is stopped by now (`all` once every one is). */
  private guardSpec(items: readonly TakeoverItem[], all: boolean): { uuids: string[]; prefixes: string[] } {
    const list = items.filter((i) => i.state !== "skipped" && hasCtrs(i) && i.uuid && (all || i.exclusive || i.afterSwitch || i.coolifyStopped));
    return { uuids: [...new Set(list.map((i) => i.uuid))], prefixes: [...new Set(list.flatMap((i) => (i.containerPrefix ? [i.containerPrefix] : [])))] };
  }

  /** Put the guard on the box (recorded BEFORE, so a give-back takes it away even after a crash). False when it does not run. */
  private async putGuard(row: Row, items: readonly TakeoverItem[], all: boolean): Promise<boolean> {
    const spec = this.guardSpec(items, all);
    if (spec.uuids.length === 0) return true;
    const side = this.sideOf(await this.rowOf(row.id));
    side.guard = "on";
    await this.saveSide(row.id, side);
    const r = await this.run(row.serverId, buildGuardInstallScript(spec, row.id), parseGuardInstall);
    if (r === "on") return true;
    side.guard = "failed";
    await this.saveSide(row.id, side);
    return false;
  }

  /** Take the guard away, before anything of Coolify's is started again. False when it could not be (nothing of Coolify's may start then). */
  private async takeGuard(row: Row): Promise<boolean> {
    const side = this.sideOf(await this.rowOf(row.id));
    if (side.guard === "off") return true;
    const r = await this.run(row.serverId, buildGuardRemoveScript(), parseGuardRemove);
    if (r !== "off") return false;
    side.guard = "off";
    await this.saveSide(row.id, side);
    return true;
  }

  /**
   * The guard of a switched takeover: does it still run (put it back when not), and which Coolify containers of moved resources did it stop since the
   * last look? Each new one is recorded on the takeover, audited and raised as a team alert by name. Returns how many were new.
   */
  private async watchGuard(row: Row, items: readonly TakeoverItem[]): Promise<number> {
    const side = this.sideOf(row);
    if (side.guard !== "on") return 0;
    const read = await this.run(row.serverId, buildGuardReadScript(row.id), parseGuardRead);
    if (!read) return 0;
    if (read.running === false) {
      const back = await this.putGuard(row, items, true);
      await this.audit.log({ actor: row.actorId, action: "coolify.takeover.guard", target: row.id, meta: { restarted: back } });
    }
    const seen = new Set(side.hits.map((h) => `${h.at}|${h.name}`));
    const fresh = read.hits.filter((h) => !seen.has(`${h.at}|${h.name}`));
    if (fresh.length === 0) return 0;
    const now = this.sideOf(await this.rowOf(row.id));
    now.hits = [...now.hits, ...fresh].slice(-20);
    await this.saveSide(row.id, now);
    const names = [...new Set(fresh.map((h) => h.name))];
    await this.audit.log({ actor: row.actorId, action: "coolify.takeover.guard", target: row.id, meta: { stopped: names.length, names: names.slice(0, 10).join(", ").slice(0, 300) } });
    const server = await this.world.server(row.serverId).catch(() => null);
    await this.world.notify?.(row.teamId, "coolify_start_blocked", { serverId: row.serverId, serverName: server?.name ?? "", names: names.join(", ").slice(0, 500) }).catch(() => undefined);
    return fresh.length;
  }

  /** Items left out for a cause a "Try again" may have fixed go back to planned, with nothing of the old attempt kept. True when one did. */
  private replanFixable(items: TakeoverItem[]): boolean {
    let any = false;
    for (const i of items) {
      if (i.state !== "skipped" || i.issues.length === 0 || !i.issues.every((x) => RETRY_FIXABLE.has(x))) continue;
      // a failed build is never reused: the next prepare builds again
      if (i.issues.includes("rebuild_failed")) i.rebuildDeploymentId = null;
      i.state = "planned";
      i.issues = [];
      delete i.login;
      delete i.spec;
      delete i.dbBefore;
      // the copy is made again from the record as it is now (the adopted image stays: it is the same image)
      delete i.envKept;
      delete i.startedAt;
      delete i.readyAt;
      for (const d of i.domains) {
        d.tempCheck = "pending";
        delete d.check;
      }
      if (i.verify) i.verify = { level: i.verify.level, state: "pending" };
      for (const m of i.members ?? []) {
        delete m.dbBefore;
        if (m.dbVerify) m.dbVerify = { level: m.dbVerify.level, state: "pending" };
      }
      any = true;
    }
    return any;
  }

  // ───────────────────────────── swap ─────────────────────────────

  /**
   * Take the ports. Only after a passed test and the owner's typed server name. Apps that share data with Coolify's copy are switched first
   * (Coolify's container stopped, Tugra's started on the same volume); Coolify's certificates are put in place as the fallback; Coolify's
   * proxy is stopped and Tugra's published on :80/:443; then every domain is checked again. A failure before the ports change reverses
   * the switch by itself and ends FAILED; a failed domain check afterwards is shown and the owner decides (give back is one click).
   */
  async swap(userId: string, id: string, input: SwapInput): Promise<TakeoverView> {
    return this.exclusive(id, async () => {
      const { row, server } = await this.acting(userId, id);
      await this.requireStandalone(row);
      if (row.status !== "TESTING") throw new ConflictException("takeover_not_tested");
      if (input.confirm !== server.name) throw new BadRequestException("bad-confirmation");
      return this.doSwap(userId, row, server);
    });
  }

  /**
   * The swap, with the way back guaranteed: a failure the steps below report is reversed by {@link abandon}, and so is an error that escapes
   * them (the agent went away, the hub could not write). Without this an exception left the status SWAPPING with Coolify stopped and nothing
   * to put it back until the owner noticed. An error before the status became SWAPPING (the gate) changed nothing and is thrown as it was.
   */
  private async doSwap(userId: string, row: Row, server: { id: string; name: string }): Promise<TakeoverView> {
    await this.setPhase(row.id, "switching");
    try {
      return await this.swapSteps(userId, row, server);
    } catch (e) {
      if (row.status !== "SWAPPING") throw e;
      const saved = await this.rowOf(row.id);
      return this.abandon(userId, row, this.itemsOf(saved), "swap_error");
    } finally {
      await this.setPhase(row.id, null);
    }
  }

  /**
   * An app the import closed (its gate could not be carried) would answer 403 to everyone the moment it is taken over. The page test does not
   * always see it: an app with an IP list already refused the test at the source. Refused before anything is stopped, by name.
   */
  private async assertOpenToVisitors(opId: string): Promise<void> {
    const closed = (await this.world.closedApps?.(opId)) ?? [];
    if (closed.length) throw new ConflictException({ statusCode: 409, message: "takeover_carry", code: "takeover_carry", reason: "closed", apps: closed.join(", ").slice(0, 200) });
  }

  private async swapSteps(userId: string, row: Row, server: { id: string; name: string }): Promise<TakeoverView> {
    const items = this.itemsOf(row);
    await this.assertOpenToVisitors(this.planOf(row).opId);
    const gate = swapGate(items, this.latestTest(row), this.world.now());
    if (!gate.ok) throw new ConflictException({ statusCode: 409, message: `takeover_${gate.code}`, code: `takeover_${gate.code}`, ...(gate.itemRef ? { itemRef: gate.itemRef } : {}), ...(gate.host ? { host: gate.host } : {}) });
    // The proxy that will be stopped is the one recorded at the plan. One recreated since (an update, a restart policy, the owner) has another id: the
    // stop and the give-back address the recorded one, so the switch would fail after the databases are stopped and could never start it again
    const proxyNow = await inspectSourceProxy(this.host, server.id);
    if (!proxyNow.ok || proxyNow.snapshot.containerId !== this.planOf(row).proxy.containerId) throw new ConflictException({ statusCode: 409, message: "takeover_proxy_changed", code: "takeover_proxy_changed" });
    // Nothing of Coolify's has been touched yet. Each database's Tugra record is compared with the login Coolify's container has RIGHT NOW (the record may
    // have changed since the test) and set to it when it differs (config only); one that cannot be matched is refused here, by name, and the swap does
    // not start: the data only knows that login.
    // Coolify's proxy files read again (one added since the test counts): a host served only by a file Tugra does not carry would get no answer
    // after the switch, so the swap does not start, by name, and nothing is stopped
    const pc = await this.readProxyConfig(row, server.id);
    if (pc.unread || blockingFiles(pc as ProxyConfig).length > 0) throw new ConflictException({ statusCode: 409, message: "takeover_proxy_routes", code: "takeover_proxy_routes", ...(pc.unread ? { unread: true } : { files: blockingLine(pc) }) });
    const coolifySpecs = new Map<string, DbRunSpec>();
    const coolifyImages = new Map<string, string>();
    for (const i of items.filter((x) => x.state === "prepared" && x.kind === "database" && x.exclusive && hasCtrs(x))) {
      const a = await this.alignLogin(userId, row, i);
      i.login = a.state === "same" ? { state: "same" } : { state: a.state === "unreadable" ? "unreadable" : "differs", ...(a.fields?.length ? { fields: a.fields } : {}) };
      if (a.state !== "same") throw new ConflictException({ statusCode: 409, message: "takeover_db_login", code: "takeover_db_login", database: i.name.slice(0, 80) });
      // and what Coolify's container runs RIGHT NOW (a setting changed since the test is picked up here): Tugra's must run exactly that
      const sp = await this.alignSpec(userId, row, i);
      i.spec = sp.state === "same" ? { state: "same" } : sp.state === "unreadable" ? { state: "unreadable" } : { state: "differs", ...(sp.flags?.length ? { flags: sp.flags } : {}) };
      if (sp.state !== "same") {
        await this.saveItems(row.id, items);
        throw new ConflictException({ statusCode: 409, message: "takeover_db_spec", code: "takeover_db_spec", database: i.name.slice(0, 80), ...(sp.flags?.length ? { flags: sp.flags.join(", ").slice(0, 200) } : {}) });
      }
      if (sp.spec) coolifySpecs.set(i.appId, sp.spec);
      if (sp.imageId) coolifyImages.set(i.appId, sp.imageId);
    }
    // Every container recorded at the test must still be the one Coolify runs: one that is gone or was replaced (a push deploy, a Redeploy) is never
    // taken as stopped. Nothing of Coolify's has been touched: the test is put back and planned again.
    const recordedNow = items.filter((x) => x.state === "prepared" && hasCtrs(x)).flatMap((x) => ctrsOf(x));
    if (recordedNow.length > 0) {
      const here = await this.run(server.id, buildContainerDetailScript(recordedNow.map((c) => ({ id: c.id, name: c.name, image: c.image }))), (o) => parseContainerDetail(o, recordedNow.map((c) => c.id)));
      if (!here) throw unprocessable("takeover_host_unreadable");
      if (recordedNow.some((c) => !here.has(c.id))) return this.abandon(userId, row, items, "exclusive_gone");
    }
    // An app that starts at the switch has no container to compare before it (it must not run beside Coolify's), so its record is compared with what
    // Coolify's container runs NOW, while that still runs: one that would differ is refused here, by name, with nothing stopped.
    let carried = false;
    for (const i of items.filter((x) => this.realignable(x) && (x.exclusive || x.afterSwitch))) {
      const rt = await this.alignAppRuntime(userId, row, i);
      if (rt.state === "same") {
        carried = carried || rt.changed === true;
        continue;
      }
      i.spec = rt.state === "unreadable" ? { state: "unreadable" } : { state: "differs", ...(rt.flags?.length ? { flags: rt.flags } : {}) };
      await this.saveItems(row.id, items);
      if (rt.foreign) throw new ConflictException({ statusCode: 409, message: "takeover_env_foreign_host", code: "takeover_env_foreign_host", app: i.name.slice(0, 80), ...(rt.flags?.length ? { flags: rt.flags.join(", ").slice(0, 200) } : {}) });
      throw new ConflictException({ statusCode: 409, message: "takeover_app_runtime", code: "takeover_app_runtime", app: i.name.slice(0, 80), ...(rt.flags?.length ? { flags: rt.flags.join(", ").slice(0, 200) } : {}) });
    }
    if (carried) await this.saveItems(row.id, items);
    // A service that starts at the switch must start with the keys and passwords Coolify's containers run with RIGHT NOW (checked here, while they still
    // run: after the stop a wrong master key is only found when the service does not come up). One that cannot be aligned is refused, by name.
    for (const i of items.filter((x) => x.state === "prepared" && x.kind === "service" && (x.exclusive || x.afterSwitch))) {
      const env = await this.alignServiceEnv(userId, row, i);
      if (env.state === "same") {
        // a refusal of an earlier try that was fixed since: nothing of it stays on the item
        if (i.spec) {
          delete i.spec;
          await this.saveItems(row.id, items);
        }
        continue;
      }
      i.spec = env.state === "unreadable" ? { state: "unreadable" } : { state: "differs", ...(env.flags?.length ? { flags: env.flags } : {}) };
      await this.saveItems(row.id, items);
      throw new ConflictException({ statusCode: 409, message: "takeover_service_env", code: "takeover_service_env", service: i.name.slice(0, 80), ...(env.flags?.length ? { flags: env.flags.join(", ").slice(0, 200) } : {}) });
    }
    // The whole box is read again: what would lose its address or its database at the switch, who talks to each database right now, a host port
    // another container holds, a backup Coolify makes that Tugra does not. Any of it refuses the switch here, by name.
    const api = await this.settingsApi(row);
    const look = await this.look(server.id, items);
    await this.joinServiceNets(userId, row, items, look.census);
    await this.joinDbNet(userId, row, items, look.census);
    for (const i of items.filter((x) => x.kind === "database" && x.state === "prepared")) {
      const p = look.census ? dbProxyOf(look.census, i.uuid) : null;
      if (p) i.dbProxy = { id: p.id, name: p.name, image: p.image, restart: p.restart, running: p.running };
      else delete i.dbProxy;
    }
    await this.saveItems(row.id, items);
    const box = await this.judgeBox(row, items, look, api);
    if (box.blockers.length > 0) {
      const b = box.blockers[0];
      throw new ConflictException({ statusCode: 409, message: "takeover_box_blocked", code: "takeover_box_blocked", container: b.name.slice(0, 80), reason: b.reason, count: box.blockers.length });
    }
    // every Coolify volume Tugra will run on is pinned (kept in use), so a cleanup in Coolify can never remove the data under Tugra
    const toPin = [...new Set(items.filter((x) => x.state === "prepared").flatMap((x) => this.dataOf(x).volumes))];
    if (toPin.length > 0) {
      const have = await this.run(server.id, buildPinCheckScript(toPin), (o) => parsePins(o, toPin));
      const missing = toPin.filter((v) => have?.get(v) !== "ok");
      if (missing.length > 0) {
        const again = await this.run(server.id, buildPinScript(missing), (o) => parsePins(o, missing));
        const bad = missing.find((v) => again?.get(v) !== "ok");
        if (bad !== undefined) {
          const owner = items.find((x) => this.dataOf(x).volumes.includes(bad));
          throw new ConflictException({ statusCode: 409, message: "takeover_volume_pin", code: "takeover_volume_pin", app: (owner?.name ?? "").slice(0, 80) });
        }
      }
    }
    // the local tags of the exact images are checked again (a cleanup or a person may have removed one since the test): put back, or the switch does not start
    const toTag = [...new Map(items.filter((x) => x.state === "prepared").flatMap((x) => x.localTags ?? []).map((t) => [t.tag, t])).values()];
    if (toTag.length > 0) {
      const have = await this.run(server.id, buildLocalTagCheckScript(toTag), (o) => parseLocalTags(o, toTag));
      const gone = toTag.filter((t) => have?.get(t.tag) !== "ok");
      if (gone.length > 0) {
        const again = await this.run(server.id, buildLocalTagScript(gone), (o) => parseLocalTags(o, gone));
        const bad = gone.find((t) => again?.get(t.tag) !== "ok");
        if (bad !== undefined) {
          const owner = items.find((x) => (x.localTags ?? []).some((t) => t.tag === bad.tag));
          throw new ConflictException({ statusCode: 409, message: "takeover_image_pin", code: "takeover_image_pin", app: (owner?.name ?? "").slice(0, 80), image: imageNameOf(owner) });
        }
      }
    }
    // the exact image of every item is pinned too (a registry may not serve it again, and a cleanup removes every image no container uses)
    const toPinImg = [...new Set(items.filter((x) => x.state === "prepared").flatMap((x) => this.imageIdsOf(x)))];
    if (toPinImg.length > 0) {
      const have = await this.run(server.id, buildImagePinCheckScript(toPinImg), (o) => parseImagePins(o, toPinImg));
      const missing = toPinImg.filter((v) => have?.get(v) !== "ok");
      if (missing.length > 0) {
        const again = await this.run(server.id, buildImagePinScript(missing), (o) => parseImagePins(o, missing));
        const bad = missing.find((v) => again?.get(v) !== "ok");
        if (bad !== undefined) {
          const owner = items.find((x) => this.imageIdsOf(x).includes(bad));
          throw new ConflictException({ statusCode: 409, message: "takeover_image_pin", code: "takeover_image_pin", app: (owner?.name ?? "").slice(0, 80), image: imageNameOf(owner) });
        }
      }
    }
    // What the test switched is what Coolify runs NOW (read again, after the box and the pins): a container whose state cannot be read, or that
    // changed since the identity check above, refuses the switch before anything is touched; the retry tests again.
    const toSwitch = items.filter((i) => i.state === "prepared" && (i.exclusive || i.afterSwitch) && hasCtrs(i));
    const switchedNow = toSwitch.flatMap((i) => stopCtrs(i).map((c) => ({ c, i })));
    if (switchedNow.length > 0) {
      const ids = switchedNow.map((x) => x.c.id);
      const out = await this.world.exec(server.id, buildSourceStateScript(switchedNow.map((x) => x.c)), HOST_T).catch(() => ({ exitCode: 1, output: "" }));
      const st = parseStateOutput(out.output, ids);
      const changed = switchedNow.find((x) => st.get(x.c.id) !== "true" && st.get(x.c.id) !== "false");
      if (changed) throw new ConflictException({ statusCode: 409, message: "takeover_source_changed", code: "takeover_source_changed", app: changed.i.name.slice(0, 80) });
    }
    // The gate at the door was judged before this preflight, which can take minutes: a pass or a yardstick that went stale meanwhile must not authorize
    // the switch. Judged again right before it starts, with nothing of Coolify's touched yet.
    const gateNow = swapGate(items, this.latestTest(row), this.world.now());
    if (!gateNow.ok) throw new ConflictException({ statusCode: 409, message: `takeover_${gateNow.code}`, code: `takeover_${gateNow.code}`, ...(gateNow.itemRef ? { itemRef: gateNow.itemRef } : {}), ...(gateNow.host ? { host: gateNow.host } : {}) });
    const plan = this.planOf(row);
    const rb = this.rollbackOf(row);
    await this.setStatus(row, "SWAPPING", null);
    const active = items.filter((i) => i.state === "prepared");
    const ex = active.filter((i) => i.exclusive && hasCtrs(i));
    // everything that is stopped on Coolify's side and started under Tugra at the switch: what shares data with Coolify's copy, what talks to a
    // switched database, and what has no domain (a worker, a cron runner, a bot: it is never run beside Coolify's copy, or it would work twice)
    const sw = active.filter((i) => (i.exclusive || i.afterSwitch) && hasCtrs(i));
    // Coolify's own settings first (recorded before each change): a git push in the next minutes must not deploy a second copy
    await this.handOver(row, items, api);
    const halt = async (list: ReturnType<typeof stopCtrs>, policyCode: TakeoverFailureCode, stopCode: TakeoverFailureCode): Promise<TakeoverFailureCode | null> => {
      if (list.length === 0) return null;
      const ids = list.map((c) => c.id);
      const pol = parsePolicy((await this.world.exec(server.id, buildRestartPolicyScript(list.map((c) => ({ id: c.id, name: c.name, image: c.image, policy: "no" as const }))), HOST_T)).output, ids);
      // a container that is gone or was replaced is never taken as stopped: a new one may be running on the same data
      if (ids.some((x) => pol.get(x) === "gone" || pol.get(x) === "mismatch")) return "exclusive_gone";
      if (ids.some((x) => pol.get(x) !== "ok")) return policyCode;
      // each container gets up to 120 s to stop, one after another: the script is given that time for every one of them plus a margin
      const stop = parseStopOutput((await this.world.exec(server.id, buildSourceStopScript(list), 30_000 + 130_000 * list.length)).output, ids);
      if (ids.some((x) => stop.get(x) === "gone" || stop.get(x) === "mismatch")) return "exclusive_gone";
      if (ids.some((x) => stop.get(x) !== "stopped")) return stopCode;
      return null;
    };
    const refuseHeld = async (held: string[] | null): Promise<TakeoverView | null> => {
      if (held !== null && held.length === 0) return null;
      const side = this.sideOf(await this.rowOf(row.id));
      side.holder = (held?.[0] ?? "").slice(0, 120);
      await this.saveSide(row.id, side);
      return this.abandon(userId, row, items, "volume_in_use");
    };

    // 1. apps that share data with Coolify's copy: its restart policy first, then stop it, then start Tugra's on the same data. The apps that
    // write to a switched database go quiet FIRST, and the yardstick of each database is read again once they are quiet and before the
    // database itself stops: what the test read days ago is stale (the apps kept writing, the owner took time to approve). A service is
    // switched as a whole: its containers stop dependents first and its database-like containers last, and start through the compose app.
    // Coolify's copy of every one of them is stopped before Tugra's starts: nothing ever runs twice.
    if (sw.length > 0) {
      const dbs = ex.filter((i) => i.kind === "database");
      const svcs = sw.filter((i) => i.kind === "service");
      // a public database's port proxy (`<uuid>-proxy`) goes quiet with the apps: clients from outside stop writing before the yardstick is read, and
      // the host port is free for Tugra's container
      const proxies = dbs.flatMap((i) => (i.dbProxy?.running ? [{ id: i.dbProxy.id, name: i.dbProxy.name, image: i.dbProxy.image, restart: i.dbProxy.restart, ports: "", itemRef: i.itemRef }] : []));
      const first = [...sw.filter((i) => i.kind !== "database" && i.kind !== "service").flatMap((i) => stopCtrs(i)), ...svcs.flatMap((i) => stopCtrs(i, "rest")), ...proxies];
      const last = [...dbs.flatMap((i) => stopCtrs(i)), ...svcs.flatMap((i) => stopCtrs(i, "db"))];
      // written BEFORE the first policy change: a partial failure below must still give every recorded policy back
      rb.exclusiveStopped = true;
      await this.saveRollback(row.id, rb);
      const quietFail = await halt(first, "exclusive_policy_failed", "exclusive_stop_failed");
      if (quietFail) return this.abandon(userId, row, items, quietFail);
      const svcDbs = svcs.flatMap((i) => (i.members ?? []).filter((m) => m.engine).map((m) => ({ i, m })));
      if (dbs.length > 0 || svcDbs.length > 0) {
        const fresh = await this.fingerprint(server.id, [
          ...dbs.map((i) => ({ engine: i.engine as DbTarget["engine"], ref: { kind: "recorded" as const, ctr: recorded(i) } })),
          ...svcDbs.map(({ m }) => ({ engine: m.engine as DbTarget["engine"], ref: { kind: "recorded" as const, ctr: { id: m.container.id, name: m.container.name, image: m.container.image } } })),
        ], DB_READY_SECS_RUNNING);
        for (const i of dbs) {
          const fp = fresh?.get((i.container as NonNullable<TakeoverItem["container"]>).id);
          if (!fp || fp.state !== "ok") {
            const reason = dbVerifyReason(null, fp);
            i.verify = { level: i.verify?.level ?? checkLevelOf(i.engine as DbTarget["engine"]), state: "failed", reason };
            await this.saveItems(row.id, items);
            // Coolify's own container could not be read before it stopped: not a verdict on Tugra's copy (the generic code), unless the cause is a refused login or a down engine
            return this.abandon(userId, row, items, reason === "differs" ? "database_verify_failed" : DB_FAILURE[reason]);
          }
          i.dbBefore = fp;
        }
        for (const { m } of svcDbs) {
          const fp = fresh?.get(m.container.id);
          if (!fp || fp.state !== "ok") {
            m.dbVerify = { level: memberLevel(m), state: "failed", reason: dbVerifyReason(null, fp) };
            await this.saveItems(row.id, items);
            return this.abandon(userId, row, items, "service_verify_failed");
          }
          m.dbBefore = fp;
        }
        await this.saveItems(row.id, items);
      }
      const dbFail = await halt(last, "exclusive_policy_failed", "exclusive_stop_failed");
      if (dbFail) return this.abandon(userId, row, items, dbFail);
      // from here Coolify may not start any of them again (a push deploy, a Start or Redeploy in Coolify): the guard stops it the moment it starts
      if (!(await this.putGuard(row, items, false))) return this.abandon(userId, row, items, "guard_failed");
      // nobody at all writes to the data Tugra's copies are about to start on (a container Coolify started since the test, a second copy of anything)
      const before = await refuseHeld(await this.holders(server.id, sw, false));
      if (before) return before;
      // databases first (what the apps need), each checked against what Coolify's container showed; then the apps and services that share data
      for (const i of dbs) {
        const r = await this.world.runDatabase(userId, i.appId);
        if (!r.ok) return this.abandon(userId, row, items, "database_start_failed");
      }
      // before any data is judged: does each container Tugra started run exactly what Coolify's ran? One that does not puts everything back, by name
      const live = await this.liveSpecCheck(server.id, dbs, coolifySpecs, coolifyImages);
      for (const i of dbs) {
        if (!live.has(i.appId)) continue;
        const d = live.get(i.appId);
        if (d && d.length === 0) continue;
        i.spec = d ? { state: "differs", flags: d } : { state: "unreadable" };
        i.verify = { level: i.verify?.level ?? checkLevelOf(i.engine as DbTarget["engine"]), state: "failed", reason: "runtime_differs" };
        await this.saveItems(row.id, items);
        return this.abandon(userId, row, items, "database_runtime_differs");
      }
      if (dbs.length > 0) {
        // Tugra's own container is probed with the login its record has (never a variable the container may not carry)
        const targets: DbTarget[] = [];
        for (const i of dbs) {
          const lg = await this.world.databaseLogin(i.appId).catch(() => null);
          targets.push({ engine: i.engine as DbTarget["engine"], ref: { kind: "name", name: dbContainerName({ id: i.appId }), ...(lg ? { login: { user: lg.username, password: lg.password, database: lg.database, ...(lg.rootPassword ? { rootPassword: lg.rootPassword } : {}) } } : {}) } });
        }
        // the engine gets a bounded time to open (crash recovery, a first start) before it counts as not ready
        const after = await this.fingerprint(server.id, targets, DB_READY_SECS);
        let bad: TakeoverFailureCode | null = null;
        for (const i of dbs) {
          const fpAfter = after?.get(dbContainerName({ id: i.appId }));
          const ok = sameDatabase(i.dbBefore, fpAfter);
          const reason = ok ? undefined : dbVerifyReason(i.dbBefore, fpAfter);
          i.verify = { level: i.verify?.level ?? checkLevelOf(i.engine as DbTarget["engine"]), state: ok ? "ok" : "failed", ...(reason ? { reason } : {}) };
          if (reason && !bad) bad = DB_FAILURE[reason];
        }
        await this.saveItems(row.id, items);
        if (bad) return this.abandon(userId, row, items, bad);
      }
      for (const i of ex.filter((x) => x.kind !== "database")) {
        const code = await this.startItem(userId, row, items, server.id, i);
        if (code) return this.abandon(userId, row, items, code);
      }
      // exactly one writer on each: Tugra's copy, and nothing else
      const after = await refuseHeld(await this.holders(server.id, ex, true));
      if (after) return after;
    }
    // apps and services that talk to a switched database run once it does
    for (const i of active.filter((x) => x.afterSwitch && !x.exclusive)) {
      const code = await this.startItem(userId, row, items, server.id, i);
      if (code) return this.abandon(userId, row, items, code);
    }

    // services that ran next to Coolify's copy: network names and databases settled before the proxies change
    for (const i of active.filter((x) => x.kind === "service" && !x.exclusive && !x.afterSwitch)) {
      const code = await this.settleAlongside(userId, row, items, server.id, i);
      if (code) return this.abandon(userId, row, items, code);
    }

    // 2. Coolify's certificates as the fallback, before Tugra's proxy takes the ports
    const hosts = domainsOf(active).map((d) => d.host);
    // a server whose apps have no domain at all (only workers) has no certificate to carry
    const fb = hosts.length === 0 ? null : await this.run(server.id, buildFallbackInstallScript({ hosts }), (o) => parseFallbackInstall(o, hosts), { hostNamespaces: true });
    // the store could not be read (or the host could not be entered): every host then serves the proxy's default certificate until a new one is issued, and the audit row says so
    const fallbackUnread = hosts.length === 0 ? 0 : fb ? hosts.filter((h) => fb.get(h)?.outcome === "noacme").length : hosts.length;
    const now = this.world.now().toISOString();
    for (const i of active) {
      for (const d of i.domains) {
        const r = fb?.get(d.host);
        if (r?.outcome === "installed") {
          i.fallbackSerial[d.host] = r.serial;
          i.fallbackAt[d.host] = now;
          (i.fallbackSince ??= {})[d.host] ??= now;
          if (r.notAfter) (i.fallbackNotAfter ??= {})[d.host] = r.notAfter;
          // a certificate valid for weeks stays the one served: replacing it now would show every client the proxy's default one for a while
          d.cert = keepable(i, d.host, this.world.now()) ? "kept" : "fallback";
        }
      }
    }
    await this.saveItems(row.id, items);

    // Coolify's answer for an unknown host (a 503 or its redirect) comes along, before Tugra's proxy takes the ports
    const catchall = this.planOf(row).proxyConfig?.catchall;
    // its error page first, when it can be carried; one that cannot be served now leaves the plain 503, and the plan says so
    if (catchall?.kind === "503" && catchall.pageCarried) {
      const served = await this.run(server.id, buildErrorPageInstallScript(), (o) => (o.includes("TUGRA_IP_ERRPAGE_OK") ? true : null), { hostNamespaces: true });
      if (!served) {
        catchall.pageCarried = false;
        await this.prisma.coolifyTakeover.update({ where: { id: row.id }, data: { plan: this.planOf(row) as unknown as Prisma.InputJsonValue } });
      }
    }
    if (catchall && !(await this.run(server.id, buildCatchallInstallScript(catchall), (o) => (o.includes("TUGRA_IP_CATCHALL_OK") ? true : null), { hostNamespaces: true }))) return this.abandon(userId, row, items, "swap_error");

    // 3. the proxies: Coolify's stops (restart policy first), Tugra's publishes :80/:443
    rb.swapStarted = true;
    await this.saveRollback(row.id, rb);
    const stopped = await stopSourceProxy(this.host, server.id, plan.proxy.containerId);
    if (!stopped || stopped.updateFailed || stopped.sourceRunning === true) return this.abandon(userId, row, items, "swap_stop_failed");
    await this.world.setProxyBind(server.id, "public");
    try {
      await this.world.startProxy(userId, server.id);
    } catch {
      // the state read below decides: a start that failed is judged by what the box looks like, not by the error
    }
    const st = await swapHostState(this.host, server.id, plan.proxy.containerId);
    if (!st || st.target !== "running" || !targetPublishesWeb(st) || st.sourceRunning === true) return this.abandon(userId, row, items, "swap_start_failed");

    // an app with no domain has nothing to probe: it is judged by its container (up, healthy where it has a health check, the same on two polls);
    // one that does not come up puts the whole switch back, and the failure names it
    const workers = active.filter((i) => isWorker(i) && hasCtrs(i));
    if (workers.length > 0) {
      await this.waitWorkers(server.id, workers);
      await this.saveItems(row.id, items);
      if (workers.some((i) => i.ready !== "ok")) return this.abandon(userId, row, items, "app_not_ready");
    }

    // 4. the apps that were tested next to Coolify's copy: Tugra's copy serves them now, so Coolify's copy stops (restart policy `no`, recorded) and
    // nothing runs twice after the switch (an in-process scheduler, a queue consumer, a mailer)
    const alongside = active.filter((i) => !i.exclusive && !i.afterSwitch && i.kind !== "database" && hasCtrs(i));
    if (alongside.length > 0) {
      for (const i of alongside) i.coolifyStopped = true;
      await this.saveItems(row.id, items);
      rb.exclusiveStopped = true;
      await this.saveRollback(row.id, rb);
      const lateFail = await halt(alongside.flatMap((i) => stopCtrs(i)), "exclusive_policy_failed", "exclusive_stop_failed");
      if (lateFail) return this.abandon(userId, row, items, lateFail);
    }
    // and the guard now keeps every moved resource's Coolify copy stopped
    if (!(await this.putGuard(row, items, true))) return this.abandon(userId, row, items, "guard_failed");

    // an app started at the switch gets the same chance to come up as one tested alongside before its domains are judged: running (healthy where it
    // has a check) on two polls, then a short settle. One still starting is not judged here (its domains stay pending; the next check judges them)
    const booting = await this.waitStarted(server.id, active.filter((i) => (i.exclusive || i.afterSwitch) && (i.kind === undefined || i.kind === "app") && i.domains.length > 0 && hasCtrs(i)));

    for (const i of active) i.state = "switched";
    await this.saveItems(row.id, items);
    await this.setStatus(row, "SWAPPED", null);
    await this.checkFinalOwned(userId, row, server.id, items, booting, true, false);
    rb.finalPartial = items.some((i) => i.state === "switched" && i.domains.some((d) => d.finalCheck === "pending"));
    await this.saveRollback(row.id, rb);
    await this.saveItems(row.id, items);
    await this.audit.log({ actor: userId, action: "coolify.takeover.swap", target: row.id, meta: { apps: active.length, switched: ex.length, domains: hosts.length, fallbacks: items.flatMap((i) => i.domains).filter((d) => d.cert === "fallback").length, ...(fallbackUnread > 0 ? { fallbackUnread } : {}), ...(row.runId ? { runId: row.runId } : {}) } });
    return this.fresh(row.id);
  }

  /** Reverse what the swap did so far (the same way a give-back does) and end FAILED with the reason. */
  private async abandon(userId: string, row: Row, items: TakeoverItem[], code: TakeoverFailureCode): Promise<TakeoverView> {
    const r = await this.undo(userId, row.id, items);
    await this.saveItems(row.id, items);
    await this.prisma.coolifyTakeover.update({ where: { id: row.id }, data: { status: "FAILED", failureCode: r.ok ? code : r.step === "tugra_still_running" ? "give_back_unproven" : "give_back_failed" } });
    await this.audit.log({ actor: userId, action: "coolify.takeover.swap", target: row.id, meta: { failure: code, reversed: r.ok, ...(r.ok && r.networksLeft > 0 ? { networksNotRestored: r.networksLeft } : {}) } });
    return this.fresh(row.id);
  }

  /**
   * Wait (bounded, like an app tested alongside) for the apps started at the switch to come up: running, healthy where they have a check, the same
   * on two polls; then a short settle. Returns the item refs still not up: their domains are not judged yet (shown as still starting, not failed).
   */
  private async waitStarted(serverId: string, list: TakeoverItem[]): Promise<Set<string>> {
    if (list.length === 0) return new Set();
    const nameOf = (i: TakeoverItem): string => containerName({ id: i.appId });
    const order = list.map(nameOf);
    let prev: MemberProbe[] | null = null;
    let notReady = new Set(order);
    for (let n = 0; n < APP_READY_POLLS; n++) {
      const probes = await this.run(serverId, buildAppReadyScript(order), parseAppReady);
      if (probes) {
        const cur: MemberProbe[] = probes.map((p) => ({ service: p.name, ...p }));
        const verdict = judgeReady(prev, cur, order);
        prev = cur;
        notReady = new Set(verdict.notReady);
        if (verdict.ready || verdict.notReady.every((x) => verdict.dead.includes(x))) break;
      }
      await this.world.sleep(READY_POLL_MS);
    }
    if (notReady.size < order.length) await this.world.sleep(SETTLE_MS);
    return new Set(list.filter((i) => notReady.has(nameOf(i))).map((i) => i.itemRef));
  }

  /**
   * Every domain through the proxy that now owns the box, against what Coolify answered before. An app in `booting` is still coming up: not judged yet.
   * Like the test beside Coolify's copy, a domain is not called different on its first look: `waitReady` (right after the switch, when the containers
   * have just started) waits for each domain to answer without a server error, and a mismatch is looked at again before it is a verdict. A pass that
   * runs later (the verify timer) does not wait for an answer, only repeats a mismatch, so a site that is really down costs seconds, not minutes.
   */
  private async checkFinal(serverId: string, items: TakeoverItem[], booting: ReadonlySet<string> = new Set(), waitReady = false, resume = false): Promise<void> {
    const active = items.filter((i) => i.state === "switched" && !booting.has(i.itemRef));
    const hosts = [...new Set(active.flatMap((i) => i.domains.map((d) => d.host)))];
    if (hosts.length === 0) return;
    const nowMs = this.world.now().getTime();
    // a pass that goes on from one that ran out of time does not look again at a domain that was verified lately: what is left is looked at first
    const stands = (d: { finalCheck: string; finalPassedAt?: string }): boolean => resume && d.finalCheck === "ok" && !!d.finalPassedAt && nowMs - Date.parse(d.finalPassedAt) < EVIDENCE_FRESH_MS;
    const openHosts = new Set(active.flatMap((i) => i.domains.filter((d) => !stands(d)).map((d) => d.host)));
    const needed = hosts.filter((h) => openHosts.has(h));
    if (needed.length === 0) return;
    const base: DarkProber = this.darkProber(serverId, "local", pathsOf(active));
    // the box's own proxy answers for Coolify no more: the yardstick is what was accepted before the switch, frozen, never read again
    const prober: DarkProber = { ...base, baseline: async () => ({ hosts: {} }) };
    const known: Record<string, ProbeResult> = {};
    for (const i of active) for (const d of i.domains) if (i.baseline[d.host]) known[d.host] = i.baseline[d.host];
    const res = await compareWhenReady(prober, needed, known, { waitReady, budgetMs: waitReady ? DARK_FINAL_BUDGET_MS : DARK_VERIFY_BUDGET_MS });
    const stamp = this.world.now().toISOString();
    for (const i of active) {
      for (const d of i.domains) {
        if (!openHosts.has(d.host)) continue;
        const o: DarkHostOutcome | undefined = "fail" in res ? undefined : res.hosts[d.host];
        if (!o) {
          d.finalCheck = "failed";
          continue;
        }
        if (o.state === "same") {
          d.finalCheck = "ok";
          d.finalPassedAt = stamp;
          delete d.finalCheckInfo;
          continue;
        }
        delete d.finalPassedAt;
        // what the verdict rests on is kept per phase and added to by every pass that did not end it: a verify pass does not start the count over
        const checks = sumChecks(d.finalCheckInfo?.checks, o.checks);
        d.finalCheckInfo = { ...checkOf(o.reason, o.baseline ?? i.baseline[d.host], o.candidate), checks };
        // out of time with the answer not settled: left for the next pass (the lock is not held for minutes), not called failed
        d.finalCheck = conclusive(o, checks) ? "failed" : "pending";
      }
    }
  }

  /** Positive evidence that Tugra's proxy publishes :80/:443 and Coolify's does not run. A box that cannot be read is no evidence. */
  private async holdsPorts(row: Row, serverId: string): Promise<boolean> {
    const held = await swapHostState(this.host, serverId, this.planOf(row).proxy.containerId).catch(() => null);
    return !!held && held.sourceRunning !== true && held.target === "running" && targetPublishesWeb(held);
  }

  /**
   * {@link checkFinal}, credited only when Tugra's proxy is positively seen holding the ports before AND after the look: through `127.0.0.1` the
   * probe reaches whichever proxy owns them, so an answer that came while Coolify's proxy held them (or while nothing could be read) is not Tugra's.
   * `lost`: the ports are found taken (the takeover is SWAPPED with `swap_lost`); `unknown`: not proven either way. Neither credits anything: the
   * domains stay `pending`.
   */
  private async checkFinalOwned(userId: string, row: Row, serverId: string, items: TakeoverItem[], booting: ReadonlySet<string>, waitReady: boolean, auto: boolean, resume = false): Promise<"owned" | "lost" | "unknown" | "blocked"> {
    const uncredit = (): void => {
      for (const i of items) {
        for (const d of i.domains) {
          if (i.state !== "switched" || booting.has(i.itemRef)) continue;
          if (d.finalCheck !== "pending") d.finalCheck = "pending";
          delete d.finalPassedAt;
        }
      }
    };
    const block = async (code: "route_ambiguous" | "baseline_missing"): Promise<"blocked"> => {
      uncredit();
      if (row.failureCode !== code) {
        await this.setStatus(row, "SWAPPED", code);
        await this.audit.log({ actor: userId, action: "coolify.takeover.verify", target: row.id, meta: { failure: code, ...(auto ? { auto: true } : {}) } });
      }
      return "blocked";
    };
    // A takeover made before routes were told apart may serve one hostname at two paths: one look per hostname would credit both, so nothing is credited
    // and the takeover says why (the owner gives the server back, or fixes the routes and plans again)
    if (ambiguousRoute(items.filter((i) => i.state === "switched" || i.state === "prepared"))) return block("route_ambiguous");
    // A switched domain whose Coolify answer was never read (a takeover made before every routed domain was read first) cannot be compared with anything:
    // it is said, once, instead of staying pending for ever
    if (items.some((i) => i.state === "switched" && i.domains.some((d) => !hasBaseline(i, d.host)))) return block("baseline_missing");
    const uncredited = async (): Promise<"lost" | "unknown"> => {
      uncredit();
      return (await this.portsLost(userId, row, serverId, auto)) ? "lost" : "unknown";
    };
    if (!(await this.holdsPorts(row, serverId))) return uncredited();
    await this.checkFinal(serverId, items, booting, waitReady, resume);
    if (!(await this.holdsPorts(row, serverId))) return uncredited();
    return "owned";
  }

  // ───────────────────────────── verify (re-check and new certificates) ─────────────────────────────

  /**
   * Check every domain again and work on the certificates, a few domains per call. For a domain on Coolify's fallback certificate, the
   * fallback is taken away and the hub waits for a NEW Let's Encrypt certificate to be served; if it does not come in time the fallback is put
   * back and the domain stays marked failed (and is tried again on the next call, up to a few attempts). Oldest fallback first, so none is
   * served much past the short window.
   */
  async verify(userId: string, id: string): Promise<TakeoverView> {
    // pressed by the owner: the cause may be fixed by now (DNS, port 80), so a domain that used its attempts gets new ones
    return this.exclusive(id, async () => {
      await this.requireStandalone((await this.acting(userId, id)).row);
      return this.verifyPass(userId, id, false, true);
    });
  }

  /**
   * The same pass on a timer, for every takeover still on Coolify's fallback certificates (the owner said "a few minutes at most", so the hub
   * does not wait to be asked). Acts as the owner who planned the takeover and skips it if that person is no longer an owner of the team;
   * every pass is audited with `auto`. A takeover another call is working on is left to that call. Returns how many were worked on.
   */
  async sweepFallbacks(): Promise<number> {
    const rows = (await this.prisma.coolifyTakeover.findMany({ where: { status: "SWAPPED" } })) as Row[];
    let done = 0;
    const seen = new Set<string>();
    // the guard of every switched server first: a Coolify container of a moved resource that was started again is stopped on the box at once; here it
    // is recorded and raised by name, and a guard that does not run is put back
    for (const row of [...rows, ...((await this.prisma.coolifyTakeover.findMany({ where: { status: "VERIFIED" } })) as Row[])]) {
      if (this.active.has(row.id) || this.sideOf(row).guard !== "on") continue;
      // acting as the owner who planned it (one who is no longer an owner of the team is not acted for: the next tick looks again)
      await this.exclusive(row.id, async () => {
        const { row: fresh } = await this.acting(row.actorId, row.id);
        await this.watchGuard(fresh, this.itemsOf(fresh));
      }).catch(() => undefined);
    }
    for (const row of rows) {
      seen.add(row.id);
      if (row.status !== "SWAPPED" || this.active.has(row.id)) continue;
      // a takeover whose attempts are used and whose failure is shown is still looked at: the pass makes no new attempt, writes no audit row, and
      // recognises a certificate that arrived on its own since. One whose box cannot tell a new certificate from the old (no openssl) has nothing to look at.
      if (row.failureCode === "cert_check_unavailable" && !certWorkLeft(this.itemsOf(row), this.world.now())) continue;
      try {
        await this.exclusive(row.id, () => this.verifyPass(row.actorId, row.id, true));
        done += 1;
      } catch {
        // not an owner any more, agent offline or the takeover moved on: the next tick looks again
      }
    }
    // A VERIFIED takeover with a kept certificate that entered its renewal window: renewed on the timer, as the proxy would renew its own.
    const kept = (await this.prisma.coolifyTakeover.findMany({ where: { status: "VERIFIED" } })) as Row[];
    for (const row of kept) {
      if (row.status !== "VERIFIED" || seen.has(row.id) || this.active.has(row.id) || !certWorkLeft(this.itemsOf(row), this.world.now())) continue;
      seen.add(row.id);
      try {
        await this.exclusive(row.id, () => this.verifyPass(row.actorId, row.id, true));
        done += 1;
      } catch {
        // not an owner any more, agent offline or the takeover moved on: the next tick looks again
      }
    }
    // A VERIFIED takeover that Coolify can still be given back to: Coolify's proxy may have been started again by someone or by Coolify itself.
    const watched = (await this.prisma.coolifyTakeover.findMany({ where: { status: "VERIFIED", giveBackAvailable: true } })) as Row[];
    for (const row of watched) {
      if (row.status !== "VERIFIED" || seen.has(row.id) || this.active.has(row.id)) continue;
      try {
        await this.exclusive(row.id, async () => {
          const { row: fresh, server } = await this.acting(row.actorId, row.id);
          if (fresh.status === "VERIFIED") await this.portsLost(row.actorId, fresh, server.id, true);
        });
      } catch {
        // not an owner any more, agent offline or the takeover moved on: the next tick looks again
      }
    }
    return done;
  }

  /**
   * A hub that restarted (or died) in the middle of a swap or a give-back left the row in SWAPPING or GIVING_BACK with no process behind it:
   * nothing else would ever move it, the server stayed held and a run's undo kept failing. Called once at boot, when this process holds no
   * lock: each such row ends FAILED, which the owner (and a run's undo) gives back from. The box is not touched here. Returns how many rows.
   */
  async recoverInterrupted(): Promise<number> {
    const rows = (await this.prisma.coolifyTakeover.findMany({ where: { status: { in: ["SWAPPING", "GIVING_BACK"] } } })) as Row[];
    let n = 0;
    for (const row of rows) {
      if (this.active.has(row.id)) continue;
      const failureCode: TakeoverFailureCode = row.status === "SWAPPING" ? "swap_interrupted" : "give_back_failed";
      const moved = await this.prisma.coolifyTakeover.updateMany({ where: { id: row.id, status: row.status }, data: { status: "FAILED", failureCode, phase: null } });
      if (moved.count === 0) continue;
      n += 1;
      await this.audit.log({ actor: row.actorId, action: "coolify.takeover.recover", target: row.id, meta: { from: row.status, failure: failureCode } });
    }
    return n;
  }

  /**
   * One pass. `retry` = the owner asked for it (the verify button, or a retry of CUTOVER): the domains that used their certificate attempts
   * get new ones. A timer or a poll never does, or the attempts would never run out. Either way a domain with no attempts left is looked at
   * first, without taking anything away: a certificate the proxy obtained on its own since is recognised.
   */
  private async verifyPass(userId: string, id: string, auto: boolean, retry = false): Promise<TakeoverView> {
    const { row, server } = await this.acting(userId, id);
    if (row.status !== "SWAPPED" && row.status !== "VERIFIED") throw new ConflictException("takeover_not_swapped");
    const items = this.itemsOf(row);
    if (retry) for (const i of items) for (const d of i.domains) if (certExhausted(i, d.host, d.cert)) i.certAttempts[d.host] = 0;
    // what the box says of Coolify's side: a takeover whose Coolify side is provably gone no longer holds its server, and one whose box cannot be read says so
    const look = row.status === "SWAPPED" ? await this.lookAtSource(row, server.id) : null;
    // Who holds :80/:443 right now. The domain probes below go through whichever proxy answers, so they cannot tell Tugra's from Coolify's:
    // when Coolify's proxy runs again (or Tugra's lost the ports) nothing below is judged as if Tugra served it.
    if (await this.portsLost(userId, row, server.id, auto)) return this.fresh(row.id);
    // an answer is credited only when Tugra's proxy is positively seen holding the ports before and after the look (the pauses of a retry give Coolify
    // time to take them back, and a box that cannot be read proves nothing): otherwise nothing of this pass is kept (it is not saved) and no certificate work starts
    const rbNow = this.rollbackOf(row);
    if ((await this.checkFinalOwned(userId, row, server.id, items, new Set(), false, auto, rbNow.finalPartial === true)) !== "owned") {
      // what was not credited is written down: a row that kept its old passes would read as verified to the run (and end its freeze) while nothing is proven
      await this.saveItems(row.id, items);
      // and a VERIFIED row whose checks were taken back is SWAPPED again, so the run asks for the verification (and the timer does it) instead of waiting on checks nobody remakes
      if (row.status === "VERIFIED") await this.setStatus(row, "SWAPPED", (row.failureCode as string | null) ?? null);
      // stuck with a box nobody can read: the owner is told, not left with domains that stay pending without a word
      else if (look && look.proof === "unread" && look.unreadMs >= UNREADABLE_SURFACE_MS && row.failureCode !== "source_unreadable") {
        await this.setStatus(row, "SWAPPED", "source_unreadable");
        await this.audit.log({ actor: userId, action: "coolify.takeover.verify", target: row.id, meta: { failure: "source_unreadable", minutes: Math.round(look.unreadMs / 60_000), ...(auto ? { auto: true } : {}) } });
      }
      return this.fresh(row.id);
    }
    // a pass that ran out of time goes on from what it settled (within its freshness window) instead of starting from the first host again
    rbNow.finalPartial = items.some((i) => i.state === "switched" && i.domains.some((d) => d.finalCheck === "pending"));
    await this.saveRollback(row.id, rbNow);
    await this.checkMembers(server.id, items);
    const late = await this.recognizeLate(server.id, items);
    const now = this.world.now();
    // Coolify's certificate that is still valid past the renewal window is kept as it is (nothing is taken away): "Try again" never re-orders one
    for (const i of items.filter((x) => x.state === "switched")) for (const d of i.domains) if ((d.cert === "fallback" || d.cert === "failed") && keepable(i, d.host, now)) d.cert = "kept";
    const queue = items
      .filter((i) => i.state === "switched")
      .flatMap((i) => i.domains.filter((d) => certDue(i, d, now) && d.finalCheck === "ok" && (i.certAttempts[d.host] ?? 0) < CERT_MAX_ATTEMPTS).map((d) => ({ i, d })))
      .sort((a, b) => ((a.i.fallbackNotAfter?.[a.d.host] ?? a.i.fallbackAt[a.d.host] ?? "9") < (b.i.fallbackNotAfter?.[b.d.host] ?? b.i.fallbackAt[b.d.host] ?? "9") ? -1 : 1))
      .slice(0, CERT_BATCH);
    let blind = row.failureCode === "cert_check_unavailable";
    // Let's Encrypt's weekly limit is per registered domain across the whole fleet: the orders of every takeover count
    const budget = queue.length > 0 ? await this.orderBudget(row.id, items, now) : new Map<string, number>();
    for (const { i, d } of queue) if ((await this.renew(server.id, i, d, budget, () => this.saveItems(row.id, items))) === "noopenssl") blind = true;
    await this.saveItems(row.id, items);
    const verified = isVerified(items);
    // a check the box cannot make, or Coolify's certificate still served past the limit, is a failure the owner sees, never a quiet stop
    const svcBad = items.some((i) => i.kind === "service" && i.state === "switched" && (i.members ?? []).some((m) => m.ready === "failed"));
    const failure: TakeoverFailureCode | null = verified ? null : svcBad ? "service_not_ready" : blind ? "cert_check_unavailable" : overdueFallbacks(items, this.world.now()).length > 0 ? "fallback_overdue" : null;
    await this.setStatus(row, verified ? "VERIFIED" : "SWAPPED", failure);
    // the timer found nothing to do (no attempt made, no late certificate): no audit row per minute for a takeover that waits for the owner
    if (auto && queue.length === 0 && late === 0) return this.fresh(row.id);
    const all = items.flatMap((i) => i.domains);
    await this.audit.log({
      actor: userId,
      action: "coolify.takeover.verify",
      target: row.id,
      meta: {
        domains: all.length,
        issued: all.filter((d) => d.cert === "issued").length,
        kept: all.filter((d) => d.cert === "kept").length,
        fallback: all.filter((d) => d.cert === "fallback").length,
        failed: all.filter((d) => d.cert === "failed").length,
        checkFailed: all.filter((d) => d.finalCheck === "failed").length,
        ...(failure ? { failure } : {}),
        ...(late > 0 ? { late } : {}),
        ...(retry ? { retry: true } : {}),
        ...(auto ? { auto: true } : {}),
      },
    });
    return this.fresh(row.id);
  }

  /**
   * Look at Coolify's side of a SWAPPED takeover, read from the box, and keep what it proves in the row (`coolifySide.source`):
   *  - Coolify's proxy is GONE (no container is named so and the recorded one does not exist) while Tugra's proxy is seen holding :80/:443: no port
   *    handover can happen any more, so the takeover stops counting as work in flight on its server (`goneSince`, kept from the first look that proved it);
   *  - Coolify's proxy exists, or Tugra's does not hold the ports: nothing is proven, the note is taken back and the takeover holds its server as before;
   *  - the box cannot be read: nothing is proven either way (`unreadSince` counts how long, so a takeover stuck this way can say so).
   * A box that cannot be read is never proof of anything.
   */
  private async lookAtSource(row: Row, serverId: string): Promise<{ proof: SourceProof; unreadMs: number }> {
    const held = await swapHostState(this.host, serverId, this.planOf(row).proxy.containerId).catch(() => null);
    const inspect = await inspectSourceProxy(this.host, serverId);
    const proof = sourceProof(inspect, held);
    const now = this.world.now();
    const fresh = await this.rowOf(row.id);
    const side = this.sideOf(fresh);
    const before = JSON.stringify(side.source ?? {});
    const note: SourceNote = { ...(side.source ?? {}) };
    if (proof === "gone" && tugraServes(held)) note.goneSince ??= now.toISOString();
    else delete note.goneSince;
    if (proof === "unread") note.unreadSince ??= now.toISOString();
    else delete note.unreadSince;
    if (JSON.stringify(note) !== before) {
      if (Object.keys(note).length > 0) side.source = note;
      else delete side.source;
      await this.saveSide(row.id, side);
    }
    return { proof, unreadMs: note.unreadSince ? now.getTime() - Date.parse(note.unreadSince) : 0 };
  }

  /**
   * Does Tugra's proxy still publish :80/:443 while Coolify's proxy is stopped? When the box says otherwise the takeover is SWAPPED with
   * `swap_lost` (never VERIFIED) and the owner decides: give back, or stop Coolify's proxy and check again. A box that cannot be read is not
   * a loss. Returns true when the ports were found lost.
   */
  private async portsLost(userId: string, row: Row, serverId: string, auto: boolean): Promise<boolean> {
    const held = await swapHostState(this.host, serverId, this.planOf(row).proxy.containerId).catch(() => null);
    if (!held || (held.sourceRunning !== true && held.target === "running" && targetPublishesWeb(held))) return false;
    // While the ports were not Tugra's no answer says anything about Tugra's routes: every verdict the final check had cached (and the note that a
    // later pass goes on from them) is taken back with the loss, so a pass that regains the ports looks at every domain again instead of
    // skipping one whose route broke meanwhile. Taken from what is stored (a caller that holds a live list saves its own, already uncredited, afterwards).
    const list = this.itemsOf(await this.rowOf(row.id));
    for (const i of list) {
      if (i.state !== "switched") continue;
      for (const d of i.domains) {
        d.finalCheck = "pending";
        delete d.finalPassedAt;
      }
    }
    await this.saveItems(row.id, list);
    const rb = this.rollbackOf(await this.rowOf(row.id));
    if (rb.finalPartial) {
      rb.finalPartial = false;
      await this.saveRollback(row.id, rb);
    }
    await this.setStatus(row, "SWAPPED", "swap_lost");
    await this.audit.log({ actor: userId, action: "coolify.takeover.verify", target: row.id, meta: { failure: "swap_lost", coolifyProxyRunning: held.sourceRunning === true, tugraProxy: held.target, ...(auto ? { auto: true } : {}) } });
    return true;
  }

  /** Domains that used every attempt: is a new certificate served now anyway? Nothing is taken away here; the fallback goes only once a new one stands. Returns how many were recognised. */
  private async recognizeLate(serverId: string, items: TakeoverItem[]): Promise<number> {
    let found = 0;
    for (const i of items) {
      for (const d of i.domains) {
        if (!certExhausted(i, d.host, d.cert) || d.finalCheck !== "ok") continue;
        const served = await this.run(serverId, buildNewCertCheckScript(d.host), (o) => parseNewCertCheck(o, d.host), { hostNetwork: true });
        if (!served || !isNewLetsEncryptCert(served, i.fallbackSerial[d.host] ?? null)) continue;
        await this.run(serverId, buildFallbackRemoveScript([d.host]), (o) => (o.includes("TUGRA_IP_FALLBACK_REMOVED") ? true : null));
        d.cert = "issued";
        found += 1;
      }
    }
    return found;
  }

  /** Orders started in the last 7 days per registered domain, over this takeover's items and every other takeover's (read once per pass). */
  private async orderBudget(rowId: string, items: readonly TakeoverItem[], now: Date): Promise<Map<string, number>> {
    const others = ((await this.prisma.coolifyTakeover.findMany({ where: { id: { not: rowId }, status: { in: ["SWAPPED", "VERIFIED"] } } }).catch(() => [])) as Row[]).flatMap((r) => this.itemsOf(r));
    return ordersByDomain([...items, ...others], now);
  }

  /**
   * One domain: is a new certificate already served? If not, and its registered domain has orders left this week, take the fallback away and
   * wait for one; put the fallback back when none comes. A certificate still valid past the renewal window is never taken away.
   */
  private async renew(serverId: string, item: TakeoverItem, d: TakeoverItem["domains"][number], budget: Map<string, number>, persist: () => Promise<unknown>): Promise<"noopenssl" | void> {
    if (keepable(item, d.host, this.world.now())) {
      d.cert = "kept";
      return;
    }
    const fbSerial = item.fallbackSerial[d.host] ?? null;
    const check = () => this.run(serverId, buildNewCertCheckScript(d.host), (o) => parseNewCertCheck(o, d.host), { hostNetwork: true });
    const removeFallback = () => this.run(serverId, buildFallbackRemoveScript([d.host]), (o) => (o.includes("TUGRA_IP_FALLBACK_REMOVED") ? true : null));
    const served = await check();
    if (served && isNewLetsEncryptCert(served, fbSerial)) {
      await removeFallback();
      d.cert = "issued";
      return;
    }
    if (served?.state === "noopenssl") {
      // the box cannot tell a new certificate from the old one: nothing to wait for, nothing to retry. It is a failed check, shown as one
      item.certAttempts[d.host] = CERT_MAX_ATTEMPTS;
      d.cert = "failed" satisfies TakeoverCertState;
      return "noopenssl";
    }
    // no order left for its registered domain this week: Coolify's certificate stays served (it is still valid) and the next pass tries again
    const reg = registeredDomain(d.host);
    if ((budget.get(reg) ?? 0) >= ORDER_BUDGET) return;
    budget.set(reg, (budget.get(reg) ?? 0) + 1);
    ((item.certOrders ??= {})[d.host] ??= []).push(this.world.now().toISOString());
    item.certOrders[d.host] = item.certOrders[d.host].slice(-10);
    // written down before the fallback goes: the hub's in-flight view reads this to know an order is open (a restart now would leave the domain without Coolify's certificate)
    await persist();
    // take the fallback away so the proxy asks for a new certificate, and wait for it
    await removeFallback();
    for (let n = 0; n < CERT_POLLS; n++) {
      await this.world.sleep(CERT_POLL_MS);
      const s = await check();
      if (s && isNewLetsEncryptCert(s, fbSerial)) {
        d.cert = "issued";
        return;
      }
    }
    // no new certificate in time: Coolify's goes back so the domain keeps a valid one, and the failure stays visible
    item.certAttempts[d.host] = (item.certAttempts[d.host] ?? 0) + 1;
    const back = await this.run(serverId, buildFallbackInstallScript({ hosts: [d.host] }), (o) => parseFallbackInstall(o, [d.host]), { hostNamespaces: true });
    const r = back?.get(d.host);
    if (r?.outcome === "installed") {
      item.fallbackSerial[d.host] = r.serial;
      item.fallbackAt[d.host] = this.world.now().toISOString();
      if (r.notAfter) (item.fallbackNotAfter ??= {})[d.host] = r.notAfter;
    }
    d.cert = "failed" satisfies TakeoverCertState;
  }

  // ───────────────────────────── give back ─────────────────────────────

  /**
   * One click back to Coolify: Tugra's copies stop, Coolify's containers that were switched start again with their recorded restart policy,
   * Tugra's proxy stops and Coolify's proxy starts, the fallback certificates go, the proxy setting returns to what it was. Idempotent: if a
   * step fails the takeover is FAILED and pressing it again continues. Nothing of Coolify's was ever removed, so there is nothing to restore from.
   */
  async giveBack(userId: string, id: string, input: GiveBackInput): Promise<TakeoverView> {
    return this.exclusive(id, async () => {
      const { row, server } = await this.acting(userId, id);
      await this.requireStandalone(row);
      if (!canGiveBack(row.status as TakeoverStatus)) throw new ConflictException("takeover_not_giveable");
      this.requireGiveable(row);
      if (input.confirm !== server.name) throw new BadRequestException("bad-confirmation");
      return this.doGiveBack(userId, row);
    });
  }

  private async doGiveBack(userId: string, row: Row): Promise<TakeoverView> {
    try {
      return await this.giveBackSteps(userId, row);
    } finally {
      await this.setPhase(row.id, null);
    }
  }

  private async giveBackSteps(userId: string, row: Row): Promise<TakeoverView> {
    const items = this.itemsOf(row);
    await this.prisma.coolifyTakeover.update({ where: { id: row.id }, data: { status: "GIVING_BACK", failureCode: null, phase: "giving-back" } });
    // an error here must not leave GIVING_BACK behind: it ends FAILED and the give-back is pressed again
    const r: UndoResult = await this.undo(userId, row.id, items)
      .then(async (u) => {
        await this.saveItems(row.id, items);
        return u;
      })
      .catch(() => ({ ok: false as const, step: "host" }));
    if (!r.ok) {
      await this.prisma.coolifyTakeover.update({ where: { id: row.id }, data: { status: "FAILED", failureCode: r.step === "tugra_still_running" ? "give_back_unproven" : "give_back_failed" } });
      await this.audit.log({ actor: userId, action: "coolify.takeover.give-back", target: row.id, meta: { ok: false, step: r.step } });
      return this.fresh(row.id);
    }
    const side = this.sideOf(await this.rowOf(row.id));
    if (side.holder !== undefined) {
      delete side.holder; // what still ran last time has stopped since: the give-back went through
      await this.saveSide(row.id, side);
    }
    await this.prisma.coolifyTakeover.update({ where: { id: row.id }, data: { status: "GIVEN_BACK", giveBackAvailable: false, finishedAt: this.world.now(), failureCode: null } });
    await this.audit.log({ actor: userId, action: "coolify.takeover.give-back", target: row.id, meta: { ok: true, apps: items.filter((i) => i.state !== "skipped").length, ...(r.networksLeft > 0 ? { networksNotRestored: r.networksLeft } : {}), ...(row.runId ? { runId: row.runId } : {}) } });
    return this.fresh(row.id);
  }

  /**
   * Reverse everything done to the box, in the order that keeps each app reachable: the apps that were switched get Coolify's container back
   * first, then the proxies, then the fallback certificates and Tugra's side-by-side copies. Every step tolerates having been done already.
   */
  private async undo(userId: string, rowId: string, items: TakeoverItem[]): Promise<UndoResult> {
    const row = await this.rowOf(rowId);
    const plan = this.planOf(row);
    const rb = this.rollbackOf(row);
    const serverId = row.serverId;
    try {
      // 1. switched apps and services: Tugra's copy stops (frees the data), Coolify's containers get their policy back and start (databases
      // first, then a public database's port proxy, a service's containers dependencies first). The apps that ran alongside and whose Coolify
      // copy was stopped once Tugra served them are among them: Tugra's copy stops before Coolify's starts, so nothing runs twice on the way back
      const ex = items.filter((i) => (i.exclusive || i.afterSwitch || i.coolifyStopped) && hasCtrs(i) && i.state !== "skipped");
      if (rb.exclusiveStopped && ex.length > 0) {
        const proxyOf = (i: TakeoverItem) => (i.dbProxy?.running ? [{ id: i.dbProxy.id, name: i.dbProxy.name, image: i.dbProxy.image, restart: i.dbProxy.restart, ports: "", itemRef: i.itemRef }] : []);
        const recordedOf = (i: TakeoverItem) => (i.kind === "database" ? [...ctrsOf(i), ...proxyOf(i)] : ctrsOf(i));
        // in the order each needs the one before: the databases, then the services (a service's own containers dependencies first), then the apps that use them
        const stageOf = (pick: (i: TakeoverItem) => boolean): ReturnType<typeof recordedOf> => ex.filter(pick).flatMap(recordedOf);
        const stagesAll = [stageOf((i) => i.kind === "database"), stageOf((i) => i.kind === "service"), stageOf((i) => i.kind !== "database" && i.kind !== "service")];
        const all = stagesAll.flat();
        const allIds = all.map((c) => c.id);
        const here = parseContainerDetail((await this.world.exec(serverId, buildContainerDetailScript(all.map((c) => ({ id: c.id, name: c.name, image: c.image }))), HOST_T)).output, allIds);
        if (!here) return { ok: false, step: "host" };
        // an item whose recorded Coolify container is gone (removed, or replaced by a new deploy) cannot be given back by starting it
        const gone = ex.filter((i) => recordedOf(i).some((c) => !here.has(c.id)));
        if (gone.length > 0 && rb.swapStarted) {
          // Tugra serves the box: its copies keep running (stopping them would take those sites down for good), nothing of Coolify's is touched, and
          // the page names what Coolify no longer has
          await this.noteGone(rowId, gone.map((i) => i.name));
          return { ok: false, step: "coolify_containers_gone" };
        }
        // before Tugra took the ports (a switch put back half way) Tugra's copies serve nothing: every one stops, and every item whose containers are
        // there gets them back, so one container Coolify replaced in the meantime never keeps the others stopped
        const back = new Set(ex.filter((i) => !gone.includes(i)).map((i) => i.itemRef));
        const list = all.filter((c) => back.has(c.itemRef));
        const ids = list.map((c) => c.id);
        // every switched copy, not only the ones that share data: an app with no domain would otherwise work twice for the moment Coolify's starts
        for (const i of ex) await (i.kind === "database" ? this.world.stopDatabase(userId, i.appId) : this.world.stopApp(userId, i.appId));
        // proved, not assumed: no copy of Tugra's still runs (its container, a rolling deploy's twin, a compose member) and nothing at all writes to the
        // data Coolify's containers are about to start on. Otherwise nothing of Coolify's starts and the page names what still runs
        const still = await this.stillRunning(serverId, ex);
        if (still !== null) {
          const side = this.sideOf(await this.rowOf(rowId));
          side.holder = still.slice(0, 120);
          await this.saveSide(rowId, side);
          return { ok: false, step: still === "" ? "host" : "tugra_still_running" };
        }
        // the guard goes now, right before Coolify's containers start: it would stop them the moment they do. Nothing of Coolify's starts while it stands
        if (!(await this.takeGuard(row))) return { ok: false, step: "guard" };
        if (list.length > 0) {
          const pol = parsePolicy((await this.world.exec(serverId, buildRestartPolicyScript(list.map((c) => ({ id: c.id, name: c.name, image: c.image, policy: c.restart }))), HOST_T)).output, ids);
          if (ids.some((x) => pol.get(x) !== "ok")) return { ok: false, step: "coolify_policy" };
          const stages = stagesAll.map((st) => st.filter((c) => back.has(c.itemRef))).filter((st) => st.length > 0);
          for (const [n, st] of stages.entries()) {
            const sids = st.map((c) => c.id);
            const start = parseStartOutput((await this.world.exec(serverId, buildSourceStartScript(st), HOST_T)).output, sids);
            if (sids.some((x) => start.get(x) !== "started")) return { ok: false, step: "coolify_containers" };
            // what the next stage uses is running (healthy where it has a check) before that stage starts: an app does not meet a database that is still recovering.
            // Bounded: a container that does not come up in time never keeps the apps down (their restart policy brings them back)
            if (n < stages.length - 1) await this.pollUp(serverId, st.map((c) => c.name), READY_POLLS);
          }
        }
        if (gone.length > 0) {
          // a gone item is given back once Coolify runs a container of it again (its new deploy, or a Start the owner presses in Coolify); until then
          // the give-back stays open and the page names it
          const census = await this.census(serverId);
          const ci = this.censusItems(gone);
          const serving = new Set(census ? census.ctrs.filter((c) => c.running && !c.name.startsWith("tugra")).flatMap((c) => itemOfCtr(c.name, ci)?.itemRef ?? []) : []);
          const waiting = gone.filter((i) => !serving.has(i.itemRef));
          if (waiting.length > 0) {
            await this.noteGone(rowId, waiting.map((i) => i.name));
            return { ok: false, step: "coolify_containers_gone" };
          }
        }
        await this.noteGone(rowId, []);
        rb.exclusiveStopped = false;
        await this.saveRollback(rowId, rb);
      }
      if (!(await this.takeGuard(row))) return { ok: false, step: "guard" };
      // 2. proxies
      if (rb.swapStarted) {
        const st = await reverseSwapOnHost(this.host, serverId, { containerId: plan.proxy.containerId, restartPolicy: plan.proxy.restartPolicy });
        if (!st) return { ok: false, step: "coolify_proxy" };
        if (st.sourceRunning !== true) {
          // the recorded container is gone (Coolify made its proxy again): the one that runs under that name, proven by its identity, is what has to run
          const now = st.sourceRunning === "absent" ? await inspectSourceProxy(this.host, serverId) : null;
          if (!now?.ok || !now.snapshot.running) return { ok: false, step: "coolify_proxy" };
        }
        rb.swapStarted = false;
        await this.saveRollback(rowId, rb);
      } else if (rb.darkStarted && rb.proxyBefore !== "running") {
        await this.world.exec(serverId, buildProxyStopScript(), HOST_T);
      }
      if (rb.darkStarted) {
        await this.world.setProxyBind(serverId, rb.bindBefore === "loopback" || rb.bindBefore === "public" ? rb.bindBefore : "none");
        if (rb.proxyBefore === "running") await this.world.startProxy(userId, serverId);
        rb.darkStarted = false;
        await this.saveRollback(rowId, rb);
      }
      // 3. fallback certificates (the files this lane wrote, by name)
      const hosts = items.filter((i) => i.state !== "skipped").flatMap((i) => i.domains.filter((d) => d.cert !== "pending" || i.fallbackAt[d.host]).map((d) => d.host));
      if (hosts.length > 0) await this.world.exec(serverId, buildFallbackRemoveScript(hosts), HOST_T);
      // and Tugra's copy of Coolify's unknown-host answer (Coolify's proxy serves its own again)
      if (plan.proxyConfig?.catchall) await this.world.exec(serverId, buildCatchallRemoveScript(), HOST_T, { hostNamespaces: true });
      // 4. Tugra's copies that ran alongside
      for (const i of items) {
        if (i.state === "skipped" || i.exclusive) continue;
        if (i.adoptDeploymentId || i.rebuildDeploymentId) await this.world.stopApp(userId, i.appId);
      }
      // Coolify's settings back the way they were (what the takeover switched off), and the pins go: Coolify's own containers use the volumes again
      await this.giveSettingsBack(row);
      const pinned = this.sideOf(await this.rowOf(rowId)).pins;
      if (pinned.length > 0) {
        const res = await this.run(serverId, buildUnpinScript(pinned), (o) => parsePins(o, pinned));
        const side = this.sideOf(await this.rowOf(rowId));
        side.pins = res ? pinned.filter((v) => res.get(v) !== "ok") : pinned;
        await this.saveSide(rowId, side);
        for (const i of items) delete i.pins;
      }
      // and the image pins: the images are used by Tugra's containers or by Coolify's again, nothing needs them kept any more
      const imagePinned = this.sideOf(await this.rowOf(rowId)).imagePins;
      if (imagePinned.length > 0) {
        const res = await this.run(serverId, buildImageUnpinScript(imagePinned), (o) => parseImagePins(o, imagePinned));
        const side = this.sideOf(await this.rowOf(rowId));
        side.imagePins = res ? imagePinned.filter((v) => res.get(v) !== "ok") : imagePinned;
        await this.saveSide(rowId, side);
        for (const i of items) delete i.imagePins;
      }
      // and the local tags given to the exact images: Coolify's containers run those images again, the names Tugra gave them go
      const localTagged = this.sideOf(await this.rowOf(rowId)).localTags;
      if (localTagged.length > 0) {
        const res = await this.run(serverId, buildLocalUntagScript(localTagged), (o) => parseLocalTags(o, localTagged));
        const side = this.sideOf(await this.rowOf(rowId));
        side.localTags = res ? localTagged.filter((t) => res.get(t.tag) !== "ok") : localTagged;
        await this.saveSide(rowId, side);
        const left = new Set(side.localTags.map((t) => t.tag));
        for (const i of items) {
          if (i.localTags) i.localTags = i.localTags.filter((t) => left.has(t.tag));
          if (i.localTags?.length === 0) delete i.localTags;
        }
      }
      // 5. the compose apps' network attachments go back to what they were (the takeover added Coolify's). Last, once Coolify's containers run
      // again: a refusal is reported and never keeps Coolify's containers down; what was not restored stays recorded on the item
      let networksLeft = 0;
      for (const i of items) {
        if (i.kind !== "service" || i.networksBefore === undefined) continue;
        try {
          const before = i.networksBefore ?? [];
          const now = (await this.world.service(i.appId).catch(() => null))?.networks;
          if (!now || !sameNetworkRows(now, before)) await this.world.setComposeNetworks(userId, i.appId, before);
          i.networksBefore = undefined;
        } catch {
          networksLeft += 1;
        }
        await this.saveItems(rowId, items);
      }
      // the per-service domains the takeover gave a compose app go back too (Coolify's proxy serves them again)
      for (const i of items) {
        if (i.kind !== "service" || i.routesBefore === undefined) continue;
        try {
          await this.world.setServiceDomains(userId, i.appId, i.routesBefore);
          delete i.routesBefore;
        } catch {
          networksLeft += 1;
        }
        await this.saveItems(rowId, items);
      }
      // the apps the takeover put on the database network leave it again
      for (const i of items) {
        if (i.dbNetworkPrior === undefined) continue;
        try {
          if ((await this.world.appDbNetwork(i.appId).catch(() => null))?.on === true) await this.world.setAppDbNetwork(userId, i.appId, false);
          delete i.dbNetworkPrior;
        } catch {
          networksLeft += 1;
        }
        await this.saveItems(rowId, items);
      }
      // and the apps that were put on a service's network (the same reason)
      for (const i of items) {
        if (i.networksPrior === undefined) continue;
        try {
          const now = (await this.world.appNetworks(i.appId).catch(() => null))?.networks;
          if (now && !sameSet(now, i.networksPrior)) await this.world.setAppNetworks(userId, i.appId, i.networksPrior);
          delete i.networksPrior;
        } catch {
          networksLeft += 1;
        }
        await this.saveItems(rowId, items);
      }
      for (const i of items) {
        if (i.state === "skipped") continue;
        i.state = "given-back";
        for (const m of i.members ?? []) {
          m.ready = "pending";
          if (m.dbVerify) m.dbVerify = { level: m.dbVerify.level, state: "pending" };
          delete m.spec;
        }
        if (i.ready === "ok") i.ready = "pending"; // a "failed" stays: it is what names the app that did not come up
        for (const d of i.domains) {
          d.cert = "pending";
          d.finalCheck = "pending";
        }
      }
      return { ok: true, networksLeft };
    } catch {
      return { ok: false, step: "host" };
    }
  }

  /** Name on the page what the give-back could not start again (Coolify's recorded container is gone); `[]` clears it. */
  private async noteGone(rowId: string, names: readonly string[]): Promise<void> {
    const side = this.sideOf(await this.rowOf(rowId));
    if ((side.gone ?? []).join("|") === names.join("|")) return;
    if (names.length > 0) side.gone = [...new Set(names.map((n) => n.slice(0, 120)))].slice(0, 20);
    else delete side.gone;
    await this.saveSide(rowId, side);
  }

  // ───────────────────────────── the guided run's port ─────────────────────────────

  async runState(userId: string, runId: string): Promise<RunTakeoverState | null> {
    const row = await this.rowOfRun(runId);
    if (!row) return null;
    await this.requireOwner(userId, row.teamId);
    return this.stateOf(row);
  }

  async runPrepare(userId: string, input: { runId: string; serverId: string; opId: string; rebuild?: readonly string[] }): Promise<RunTakeoverState> {
    // An import made before the move carried what Coolify runs lacks the gate, limits, ports and the rest on its apps and databases: they are set first,
    // before anything is tested or stopped, and an app that cannot be given its gate stops the run here (it would be served open to everyone).
    const carry = await this.world.carryBackfill?.(userId, input.runId, input.opId);
    if (carry && carry.state !== "current" && carry.state !== "carried") {
      throw new ConflictException({ statusCode: 409, message: "takeover_carry", code: "takeover_carry", reason: carry.state, apps: carry.apps.join(", ").slice(0, 200) });
    }
    await this.assertOpenToVisitors(input.opId);
    let row = await this.rowOfRun(input.runId);
    if (row && (await this.world.server(row.serverId))?.teamId !== row.teamId) throw new NotFoundException("takeover-not-found"); // the server went to another team since
    // a takeover planned before apps with no domain were part of it left them out ("no_domain"): nothing was switched yet, so it is put back and
    // planned again, and the new plan carries them (a worker left under Coolify would lose its database the moment the databases switch)
    // (the same for a takeover whose recorded Coolify containers are gone: Coolify redeployed an app since the plan, so the test must run on what Coolify runs now)
    // (and for one that left an item out because its container could not be read or was not running then: a retry reads the box again rather
    // than keep a verdict an older hub, or a moment, made; a database judged "another image" by an older hub is read again too)
    if (row && (row.status === "PLANNED" || row.status === "TESTING") && !portsOwnedByTugra(row) && (this.itemsOf(row).some((i) => i.state === "skipped" && (i.issues.includes("no_domain") || i.issues.includes("container_changed") || i.issues.includes("container_absent") || i.issues.includes("container_restarting") || i.issues.includes("container_paused") || i.issues.includes("db_image_differs"))) || (await this.sourceRedeployed(row.serverId, this.itemsOf(row))))) {
      await this.runGiveBack(userId, input.runId);
      row = await this.rowOfRun(input.runId);
      if (row && row.status !== "GIVEN_BACK") throw new ConflictException({ statusCode: 409, message: "takeover_plan_stale", code: "takeover_plan_stale" });
    }
    // a reversed takeover (given back, or one the swap itself put back) is never tested again: the run plans a new one
    const spent = !row || row.status === "GIVEN_BACK" || (row.status === "FAILED" && this.itemsOf(row).some((i) => i.state === "given-back"));
    if (spent) {
      const v = await this.plan(userId, { serverId: input.serverId, opId: input.opId, rebuild: [...(input.rebuild ?? [])] }, { runId: input.runId });
      row = await this.rowOf(v.id);
    }
    const r = row as Row;
    if (r.status === "PLANNED" || r.status === "TESTING" || r.status === "FAILED") await this.testRow(userId, r.id, true);
    return this.stateOf(await this.rowOf(r.id));
  }

  async runSwap(userId: string, runId: string): Promise<RunTakeoverState> {
    const row = await this.requireRunRow(runId);
    return this.exclusive(row.id, async () => {
      const { row: r, server } = await this.acting(userId, row.id);
      if (r.status !== "TESTING") throw new ConflictException("takeover_not_tested");
      // apps tested before their settings were carried run without them (the gate, limits, ports): the test must be made again on the carried records
      if ((await this.world.carryPending?.(this.planOf(r).opId)) ?? 0) throw new ConflictException({ statusCode: 409, message: "takeover_carry", code: "takeover_carry", reason: "stale", apps: "" });
      await this.doSwap(userId, r, server);
      return this.stateOf(await this.rowOf(row.id));
    });
  }

  async runVerify(userId: string, runId: string, opts: { retry?: boolean } = {}): Promise<RunTakeoverState> {
    const row = await this.requireRunRow(runId);
    await this.exclusive(row.id, () => this.verifyPass(userId, row.id, false, opts.retry === true));
    return this.stateOf(await this.rowOf(row.id));
  }

  async runGiveBack(userId: string, runId: string): Promise<RunTakeoverState | null> {
    const row = await this.rowOfRun(runId);
    if (!row) return null;
    await this.exclusive(row.id, async () => {
      const { row: r } = await this.acting(userId, row.id);
      if (!canGiveBack(r.status as TakeoverStatus)) return;
      this.requireGiveable(r);
      await this.doGiveBack(userId, r);
    });
    return this.stateOf(await this.rowOf(row.id));
  }

  /**
   * What the run view shows of the takeover that carries the run: its state and, per app, whether Coolify's image was reused or the app was
   * rebuilt with Tugra and verified. Team owner or admin (the run's own readers); secret-free. A run with no takeover yet is a 404.
   */
  async runView(userId: string, runId: string): Promise<RunInPlaceView> {
    const row = await this.requireRunRow(runId);
    await this.requireMember(userId, row.teamId);
    const st = this.stateOf(row);
    return { id: st.id, status: st.status, failureCode: st.failureCode, pending: st.pending, verified: st.verified, items: st.items, ...(st.coolifySide ? { coolifySide: st.coolifySide } : {}), phase: phaseOf(row.phase) };
  }

  /** The newest takeover the run carries. */
  private async rowOfRun(runId: string): Promise<Row | null> {
    return ((await this.prisma.coolifyTakeover.findFirst({ where: { runId }, orderBy: { createdAt: "desc" } })) as Row | null) ?? null;
  }

  private async requireRunRow(runId: string): Promise<Row> {
    const row = await this.rowOfRun(runId);
    if (!row) throw new NotFoundException("takeover-not-found");
    return row;
  }

  private stateOf(row: Row): RunTakeoverState {
    const items = this.itemsOf(row);
    const active = items.filter((i) => i.state !== "skipped");
    return {
      id: row.id,
      status: row.status as TakeoverStatus,
      failureCode: (row.failureCode as TakeoverFailureCode | null) ?? null,
      items: items.map(toItemView),
      gate: swapGate(items, this.latestTest(row), this.world.now()),
      pending: active.filter((i) => i.state === "planned").length,
      certWorkLeft: certWorkLeft(items),
      // a takeover whose ports were found lost is not verified, whatever its domains passed before
      verified: isVerified(items) && row.failureCode !== "swap_lost" && row.failureCode !== "route_ambiguous" && row.failureCode !== "baseline_missing",
      proxy: this.planOf(row).proxy,
      bindBefore: this.rollbackOf(row).bindBefore,
      coolifySide: this.sideView(row),
      ...(this.planOf(row).proxyConfig ? { proxyConfig: this.planOf(row).proxyConfig } : {}),
    };
  }

  // ───────────────────────────── reads ─────────────────────────────

  async get(userId: string, id: string): Promise<TakeoverView> {
    const row = await this.rowOf(id);
    await this.requireMember(userId, row.teamId);
    return this.view(row);
  }

  async list(userId: string, serverId: string): Promise<TakeoverView[]> {
    const server = await this.world.server(serverId);
    if (!server) throw new NotFoundException("server-not-found");
    await this.requireMember(userId, server.teamId);
    const rows = await this.prisma.coolifyTakeover.findMany({ where: { serverId, teamId: server.teamId }, orderBy: { createdAt: "desc" }, take: 20 });
    return Promise.all(rows.map((r) => this.view(r as Row)));
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private get host(): { exec: InPlaceWorld["exec"] } {
    return { exec: (s, c, t) => this.world.exec(s, c, t) };
  }

  /** Run a script and parse it; any failure to run or parse is `null`, never a pass. */
  private async run<T>(serverId: string, script: string, parse: (out: string) => T | null, opts?: HostContext, timeoutMs = HOST_T): Promise<T | null> {
    try {
      const r = await this.world.exec(serverId, script, timeoutMs, opts);
      return parse(r.output);
    } catch {
      return null;
    }
  }

  /** The two looks of the comparison against this box (the new copy on its temporary address or through the proxy that owns the ports, and Coolify's). */
  private darkProber(serverId: string, via: "tugra-dark" | "local", paths: Readonly<Record<string, string>>): DarkProber {
    return {
      now: () => this.world.mono(),
      candidate: (hosts, limitMs) => this.probe(serverId, via, hosts, false, paths, limitMs),
      baseline: (hosts, limitMs) => this.probe(serverId, "coolify", hosts, true, paths, limitMs),
      sleep: (ms) => this.world.sleep(ms),
    };
  }

  /**
   * `limitMs`: the time the whole look may take (a dark test runs on one deadline). Each fetch then gets what the hosts still to look at leave of it
   * (1 to 10 s, curl's own limit), and the command is given that time and no more, so a slow host cannot hold the takeover's lock past the deadline.
   * With a limit, the hosts read before it ran out (or before one chunk could not be read) are returned: a large healthy fleet gets through call by call.
   */
  private async probe(serverId: string, via: ProbeVia, hosts: readonly string[], twice: boolean, paths?: Readonly<Record<string, string>>, limitMs?: number): Promise<{ hosts: Record<string, ProbeResult> } | { fail: DarkFail }> {
    const out: Record<string, ProbeResult> = {};
    const fetches = twice ? 2 : 1;
    const deadline = limitMs === undefined ? null : this.world.mono() + limitMs;
    for (let n = 0; n < hosts.length; n += PROBE_CHUNK) {
      const chunk = hosts.slice(n, n + PROBE_CHUNK);
      let timeout = probeTimeout(chunk.length);
      let fetchSecs: number | undefined;
      if (deadline !== null) {
        const left = deadline - this.world.mono();
        // out of time with some hosts read: those count (the rest are read by the next look or call); with none read it is a look that told nothing
        if (left < 1_000) return Object.keys(out).length > 0 ? { hosts: out } : { fail: "unreadable" };
        fetchSecs = Math.max(1, Math.min(10, Math.floor(left / 1_000 / ((hosts.length - n) * fetches))));
        timeout = Math.min(timeout, left);
      }
      let parsed: ReturnType<typeof parseInPlaceProbe> = null;
      try {
        const r = await this.world.exec(serverId, buildInPlaceProbeScript({ via, hosts: chunk, path: "/", twice, ...(paths ? { paths } : {}), ...(fetchSecs ? { fetchSecs } : {}) }), timeout, { hostNetwork: true });
        parsed = parseInPlaceProbe(r.output, chunk);
      } catch {
        parsed = null;
      }
      if (!parsed) return deadline !== null && Object.keys(out).length > 0 ? { hosts: out } : { fail: "unreadable" };
      if (parsed.kind !== "ok") return { fail: parsed.kind };
      Object.assign(out, parsed.hosts);
    }
    return { hosts: out };
  }

  /** One action at a time per takeover (a second press while one runs is a 409, never a second run). */
  private async exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.active.has(id)) throw new ConflictException("takeover_busy");
    this.active.add(id);
    try {
      return await fn();
    } finally {
      this.active.delete(id);
    }
  }

  private async acting(userId: string, id: string): Promise<{ row: Row; server: NonNullable<Awaited<ReturnType<InPlaceWorld["server"]>>> }> {
    const row = await this.rowOf(id);
    await this.requireOwner(userId, row.teamId);
    const server = await this.world.server(row.serverId);
    if (!server) throw new NotFoundException("server-not-found");
    if (server.teamId !== row.teamId) throw new NotFoundException("takeover-not-found"); // the server went to another team since
    if (server.status !== "ONLINE") throw unprocessable("takeover_server_offline");
    return { row, server };
  }

  private async requireOwner(userId: string, teamId: string): Promise<void> {
    const role = await this.access.teamRole(userId, teamId);
    if (!role) throw new NotFoundException("takeover-not-found"); // not a member: indistinguishable from unknown
    if (!OWNER_ONLY.includes(role)) throw new ForbiddenException("insufficient role for this team");
  }

  private async requireMember(userId: string, teamId: string): Promise<void> {
    const role = await this.access.teamRole(userId, teamId);
    if (role !== Role.OWNER && role !== Role.ADMIN) throw new NotFoundException("takeover-not-found");
  }

  private requireTransition(from: string, to: TakeoverStatus): void {
    if (!canTakeoverTransition(from as TakeoverStatus, to)) throw new ConflictException(`takeover_cannot_${to.toLowerCase()}`);
  }

  private async rowOf(id: string): Promise<Row> {
    const row = await this.prisma.coolifyTakeover.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("takeover-not-found");
    return row as Row;
  }

  /** Record the sub-step the takeover is on (or none). Best effort: the page's line is not worth failing a test or a switch for. */
  private async setPhase(id: string, code: TakeoverPhase | null, at: { name?: string; count?: number } = {}): Promise<void> {
    const phase = code ? [code, at.name !== undefined ? `n=${at.name.slice(0, 120)}` : at.count !== undefined ? `c=${at.count}` : ""].filter(Boolean).join("|") : null;
    await this.prisma.coolifyTakeover.update({ where: { id }, data: { phase } }).catch(() => undefined);
  }

  private async fresh(id: string): Promise<TakeoverView> {
    return this.view(await this.rowOf(id));
  }

  private async setStatus(row: Row, status: TakeoverStatus, failureCode: string | null): Promise<void> {
    await this.prisma.coolifyTakeover.update({ where: { id: row.id }, data: { status, failureCode } });
    row.status = status;
  }

  private saveItems(id: string, items: TakeoverItem[]): Promise<unknown> {
    return this.prisma.coolifyTakeover.update({ where: { id }, data: { items: items as unknown as Prisma.InputJsonValue } });
  }

  private saveRollback(id: string, rb: Rollback): Promise<unknown> {
    return this.prisma.coolifyTakeover.update({ where: { id }, data: { rollback: rb as unknown as Prisma.InputJsonValue } });
  }

  private sideOf(row: Row): SideDoc {
    const raw = row.coolifySide && typeof row.coolifySide === "object" && !Array.isArray(row.coolifySide) ? (row.coolifySide as Partial<SideDoc>) : {};
    return JSON.parse(JSON.stringify({ ...emptySide(), ...raw })) as SideDoc;
  }

  private saveSide(id: string, side: SideDoc): Promise<unknown> {
    return this.prisma.coolifyTakeover.update({ where: { id }, data: { coolifySide: side as unknown as Prisma.InputJsonValue } });
  }

  /** What the page shows of the Coolify side: names and fixed words, no uuid. */
  private sideView(row: Row): TakeoverCoolifySideView {
    const s = this.sideOf(row);
    return {
      guard: s.guard,
      api: s.api,
      switchedOff: s.changes.filter((c) => c.state === "off").map((c) => ({ name: c.name, what: c.what })),
      notSwitched: s.changes.filter((c) => c.state === "failed").map((c) => ({ name: c.name, what: c.what })),
      blockedStarts: s.hits.slice(-20),
      pinned: s.pins.length,
      imagesPinned: s.imagePins.length,
      blockers: s.blockers,
      warnings: s.warnings,
      ...(s.holder ? { holder: s.holder } : {}),
      ...(s.gone && s.gone.length > 0 ? { gone: s.gone } : {}),
    };
  }

  private itemsOf(row: Row): TakeoverItem[] {
    return Array.isArray(row.items) ? (JSON.parse(JSON.stringify(row.items)) as TakeoverItem[]) : [];
  }
  private planOf(row: Row): PlanDoc {
    return row.plan as unknown as PlanDoc;
  }
  /** What the latest test left: `test_open` while one is running or was interrupted, else the failure code it ended with. */
  private latestTest(row: Row): string | null {
    const rb = this.rollbackOf(row);
    // a row without the completed-test mark was left by an older hub (or a test that never finished): what its domains say was not written with a verdict
    return rb.testOpen || !rb.testDone ? "test_open" : ((row.failureCode as string | null) ?? null);
  }

  private rollbackOf(row: Row): Rollback {
    return { ...emptyRollback(), ...((row.rollback ?? {}) as Partial<Rollback>) };
  }

  /** Refusal for the standalone endpoints (and the panel): a takeover a live guided run drives is moved only by that run. */
  private async requireStandalone(row: Row): Promise<void> {
    if (row.runId && (await this.world.runLive(row.runId))) throw new ConflictException({ statusCode: 409, message: "takeover_owned_by_run", code: "takeover_owned_by_run", runId: row.runId });
  }

  /** Coolify's leftovers were cleaned up: its containers are gone, so there is nothing to give back to. Nothing is stopped before this is said. */
  private requireGiveable(row: Row): void {
    if (!row.giveBackAvailable) throw new ConflictException({ statusCode: 409, message: "takeover_cleaned", code: "takeover_cleaned" });
  }

  private async view(row: Row): Promise<TakeoverView> {
    const live = row.runId ? await this.world.runLive(row.runId) : false;
    const taking = this.itemsOf(row).filter((i) => i.state !== "skipped");
    return {
      id: row.id,
      serverId: row.serverId,
      status: row.status as TakeoverStatus,
      tempPort: row.tempPort,
      items: this.itemsOf(row).map(toItemView),
      giveBackAvailable: row.giveBackAvailable,
      ...(this.planOf(row)?.proxyConfig ? { proxyConfig: this.planOf(row).proxyConfig } : {}),
      failureCode: (row.failureCode as TakeoverFailureCode | null) ?? null,
      phase: phaseOf(row.phase),
      runId: live ? row.runId : null,
      reversed: taking.length > 0 && taking.every((i) => i.state === "given-back"),
      coolifySide: this.sideView(row),
      createdAt: row.createdAt.toISOString(),
      finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    };
  }
}

/** From the swap on, Tugra's proxy may own the ports: a test is no longer allowed (only a give-back undoes it). */
function portsOwnedByTugra(row: Row): boolean {
  return row.status === "SWAPPING" || row.status === "SWAPPED" || row.status === "VERIFIED";
}

/** The stored sub-step (`code|n=<name>` or `code|c=<count>`) as the page reads it; null when none or not one we know. */
export function phaseOf(v: string | null | undefined): TakeoverPhaseView | null {
  if (!v) return null;
  const [code, rest] = v.split("|", 2) as [string, string | undefined];
  if (!(TAKEOVER_PHASES as readonly string[]).includes(code)) return null;
  const out: TakeoverPhaseView = { code: code as TakeoverPhase };
  if (rest?.startsWith("n=")) out.name = rest.slice(2);
  else if (rest?.startsWith("c=") && Number.isFinite(Number(rest.slice(2)))) out.count = Number(rest.slice(2));
  return out;
}
