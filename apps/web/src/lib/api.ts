import type { AppImageScan, ImageScanSettings, ImageScanSummary } from "./image-scan";
import type { ConnectErrorSource, ErrorGroupDetail, ErrorGroupList, ErrorQuery, ErrorSource, ErrorStatus, UpdateErrorSource } from "./app-errors";
import type { ObserveInput, ObserveLogs, ObserveMetrics, ObserveSettings, TraceDetail, TraceList } from "./observe";
import type { BackupFixResult, BackupHealth } from "./backup-health";
import type { RestoreTestDetail, RestoreTestRun, RestoreTestSetting, TeamRestoreTests } from "./restore-tests";
import type { CleanupView, CoolifyHostGrantView, CoolifySecretClass, MoveOffStatusView, ProjectMoveView, RetireView } from "@tugra/shared";
import type { SettingsApplyBody, SettingsApplyResult, SettingsPreview } from "./import-settings";
import type { BulkTransferResponse, TransferPlan } from "./server-transfer";
import type { ProjectFileInput, ProjectFilePlan, ProjectFileResult } from "./project-file";
import type { PlatformFileInput, PlatformFilePreview, PlatformFileResult } from "./platform-file";
import type { BeszelApplyInput, BeszelApplyResult, BeszelConnectResult, BeszelPreview, BeszelSavedConnection } from "./beszel-import";
import type { CoolifyChecklist, CoolifyDetect, CoolifyInventoryView } from "./coolify-takeover";
import type { CoolifySshRunView, SourceAgentGap } from "./coolify-ssh";
import { HUB_UNREACHABLE_CODE, hubUnreachableMessage, isHubDownStatus, isNetworkFailure, reportHubDown } from "./hub-connection";
import { observeServerDate } from "./clock-skew";
import { hubErrorText } from "../i18n/active";
import { browserTimeZone } from "./time-zone";
import { followedBy } from "./run-key";
import type { WriteOnlyChange } from "./write-only";
import type { CampaignRunPlan, CampaignTeamPlan, CampaignView, EnvIntegrityCampaignReport, EnvIntegrityReport, EnvRepairResult, RunInPlaceView, SourceServerPlacementView, TakeoverView } from "@tugra/shared";
import type { CampaignCreateBody, CampaignCreated } from "./campaign";
import type { AdviceReport, CostsReport, CostSyncResult, RescaleView } from "./costs";
import type { PasskeyAssertion } from "./passkeys";
import type {
  Passkey,
  PasskeyCreateOptions,
  PasskeyLoginOptions,
  BulkCapabilityResult,
  RebootPreview,
  SshKexView,
  CryptoInventory,
  RebootRequest,
  RebootStatus,
  RebootView,
  AppMove,
  AppMovePhase,
  MoveAcks,
  MovePreflightResult,
  ApiToken,
  ApiTokenUse,
  AppLabelsView,
  ApiTokenScope,
  PlacementConstraint,
  InstanceStatus,
  InstanceUpdateApply,
  InstanceUpdaterRefreshResult,
  InstanceUpdateStatus,
  InstanceUpdatePreflight,
  InstanceUpdateRun,
  InstanceVersionSummary,
  HubHealth,
  TelemetryStatus,
  ClientAccess,
  PublicStatus,
  MaintenanceInput,
  MaintenanceWindow,
  StatusPageInput,
  StatusPageList,
  StatusPageManage,
  Branding,
  PanelTlsStatus,
  PanelDomainStatus,
  OwnerInstanceSettings,
  OidcConfig,
  MailSettings,
  MailProvider,
  LicenseStatus,
  Cluster,
  ClusterDetail,
  AppClusterStatus,
  NodeDrainPreview,
  SwarmView,
  IngressView,
  SavedView,
  Application,
  ImageUpdate,
  ComposePreviewResult,
  BuildType,
  SourceCommitMode,
  AppConfigMount,
  AppVolume,
  HostMount,
  FileListing,
  BulkOperation,
  Backup,
  BackupUsage,
  Restore,
  BackupDestination,
  CreatedDestination,
  DestinationTestResult,
  VolumeBackupConfig,
  VolumeBackupPolicy,
  SchedulePreview,
  SealedKeyExport,
  HubBackupView,
  HubBackupItem,
  HubDrillItem,
  HubDeadmanView,
  AuditPage,
  Channel,
  ChannelPolicyInput,
  PushDevice,
  ChannelVocabulary,
  ParsedChannelUrl,
  TeamDigest,
  Delivery,
  Database,
  DatabaseLinkView,
  SecretProvider,
  SecretStoreKind,
  DeployChecksView,
  DeployGateSettings,
  DeployGateView,
  GitReportView,
  SecretRefView,
  SecretPathField,
  GitSource,
  GithubManifestStart,
  SourceRepo,
  SourceBranch,
  Registry,
  VolumeBackup,
  DbEngine,
  ArchivedDeployment,
  Deployment,
  DomainDiagnosis,
  DomainView,
  RetryCertificateResult,
  Heartbeat,
  KumaApplyResult,
  KumaContainer,
  KumaPlan,
  KumaSource,
  MetricsSample,
  FleetLatestRow,
  MetricsRange,
  FleetTrendRow,
  HottestContainerRow,
  AppContainerMetrics,
  ServerContainers,
  HostContainers,
  HostVolumes,
  AppRuntimeState,
  AppPendingChanges,
  DiscoveredContainer,
  DiscoveredStack,
  CloudCredential,
  ContaboLogin,
  OrderOffer,
  OobActionResult,
  OobCandidate,
  OobConsoleResult,
  OobFirewall,
  OobSnapshot,
  OobUpgradeOffer,
  OobPowerAction,
  OobRescueResult,
  OobStatus,
  DnsCredential,
  DnsAutoSetupResult,
  DnsManualRecords,
  Monitor,
  MonitorType,
  LogDrain,
  LogDrainInput,
  AppDrainSummary,
  MyInvitation,
  InvitationPreview,
  PatchInfo,
  PatchScope,
  Attention, DashboardInsights,
  FleetPatchCheckResult,
  FleetPatchCheckRow,
  FleetPatchApplyRow,
  CleanupRunResult,
  FleetJob,
  FleetJobSummary,
  RunProgress,
  FleetPatchApplyResult,
  AgentUpdateResponse,
  AgentFleetStatus,
  ProxyStatus,
  TrafficSummary,
  TrafficPaths,
  TrafficCountries,
  TrafficBreakdown,
  TrafficBreakdownDim,
  TrafficDomainRow,
  TrafficAnalyticsState,
  PublicUser,
  Project,
  EmptyDefaultProject,
  Role,
  ScheduledTask,
  ScheduledTaskRun,
  ServerStatus,
  ServerView,
  SharedVariable,
  VariableRotation,
  VariableScope,
  Team,
  TeamInvitation,
  TeamMember,
  TeamRole,
  ImportAck,
  ObjectMigrationView,
  CreateObjectMigrationInput,
  StartObjectMigrationInput,
  ObkPolicyView,
  ObkPolicyInput,
  ObkRestoreInput,
  ObkRunView,
  ObkSourceBuckets,
  ObkSourceCandidate,
  ImportGitLinksView,
  ImportRelinkResult,
  ImportPlan,
  ImportServiceChoice,
  ImportServicePreview,
  ImportMappingDoc,
  ImportResolved,
  ImportStoredMapping,
  ImportRemoteKind,
  ImportSession,
  ImportAgentSession,
  ImportEgressIp,
  ImportTestResult,
  ImportOperation,
  MigrateCommand,
  MintedMigrationToken,
  OpVolumes,
  VxDiskVerdict,
  ImportRemapPlan,
  ImportRemapResult,
  Template,
  DiskUsage,
  CleanupPreview,
  GpuReport,
  ServerEvent,
  ScanView,
  Pm2MoveChoice,
  Pm2MoveJob,
  Pm2MovePlanView,
  TemplateManifest,
  TokenPair,
  TunnelView,
  PitrStatus,
  PitrWindow,
  Rollout,
  RolloutCreateInput,
  RolloutPlan,
  SecretsKeyStatus,
  DeploymentDetail,
  AnalysisPreview,
  DeploymentFailure,
  LogSearch,
  MigrationRunView,
  MigrationRunSummary,
  MigrationRunStatus,
  MigrationRunStepKey,
  MigrationRunEventsPage,
  MigrationRunCreateInput,
  MigrationRunInputsRequest,
  MigrationRunApproveInput,
  MigrationRunCommandKind,
  MigrationRunCommandResult,
  MigrationRunSafetyHints,
  MigrationRunSecretsConsent,
  MigrationRunReport,
  VerificationView,
  SnapshotView,
  SaveTestProfileInput,
  TestProfileView,
  TestRunList,
  TestRunResults,
  TestRunView,
} from "./types";

// Same-origin path the SPA calls; next.config rewrites proxy it to the hub, so the httpOnly session
// cookie rides along (SameSite=Lax, no CORS). Auth tokens live in cookies now, never JS/localStorage.
// The hub serves its REST API under /api/v1 (versioned); this constant is the single place that base is
// set, so every api.* method + SSE/download caller follows automatically.
export const API_BASE = "/api/v1";

export interface OAuthConsentPreview {
  client: { id: string; name: string };
  redirectUri: string;
  redirectHost: string;
  requestedScopes: string[];
  teams: { id: string; name: string; allowedScopes: string[] }[];
}
export interface OAuthGrantView {
  id: string;
  clientName: string;
  teamId: string;
  teamName: string | null;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
}

/** Same-origin URL of a run's Markdown report (a plain download link; the session cookie rides along). */
export function migrationRunReportMdUrl(id: string): string {
  return `${API_BASE}/migration-runs/${encodeURIComponent(id)}/report?format=md`;
}

/** Same-origin URL for an app's custom icon, for an <img> tag (the session cookie rides along). `v` is the
 *  app's iconUpdatedAt — it cache-busts the image when the icon changes. Returns null when there is no icon. */
export function appIconUrl(id: string, iconUpdatedAt: string | null): string | null {
  if (!iconUpdatedAt) return null;
  return `${API_BASE}/apps/${id}/icon?v=${encodeURIComponent(iconUpdatedAt)}`;
}

/** Same-origin URL of an app's site favicon, fetched and cached by the hub. `domain` is only a cache-buster: a changed domain re-fetches. */
export function appFaviconUrl(id: string, domain: string | null | undefined): string | null {
  if (!domain) return null;
  return `${API_BASE}/apps/${id}/favicon?v=${encodeURIComponent(domain)}`;
}

export function projectIconUrl(id: string, iconUpdatedAt: string | null): string | null {
  if (!iconUpdatedAt) return null;
  return `${API_BASE}/projects/${id}/icon?v=${encodeURIComponent(iconUpdatedAt)}`;
}

export function teamIconUrl(id: string, iconUpdatedAt: string | null | undefined): string | null {
  if (!iconUpdatedAt) return null;
  return `${API_BASE}/teams/${id}/icon?v=${encodeURIComponent(iconUpdatedAt)}`;
}

export function databaseIconUrl(id: string, iconUpdatedAt: string | null): string | null {
  if (!iconUpdatedAt) return null;
  return `${API_BASE}/databases/${id}/icon?v=${encodeURIComponent(iconUpdatedAt)}`;
}

// The hub's PUBLIC absolute origin — ONLY for URLs that hit the hub DIRECTLY (not through the SPA's
// same-origin "/api" proxy): the terminal WebSocket upgrade and webhook URLs shown to paste externally.
// Resolution: (1) a baked NEXT_PUBLIC_API_URL wins (explicit override; build-from-source installs set it);
// (2) otherwise the hub's own HUB_PUBLIC_URL, read from the public GET /instance/status (hubPublicUrl) and
// cached — in the two-port quick start window.location.origin is the WEB port, not the hub, so it can't be
// trusted; (3) window.location.origin only when the hub reports no public URL (single-origin reverse-proxy
// deployments); (4) a dev/SSR fallback.
let cachedHubUrl: string | null = null;
let hubUrlPromise: Promise<string | null> | null = null;

function trimUrl(u: string): string {
  return u.replace(/\/+$/, "");
}

/** Fetch (once, memoized) the hub's public URL from /instance/status. Resolves null when unknown. */
export function ensureHubPublicUrl(): Promise<string | null> {
  if (process.env.NEXT_PUBLIC_API_URL) return Promise.resolve(process.env.NEXT_PUBLIC_API_URL);
  if (cachedHubUrl) return Promise.resolve(cachedHubUrl);
  if (!hubUrlPromise) {
    hubUrlPromise = fetch(`${API_BASE}/instance/status`, { credentials: "include" })
      .then(async (res) => {
        if (!res.ok) return null;
        return rememberHubUrl(((await res.json()) as { hubPublicUrl?: string })?.hubPublicUrl);
      })
      .catch(() => null)
      .then((v) => {
        if (!v) hubUrlPromise = null; // allow a later retry after a failure/empty answer
        return v;
      });
  }
  return hubUrlPromise;
}

function rememberHubUrl(u: unknown): string | null {
  if (typeof u === "string" && u.trim()) {
    cachedHubUrl = trimUrl(u.trim());
    return cachedHubUrl;
  }
  return null;
}

export function hubPublicUrl(): string {
  const baked = process.env.NEXT_PUBLIC_API_URL;
  if (baked) return baked;
  if (cachedHubUrl) return cachedHubUrl;
  if (typeof window !== "undefined") {
    void ensureHubPublicUrl(); // warm the cache for subsequent calls
    if (window.location?.origin) return window.location.origin;
  }
  return "http://localhost:3000";
}

export const TG_CSRF = "tg_csrf";
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Read a JS-readable cookie by name (used for the double-submit CSRF token). */
export function readCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  for (const part of document.cookie.split("; ")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return null;
}

/** Per-variable env flags as the hub returns them (full booleans; defaults: runtime on, the rest off). */
export type EnvFlagView = { buildTime: boolean; runtime: boolean; literal: boolean; multiline: boolean };
export type EnvFlagsResponse = {
  flags: Record<string, EnvFlagView>;
  /** Names of the variables whose value the hub keeps to itself, and when each value was set and last returned (an older hub sends neither). */
  writeOnly?: string[];
  history?: Record<string, { valueChangedAt: string | null; lastReadAt: string | null }>;
  applicable: { buildTime: boolean; literal: boolean };
  limits: { multilineValueBytes: number; multilineKeys: number; multilineTotalBytes: number; buildTotalBytes: number };
};

/** The body of a project-move preview/start (the acknowledgements are the same ones one app's move takes). */
export interface ProjectMoveBody {
  projectId: string;
  targetServerId: string;
  sourceServerId?: string;
  acknowledge: Record<string, boolean>;
  /** Per database id: what to do with its published host port on the new server (absent = keep the same port when it is free). */
  dbPorts?: Record<string, ProjectMoveDbPortChoice>;
}
export type ProjectMoveDbPortChoice = { mode: "keep" } | { mode: "internal" } | { mode: "port"; port: number };
/** A database that publishes a host port: is it taken on the new server, a free one to suggest, and what will be published. */
export interface ProjectMoveDbPort {
  databaseId: string;
  name: string;
  port: number;
  conflict: boolean;
  suggestedPort: number | null;
  choice: "keep" | "internal" | "port";
  final: number | null;
}
export interface ProjectMovePreviewView {
  projectName: string;
  sourceServerId: string | null;
  targetServerId: string;
  items: Array<{ kind: "application" | "database" | "service"; refId: string; name: string; configOnly: boolean }>;
  /** `items` carries the findings behind `app_preflight_failed` / `host_check_failed` with their parameters; `details` the figures of a disk blocker. */
  blockers: Array<{ code: string; ref?: string; codes?: string[]; items?: Array<{ code: string; details?: Record<string, unknown> }>; details?: Record<string, unknown> }>;
  warnings: Array<{ code: string; ref?: string; items?: Array<{ code: string; details?: Record<string, unknown> }> }>;
  dbPorts?: ProjectMoveDbPort[];
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The body's stable machine `code` (e.g. file-manager failures: exists, changed, datastore_running). Additive. */
    readonly code?: string,
    /** The raw JSON error body, for callers that need extra keys (capability, retryAfterSec, ...). Additive. */
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Parse a failed response's JSON body into (message, code, data); falls back to the status text. */
export function parseApiErrorBody(body: unknown, fallback: string): { message: string; code?: string; data?: Record<string, unknown> } {
  const obj = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  const m = obj?.message;
  const code = typeof obj?.code === "string" ? obj.code : undefined;
  const message = hubErrorText(code, Array.isArray(m) ? m.join(", ") : typeof m === "string" ? m : fallback);
  return { message, code, data: obj };
}

/**
 * Try a cookie-based refresh; the hub reads tg_refresh from the cookie and ROTATES the session (the old
 * refresh token is invalidated the moment it's used). The app fires many concurrent requests (fleet poll,
 * metric streams, parallel queries), so when the 15-min access token expires they all 401 at once.
 * Without single-flighting, each would POST /auth/refresh with the SAME cookie — the first rotates it, the
 * rest present the now-rotated token, and the hub's reuse-detection REVOKES the whole family, logging the
 * user out mid-session (the "it signs me out after ~15 min" symptom). Share ONE in-flight refresh so the
 * rotation can never race itself; the next 401 cycle starts a fresh one.
 */
let refreshing: Promise<boolean> | null = null;
export function tryRefresh(): Promise<boolean> {
  if (!refreshing) refreshing = doRefresh().finally(() => { refreshing = null; });
  return refreshing;
}
// Other tabs share the same refresh cookie, so the in-tab single-flight above is not enough: two tabs (or a laptop
// waking with several tabs open) would rotate the same cookie at once. A cross-tab lock serialises them, and a tab
// that gets the lock right after another tab refreshed just reuses the new cookie instead of rotating again.
const REFRESHED_AT_KEY = "tg_refreshed_at";
const RECENT_REFRESH_MS = 10_000;
function readRefreshedAt(): number {
  try {
    return Number(window.localStorage.getItem(REFRESHED_AT_KEY)) || 0;
  } catch {
    return 0;
  }
}
function markRefreshed(): void {
  try {
    window.localStorage.setItem(REFRESHED_AT_KEY, String(Date.now()));
  } catch {
    /* storage blocked: the hub's reuse grace still covers the race */
  }
}
async function doRefresh(): Promise<boolean> {
  const locks = typeof navigator !== "undefined" ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
  if (!locks?.request) return refreshOnce();
  return locks.request("tugra-auth-refresh", async () => {
    if (Date.now() - readRefreshedAt() < RECENT_REFRESH_MS) return true; // another tab just did it
    return refreshOnce();
  });
}
async function refreshOnce(): Promise<boolean> {
  const headers = new Headers({ "content-type": "application/json" });
  const csrf = readCookie(TG_CSRF);
  if (csrf) headers.set("x-csrf-token", csrf);
  const res = await fetch(`${API_BASE}/auth/refresh`, {
    method: "POST",
    headers,
    credentials: "include",
    body: "{}",
  });
  if (res.ok) {
    markRefreshed();
    return true;
  }
  // The hub says another tab rotated this session a moment ago: the shared cookie is already fresh.
  if (res.status === 401) {
    const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
    if (body?.code === "refresh_rotated") return true;
  }
  return false;
}

export async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
  retry = true,
): Promise<T> {
  const method = String(init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  // Double-submit CSRF: echo the JS-readable tg_csrf cookie on state-changing requests.
  if (MUTATING.has(method)) {
    const csrf = readCookie(TG_CSRF);
    if (csrf) headers.set("x-csrf-token", csrf);
  }

  let res: Response;
  const sentAt = Date.now();
  try {
    res = await fetch(`${API_BASE}${path}`, { ...init, headers, credentials: "include" });
    // Free clock-skew sample (hub vs browser) from the response's Date header; see lib/clock-skew.
    observeServerDate(res.headers?.get?.("date"), sentAt, Date.now(), res.headers?.get?.("age"));
  } catch (e) {
    // Network failure / timeout abort: the hub is restarting or unreachable. Say that instead of a raw
    // "Failed to fetch", and let the shell banner start watching for it to come back.
    if (!isNetworkFailure(e, init.signal)) throw e;
    reportHubDown();
    throw new ApiError(0, hubUnreachableMessage(), HUB_UNREACHABLE_CODE);
  }

  if (res.status === 401 && retry && (await tryRefresh())) {
    return apiFetch<T>(path, init, false);
  }
  if (isHubDownStatus(res.status) && !(res.headers.get("content-type") ?? "").includes("json")) {
    // A proxy 502/503/504 (HTML/empty body) means the upstream hub is down, typically mid-restart. A JSON body
    // is the hub's own deliberate error (e.g. an agent gateway timeout) and keeps its message.
    reportHubDown();
    throw new ApiError(res.status, hubUnreachableMessage(), HUB_UNREACHABLE_CODE);
  }
  if (!res.ok) {
    // HTTP/2 carries no reason phrase, so `res.statusText` is often "" (a 502 from the proxy while it restarts,
    // for example). Never surface an empty error: fall back to the status code.
    const fallback = res.statusText || `HTTP ${res.status}`;
    let parsed: ReturnType<typeof parseApiErrorBody> = { message: fallback };
    try {
      parsed = parseApiErrorBody(await res.json(), fallback);
    } catch {
      /* ignore */
    }
    // The instance requires 2FA for owners/admins and this account hasn't enrolled: every route but account
    // self-service answers this. Send the browser to the setup screen (a stale in-flight request lands here
    // before the layout's own redirect does).
    if (res.status === 403 && parsed.code === "two_factor_required" && typeof window !== "undefined" && !window.location.pathname.startsWith("/two-factor-setup")) {
      window.location.assign("/two-factor-setup");
    }
    throw new ApiError(res.status, parsed.message || fallback, parsed.code, parsed.data);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

// ── typed endpoints ────────────────────────────────────────────────

/** `?range=&teamId=&domain=&appId=&limit=` for the /traffic endpoints; unset/empty params are omitted. */
function trafficQuery(p: { range?: string; teamId?: string | null; domain?: string | null; appId?: string | null; limit?: number }): string {
  const q = new URLSearchParams();
  if (p.range) q.set("range", p.range);
  if (p.teamId) q.set("teamId", p.teamId);
  if (p.domain) q.set("domain", p.domain);
  if (p.appId) q.set("appId", p.appId);
  if (p.limit) q.set("limit", String(p.limit));
  const s = q.toString();
  return s ? `?${s}` : "";
}

// ── SSL/DNS cutover for imported apps (mirrors the hub's cutover.dto.ts; secret-free) ──
export type CutoverEntryState =
  | "PLANNED" | "CERT_PENDING" | "CERT_READY" | "READY" | "SWITCHING" | "SWITCHED" | "VERIFIED"
  | "VERIFY_FAILED" | "REVERTING" | "ROLLED_BACK" | "BLOCKED" | "EXCLUDED" | "CONFLICT";

export interface CutoverEntryView {
  id: string;
  applicationId: string;
  appName: string;
  hostname: string;
  role: string;
  state: CutoverEntryState | (string & {});
  blockReason: string | null;
  dnsMode: string;
  challenge: string;
  certState: string;
  certIssuer: string | null;
  certNotAfter: string | null;
  certError: string | null;
  dnsObserved: string;
  proxied: boolean | null;
  viaWildcard: boolean;
  sslMode: string | null;
  currentTtl: number | null;
  targetTtl: number | null;
  ttlWaitUntil: string | null;
  stateful: boolean;
  needsDeploy: boolean;
  warnings: string[];
  precheckAt: string | null;
  flippedAt: string | null;
  verifiedAt: string | null;
  finalizedAt: string | null;
  lastError: string | null;
  sourceName: string | null;
}

export interface CutoverServerView {
  serverId: string;
  name: string;
  publicIp: string | null;
  publicIpv6: string | null;
  proxyBind: string;
  acmeEmailOk: boolean;
  dnsReady: boolean;
  dnsProvider: string | null;
  dnsCredentialId: string | null;
  coverage: "verified" | "unverified" | "none";
  warnings: string[];
}

export interface CutoverRunView {
  id: string;
  status: string;
  batchesDone: number;
  total: number;
  startedAt: string;
  heartbeatAt: string;
  lastError: string | null;
  /** The hosts this run is about; absent from an older hub. */
  hostnames?: string[];
}

export interface CutoverView {
  opId: string;
  run: CutoverRunView | null;
  summary: { total: number; planned: number; certReady: number; ready: number; switched: number; verified: number; blocked: number; conflict: number; failed: number; excluded: number };
  servers: CutoverServerView[];
  entries: CutoverEntryView[];
  certs: { staged: number; applied: number };
}

export interface CutoverFlipPlanRecord {
  type: string;
  name: string;
  action: "create" | "update" | "delete" | "noop";
  old: { content: string; ttl: number; proxied: boolean } | null;
  new: { content: string; ttl: number; proxied: boolean } | null;
}
export interface CutoverFlipPlan {
  opId: string;
  planHash: string;
  entries: Array<{ hostname: string; appName: string; challenge: string; records: CutoverFlipPlanRecord[]; warnings: string[] }>;
  rate: { batchSize: number; intervalSec: number; estimatedSeconds: number };
  blocked: Array<{ hostname: string; reason: string }>;
  copyPaste: Array<{ hostname: string; type: string; name: string; content: string; ttl: number; lowerTtlBefore: string | null }>;
  sourceStop: Array<{ appName: string; sourceName: string | null; hostnames: string[] }>;
}
export interface CutoverTtlGuidance { hostname: string; oldTtl: number; lowerBefore: string | null }
export interface CutoverFlipInput {
  confirmToken: string;
  hostnames?: string[];
  batchSize?: number;
  intervalSec?: number;
  targetTtl?: number;
  stopOnFail?: boolean;
  autoRevert?: boolean;
  keepProxied?: boolean;
  acceptDataRisk?: boolean;
  acceptHttp01Gap?: boolean;
  acceptIpv6Only?: boolean;
  skipTtlWait?: boolean;
}
export interface CutoverFlipPlanQuery { hostnames?: string[]; targetTtl?: number; keepProxied?: boolean }

const cutoverBase = (opId: string) => `/import/operations/${encodeURIComponent(opId)}/cutover`;
const cutoverPost = <T>(opId: string, sub: string, body?: unknown) =>
  apiFetch<T>(`${cutoverBase(opId)}${sub}`, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const api = {
  async register(email: string, password: string, name?: string, setupCode?: string, timezone: string = browserTimeZone()) {
    // The hub sets the httpOnly session cookies on the response; we only need the user back. The browser's time zone
    // rides along: the very first account's zone becomes the hub's default (everyone else's is ignored).
    const out = await apiFetch<{ user: PublicUser; tokens: TokenPair }>(
      "/auth/register",
      { method: "POST", body: JSON.stringify({ email, password, name, setupCode, timezone }) },
      false,
    );
    return out.user;
  },

  // Public + no refresh-retry: request a reset link (always resolves — no account enumeration).
  forgotPassword(email: string) {
    return apiFetch<{ ok: true }>("/auth/forgot-password", { method: "POST", body: JSON.stringify({ email }) }, false);
  },
  resetPassword(token: string, newPassword: string) {
    return apiFetch<{ ok: true }>("/auth/reset-password", { method: "POST", body: JSON.stringify({ token, newPassword }) }, false);
  },
  // Public: confirm an emailed verification link (clicked possibly on another device / logged out).
  verifyEmail(token: string) {
    return apiFetch<{ ok: true }>("/auth/verify-email", { method: "POST", body: JSON.stringify({ token }) }, false);
  },
  // Authed: re-send the current user's verification email (no-op once verified).
  resendVerification() {
    return apiFetch<{ ok: true }>("/auth/resend-verification", { method: "POST" });
  },

  async login(email: string, password: string, totp?: string) {
    // On success the hub sets the session cookies; the 2FA-required step sets none.
    return apiFetch<{ tokens: TokenPair } | { twoFaRequired: true }>(
      "/auth/login",
      { method: "POST", body: JSON.stringify({ email, password, totp }) },
      false,
    );
  },

  me() {
    return apiFetch<PublicUser>("/auth/me");
  },
  // Passkeys: signing in is public (no refresh-retry), managing them is per account.
  passkeyLoginOptions() {
    return apiFetch<PasskeyLoginOptions>("/auth/passkeys/login/options", { method: "POST" }, false);
  },
  passkeyLogin(body: PasskeyAssertion) {
    return apiFetch<{ tokens: TokenPair }>("/auth/passkeys/login", { method: "POST", body: JSON.stringify(body) }, false);
  },
  listPasskeys() {
    return apiFetch<Passkey[]>("/auth/passkeys");
  },
  passkeyAddOptions(password: string, code?: string) {
    return apiFetch<PasskeyCreateOptions>("/auth/passkeys/options", { method: "POST", body: JSON.stringify({ password, ...(code ? { code } : {}) }) });
  },
  addPasskey(body: { name: string; clientDataJSON: string; attestationObject: string }) {
    return apiFetch<Passkey>("/auth/passkeys", { method: "POST", body: JSON.stringify(body) });
  },
  renamePasskey(id: string, name: string) {
    return apiFetch<Passkey>(`/auth/passkeys/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name }) });
  },
  removePasskey(id: string) {
    return apiFetch<{ ok: true }>(`/auth/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" });
  },
  // Public: onboarding status (no auth). retry=false so a logged-out/uninitialized visitor never triggers
  // the 401→cookie-refresh cycle. Drives the welcome gate for a fresh install.
  getInstanceStatus() {
    return apiFetch<InstanceStatus>("/instance/status", {}, false).then((st) => {
      rememberHubUrl(st?.hubPublicUrl);
      return st;
    });
  },
  // Owner-only instance settings (session-guarded on the hub).
  getInstanceSettings() {
    return apiFetch<OwnerInstanceSettings>("/instance/settings");
  },
  updateInstanceSettings(patch: {
    apiEnabled?: boolean;
    apiAllowedIps?: string[];
    publicUrl?: string | null;
    acmeEmail?: string | null;
    require2fa?: boolean;
    defaultTimezone?: string | null;
  }) {
    return apiFetch<OwnerInstanceSettings>("/instance/settings", { method: "PATCH", body: JSON.stringify(patch) });
  },
  // Owner-only signed-license status + activation (not edition-gated: Community can upgrade). Write-only token.
  getLicense() {
    return apiFetch<LicenseStatus>("/instance/license");
  },
  activateLicense(token: string) {
    return apiFetch<LicenseStatus>("/instance/license", { method: "PATCH", body: JSON.stringify({ token }) });
  },
  // Owner-only backup of the hub's OWN control-plane Postgres (session-auth).
  getHubBackup() {
    return apiFetch<HubBackupView>("/instance/backup");
  },
  setHubBackup(body: { enabled: boolean; intervalHours: number; cron?: string | null; retention: number; retentionDays?: number | null; maxSizeGb?: number | null; destinationId: string | null; extraDestinationId?: string | null; drillEnabled?: boolean }) {
    return apiFetch<HubBackupView>("/instance/backup", { method: "PUT", body: JSON.stringify(body) });
  },
  runHubBackup() {
    return apiFetch<HubBackupItem>("/instance/backup/run", { method: "POST" });
  },
  runHubDrill() {
    return apiFetch<HubDrillItem>("/instance/backup/drill", { method: "POST" });
  },
  setHubDeadman(body: { enabled: boolean; intervalMinutes: number; url?: string | null }) {
    return apiFetch<HubDeadmanView>("/instance/backup/deadman", { method: "PUT", body: JSON.stringify(body) });
  },
  testHubDeadman() {
    return apiFetch<{ ok: boolean; status: number | null; error: string | null }>("/instance/backup/deadman/test", { method: "POST" });
  },
  testHubBackup() {
    return apiFetch<{ ok: boolean; output: string }>("/instance/backup/test", { method: "POST" });
  },
  deleteHubBackupItem(id: string) {
    return apiFetch<{ ok: true }>(`/instance/backup/items/${id}`, { method: "DELETE" });
  },
  // Owner-only: every encrypted destination's data key, sealed (openssl enc) under a passphrase the owner picks.
  exportDestinationKeys(passphrase: string) {
    return apiFetch<SealedKeyExport>("/instance/backup/destination-keys/export", { method: "POST", body: JSON.stringify({ passphrase }) });
  },

  // Owner-only OIDC (SSO) config. The client secret is write-only.
  getOidcConfig() {
    return apiFetch<OidcConfig>("/instance/oidc");
  },
  updateOidcConfig(patch: {
    oidcEnabled?: boolean;
    oidcIssuer?: string | null;
    oidcClientId?: string | null;
    oidcClientSecret?: string;
    oidcAllowedDomains?: string[];
  }) {
    return apiFetch<OidcConfig>("/instance/oidc", { method: "PATCH", body: JSON.stringify(patch) });
  },
  // Owner-only outbound mail (SMTP / Resend) settings. password / resendKey are write-only (blank = keep).
  getMailSettings() {
    return apiFetch<MailSettings>("/instance/mail");
  },
  updateMailSettings(patch: {
    provider?: MailProvider;
    host?: string | null;
    port?: number | null;
    secure?: boolean;
    user?: string | null;
    from?: string | null;
    password?: string;
    resendKey?: string;
  }) {
    return apiFetch<MailSettings>("/instance/mail", { method: "PATCH", body: JSON.stringify(patch) });
  },
  testMailSettings(to: string) {
    return apiFetch<{ ok: boolean; reason?: string }>("/instance/mail/test", { method: "POST", body: JSON.stringify({ to }) });
  },
  // Running version + "newer release published" for any signed-in member (session-guarded on the hub).
  getInstanceVersion() {
    return apiFetch<InstanceVersionSummary>("/instance/version");
  },
  // Known vulnerabilities in app images (off until the owner turns the scan on).
  // ── OpenTelemetry data of an app ──
  getObserve(id: string) {
    return apiFetch<ObserveSettings>(`/apps/${id}/observe`);
  },
  setObserve(id: string, input: ObserveInput) {
    return apiFetch<ObserveSettings>(`/apps/${id}/observe`, { method: "PUT", body: JSON.stringify(input) });
  },
  getObserveEnv(id: string) {
    return apiFetch<{ env: Record<string, string> }>(`/apps/${id}/observe/env`);
  },
  rotateObserveToken(id: string) {
    return apiFetch<ObserveSettings>(`/apps/${id}/observe/rotate-token`, { method: "POST" });
  },
  getObserveTraces(id: string, f: { from: number; to: number; q?: string; errors?: boolean }) {
    const p = new URLSearchParams({ from: String(f.from), to: String(f.to), ...(f.q ? { q: f.q } : {}), ...(f.errors ? { errors: "1" } : {}) });
    return apiFetch<TraceList>(`/apps/${id}/observe/traces?${p}`);
  },
  getObserveTrace(id: string, trace: string, at: number) {
    return apiFetch<TraceDetail>(`/apps/${id}/observe/traces/${encodeURIComponent(trace)}?at=${at}`);
  },
  getObserveLogs(id: string, f: { from: number; to: number; q?: string; levels?: readonly string[]; trace?: string | null }) {
    const p = new URLSearchParams({ from: String(f.from), to: String(f.to), ...(f.q ? { q: f.q } : {}), ...(f.levels?.length ? { level: f.levels.join(",") } : {}), ...(f.trace ? { trace: f.trace } : {}) });
    return apiFetch<ObserveLogs>(`/apps/${id}/observe/logs?${p}`);
  },
  getObserveMetrics(id: string, f: { from: number; to: number; name?: string }) {
    const p = new URLSearchParams({ from: String(f.from), to: String(f.to), ...(f.name ? { name: f.name } : {}) });
    return apiFetch<ObserveMetrics>(`/apps/${id}/observe/metrics?${p}`);
  },
  // ── Errors of apps, grouped ──
  listErrorSources() {
    return apiFetch<ErrorSource[]>("/errors/sources");
  },
  connectErrorSource(input: ConnectErrorSource) {
    return apiFetch<ErrorSource>("/errors/sources", { method: "POST", body: JSON.stringify(input) });
  },
  updateErrorSource(id: string, input: UpdateErrorSource) {
    return apiFetch<ErrorSource>(`/errors/sources/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(input) });
  },
  deleteErrorSource(id: string) {
    return apiFetch<void>(`/errors/sources/${encodeURIComponent(id)}`, { method: "DELETE" });
  },
  checkErrorSource(id: string) {
    return apiFetch<ErrorSource>(`/errors/sources/${encodeURIComponent(id)}/check`, { method: "POST" });
  },
  forgetErrorPerson(id: string, person: string) {
    return apiFetch<{ removed: number }>(`/errors/sources/${encodeURIComponent(id)}/forget`, { method: "POST", body: JSON.stringify({ person }) });
  },
  listErrorGroups(q: ErrorQuery) {
    const p = new URLSearchParams(Object.entries(q).filter((e): e is [string, string] => !!e[1]));
    return apiFetch<ErrorGroupList>(`/errors/groups?${p}`);
  },
  getErrorGroup(id: string) {
    return apiFetch<ErrorGroupDetail>(`/errors/groups/${encodeURIComponent(id)}`);
  },
  setErrorStatus(id: string, status: ErrorStatus, release?: string) {
    return apiFetch<ErrorGroupDetail>(`/errors/groups/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ status, ...(release ? { release } : {}) }) });
  },
  /** Takes an error, or gives it back. */
  acknowledgeError(id: string, take: boolean) {
    return apiFetch<ErrorGroupDetail>(`/errors/groups/${encodeURIComponent(id)}/${take ? "acknowledge" : "unacknowledge"}`, { method: "POST" });
  },
  getAppImageScan(id: string) {
    return apiFetch<AppImageScan>(`/image-scan/apps/${id}`);
  },
  scanAppImages(id: string) {
    return apiFetch<AppImageScan>(`/image-scan/apps/${id}/scan`, { method: "POST" });
  },
  getImageScanSummary(teamId?: string | null) {
    return apiFetch<ImageScanSummary>(`/image-scan/apps${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  },
  listTestRuns(q: { teamId?: string; cursor?: string; limit?: number } = {}) {
    const s = new URLSearchParams();
    if (q.teamId) s.set("teamId", q.teamId);
    if (q.cursor) s.set("cursor", q.cursor);
    if (q.limit) s.set("limit", String(q.limit));
    const qs = s.toString();
    return apiFetch<TestRunList>(`/test-runs${qs ? `?${qs}` : ""}`);
  },
  getTestRun(id: string) {
    return apiFetch<TestRunView>(`/test-runs/${encodeURIComponent(id)}`);
  },
  getTestRunResults(id: string) {
    return apiFetch<TestRunResults>(`/test-runs/${encodeURIComponent(id)}/results`);
  },
  cancelTestRun(id: string) {
    return apiFetch<TestRunView>(`/test-runs/${encodeURIComponent(id)}/cancel`, { method: "POST", body: "{}" });
  },
  listTestProfiles(teamId?: string | null) {
    return apiFetch<TestProfileView[]>(`/test-profiles${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  },
  saveTestProfile(id: string, input: SaveTestProfileInput) {
    return apiFetch<TestProfileView>(`/test-profiles/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(input) });
  },
  getTestEngine() {
    return apiFetch<{ enabled: boolean }>("/instance/test-engine");
  },
  setTestEngine(enabled: boolean) {
    return apiFetch<{ enabled: boolean }>("/instance/test-engine", { method: "PUT", body: JSON.stringify({ enabled }) });
  },
  getImageScanSettings() {
    return apiFetch<ImageScanSettings>("/instance/image-scan");
  },
  setImageScan(enabled: boolean) {
    return apiFetch<ImageScanSettings>("/instance/image-scan", { method: "PUT", body: JSON.stringify({ enabled }) });
  },
  // Owner-only: the hub's own heap / event loop / restarts / Postgres / Redis / queue figures.
  getHubHealth() {
    return apiFetch<HubHealth>("/instance/hub-health");
  },
  // Owner-only self-update status + preferences (session-guarded on the hub).
  getInstanceUpdate() {
    return apiFetch<InstanceUpdateStatus>("/instance/update");
  },
  updateInstanceUpdate(patch: { autoUpdate?: boolean; updateChannel?: "stable" | "beta" | null; agentAutoUpdate?: boolean | null }) {
    return apiFetch<InstanceUpdateStatus>("/instance/update", { method: "PATCH", body: JSON.stringify(patch) });
  },
  // Trigger a manual re-check of the signed release manifest now.
  checkInstanceUpdate() {
    return apiFetch<InstanceUpdateStatus>("/instance/update/check", { method: "POST" });
  },
  // Start the updater (owner). Throws ApiError 409 when an update is already in progress, or 409 `migration-active`
  // (body.inFlight lists the work) while something is running; `force` updates anyway, and cuts a running restore off only when `cutRestores` has its id.
  applyInstanceUpdate(how: { force?: true; cutRestores?: string[]; whenIdle?: true; target?: string } = {}) {
    return apiFetch<InstanceUpdateApply>("/instance/update", { method: "POST", body: JSON.stringify(how) });
  },
  /** Takes "Update when idle" back. */
  cancelWaitingUpdate() {
    return apiFetch<{ cancelled: boolean }>("/instance/update/wait", { method: "DELETE" });
  },
  getUpdatePreflight() {
    return apiFetch<InstanceUpdatePreflight>("/instance/update/preflight");
  },
  /** Ask the new release which apps it would refuse; the answer comes back in getUpdatePreflight(). */
  startUpdatePreflight() {
    return apiFetch<InstanceUpdatePreflight>("/instance/update/preflight", { method: "POST" });
  },
  getUpdateRun(id: string) {
    return apiFetch<InstanceUpdateRun>(`/instance/update/runs/${encodeURIComponent(id)}`);
  },
  // Owner-only: refresh the update helper (tugra-updater) onto this hub's release. Answers at once; progress and the
  // failure reason come back in `updater` of getInstanceUpdate().
  refreshInstanceUpdater() {
    return apiFetch<InstanceUpdaterRefreshResult>("/instance/update/updater/refresh", { method: "POST" });
  },
  // Public white-label branding (themes the login page pre-auth). No refresh-retry (unauthenticated).
  getBranding() {
    return apiFetch<Branding>("/instance/branding", {}, false);
  },
  // Owner-only white-label update (Pro; the hub 403s below Pro). "" clears a field back to the Tugra default.
  updateBranding(patch: { name?: string | null; logoUrl?: string | null; faviconUrl?: string | null; accentColor?: string | null; hidePoweredBy?: boolean }) {
    return apiFetch<Branding>("/instance/branding", { method: "PATCH", body: JSON.stringify(patch) });
  },
  // Owner-only control-panel HTTPS (DİLİM 1): status + idempotent re-apply. Session-only (not a PAT).
  getPanelTls() {
    return apiFetch<PanelTlsStatus>("/instance/panel-tls");
  },
  applyPanelTls() {
    return apiFetch<PanelTlsStatus>("/instance/panel-tls/apply", { method: "POST" });
  },
  // Owner-only panel domain: set / change / remove it from Settings (the change runs in the background; poll the status).
  getPanelDomain() {
    return apiFetch<PanelDomainStatus>("/instance/panel-domain");
  },
  setPanelDomain(body: { domain: string; acmeEmail?: string }) {
    return apiFetch<PanelDomainStatus>("/instance/panel-domain", { method: "POST", body: JSON.stringify(body) });
  },
  removePanelDomain(body: { publicIp?: string } = {}) {
    return apiFetch<PanelDomainStatus>("/instance/panel-domain/remove", { method: "POST", body: JSON.stringify(body) });
  },
  // Stop waiting for the agents that have not moved to the new address: the old address stops being routed for them now.
  releasePanelDomainAgents() {
    return apiFetch<PanelDomainStatus>("/instance/panel-domain/agents/release", { method: "POST" });
  },
  // Owner-only anonymous usage stats (on by default, opt-out). Status includes a live payload preview.
  getTelemetry() {
    return apiFetch<TelemetryStatus>("/instance/telemetry");
  },
  updateTelemetry(enabled: boolean) {
    return apiFetch<TelemetryStatus>("/instance/telemetry", { method: "PATCH", body: JSON.stringify({ enabled }) });
  },
  sendTelemetryNow() {
    return apiFetch<{ status: "sent" | "disabled" | "error" }>("/instance/telemetry/send", { method: "POST" });
  },
  resetTelemetryId() {
    return apiFetch<TelemetryStatus>("/instance/telemetry/reset", { method: "POST" });
  },
  // Master-key rotation (owner, session-only): status of stored secrets vs the current key + re-encrypt trigger.
  getSecretsKeyStatus() {
    return apiFetch<SecretsKeyStatus>("/instance/secrets-key");
  },
  reencryptSecrets() {
    return apiFetch<{ startedAt: string }>("/instance/secrets-key/reencrypt", { method: "POST" });
  },
  // Rotate with no restart: a new random data key becomes active (target "new-key"), or "env-root" goes back to the
  // .env key. `expectedCurrentKeyId` is a compare-and-set against the key the page saw (409 stale_current).
  rotateSecretsKey(body: { expectedCurrentKeyId: string; target?: "new-key" | "env-root"; reencrypt?: boolean }) {
    return apiFetch<{ keyId: string; epoch: number; reencryptStarted: boolean }>("/instance/secrets-key/rotate", { method: "POST", body: JSON.stringify(body) });
  },
  retireSecretsKey(keyId: string) {
    return apiFetch<{ keyId: string; state: "RETIRED" }>(`/instance/secrets-key/keys/${encodeURIComponent(keyId)}/retire`, { method: "POST" });
  },
  restoreSecretsKey(keyId: string) {
    return apiFetch<{ keyId: string; state: "DECRYPT_ONLY" }>(`/instance/secrets-key/keys/${encodeURIComponent(keyId)}/restore`, { method: "POST" });
  },
  updateProfile(input: { name?: string; email?: string; uiMode?: "fleet" | "home"; timezone?: string | null; currentPassword?: string }) {
    // An email change is deferred (confirmed via a link to the new address) and requires the current
    // password — the response keeps the OLD email until the new one is confirmed.
    return apiFetch<PublicUser>("/auth/me", { method: "PATCH", body: JSON.stringify(input) });
  },
  changePassword(input: { currentPassword: string; newPassword: string }) {
    // The server revokes every other session and refreshes THIS device's cookies in place, so the
    // current session survives the password change (other devices are signed out).
    return apiFetch<{ ok: true; tokens: TokenPair }>("/auth/change-password", { method: "POST", body: JSON.stringify(input) });
  },

  async logout() {
    // The hub reads the refresh cookie, revokes it, and clears all session cookies.
    await apiFetch("/auth/logout", { method: "POST" }, false).catch(() => undefined);
  },

  /** Revoke every session for the current user (all devices); the hub clears this one's cookies. */
  async logoutAll() {
    await apiFetch<{ ok: true }>("/auth/logout-all", { method: "POST" }).catch(() => undefined);
  },

  /** Sign out every session except this device (the hub re-issues this device's cookies in place). */
  revokeOtherSessions() {
    return apiFetch<{ ok: true }>("/auth/sessions/revoke-others", { method: "POST" });
  },

  /** Mint a short-lived terminal ticket (browser can't read the httpOnly access cookie for the WS). */
  terminalTicket() {
    return apiFetch<{ ticket: string }>("/terminal/ticket", { method: "POST" });
  },

  setup2fa() {
    return apiFetch<{ otpauthUrl: string; qrDataUrl: string }>(
      "/auth/2fa/setup",
      { method: "POST" },
    );
  },

  enable2fa(token: string) {
    // Returns the 10 one-time recovery codes (shown once) — the caller MUST surface them.
    return apiFetch<{ recoveryCodes: string[] }>("/auth/2fa/enable", {
      method: "POST",
      body: JSON.stringify({ token }),
    });
  },

  disable2fa(password: string, code: string) {
    return apiFetch<{ ok: true }>("/auth/2fa/disable", { method: "POST", body: JSON.stringify({ password, code }) });
  },

  regenerateRecoveryCodes(password: string, code: string) {
    return apiFetch<{ recoveryCodes: string[] }>("/auth/2fa/recovery-codes/regenerate", { method: "POST", body: JSON.stringify({ password, code }) });
  },

  recoveryCodesStatus() {
    return apiFetch<{ remaining: number }>("/auth/2fa/recovery-codes/status");
  },

  listTeams() {
    return apiFetch<Team[]>("/teams");
  },
  getTeam(id: string) {
    return apiFetch<Team>(`/teams/${id}`);
  },
  createTeam(name: string) {
    return apiFetch<Team>("/teams", { method: "POST", body: JSON.stringify({ name }) });
  },
  renameTeam(id: string, name: string) {
    return apiFetch<{ ok: true }>(`/teams/${id}`, { method: "PUT", body: JSON.stringify({ name }) });
  },
  deleteTeam(id: string) {
    return apiFetch<{ ok: true }>(`/teams/${id}`, { method: "DELETE" });
  },
  listTeamMembers(id: string) {
    return apiFetch<TeamMember[]>(`/teams/${id}/members`);
  },
  inviteTeamMember(id: string, email: string, role: Role, clientAccess?: ClientAccess) {
    return apiFetch<TeamInvitation>(`/teams/${id}/members/invite`, {
      method: "POST",
      body: JSON.stringify(clientAccess ? { email, role, clientAccess } : { email, role }),
    });
  },
  // The customer-portal preset role ("Client" / "Client (deploy)"), created on first use.
  ensureClientRole(id: string, access: ClientAccess) {
    return apiFetch<TeamRole>(`/teams/${id}/roles/client`, { method: "POST", body: JSON.stringify({ access }) });
  },
  // Status page (owner side) + the public, unauthenticated read.
  listStatusPages(teamId: string) {
    return apiFetch<StatusPageList>(`/teams/${teamId}/status-pages`);
  },
  getStatusPage(teamId: string, pageId: string) {
    return apiFetch<StatusPageManage>(`/teams/${teamId}/status-pages/${pageId}`);
  },
  createStatusPage(teamId: string, input: StatusPageInput) {
    return apiFetch<StatusPageManage>(`/teams/${teamId}/status-pages`, { method: "POST", body: JSON.stringify(input) });
  },
  saveStatusPage(teamId: string, pageId: string, input: StatusPageInput) {
    return apiFetch<StatusPageManage>(`/teams/${teamId}/status-pages/${pageId}`, { method: "PUT", body: JSON.stringify(input) });
  },
  deleteStatusPage(teamId: string, pageId: string) {
    return apiFetch<{ ok: true }>(`/teams/${teamId}/status-pages/${pageId}`, { method: "DELETE" });
  },
  addStatusMaintenance(teamId: string, pageId: string, input: { title: string; body: string | null; startsAt: string; endsAt: string; silence: boolean }) {
    return apiFetch<StatusPageManage>(`/teams/${teamId}/status-pages/${pageId}/maintenance`, { method: "POST", body: JSON.stringify(input) });
  },
  removeStatusMaintenance(teamId: string, pageId: string, id: string) {
    return apiFetch<StatusPageManage>(`/teams/${teamId}/status-pages/${pageId}/maintenance/${encodeURIComponent(id)}`, { method: "DELETE" });
  },
  // Planned maintenance: the alerts of what is chosen wait until it ends.
  listMaintenance(teamId: string) {
    return apiFetch<MaintenanceWindow[]>(`/maintenance-windows?teamId=${encodeURIComponent(teamId)}`);
  },
  createMaintenance(input: MaintenanceInput) {
    return apiFetch<MaintenanceWindow>("/maintenance-windows", { method: "POST", body: JSON.stringify(input) });
  },
  deleteMaintenance(id: string) {
    return apiFetch<{ ok: true }>(`/maintenance-windows/${id}`, { method: "DELETE" });
  },
  getPublicStatus(slug: string) {
    return apiFetch<PublicStatus>(`/public/status/${encodeURIComponent(slug)}`, {}, false);
  },
  subscribeToStatus(slug: string, email: string) {
    return apiFetch<{ ok: true }>(`/public/status/${encodeURIComponent(slug)}/subscribe`, { method: "POST", body: JSON.stringify({ email }) }, false);
  },
  confirmStatusSubscription(token: string) {
    return apiFetch<{ slug: string }>("/public/status/subscribers/confirm", { method: "POST", body: JSON.stringify({ token }) }, false);
  },
  unsubscribeFromStatus(token: string) {
    return apiFetch<{ slug: string }>("/public/status/subscribers/unsubscribe", { method: "POST", body: JSON.stringify({ token }) }, false);
  },
  listTeamInvitations(id: string) {
    return apiFetch<TeamInvitation[]>(`/teams/${id}/invitations`);
  },
  revokeTeamInvitation(id: string, invId: string) {
    return apiFetch<{ ok: true }>(`/teams/${id}/invitations/${invId}`, { method: "DELETE" });
  },
  // Assign a built-in role OR a custom team role (exactly one).
  setTeamMemberRole(id: string, userId: string, assignment: { role: Role } | { teamRoleId: string }) {
    return apiFetch<{ ok: true }>(`/teams/${id}/members/${userId}`, {
      method: "PUT",
      body: JSON.stringify(assignment),
    });
  },
  listTeamRoles(id: string) {
    return apiFetch<TeamRole[]>(`/teams/${id}/roles`);
  },
  createTeamRole(id: string, input: { name: string; permissions: string[]; projectScoped?: boolean }) {
    return apiFetch<TeamRole>(`/teams/${id}/roles`, { method: "POST", body: JSON.stringify(input) });
  },
  updateTeamRole(id: string, roleId: string, input: { name?: string; permissions?: string[] }) {
    return apiFetch<TeamRole>(`/teams/${id}/roles/${roleId}`, { method: "PUT", body: JSON.stringify(input) });
  },
  deleteTeamRole(id: string, roleId: string) {
    return apiFetch<{ ok: true }>(`/teams/${id}/roles/${roleId}`, { method: "DELETE" });
  },
  removeTeamMember(id: string, userId: string) {
    return apiFetch<{ ok: true }>(`/teams/${id}/members/${userId}`, { method: "DELETE" });
  },
  setTeamMemberAccess(id: string, userId: string, input: { restrictedAccess: boolean; accessedProjects: string[] }) {
    return apiFetch<{ ok: true }>(`/teams/${id}/members/${userId}/access`, { method: "PATCH", body: JSON.stringify(input) });
  },
  myInvitations() {
    return apiFetch<MyInvitation[]>("/teams/invitations/mine");
  },
  // Public: preview an invitation by its token (no auth) — powers the /invite/[token] page.
  previewInvitation(token: string) {
    return apiFetch<InvitationPreview>(`/invitations/${encodeURIComponent(token)}`, {}, false);
  },
  acceptInvitation(token: string) {
    return apiFetch<{ ok: true }>(`/teams/invitations/${token}/accept`, { method: "POST" });
  },
  declineInvitation(token: string) {
    return apiFetch<{ ok: true }>(`/teams/invitations/${token}/decline`, { method: "POST" });
  },

  listServers(params?: { teamId?: string; status?: string }) {
    const q = new URLSearchParams();
    if (params?.teamId) q.set("teamId", params.teamId);
    if (params?.status) q.set("status", params.status);
    const qs = q.toString();
    return apiFetch<ServerView[]>(`/servers${qs ? `?${qs}` : ""}`);
  },

  getServer(id: string) {
    return apiFetch<ServerView>(`/servers/${id}`);
  },

  // Clusters (server groups) — team-scoped fleet organization + health rollup.
  listClusters(teamId?: string) {
    return apiFetch<Cluster[]>(`/clusters${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  },
  getCluster(id: string) {
    return apiFetch<ClusterDetail>(`/clusters/${id}`);
  },
  createCluster(body: { teamId: string; name: string; description?: string }) {
    return apiFetch<Cluster>("/clusters", { method: "POST", body: JSON.stringify(body) });
  },
  updateCluster(id: string, body: { name?: string; description?: string | null }) {
    return apiFetch<ClusterDetail>(`/clusters/${id}`, { method: "PATCH", body: JSON.stringify(body) });
  },
  deleteCluster(id: string) {
    return apiFetch<void>(`/clusters/${id}`, { method: "DELETE" });
  },
  setClusterServers(id: string, serverIds: string[]) {
    return apiFetch<ClusterDetail>(`/clusters/${id}/servers`, { method: "PUT", body: JSON.stringify({ serverIds }) });
  },
  // Docker Swarm formation: form the swarm, read live status, dissolve it.
  formSwarm(id: string, body: { managerServerId: string; advertiseAddr?: string }) {
    return apiFetch<SwarmView>(`/clusters/${id}/swarm`, { method: "POST", body: JSON.stringify(body) });
  },
  joinSwarmNode(id: string, body: { serverId: string; advertiseAddr?: string }) {
    return apiFetch<SwarmView>(`/clusters/${id}/swarm/nodes`, { method: "POST", body: JSON.stringify(body) });
  },
  getSwarmStatus(id: string) {
    return apiFetch<SwarmView>(`/clusters/${id}/swarm`);
  },
  dissolveSwarm(id: string) {
    return apiFetch<SwarmView>(`/clusters/${id}/swarm`, { method: "DELETE" });
  },
  leaveSwarmNode(clusterId: string, serverId: string, answer: { confirm: string; acknowledgeImpact?: boolean }) {
    const q = new URLSearchParams({ confirm: answer.confirm, ...(answer.acknowledgeImpact ? { acknowledgeImpact: "true" } : {}) });
    return apiFetch<SwarmView>(`/clusters/${clusterId}/swarm/nodes/${serverId}?${q}`, { method: "DELETE" });
  },
  /** What draining or removing the node does to each service on it. Changes nothing. */
  previewNodeDrain(clusterId: string, serverId: string) {
    return apiFetch<NodeDrainPreview>(`/clusters/${clusterId}/swarm/nodes/${serverId}/drain`);
  },
  drainNode(clusterId: string, serverId: string, answer: { confirm: string; acknowledgeImpact?: boolean }) {
    return apiFetch<{ serverId: string; availability: "drain"; clean: boolean }>(`/clusters/${clusterId}/swarm/nodes/${serverId}/drain`, { method: "POST", body: JSON.stringify(answer) });
  },
  activateNode(clusterId: string, serverId: string) {
    return apiFetch<{ serverId: string; availability: "active" }>(`/clusters/${clusterId}/swarm/nodes/${serverId}/activate`, { method: "POST" });
  },
  setNodeLabels(clusterId: string, nodeId: string, body: { add: Record<string, string>; remove: string[] }) {
    return apiFetch<SwarmView>(`/clusters/${clusterId}/swarm/nodes/${encodeURIComponent(nodeId)}/labels`, { method: "PUT", body: JSON.stringify(body) });
  },
  addManager(id: string, body: { serverId: string; acknowledgeEvenQuorum?: boolean }) {
    return apiFetch<SwarmView>(`/clusters/${id}/swarm/managers`, { method: "POST", body: JSON.stringify(body) });
  },
  removeManager(clusterId: string, serverId: string, opts?: { acknowledgeEvenQuorum?: boolean }) {
    const q = opts?.acknowledgeEvenQuorum ? "?acknowledgeEvenQuorum=true" : "";
    return apiFetch<SwarmView>(`/clusters/${clusterId}/swarm/managers/${serverId}${q}`, { method: "DELETE" });
  },
  getIngress(id: string) {
    return apiFetch<IngressView>(`/clusters/${id}/ingress`);
  },
  /** Either setting alone leaves the other as it is (`undefined` = not sent). */
  setIngressReplicas(id: string, replicas: number | undefined, clientIp?: boolean) {
    return apiFetch<IngressView>(`/clusters/${id}/ingress`, { method: "PATCH", body: JSON.stringify({ ...(replicas === undefined ? {} : { replicas }), ...(clientIp === undefined ? {} : { clientIp }) }) });
  },

  getMetrics(id: string, limit = 60) {
    return apiFetch<MetricsSample[]>(`/servers/${id}/metrics?limit=${limit}`);
  },
  getServerMetricsRange(id: string, range: MetricsRange) {
    return apiFetch<MetricsSample[]>(`/servers/${id}/metrics?range=${range}`);
  },
  getAppContainerMetrics(id: string, range: MetricsRange) {
    return apiFetch<AppContainerMetrics>(`/apps/${id}/metrics/containers?range=${range}`);
  },
  getDatabaseContainerMetrics(id: string, range: MetricsRange) {
    return apiFetch<AppContainerMetrics>(`/databases/${id}/metrics/containers?range=${range}`);
  },
  // Traffic Analytics (read-level): team-scoped aggregates of the proxy access log.
  getTrafficSummary(p: { range?: MetricsRange; teamId?: string | null; domain?: string | null; appId?: string | null } = {}) {
    return apiFetch<TrafficSummary>(`/traffic/summary${trafficQuery(p)}`);
  },
  getTrafficPaths(p: { range?: MetricsRange; teamId?: string | null; domain?: string | null; appId?: string | null; limit?: number } = {}) {
    return apiFetch<TrafficPaths>(`/traffic/paths${trafficQuery(p)}`);
  },
  getTrafficCountries(p: { range?: MetricsRange; teamId?: string | null; domain?: string | null; appId?: string | null; limit?: number } = {}) {
    return apiFetch<TrafficCountries>(`/traffic/countries${trafficQuery(p)}`);
  },
  getTrafficBreakdown(dim: TrafficBreakdownDim, p: { range?: MetricsRange; teamId?: string | null; domain?: string | null; appId?: string | null; limit?: number } = {}) {
    const q = trafficQuery(p);
    return apiFetch<TrafficBreakdown>(`/traffic/breakdown${q ? `${q}&` : "?"}dim=${encodeURIComponent(dim)}`);
  },
  getTrafficDomains(p: { range?: MetricsRange; teamId?: string | null } = {}) {
    return apiFetch<TrafficDomainRow[]>(`/traffic/domains${trafficQuery(p)}`);
  },
  setServerTrafficAnalytics(id: string, enabled: boolean) {
    return apiFetch<TrafficAnalyticsState>(`/servers/${id}/traffic-analytics`, { method: "PUT", body: JSON.stringify({ enabled }) });
  },
  getServerContainers(id: string) {
    return apiFetch<ServerContainers>(`/servers/${id}/metrics/containers`);
  },
  // Live host-wide list incl. stopped containers (for the Start action on a stopped container).
  getServerContainersAll(id: string) {
    return apiFetch<HostContainers>(`/servers/${id}/containers/all`);
  },
  // Read-level, DB-only: last-known container state + recent crash/OOM episodes for an app (agent need
  // not be online). logTail is redacted server-side unless the caller may read secrets.
  // Read-level: whether a deploy now would run something other than the serving deployment (a state only, never what changed).
  getAppPendingChanges(id: string) {
    return apiFetch<AppPendingChanges>(`/apps/${id}/pending-changes`);
  },
  getAppRuntimeState(id: string) {
    return apiFetch<AppRuntimeState>(`/apps/${id}/runtime-state`);
  },
  // Fleet overview: newest metrics sample for every server the caller can see, in one call.
  getFleetMetrics() {
    return apiFetch<FleetLatestRow[]>("/fleet/metrics/latest");
  },
  // Sparkline source: each visible server's last `minutes` of per-minute CPU/mem %, in one batch call.
  getFleetTrend(minutes = 30) {
    return apiFetch<FleetTrendRow[]>(`/fleet/metrics/trend?minutes=${minutes}`);
  },
  // Hottest containers across every server the caller can see (top `limit` by CPU, live only).
  getFleetHottestContainers(limit = 10, teamId?: string) {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (teamId) qs.set("teamId", teamId);
    return apiFetch<HottestContainerRow[]>(`/fleet/containers/hottest?${qs}`);
  },
  // Digests behind the Command Center cards (disk-fill forecast, backup digest, recent deploys); team-scoped on the hub.
  getDashboardInsights(teamId?: string) {
    return apiFetch<DashboardInsights>(`/dashboard/insights${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  },
  getAttention(teamId?: string) {
    return apiFetch<Attention>(`/dashboard/attention${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  },
  /** Puts lines of "Needs attention" off for the signed-in person alone; 0 days brings them back. */
  snoozeAttention(body: { keys: string[]; days: 0 | 1 | 7 }) {
    return apiFetch<{ ok: true }>("/dashboard/attention/snooze", { method: "POST", body: JSON.stringify(body) });
  },
  containerAction(id: string, container: string, action: "start" | "restart" | "stop" | "remove", confirmName?: string) {
    return apiFetch<{ ok: true }>(`/servers/${id}/containers/action`, {
      method: "POST",
      body: JSON.stringify({ container, action, confirmName }),
    });
  },
  getServerVolumes(id: string) {
    return apiFetch<HostVolumes>(`/servers/${id}/volumes`);
  },
  getServerVolumeSizes(id: string) {
    return apiFetch<{ sizes: Record<string, number> }>(`/servers/${id}/volumes/sizes`);
  },
  removeServerVolume(id: string, volume: string, confirmName: string) {
    return apiFetch<{ ok: true }>(`/servers/${id}/volumes/remove`, { method: "POST", body: JSON.stringify({ volume, confirmName }) });
  },
  discoverContainers(id: string) {
    return apiFetch<{ containers: DiscoveredContainer[]; stacks?: DiscoveredStack[] }>(`/servers/${id}/discover`);
  },
  /** Adopt a whole docker compose project in place (owner/admin): nothing is recreated. */
  adoptStack(id: string, input: { project: string; name: string; environmentId?: string }) {
    return apiFetch<Application>(`/servers/${id}/adopt-stack`, { method: "POST", body: JSON.stringify(input) });
  },
  adoptContainer(
    id: string,
    input: { container: string; name: string; environmentId?: string; portIndex?: number; envKeys?: string[] },
  ) {
    return apiFetch<Application>(`/servers/${id}/adopt`, { method: "POST", body: JSON.stringify(input) });
  },

  cleanupState(id: string) {
    return apiFetch<{ askFirst: boolean; waiting: CleanupPreview | null; /** absent: an older hub */ deferred?: { at: string; reason: "busy" | "unknown" } | null }>(`/servers/${id}/cleanup/state`);
  },
  cleanupPreview(id: string) {
    return apiFetch<CleanupPreview>(`/servers/${id}/cleanup/preview`, { method: "POST" });
  },
  dismissCleanup(id: string) {
    return apiFetch<{ ok: true }>(`/servers/${id}/cleanup/dismiss`, { method: "POST" });
  },
  diskUsage(id: string) {
    return apiFetch<DiskUsage>(`/servers/${id}/disk-usage`);
  },
  getServerEvents(id: string) {
    return apiFetch<ServerEvent[]>(`/servers/${id}/events`);
  },
  getServerGpus(id: string) {
    return apiFetch<GpuReport>(`/servers/${id}/gpus`);
  },
  getServerScan(id: string) {
    return apiFetch<ScanView>(`/servers/${id}/scan`);
  },
  runServerScan(id: string) {
    return apiFetch<ScanView>(`/servers/${id}/scan`, { method: "POST" });
  },
  /** Owner-only preview of moving this server's PM2 processes to Tugra in place (read-only). */
  planPm2Move(id: string, items?: Pm2MoveChoice[]) {
    return apiFetch<Pm2MovePlanView>(`/servers/${id}/pm2-move/plan`, { method: "POST", body: JSON.stringify(items ? { items } : {}) });
  },
  startPm2Move(id: string, body: { environmentId?: string; items: (Pm2MoveChoice & { planHash: string })[] }) {
    return apiFetch<Pm2MoveJob>(`/servers/${id}/pm2-move`, { method: "POST", body: JSON.stringify(body) });
  },
  getPm2MoveJob(id: string, jobId: string) {
    return apiFetch<Pm2MoveJob>(`/servers/${id}/pm2-move/${jobId}`);
  },
  refreshServerGpus(id: string) {
    return apiFetch<GpuReport>(`/servers/${id}/gpus/refresh`, { method: "POST" });
  },
  getProxyStatus(id: string) {
    return apiFetch<{ status: ProxyStatus }>(`/servers/${id}/proxy`);
  },
  startProxy(id: string) {
    return apiFetch<{ status: ProxyStatus }>(`/servers/${id}/proxy/start`, { method: "POST" });
  },
  stopProxy(id: string) {
    return apiFetch<{ status: ProxyStatus }>(`/servers/${id}/proxy/stop`, { method: "POST" });
  },
  restartProxy(id: string) {
    return apiFetch<{ status: ProxyStatus }>(`/servers/${id}/proxy/restart`, { method: "POST" });
  },
  getProxyLogs(id: string, tail?: number) {
    return apiFetch<{ output: string }>(`/servers/${id}/proxy/logs${tail ? `?tail=${tail}` : ""}`);
  },
  listProxyDynamicConfigs(id: string) {
    return apiFetch<{ configs: { name: string; content: string; updatedAt: string }[] }>(`/servers/${id}/proxy/dynamic`);
  },
  putProxyDynamicConfig(id: string, name: string, content: string) {
    return apiFetch<{ ok: true }>(`/servers/${id}/proxy/dynamic/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify({ content }) });
  },
  deleteProxyDynamicConfig(id: string, name: string) {
    return apiFetch<{ ok: true }>(`/servers/${id}/proxy/dynamic/${encodeURIComponent(name)}`, { method: "DELETE" });
  },
  getTunnelStatus(id: string) {
    return apiFetch<TunnelView>(`/servers/${id}/tunnel`);
  },
  setupTunnel(id: string, input: { apiToken: string; cfAccountId: string; zoneName: string; wildcardDomain?: string }) {
    return apiFetch<TunnelView>(`/servers/${id}/tunnel`, { method: "POST", body: JSON.stringify(input) });
  },
  teardownTunnel(id: string) {
    return apiFetch<{ ok: true }>(`/servers/${id}/tunnel`, { method: "DELETE" });
  },
  setAppTunnel(appId: string, exposed: boolean) {
    return apiFetch<{ tunnelExposed: boolean }>(`/apps/${appId}/tunnel`, {
      method: "PUT",
      body: JSON.stringify({ exposed }),
    });
  },
  setServerTags(id: string, tags: string[]) {
    return apiFetch<{ ok: true }>(`/servers/${id}/tags`, {
      method: "PUT",
      body: JSON.stringify({ tags }),
    });
  },
  setServerCapabilities(id: string, capabilities: string[]) {
    return apiFetch<{ ok: true }>(`/servers/${id}/capabilities`, {
      method: "PUT",
      body: JSON.stringify({ capabilities }),
    });
  },
  /** Grant and/or revoke opt-in capabilities (terminal, files, files_write, swarm) on many servers; per-server results. */
  bulkSetServerCapabilities(serverIds: string[], grant: string[], revoke: string[]) {
    return apiFetch<{ results: BulkCapabilityResult[] }>(`/servers/capabilities/bulk`, {
      method: "POST",
      body: JSON.stringify({ serverIds, grant, revoke }),
    });
  },
  /** The nightly update window of a server (pending updates installed at the hour, apps kept running; a reboot after it only with `reboot`). */
  setPatchWindow(id: string, cfg: { enabled: boolean; hour: number; reboot: boolean; confirmName?: string }) {
    return apiFetch<{ ok: true }>(`/servers/${id}/updates/window`, { method: "PUT", body: JSON.stringify(cfg) });
  },
  /** The same nightly window on many servers; a protected one is left out. Off needs no hour. */
  bulkSetPatchWindow(serverIds: string[], cfg: { enabled: boolean; hour?: number }) {
    return apiFetch<{ applied: string[]; skipped: string[]; protected: string[] }>(`/fleet/updates/window`, { method: "POST", body: JSON.stringify({ serverIds, ...cfg }) });
  },
  checkUpdates(id: string) {
    return apiFetch<PatchInfo>(`/servers/${id}/updates`);
  },
  listLogDrains(serverId: string) {
    return apiFetch<LogDrain[]>(`/servers/${serverId}/log-drains`);
  },
  createLogDrain(serverId: string, input: LogDrainInput & { name: string; endpoint: string }) {
    return apiFetch<LogDrain>(`/servers/${serverId}/log-drains`, { method: "POST", body: JSON.stringify(input) });
  },
  updateLogDrain(serverId: string, drainId: string, input: LogDrainInput) {
    return apiFetch<LogDrain>(`/servers/${serverId}/log-drains/${drainId}`, { method: "PUT", body: JSON.stringify(input) });
  },
  deleteLogDrain(serverId: string, drainId: string) {
    return apiFetch<{ ok: true }>(`/servers/${serverId}/log-drains/${drainId}`, { method: "DELETE" });
  },
  // App drains shipping logs off this server: name/type/app/delivery only (the operator never sees an app
  // writer's endpoint or credentials).
  listServerAppDrains(serverId: string) {
    return apiFetch<AppDrainSummary[]>(`/servers/${serverId}/log-drains/apps`);
  },
  // Per-app log drains (D7): same shape as the server routes, scoped to one app's containers.
  listAppLogDrains(appId: string) {
    return apiFetch<LogDrain[]>(`/apps/${appId}/log-drains`);
  },
  createAppLogDrain(appId: string, input: LogDrainInput & { name: string; endpoint: string }) {
    return apiFetch<LogDrain>(`/apps/${appId}/log-drains`, { method: "POST", body: JSON.stringify(input) });
  },
  updateAppLogDrain(appId: string, drainId: string, input: LogDrainInput) {
    return apiFetch<LogDrain>(`/apps/${appId}/log-drains/${drainId}`, { method: "PUT", body: JSON.stringify(input) });
  },
  deleteAppLogDrain(appId: string, drainId: string) {
    return apiFetch<{ ok: true }>(`/apps/${appId}/log-drains/${drainId}`, { method: "DELETE" });
  },
  /** Reboot server: the live reboot (if any) and the last finished one with its verification report. */
  getServerReboot(id: string) {
    return apiFetch<RebootStatus>(`/servers/${id}/reboot`);
  },
  /** What a reboot would take down (counts) — for the confirmation dialog. */
  getServerRebootPreview(id: string) {
    return apiFetch<RebootPreview>(`/servers/${id}/reboot/preview`);
  },
  /** The algorithms this server relies on and whether they are post-quantum. Runs a short read on the server. */
  getServerCryptoInventory(id: string) {
    return apiFetch<CryptoInventory>(`/servers/${id}/crypto-inventory`);
  },
  /** Post-quantum SSH only: what this server accepts now, what would stay, and who logged in lately. Runs a short read on the server. */
  getServerSshKex(id: string) {
    return apiFetch<SshKexView>(`/servers/${id}/ssh-kex`);
  },
  startServerSshKexTrial(id: string) {
    return apiFetch<SshKexView>(`/servers/${id}/ssh-kex/trial`, { method: "POST" });
  },
  keepServerSshKex(id: string) {
    return apiFetch<SshKexView>(`/servers/${id}/ssh-kex/keep`, { method: "POST" });
  },
  undoServerSshKex(id: string) {
    return apiFetch<SshKexView>(`/servers/${id}/ssh-kex/undo`, { method: "POST" });
  },
  requestServerReboot(id: string, body: RebootRequest) {
    return apiFetch<RebootView>(`/servers/${id}/reboot`, { method: "POST", body: JSON.stringify(body) });
  },
  /** Cancel a SCHEDULED reboot (one that already started cannot be cancelled). */
  cancelServerReboot(id: string) {
    return apiFetch<RebootView>(`/servers/${id}/reboot`, { method: "DELETE" });
  },
  /** `scope` "except-engine" keeps the container engine out of the run so Docker (and every app) keeps running. */
  /** `rebootAfter`: reboot in the same window once the update succeeded (the server's exact name typed back). */
  upgradeAll(id: string, scope: PatchScope = "all", rebootAfter?: { confirmName: string }) {
    return apiFetch<{ output: string; exitCode: number; reboot?: unknown; rebootError?: string }>(`/servers/${id}/updates/apply`, {
      method: "POST",
      body: JSON.stringify(rebootAfter ? { scope, rebootAfter } : { scope }),
    });
  },
  upgradeOne(id: string, pkg: string) {
    return apiFetch<{ output: string; exitCode: number }>(`/servers/${id}/updates/apply/${pkg}`, { method: "POST" });
  },
  /** Install one phased (gradually rolled out) apt package now, ahead of Ubuntu's rollout reaching this server. */
  upgradePhased(id: string, pkg: string) {
    return apiFetch<{ output: string; exitCode: number }>(`/servers/${id}/updates/apply/${pkg}/phased`, { method: "POST" });
  },
  setCleanupConfig(id: string, cfg: { enabled: boolean; intervalHours?: number; cron?: string | null; thresholdPct?: number | null; volumes?: boolean; cacheKeepGb?: number | null; journalKeepMb?: number | null; imagesKeep?: number | null; askFirst?: boolean }) {
    return apiFetch<{ ok: true }>(`/servers/${id}/cleanup-config`, {
      method: "PUT",
      body: JSON.stringify(cfg),
    });
  },
  setServerNetwork(
    id: string,
    cfg: {
      publicIp?: string | null;
      publicIpv6?: string | null;
      wildcardDomain?: string | null;
      magicSuffix?: string | null;
      certMode?: "http" | "le-dns" | "custom";
      dnsProvider?: string | null;
      dnsCreds?: Record<string, string> | null;
      customCertResolver?: string | null;
      /** Copy a team DNS credential's token onto the server (a later rotation does NOT propagate until re-applied). null clears the link. */
      dnsFromCredentialId?: string | null;
    },
  ) {
    return apiFetch<{ ok: true }>(`/servers/${id}/network`, {
      method: "PUT",
      body: JSON.stringify(cfg),
    });
  },
  bulkSetCleanupConfig(serverIds: string[], cfg: { enabled: boolean; intervalHours?: number; cron?: string | null; thresholdPct?: number | null; volumes?: boolean }) {
    return apiFetch<{ applied: string[]; skipped: string[] }>(`/fleet/cleanup-config`, {
      method: "POST",
      body: JSON.stringify({ serverIds, ...cfg }),
    });
  },
  startCheckUpdatesJob(serverIds: string[]) {
    return apiFetch<FleetJob<FleetPatchCheckRow>>(`/fleet/updates/check/start`, { method: "POST", body: JSON.stringify({ serverIds }) });
  },
  startUpgradeAllJob(serverIds: string[], scope: PatchScope = "all") {
    return apiFetch<FleetJob<FleetPatchApplyRow>>(`/fleet/updates/apply/start`, { method: "POST", body: JSON.stringify({ serverIds, scope }) });
  },
  startServerScans(serverIds: string[]) {
    return apiFetch<FleetJob>(`/fleet/scan/start`, { method: "POST", body: JSON.stringify({ serverIds }) });
  },
  /** Clean one server up in the background; `preparedAt` approves the preview that waits. */
  startCleanup(serverId: string, preparedAt?: string) {
    return apiFetch<FleetJob<CleanupRunResult>>(`/fleet/cleanup/start`, { method: "POST", body: JSON.stringify({ serverId, ...(preparedAt ? { preparedAt } : {}) }) });
  },
  listFleetJobs() {
    return apiFetch<FleetJobSummary[]>("/fleet/jobs");
  },
  getFleetJob<R>(id: string) {
    return apiFetch<FleetJob<R>>(`/fleet/jobs/${encodeURIComponent(id)}`);
  },
  /** Servers that have not started are left out; the ones at work finish. */
  stopFleetJob<R>(id: string) {
    return apiFetch<FleetJob<R>>(`/fleet/jobs/${encodeURIComponent(id)}/stop`, { method: "POST" });
  },
  bulkCheckUpdates(serverIds: string[]) {
    return apiFetch<FleetPatchCheckResult>(`/fleet/updates/check`, {
      method: "POST",
      body: JSON.stringify({ serverIds }),
    });
  },
  bulkUpgradeAll(serverIds: string[], scope: PatchScope = "all") {
    return apiFetch<FleetPatchApplyResult>(`/fleet/updates/apply`, {
      method: "POST",
      body: JSON.stringify({ serverIds, scope }),
    });
  },
  // 409 `migration-active` (body.inFlight lists the work) while something runs on the server; `force` goes ahead (owner/admin of the team),
  // through a running restore only when `cutRestores` has its id.
  updateAgent(id: string, force = false, cutRestores: string[] = []) {
    return apiFetch<AgentUpdateResponse>(`/servers/${id}/agent-update`, { method: "POST", ...(force ? { body: JSON.stringify({ force: true, cutRestores }) } : {}) });
  },
  listServerAudit(id: string, cursor?: string) {
    const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    return apiFetch<AuditPage>(`/servers/${id}/audit${qs}`);
  },
  getAgentFleetStatus() {
    return apiFetch<AgentFleetStatus>(`/fleet/agent-update/status`);
  },
  /** One click: update every outdated agent of the teams the caller manages to the hub's release. */
  updateOutdatedAgents(force = false) {
    return apiFetch<AgentUpdateResponse>(`/fleet/agent-update/outdated`, { method: "POST", ...(force ? { body: JSON.stringify({ force: true }) } : {}) });
  },
  bulkUpdateAgent(serverIds: string[], force = false, cutRestores: string[] = []) {
    return apiFetch<AgentUpdateResponse>(`/fleet/agent-update`, {
      method: "POST",
      body: JSON.stringify(force ? { serverIds, force: true, cutRestores } : { serverIds }),
    });
  },

  /** `name` is optional: blank, the host's real hostname is adopted once its agent connects. */
  createServer(name: string | undefined, teamId: string) {
    return apiFetch<{
      server: ServerView;
      enrollToken: string;
      installCommand: string;
    }>("/servers", {
      method: "POST",
      body: JSON.stringify({ name: name?.trim() || undefined, teamId }),
    });
  },
  // Fleet fan-out: add many servers to one team at once, each with its own enroll token + install command.
  createServersBulk(names: string[], teamId: string) {
    return apiFetch<{ servers: { server: ServerView; enrollToken: string; installCommand: string }[] }>("/servers/bulk", {
      method: "POST",
      body: JSON.stringify({ names, teamId }),
    });
  },
  deleteServer(id: string, opts?: { destroyVm?: boolean; gone?: boolean }) {
    const q = new URLSearchParams();
    if (opts?.destroyVm) q.set("destroyVm", "true");
    if (opts?.gone) q.set("gone", "1");
    const qs = q.toString();
    /** `vmLeft`/`tunnelLeft`: what could not be removed at the provider or at Cloudflare (absent from an older hub). */
    return apiFetch<{ ok: true; vmLeft?: { provider: string; id: string } | null; tunnelLeft?: boolean }>(`/servers/${id}${qs ? `?${qs}` : ""}`, { method: "DELETE" });
  },
  // Out-of-band (cloud provider) power, rescue and console — work while the server's agent is offline.
  getServerOob(id: string) {
    return apiFetch<OobStatus>(`/servers/${id}/oob`);
  },
  oobPower(id: string, body: { action: OobPowerAction; confirmName?: string }) {
    return apiFetch<OobActionResult>(`/servers/${id}/oob/power`, { method: "POST", body: JSON.stringify(body) });
  },
  /** The response carries the one-time rescue root password: never cache it. */
  oobEnableRescue(id: string) {
    return apiFetch<OobRescueResult>(`/servers/${id}/oob/rescue`, { method: "POST" });
  },
  oobDisableRescue(id: string) {
    return apiFetch<OobActionResult>(`/servers/${id}/oob/rescue`, { method: "DELETE" });
  },
  /** The response carries the console websocket URL + VNC password (one minute): never cache it. */
  oobConsole(id: string) {
    return apiFetch<OobConsoleResult>(`/servers/${id}/oob/console`, { method: "POST" });
  },
  oobSnapshots(id: string) {
    return apiFetch<OobSnapshot[]>(`/servers/${id}/oob/snapshots`);
  },
  oobCreateSnapshot(id: string, body: { name: string; description?: string }) {
    return apiFetch<{ ok: true }>(`/servers/${id}/oob/snapshots`, { method: "POST", body: JSON.stringify(body) });
  },
  oobDeleteSnapshot(id: string, snapshotId: string, confirmName: string) {
    return apiFetch<{ ok: true }>(`/servers/${id}/oob/snapshots/${encodeURIComponent(snapshotId)}`, { method: "DELETE", body: JSON.stringify({ confirmName }) });
  },
  oobRollbackSnapshot(id: string, snapshotId: string, confirmName: string) {
    return apiFetch<{ ok: true }>(`/servers/${id}/oob/snapshots/${encodeURIComponent(snapshotId)}/rollback`, { method: "POST", body: JSON.stringify({ confirmName }) });
  },
  oobFirewalls(id: string) {
    return apiFetch<OobFirewall[]>(`/servers/${id}/oob/firewalls`);
  },
  oobAssignFirewall(id: string, firewallId: string, body: { confirmName: string; acceptAccessRisk?: boolean }) {
    return apiFetch<{ ok: true }>(`/servers/${id}/oob/firewalls/${encodeURIComponent(firewallId)}/assign`, { method: "POST", body: JSON.stringify(body) });
  },
  oobUnassignFirewall(id: string, firewallId: string, confirmName: string) {
    return apiFetch<{ ok: true }>(`/servers/${id}/oob/firewalls/${encodeURIComponent(firewallId)}/unassign`, { method: "POST", body: JSON.stringify({ confirmName }) });
  },
  oobUpgradeOffers(id: string) {
    return apiFetch<OobUpgradeOffer[]>(`/servers/${id}/oob/upgrade-offers`);
  },
  oobCandidates(id: string, cloudCredentialId: string) {
    return apiFetch<OobCandidate[]>(`/servers/${id}/oob/candidates?cloudCredentialId=${encodeURIComponent(cloudCredentialId)}`);
  },
  oobLink(id: string, body: { cloudCredentialId: string; providerServerId: string; confirmProviderName?: string }) {
    return apiFetch<OobStatus>(`/servers/${id}/oob/link`, { method: "PUT", body: JSON.stringify(body) });
  },
  oobUnlink(id: string) {
    return apiFetch<OobStatus>(`/servers/${id}/oob/link`, { method: "DELETE" });
  },
  // Costs: prices, per-app shares, before/after bill, size advice, one-click rescale
  getCosts(teamId?: string) {
    return apiFetch<CostsReport>(`/costs${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  },
  getCostAdvice(teamId?: string) {
    return apiFetch<AdviceReport>(`/costs/advice${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  },
  syncCosts(teamId: string) {
    return apiFetch<CostSyncResult>(`/costs/sync?teamId=${encodeURIComponent(teamId)}`, { method: "POST" });
  },
  setServerCost(serverId: string, body: { monthly: number; currency: string }) {
    return apiFetch<{ ok: true }>(`/costs/servers/${serverId}`, { method: "PUT", body: JSON.stringify(body) });
  },
  clearServerCost(serverId: string) {
    return apiFetch<{ ok: true }>(`/costs/servers/${serverId}`, { method: "DELETE" });
  },
  createCostBaseline(body: { teamId: string; label?: string; monthly?: number; currency?: string }) {
    return apiFetch<{ id: string }>("/costs/baselines", { method: "POST", body: JSON.stringify(body) });
  },
  deleteCostBaseline(id: string) {
    return apiFetch<{ ok: true }>(`/costs/baselines/${id}`, { method: "DELETE" });
  },
  getRescale(serverId: string) {
    return apiFetch<{ rescale: RescaleView | null }>(`/costs/servers/${serverId}/rescale`);
  },
  startRescale(serverId: string, body: { planSlug: string; confirmName: string; upgradeDisk?: boolean }) {
    return apiFetch<RescaleView>(`/costs/servers/${serverId}/rescale`, { method: "POST", body: JSON.stringify(body) });
  },
  // Cloud provisioning + provider credentials
  listCloudCredentials() {
    return apiFetch<CloudCredential[]>("/cloud-credentials");
  },
  createCloudCredential(input: { teamId: string; name: string; provider: string; apiToken?: string; contabo?: ContaboLogin }) {
    return apiFetch<CloudCredential>("/cloud-credentials", { method: "POST", body: JSON.stringify(input) });
  },
  updateCloudCredential(id: string, input: { name?: string; apiToken?: string; contabo?: ContaboLogin }) {
    return apiFetch<CloudCredential>(`/cloud-credentials/${id}`, { method: "PUT", body: JSON.stringify(input) });
  },
  testCloudCredential(id: string) {
    return apiFetch<{ ok: true }>(`/cloud-credentials/${id}/test`, { method: "POST" });
  },
  deleteCloudCredential(id: string) {
    return apiFetch<{ ok: true }>(`/cloud-credentials/${id}`, { method: "DELETE" });
  },
  // DNS-provider credentials (Cloudflare) for one-click custom-domain setup.
  listDnsCredentials() {
    return apiFetch<DnsCredential[]>("/dns-credentials");
  },
  createDnsCredential(input: { teamId: string; name: string; provider: string; apiToken?: string; contabo?: ContaboLogin; cfAccountId?: string }) {
    return apiFetch<DnsCredential>("/dns-credentials", { method: "POST", body: JSON.stringify(input) });
  },
  testDnsCredential(id: string) {
    return apiFetch<{ ok: true }>(`/dns-credentials/${id}/test`, { method: "POST" });
  },
  deleteDnsCredential(id: string) {
    return apiFetch<{ ok: true }>(`/dns-credentials/${id}`, { method: "DELETE" });
  },
  // External secret stores (HashiCorp Vault, Infisical). The access token (Infisical: client secret) is write-only — sent on create/update, never read back.
  listSecretProviders() {
    return apiFetch<SecretProvider[]>("/secret-providers");
  },
  createSecretProvider(input: { teamId: string; name: string; kind: SecretStoreKind; address: string; token: string; clientId?: string }) {
    return apiFetch<SecretProvider>("/secret-providers", { method: "POST", body: JSON.stringify(input) });
  },
  updateSecretProvider(id: string, input: { name?: string; address?: string; token?: string; clientId?: string }) {
    return apiFetch<SecretProvider>(`/secret-providers/${id}`, { method: "PUT", body: JSON.stringify(input) });
  },
  testSecretProvider(id: string) {
    return apiFetch<{ ok: true }>(`/secret-providers/${id}/test`, { method: "POST" });
  },
  deleteSecretProvider(id: string) {
    return apiFetch<{ ok: true }>(`/secret-providers/${id}`, { method: "DELETE" });
  },
  // One-click custom-domain DNS auto-setup. dryRun=true returns the plan without writing.
  autoSetupDomain(
    id: string,
    input: { domain: string; credentialId?: string; includeWww?: boolean; overwrite?: boolean; dryRun?: boolean },
  ) {
    return apiFetch<DnsAutoSetupResult>(`/apps/${id}/domain/auto-setup`, { method: "POST", body: JSON.stringify(input) });
  },
  // The copy-paste records to create by hand at any DNS provider (manual fallback).
  getManualDnsRecords(id: string, domain: string, includeWww = true) {
    const q = new URLSearchParams({ domain, includeWww: String(includeWww) });
    return apiFetch<DnsManualRecords>(`/apps/${id}/domain/manual-records?${q.toString()}`);
  },
  provisionServer(input: { teamId: string; name: string; cloudCredentialId: string; provider: "hetzner" | "contabo"; location: string; serverType: string; image?: string; order?: { monthlyCents: number; currency: string; periodMonths: number } }) {
    return apiFetch<ServerView>("/servers/provision", { method: "POST", body: JSON.stringify(input) });
  },
  getOrderOffer(provider: "contabo") {
    return apiFetch<OrderOffer>(`/servers/provision/offer?provider=${provider}`);
  },
  getServerInstall(id: string) {
    return apiFetch<{ status: ServerStatus; installCommand: string | null; expiresAt: string | null }>(
      `/servers/${id}/install`,
    );
  },
  reissueServerEnroll(id: string) {
    return apiFetch<{ installCommand: string; expiresAt: string }>(`/servers/${id}/reissue`, { method: "POST" });
  },

  // ── monitors ──
  listMonitors() {
    return apiFetch<Monitor[]>("/monitors");
  },
  bulkSetMonitorChannels(monitorIds: string[], channelIds: string[]) {
    return apiFetch<{ applied: string[]; skipped: string[] }>(`/monitors/channels/bulk`, {
      method: "POST",
      body: JSON.stringify({ monitorIds, channelIds }),
    });
  },
  getMonitor(id: string) {
    return apiFetch<Monitor>(`/monitors/${id}`);
  },
  createMonitor(input: {
    name: string;
    type: MonitorType;
    target?: string;
    keyword?: string;
    dnsRecordType?: string;
    serverId?: string;
    metric?: "DISK" | "CPU" | "MEM" | "LOAD1" | "LOAD5" | "LOAD15" | "TEMP" | "NET";
    thresholdPct?: number;
    warnPct?: number | null;
    thresholdValue?: number;
    everySec?: number;
    cron?: string;
    timezone?: string;
    graceSec?: number;
    teamId: string;
    channelIds?: string[];
    intervalSec?: number;
    retries?: number;
    recoveryChecks?: number;
    timeoutMs?: number;
  }) {
    return apiFetch<Monitor>("/monitors", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
  updateMonitor(
    id: string,
    input: {
      name?: string;
      target?: string;
      intervalSec?: number;
      retries?: number;
      recoveryChecks?: number;
      timeoutMs?: number;
      resendEvery?: number;
      thresholdPct?: number;
      warnPct?: number | null;
      thresholdValue?: number;
      everySec?: number;
      cron?: string;
      timezone?: string;
      graceSec?: number;
      enabled?: boolean;
      channelIds?: string[];
      escalation?: { channelId: string; afterMin: number }[];
      /** Servers of the team the address is also checked from. */
      probeServerIds?: string[];
    },
  ) {
    return apiFetch<Monitor>(`/monitors/${id}`, {
      method: "PUT",
      body: JSON.stringify(input),
    });
  },
  /** The address a scheduled job pings. A password for the job's state: fetched only where it is shown. */
  getMonitorPingUrl(id: string) {
    return apiFetch<{ url: string }>(`/monitors/${id}/ping-url`);
  },
  replaceMonitorPingUrl(id: string) {
    return apiFetch<{ url: string }>(`/monitors/${id}/ping-url`, { method: "POST" });
  },
  deleteMonitor(id: string) {
    return apiFetch<{ ok: true }>(`/monitors/${id}`, { method: "DELETE" });
  },
  /** Take an outage: no reminder and no escalation until it is over. */
  acknowledgeMonitor(id: string) {
    return apiFetch<Monitor>(`/monitors/${id}/acknowledge`, { method: "POST" });
  },
  unacknowledgeMonitor(id: string) {
    return apiFetch<Monitor>(`/monitors/${id}/unacknowledge`, { method: "POST" });
  },
  checkMonitor(id: string) {
    return apiFetch<{ status: string; ms: number; msg: string; cause?: string | null }>(
      `/monitors/${id}/check`,
      { method: "POST" },
    );
  },
  kumaDetect(input: { teamId: string; serverId: string }) {
    return apiFetch<{ containers: KumaContainer[] }>("/monitors/import/kuma/detect", { method: "POST", body: JSON.stringify(input) });
  },
  kumaPreview(input: { teamId: string; source: KumaSource }) {
    return apiFetch<KumaPlan>("/monitors/import/kuma/preview", { method: "POST", body: JSON.stringify(input) });
  },
  /** How far one long request of ours got, by the id it was sent with (components/followed-run). */
  getRunProgress(key: string) {
    return apiFetch<RunProgress>(`/run-progress/${encodeURIComponent(key)}`);
  },
  kumaApply(input: { teamId: string; source: KumaSource; monitorRefs?: string[]; createChannelRefs?: string[] }, runKey?: string) {
    return apiFetch<KumaApplyResult>("/monitors/import/kuma/apply", { ...followedBy(runKey), method: "POST", body: JSON.stringify(input) });
  },
  // "Read this Coolify": a read-only inventory read through the agent on the Coolify host (owner/admin; explicit opt-in per server).
  coolifyDetect(serverId: string) {
    return apiFetch<CoolifyDetect>(`/coolify-takeover/servers/${serverId}/detect`, { method: "POST" });
  },
  coolifyEnable(serverId: string) {
    return apiFetch<CoolifyInventoryView>(`/coolify-takeover/servers/${serverId}/enable`, { method: "POST", body: JSON.stringify({ confirm: true }) });
  },
  coolifyRead(serverId: string) {
    return apiFetch<CoolifyInventoryView>(`/coolify-takeover/servers/${serverId}/read`, { method: "POST" });
  },
  coolifyInventory(serverId: string) {
    return apiFetch<CoolifyInventoryView>(`/coolify-takeover/servers/${serverId}`);
  },
  coolifyDisable(serverId: string) {
    return apiFetch<{ ok: true }>(`/coolify-takeover/servers/${serverId}`, { method: "DELETE" });
  },
  /** The install commands embed enroll tokens: never cache. */
  coolifyServers(serverId: string) {
    return apiFetch<CoolifyChecklist>(`/coolify-takeover/servers/${serverId}/servers`);
  },
  coolifyGenerateServers(serverId: string, assignments: Array<{ coolifyServerId: string; teamId: string }>) {
    return apiFetch<CoolifyChecklist>(`/coolify-takeover/servers/${serverId}/servers`, { method: "POST", body: JSON.stringify({ assignments }) });
  },
  // Install the Tugra agent on Coolify's other servers over Coolify's own SSH keys (team owner only; `confirm` is the typed number of servers).
  coolifySshLatest(serverId: string) {
    return apiFetch<CoolifySshRunView | null>(`/coolify-takeover/servers/${serverId}/ssh/runs/latest`);
  },
  coolifySshRun(serverId: string, runId: string) {
    return apiFetch<CoolifySshRunView>(`/coolify-takeover/servers/${serverId}/ssh/runs/${runId}`);
  },
  coolifySshStart(serverId: string, body: { coolifyServerUuids: string[]; teamId: string; confirm: string; importSessionId?: string }) {
    return apiFetch<CoolifySshRunView>(`/coolify-takeover/servers/${serverId}/ssh/runs`, { method: "POST", body: JSON.stringify(body) });
  },
  // Check which machines these are (read-only probe, nothing installed). Without `confirm` the hub answers 409 `consent_required`.
  coolifySshVerify(serverId: string, body: { coolifyServerUuids: string[]; confirm?: string }) {
    return apiFetch<CoolifySshRunView>(`/coolify-takeover/servers/${serverId}/ssh/verify`, { method: "POST", body: JSON.stringify(body) });
  },
  coolifySshInstall(serverId: string, runId: string, body: { confirm: string; coolifyServerUuids?: string[] }) {
    return apiFetch<CoolifySshRunView>(`/coolify-takeover/servers/${serverId}/ssh/runs/${runId}/install`, { method: "POST", body: JSON.stringify(body) });
  },
  coolifySshUninstall(serverId: string, runId: string, body: { confirm: string; coolifyServerUuids?: string[] }) {
    return apiFetch<CoolifySshRunView>(`/coolify-takeover/servers/${serverId}/ssh/runs/${runId}/uninstall`, { method: "POST", body: JSON.stringify(body) });
  },
  coolifySshCancel(serverId: string, runId: string) {
    return apiFetch<CoolifySshRunView>(`/coolify-takeover/servers/${serverId}/ssh/runs/${runId}/cancel`, { method: "POST" });
  },
  // Coolify leftover cleanup (owner only): check removes nothing; confirm needs the server name and the list fingerprint the owner saw.
  coolifyCleanupLatest(serverId: string) {
    return apiFetch<CleanupView | null>(`/coolify-cleanup/servers/${serverId}`);
  },
  // `waive`: checklist items left out on purpose (a notification channel kind, `notification:email`); data never can be
  coolifyCleanupCheck(serverId: string, waive: string[] = []) {
    return apiFetch<CleanupView>(`/coolify-cleanup/servers/${serverId}/check`, { method: "POST", body: JSON.stringify(waive.length ? { waive } : {}) });
  },
  coolifyCleanupGet(id: string) {
    return apiFetch<CleanupView>(`/coolify-cleanup/${id}`);
  },
  coolifyCleanupLeftovers(id: string, body: { confirm: string; destinationId: string }) {
    return apiFetch<CleanupView>(`/coolify-cleanup/${id}/leftovers`, { method: "POST", body: JSON.stringify(body) });
  },
  coolifyCleanupConfirm(id: string, body: { confirm: string; listHash: string }) {
    return apiFetch<CleanupView>(`/coolify-cleanup/${id}/confirm`, { method: "POST", body: JSON.stringify(body) });
  },
  // Retire a server from Coolify (owner of the server and of the Coolify host): verified backup first, then the archive; undo puts it back.
  coolifyRetireLatest(serverId: string) {
    return apiFetch<RetireView | null>(`/coolify-retire/servers/${serverId}`);
  },
  coolifyRetireStart(serverId: string, body: { confirm: string; destinationId: string }) {
    return apiFetch<RetireView>(`/coolify-retire/servers/${serverId}`, { method: "POST", body: JSON.stringify(body) });
  },
  coolifyRetireUndo(id: string) {
    return apiFetch<RetireView>(`/coolify-retire/${id}/undo`, { method: "POST" });
  },
  coolifyRetireRemoveKey(id: string, body: { confirm: string; harden: boolean; addPublicKey: string | null }) {
    return apiFetch<RetireView>(`/coolify-retire/${id}/ssh-key`, { method: "POST", body: JSON.stringify(body) });
  },
  // Move a project and everything under it to another server (owner only). Preview changes nothing.
  projectMovePreview(body: ProjectMoveBody) {
    return apiFetch<ProjectMovePreviewView>(`/project-moves/preview`, { method: "POST", body: JSON.stringify(body) });
  },
  projectMoveStart(body: ProjectMoveBody & { repointDns: boolean; retainDays: number; confirmName: string; warmBuild?: boolean }) {
    return apiFetch<{ moveId: string; phase: string }>(`/project-moves`, { method: "POST", body: JSON.stringify(body) });
  },
  projectMoveList(projectId: string) {
    return apiFetch<ProjectMoveView[]>(`/project-moves/project/${projectId}`);
  },
  projectMoveGet(id: string) {
    return apiFetch<ProjectMoveView>(`/project-moves/${id}`);
  },
  projectMoveCancel(id: string) {
    return apiFetch<{ ok: true }>(`/project-moves/${id}/cancel`, { method: "POST" });
  },
  projectMoveRollback(id: string, confirmName: string) {
    return apiFetch<{ moveId: string; phase: string }>(`/project-moves/${id}/rollback`, { method: "POST", body: JSON.stringify({ confirmName }) });
  },
  /** The owner's note on a move and its "dealt with" mark (a finished move only). */
  projectMoveAnnotate(id: string, body: { note?: string | null; complete?: boolean }) {
    return apiFetch<ProjectMoveView>(`/project-moves/${id}`, { method: "PATCH", body: JSON.stringify(body) });
  },
  /** Read-only: what converting an adopted compose project into a Tugra compose app would keep, carry or could not (runs on the server). */
  adoptConversionPreview(id: string) {
    return apiFetch<{
      resolvedCompose: string;
      redactions: number;
      plan: {
        services: string[];
        volumes: { key: string; name: string; external: boolean }[];
        networks: { key: string; name: string; external: boolean }[];
        binds: { service: string; source: string; target: string }[];
        variables: string[];
        envFiles: { service: string; path: string }[];
        blockers: { code: "build_context" | "no_services" | "env_file_outside"; service?: string }[];
        policy: { rule: string; severity: string; message: string }[];
      };
      generatedAt: string;
    }>(`/apps/${id}/adopt-conversion-preview`, { method: "POST" });
  },
  projectMovePurge(id: string) {
    return apiFetch<{ removed: number; kept: number }>(`/project-moves/${id}/purge-safety-copy`, { method: "POST" });
  },
  getHeartbeats(id: string, limit = 60) {
    return apiFetch<Heartbeat[]>(`/monitors/${id}/heartbeats?limit=${limit}`);
  },
  getUptime(id: string) {
    return apiFetch<{ percent: number; total: number }>(
      `/monitors/${id}/uptime`,
    );
  },

  // ── notification channels ──
  listChannels() {
    return apiFetch<Channel[]>("/channels");
  },
  /** The canonical subscribable event ids — the single source the UI renders from (no drift). */
  listChannelEvents() {
    return apiFetch<ChannelVocabulary>("/channels/events");
  },
  /** Recent delivery attempts for a channel (newest first, up to 100) — any team member may read. */
  listDeliveries(channelId: string) {
    return apiFetch<Delivery[]>(`/channels/${channelId}/deliveries`);
  },
  createChannel(input: {
    name: string;
    type: string;
    teamId: string;
    config: Record<string, unknown>;
    eventTypes?: string[];
    categories?: string[];
    minSeverity?: string;
    topics?: Record<string, number>;
    policy?: ChannelPolicyInput;
  }) {
    return apiFetch<Channel>("/channels", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
  /** Dry run of "add from a URL" (Shoutrrr / Apprise style): the channel type and its non-secret settings. */
  parseChannelUrl(input: { teamId: string; url: string }) {
    return apiFetch<ParsedChannelUrl>("/channels/parse-url", { method: "POST", body: JSON.stringify(input) });
  },
  createChannelFromUrl(input: { teamId: string; url: string; name?: string; categories?: string[]; minSeverity?: string; eventTypes?: string[] }) {
    return apiFetch<Channel>("/channels/from-url", { method: "POST", body: JSON.stringify(input) });
  },
  getTeamDigest(teamId: string) {
    return apiFetch<TeamDigest>(`/teams/${teamId}/digest`);
  },
  updateTeamDigest(teamId: string, input: { enabled: boolean; channelId?: string | null }) {
    return apiFetch<TeamDigest>(`/teams/${teamId}/digest`, { method: "PUT", body: JSON.stringify(input) });
  },
  /** Send this week's digest to the chosen channel right now. */
  sendTeamDigest(teamId: string) {
    return apiFetch<{ ok: true }>(`/teams/${teamId}/digest/send`, { method: "POST", body: "{}" });
  },
  updateChannel(
    id: string,
    input: {
      name?: string;
      enabled?: boolean;
      eventTypes?: string[];
      categories?: string[];
      minSeverity?: string;
      /** null clears the Telegram topic map */
      topics?: Record<string, number> | null;
      config?: Record<string, unknown>;
      /** null clears every delivery rule back to the defaults */
      policy?: ChannelPolicyInput | null;
    },
  ) {
    return apiFetch<Channel>(`/channels/${id}`, { method: "PUT", body: JSON.stringify(input) });
  },
  /** Send a test; with a category it goes the way that category routes (its Telegram topic). */
  testChannel(id: string, category?: string) {
    return apiFetch<{ ok: true }>(`/channels/${id}/test`, { method: "POST", body: JSON.stringify(category ? { category } : {}) });
  },
  deleteChannel(id: string) {
    return apiFetch<{ ok: true }>(`/channels/${id}`, { method: "DELETE" });
  },

  // ── Web Push (this user's devices) ──
  /** The hub's VAPID public key: the applicationServerKey a browser subscribes with. */
  pushPublicKey() {
    return apiFetch<{ publicKey: string }>("/push/public-key");
  },
  listPushDevices() {
    return apiFetch<PushDevice[]>("/push/devices");
  },
  /** Register (or refresh) this browser; the same endpoint always maps to one device. */
  addPushDevice(input: { endpoint: string; keys: { p256dh: string; auth: string }; deviceLabel?: string }) {
    return apiFetch<PushDevice>("/push/devices", { method: "POST", body: JSON.stringify(input) });
  },
  removePushDevice(id: string) {
    return apiFetch<{ ok: true }>(`/push/devices/${encodeURIComponent(id)}`, { method: "DELETE" });
  },
  /** Send a test notification to all of the caller's devices; 409 when none is registered. */
  testPush(input: { title?: string; body?: string } = {}) {
    return apiFetch<{ sent: number; removed: number; failed: number }>("/push/test", { method: "POST", body: JSON.stringify(input) });
  },

  // ── git sources (GitHub App) ──
  listAudit(teamId?: string, cursor?: string) {
    const params = new URLSearchParams();
    if (teamId) params.set("teamId", teamId);
    if (cursor) params.set("cursor", cursor);
    const qs = params.toString();
    return apiFetch<AuditPage>(`/audit${qs ? `?${qs}` : ""}`);
  },
  // Pro-only full-trail export (server-side, all rows, CSV or JSON). Same cookie auth as apiFetch with one
  // refresh retry; throws ApiError(403) on Community. Returns the Blob + whether the result was capped
  // (X-Tugra-Audit-Truncated) so the caller can warn the user to narrow the date range.
  async exportAudit(teamId: string | undefined, format: "csv" | "json"): Promise<{ blob: Blob; truncated: boolean }> {
    const params = new URLSearchParams({ format });
    if (teamId) params.set("teamId", teamId);
    const url = `${API_BASE}/audit/export?${params.toString()}`;
    let res = await fetch(url, { credentials: "include" });
    if (res.status === 401 && (await tryRefresh())) res = await fetch(url, { credentials: "include" });
    if (!res.ok) throw new ApiError(res.status, res.status === 403 ? "pro-only" : `export failed (${res.status})`);
    return { blob: await res.blob(), truncated: res.headers.get("X-Tugra-Audit-Truncated") === "1" };
  },
  listGitSources() {
    return apiFetch<GitSource[]>("/git-sources");
  },
  createGitSource(
    input:
      | { name: string; teamId: string; appId: string; privateKey: string; installationId?: string; webhookSecret?: string }
      | { kind: "gitea" | "forgejo" | "codeberg"; name: string; teamId: string; apiUrl?: string; token: string },
  ) {
    return apiFetch<GitSource>("/git-sources", { method: "POST", body: JSON.stringify(input) });
  },
  startGithubManifest(input: { teamId: string; name?: string; org?: string; anyAccount?: boolean; sharedAllTeams?: boolean }) {
    return apiFetch<GithubManifestStart>("/git-sources/github/manifest", { method: "POST", body: JSON.stringify(input) });
  },
  completeGithubManifest(input: { code: string; state: string }) {
    return apiFetch<{ source: GitSource; installUrl: string }>("/git-sources/github/manifest/complete", { method: "POST", body: JSON.stringify(input) });
  },
  captureGithubInstallation(input: { state: string; installationId: string }) {
    return apiFetch<GitSource>("/git-sources/github/installation", { method: "POST", body: JSON.stringify(input) });
  },
  startGithubInstall(id: string) {
    return apiFetch<{ installUrl: string }>(`/git-sources/${id}/installations`, { method: "POST" });
  },
  listSourceRepos(id: string) {
    return apiFetch<SourceRepo[]>(`/git-sources/${id}/repos`);
  },
  getSourceRepoCount(id: string) {
    return apiFetch<{ count: number }>(`/git-sources/${id}/repos/count`);
  },
  removeGitSourceInstallation(id: string, installationId: string) {
    return apiFetch<GitSource>(`/git-sources/${id}/installations/${encodeURIComponent(installationId)}`, { method: "DELETE" });
  },
  listSourceBranches(id: string, repo: string) {
    return apiFetch<SourceBranch[]>(`/git-sources/${id}/branches?repo=${encodeURIComponent(repo)}`);
  },
  enableGitSourceWebhook(id: string) {
    return apiFetch<GitSource>(`/git-sources/${id}/github/webhook`, { method: "POST" });
  },
  setGitSourceSharing(id: string, sharedAllTeams: boolean) {
    return apiFetch<GitSource>(`/git-sources/${id}/sharing`, { method: "PATCH", body: JSON.stringify({ sharedAllTeams }) });
  },
  deleteGitSource(id: string) {
    return apiFetch<{ ok: true }>(`/git-sources/${id}`, { method: "DELETE" });
  },

  // ── Container registries ──────────────────────────────────────────
  listRegistries() {
    return apiFetch<Registry[]>("/registries");
  },
  createRegistry(input: { name: string; teamId: string; type: string; url?: string | null; username: string; password: string; imagePrefix?: string | null }) {
    return apiFetch<Registry>("/registries", { method: "POST", body: JSON.stringify(input) });
  },
  updateRegistry(id: string, input: { name?: string; type?: string; url?: string | null; username?: string; password?: string; imagePrefix?: string | null }) {
    return apiFetch<Registry>(`/registries/${id}`, { method: "PUT", body: JSON.stringify(input) });
  },
  testRegistry(id: string) {
    return apiFetch<{ ok: true }>(`/registries/${id}/test`, { method: "POST" });
  },
  deleteRegistry(id: string) {
    return apiFetch<{ ok: true }>(`/registries/${id}`, { method: "DELETE" });
  },
  setAppBuildConfig(id: string, cfg: { registryId?: string | null; pushToRegistry?: boolean; buildServerId?: string | null; pushImageName?: string | null; pushImageTag?: string | null }) {
    return apiFetch<{ ok: true }>(`/apps/${id}/build-config`, { method: "PUT", body: JSON.stringify(cfg) });
  },
  setAppDeploySettings(id: string, cfg: { deployStrategy?: "ROLLING" | "RECREATE"; rollbackOnFailure?: boolean; imagesToKeep?: number | null; postCutoverSoakSec?: number; stopGracePeriodSec?: number | null; drainSec?: number | null }) {
    return apiFetch<{ ok: true }>(`/apps/${id}/deploy-settings`, { method: "PUT", body: JSON.stringify(cfg) });
  },
  setAppClusterConfig(id: string, cfg: { clusterId?: string | null; replicas?: number | null; acknowledgeDataLeftBehind?: boolean; acknowledgeServiceMayRun?: boolean }) {
    return apiFetch<{ ok: true }>(`/apps/${id}/cluster-config`, { method: "PUT", body: JSON.stringify(cfg) });
  },
  setAppCert(id: string, cert: string, key: string) {
    return apiFetch<{ domains: string[]; notAfter: string }>(`/apps/${id}/cert`, { method: "PUT", body: JSON.stringify({ cert, key }) });
  },
  clearAppCert(id: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/cert`, { method: "DELETE" });
  },
  cloneApp(id: string, body: { name?: string; serverId?: string; environmentId?: string }) {
    return apiFetch<{ app: Application; warnings: string[] }>(`/apps/${id}/clone`, { method: "POST", body: JSON.stringify(body) });
  },
  previewAppMove(id: string, body: { targetServerId: string; acknowledge?: MoveAcks; probeLink?: boolean }) {
    return apiFetch<MovePreflightResult>(`/apps/${id}/move/preflight`, { method: "POST", body: JSON.stringify(body) });
  },
  startAppMove(id: string, body: { targetServerId: string; acknowledge: MoveAcks; repointDns: boolean; archiveRetainDays: number; confirmName: string; shortOutage?: boolean; warmBuild?: boolean }) {
    return apiFetch<{ moveId: string; phase: AppMovePhase }>(`/apps/${id}/move`, { method: "POST", body: JSON.stringify(body) });
  },
  getAppMoves(id: string, opts?: { active?: boolean; limit?: number }) {
    const q = new URLSearchParams();
    if (opts?.active) q.set("active", "true");
    if (opts?.limit) q.set("limit", String(opts.limit));
    const qs = q.toString();
    return apiFetch<AppMove[]>(`/apps/${id}/moves${qs ? `?${qs}` : ""}`);
  },
  getAppMove(id: string, moveId: string) {
    return apiFetch<AppMove>(`/apps/${id}/moves/${moveId}`);
  },
  cancelAppMove(id: string, moveId: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/moves/${moveId}/cancel`, { method: "POST" });
  },
  purgeMoveSource(id: string, moveId: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/moves/${moveId}/purge-source`, { method: "POST" });
  },
  cancelDeployment(id: string, deploymentId: string) {
    return apiFetch<Deployment>(`/apps/${id}/deployments/${deploymentId}/cancel`, { method: "POST" });
  },
  setAppExtraDomains(id: string, domains: string[]) {
    return apiFetch<{ ok: true }>(`/apps/${id}/extra-domains`, { method: "PUT", body: JSON.stringify({ domains }) });
  },
  getServiceDomains(id: string) {
    return apiFetch<{ service: string; hostname: string; port: number }[]>(`/apps/${id}/service-domains`);
  },
  setServiceDomains(id: string, domains: { service: string; hostname: string; port: number }[]) {
    return apiFetch<{ ok: true }>(`/apps/${id}/service-domains`, { method: "PUT", body: JSON.stringify({ domains }) });
  },
  generateGitSshKey(id: string) {
    return apiFetch<{ publicKey: string; fingerprint: string }>(`/apps/${id}/git-ssh-key`, { method: "POST" });
  },
  removeGitSshKey(id: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/git-ssh-key`, { method: "DELETE" });
  },
  // Edit the source after create. `warnings` reports credential resets (host change cleared a token, etc.).
  setAppSource(id: string, body: { gitUrl?: string; gitBranch?: string; gitCommit?: string | null; gitSourceId?: string | null; image?: string; composePath?: string; gitSubmodules?: boolean }) {
    return apiFetch<{ warnings: string[] }>(`/apps/${id}/source`, { method: "PUT", body: JSON.stringify(body) });
  },
  setAppBuild(id: string, body: { buildType: BuildType; dockerfilePath?: string | null; dockerBuildTarget?: string | null; inlineDockerfile?: string | null; buildCommand?: string | null; outputDir?: string | null; baseDirectory?: string | null; nixpacksInstallCmd?: string | null; nixpacksBuildCmd?: string | null; nixpacksStartCmd?: string | null; gitSubmodules?: boolean; gitLfs?: boolean; gitShallowClone?: boolean; disableBuildCache?: boolean; injectEnvAsBuildArgs?: boolean; sourceCommitMode?: SourceCommitMode }) {
    return apiFetch<{ ok: true }>(`/apps/${id}/build`, { method: "PUT", body: JSON.stringify(body) });
  },
  setAppWatchPaths(id: string, watchPaths: string[]) {
    return apiFetch<{ ok: true }>(`/apps/${id}/watch-paths`, { method: "PUT", body: JSON.stringify({ watchPaths }) });
  },
  setImageUpdateCheck(id: string, enabled: boolean) {
    return apiFetch<{ ok: true }>(`/apps/${id}/image-update-check`, { method: "PUT", body: JSON.stringify({ enabled }) });
  },
  /** "Check now": probe the upstream registry from the app's own server (apps:deploy, throttled by the hub). */
  checkImageUpdate(id: string) {
    return apiFetch<{ imageUpdate: ImageUpdate }>(`/apps/${id}/image-update-check`, { method: "POST" });
  },
  setAppReadOnlyRootfs(id: string, enabled: boolean, writablePaths: string[]) {
    return apiFetch<{ ok: true }>(`/apps/${id}/read-only-rootfs`, { method: "PUT", body: JSON.stringify({ enabled, writablePaths }) });
  },
  setAppProxyCidrEnv(id: string, enabled: boolean) {
    return apiFetch<{ ok: true }>(`/apps/${id}/proxy-cidr-env`, { method: "PUT", body: JSON.stringify({ enabled }) });
  },
  setAppAutoDeploy(id: string, enabled: boolean) {
    return apiFetch<{ ok: true }>(`/apps/${id}/auto-deploy`, { method: "PUT", body: JSON.stringify({ enabled }) });
  },
  getDeployChecks(id: string) {
    return apiFetch<DeployChecksView>(`/apps/${id}/deploy-checks`);
  },
  setDeployChecks(id: string, enabled: boolean) {
    return apiFetch<DeployChecksView>(`/apps/${id}/deploy-checks`, { method: "PUT", body: JSON.stringify({ enabled }) });
  },
  getDeployGate(id: string) {
    return apiFetch<DeployGateView>(`/apps/${id}/deploy-gate`);
  },
  setDeployGate(id: string, settings: DeployGateSettings) {
    return apiFetch<DeployGateView>(`/apps/${id}/deploy-gate`, { method: "PUT", body: JSON.stringify(settings) });
  },
  /** `seen` is what is on the screen: the hub refuses when something else would be deployed by now. */
  approveDeployment(id: string, deploymentId: string, seen: { target: string; commit: string | null }) {
    return apiFetch<DeployGateView>(`/apps/${id}/deployments/${deploymentId}/approve`, { method: "POST", body: JSON.stringify(seen) });
  },
  deployAnyway(id: string, deploymentId: string) {
    return apiFetch<DeployGateView>(`/apps/${id}/deployments/${deploymentId}/deploy-anyway`, { method: "POST" });
  },
  getGitReport(id: string) {
    return apiFetch<GitReportView>(`/apps/${id}/git-report`);
  },
  setGitReport(id: string, input: { enabled: boolean; provider?: "gitlab" | "gitea" | null }) {
    return apiFetch<GitReportView>(`/apps/${id}/git-report`, { method: "PUT", body: JSON.stringify(input) });
  },
  setAppSkipUnchangedPush(id: string, enabled: boolean) {
    return apiFetch<{ ok: true }>(`/apps/${id}/skip-unchanged-push`, { method: "PUT", body: JSON.stringify({ enabled }) });
  },
  setAppExtraPorts(id: string, ports: { hostPort: number; hostPortEnd?: number; containerPort: number; protocol: "tcp" | "udp"; bind?: "public" | "loopback"; hostIp?: string }[]) {
    return apiFetch<{ ok: true }>(`/apps/${id}/extra-ports`, { method: "PUT", body: JSON.stringify({ ports }) });
  },
  setAppHostPortBind(id: string, bind: "public" | "loopback") {
    return apiFetch<{ ok: true }>(`/apps/${id}/host-port`, { method: "PUT", body: JSON.stringify({ bind }) });
  },
  setAppNetworkAliases(id: string, aliases: string[]) {
    return apiFetch<{ ok: true }>(`/apps/${id}/network-aliases`, { method: "PUT", body: JSON.stringify({ aliases }) });
  },
  setAppNetworks(id: string, cfg: { networks?: string[]; containerAlias?: string | null }) {
    return apiFetch<{ ok: true }>(`/apps/${id}/networks`, { method: "PUT", body: JSON.stringify(cfg) });
  },
  setAppContainerPort(id: string, containerPort: number) {
    return apiFetch<{ ok: true }>(`/apps/${id}/container-port`, { method: "PUT", body: JSON.stringify({ containerPort }) });
  },
  setAppBasicAuth(id: string, users: { user: string; password: string }[]) {
    return apiFetch<{ ok: true }>(`/apps/${id}/basic-auth`, { method: "PUT", body: JSON.stringify({ users }) });
  },
  setAppRedirects(id: string, redirects: { regex: string; replacement: string; permanent: boolean }[]) {
    return apiFetch<{ ok: true }>(`/apps/${id}/redirects`, { method: "PUT", body: JSON.stringify({ redirects }) });
  },

  // ── bulk ops ──
  runBulk(serverIds: string[], command: string) {
    return apiFetch<{ opId: string }>("/bulk", {
      method: "POST",
      body: JSON.stringify({ serverIds, command }),
    });
  },
  getBulk(id: string) {
    return apiFetch<BulkOperation>(`/bulk/${id}`);
  },
  /** Servers the run has not reached are skipped; the ones at work finish. */
  stopBulk(id: string) {
    return apiFetch<{ opId: string; stopped: boolean }>(`/bulk/${encodeURIComponent(id)}/stop`, { method: "POST" });
  },

  // ── applications (deploy) ──
  listApps() {
    return apiFetch<Application[]>("/apps");
  },
  getApp(id: string) {
    return apiFetch<Application>(`/apps/${id}`);
  },
  createApp(input: {
    name: string;
    serverId: string;
    source?: "IMAGE" | "GIT" | "COMPOSE";
    inlineDockerfile?: string; // source GIT with no repository
    image?: string;
    gitUrl?: string;
    gitBranch?: string;
    gitSourceId?: string;
    buildType?: "NIXPACKS" | "DOCKERFILE" | "STATIC" | "RAILPACK" | "HEROKU";
    buildCommand?: string;
    outputDir?: string;
    composeFile?: string;
    composePath?: string;
    hostPort?: number;
    hostPortBind?: "public" | "loopback";
    containerPort?: number;
    domain?: string;
    env?: Record<string, string>;
    tags?: string[];
    environmentId?: string;
    deploy?: boolean;
  }) {
    return apiFetch<Application>("/apps", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
  listTemplates() {
    return apiFetch<Template[]>("/apps/templates");
  },
  getTemplateManifest(slug: string, serverId?: string) {
    const qs = serverId ? `?serverId=${encodeURIComponent(serverId)}` : "";
    return apiFetch<TemplateManifest>(`/apps/templates/${slug}${qs}`);
  },
  createFromTemplate(
    slug: string,
    input: {
      name: string;
      serverId: string;
      environmentId?: string;
      deploy?: boolean;
      fields?: Record<string, string>;
      composeOverride?: string;
      envOverride?: Record<string, string>;
    },
  ) {
    return apiFetch<Application>(`/apps/templates/${slug}`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
  deployApp(id: string, opts?: { noCache?: boolean }) {
    return apiFetch<Deployment>(`/apps/${id}/deploy`, { method: "POST", body: JSON.stringify(opts ?? {}) });
  },
  listVolumeBackups(appId: string) {
    return apiFetch<VolumeBackup[]>(`/apps/${appId}/volume-backups`);
  },
  volumeBackupNow(appId: string) {
    return apiFetch<VolumeBackup[]>(`/apps/${appId}/volume-backups`, { method: "POST" });
  },
  restoreVolumeBackup(appId: string, id: string, runKey?: string) {
    return apiFetch<{ ok: true }>(`/apps/${appId}/volume-backups/${id}/restore`, { ...followedBy(runKey), method: "POST" });
  },
  deleteVolumeBackup(appId: string, id: string) {
    return apiFetch<{ ok: true }>(`/apps/${appId}/volume-backups/${id}`, { method: "DELETE" });
  },
  getVolumeBackupConfig(appId: string) {
    return apiFetch<VolumeBackupConfig>(`/apps/${appId}/volume-backups/config`);
  },
  /** A compose app's database dumps: the whole list (an empty list turns them off). */
  putComposeDumps(appId: string, dumps: Array<{ service: string; dump: string; restore: string }>) {
    return apiFetch<{ dumps: Array<{ service: string; dump: string; restore: string }> }>(`/apps/${appId}/volume-backups/compose-dumps`, { method: "PUT", body: JSON.stringify({ dumps }) });
  },
  // cron / retentionDays / maxSizeGb: omitted leaves the stored value, null clears it.
  setVolumeBackupConfig(
    appId: string,
    cfg: { enabled: boolean; intervalHours?: number | null; cron?: string | null; retention?: number; retentionDays?: number | null; maxSizeGb?: number | null; destinationId?: string | null; quiesce?: "none" | "stop" | "snapshot" },
  ) {
    return apiFetch<Application>(`/apps/${appId}/volume-backups/config`, { method: "PUT", body: JSON.stringify(cfg) });
  },
  // Per-volume policy (absent/null fields inherit the app's). DELETE reverts the volume to inherit.
  putVolumePolicy(
    appId: string,
    volumeName: string,
    p: { enabled: boolean; intervalHours?: number | null; cron?: string | null; retention?: number | null; retentionDays?: number | null; maxSizeGb?: number | null },
  ) {
    return apiFetch<VolumeBackupPolicy>(`/apps/${appId}/volume-backups/policies/${encodeURIComponent(volumeName)}`, { method: "PUT", body: JSON.stringify(p) });
  },
  deleteVolumePolicy(appId: string, volumeName: string) {
    return apiFetch<{ ok: true }>(`/apps/${appId}/volume-backups/policies/${encodeURIComponent(volumeName)}`, { method: "DELETE" });
  },
  // When a cron will really fire (hub timezone) + its tightest gap; an invalid cron is valid:false, never an error.
  previewSchedule(cron: string, count = 3) {
    return apiFetch<SchedulePreview>(`/backup-schedules/preview?cron=${encodeURIComponent(cron)}&count=${count}`);
  },
  importVolumeFromUrl(appId: string, body: { volumeName: string; url: string; gzip: boolean; encrypted: boolean; encryptionKey?: string }, runKey?: string) {
    return apiFetch<{ ok: true }>(`/apps/${appId}/volume-backups/import-from-url`, { ...followedBy(runKey), method: "POST", body: JSON.stringify(body) });
  },
  exportVolumeBackupUrl(appId: string, id: string, expireHours?: number) {
    return apiFetch<{ url: string; expiresAt: string }>(`/apps/${appId}/volume-backups/${id}/export-url`, {
      method: "POST",
      body: JSON.stringify(expireHours ? { expireHours } : {}),
    });
  },
  stopApp(id: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/stop`, { method: "POST" });
  },
  startApp(id: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/start`, { method: "POST" });
  },
  restartApp(id: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/restart`, { method: "POST" });
  },
  deleteApp(id: string, opts: { keepVolumes?: boolean; removeImages?: boolean; pruneNetworks?: boolean; pruneBuildCache?: boolean } = {}) {
    const q = [opts.keepVolumes ? "keepVolumes=1" : "", opts.removeImages ? "removeImages=1" : "", opts.pruneNetworks ? "pruneNetworks=1" : "", opts.pruneBuildCache ? "pruneBuildCache=1" : ""].filter(Boolean).join("&");
    return apiFetch<{ ok: true }>(`/apps/${id}${q ? `?${q}` : ""}`, { method: "DELETE" });
  },
  /** The source platform's deployments a move kept for this app (read-only history; the log text is read one at a time). */
  getArchivedDeployments(id: string) {
    return apiFetch<ArchivedDeployment[]>(`/apps/${id}/archived-deployments`);
  },
  /** The build log a move kept for one of the source platform's deployments. */
  getArchivedDeploymentLog(id: string, depId: string) {
    return apiFetch<{ log: string; logCut: boolean }>(`/apps/${id}/archived-deployments/${depId}/log`);
  },
  getDeployments(id: string, opts?: { slim?: boolean }) {
    return apiFetch<Deployment[]>(`/apps/${id}/deployments${opts?.slim ? "?slim=1" : ""}`);
  },
  /** One deployment with its full log + derived facts (detail page). */
  getDeployment(id: string, deploymentId: string) {
    return apiFetch<DeploymentDetail>(`/apps/${id}/deployments/${deploymentId}`);
  },
  rollbackApp(id: string, deploymentId: string) {
    return apiFetch<Deployment>(`/apps/${id}/rollback/${deploymentId}`, { method: "POST" });
  },
  getDeploymentFailure(id: string, deploymentId: string) {
    return apiFetch<DeploymentFailure>(`/apps/${id}/deployments/${deploymentId}/failure`);
  },
  /** What an AI analysis would send, and to whom. Sends nothing. */
  getAnalysisPreview(id: string, deploymentId: string) {
    return apiFetch<AnalysisPreview>(`/apps/${id}/deployments/${deploymentId}/analysis-preview`);
  },
  /** Sends the preview `digest` stands for; 409 `analysis_preview_changed` when it is no longer what would be sent. */
  analyzeDeployment(id: string, deploymentId: string, digest: string) {
    return apiFetch<{ analysis: string }>(`/apps/${id}/deployments/${deploymentId}/analyze`, { method: "POST", body: JSON.stringify({ digest }) });
  },
  searchAppLogs(id: string, q: { since?: string; until?: string; q?: string; limit?: number; source?: string; deployment?: string; container?: string; mask?: number }) {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)]));
    return apiFetch<LogSearch>(`/apps/${id}/logs/history?${qs.toString()}`);
  },
  /** The lines around one a log search found: a stored line by its time, a build line by its deployment and place. */
  getAppLogContext(id: string, q: { at?: string; container?: string; deployment?: string; line?: number; mask?: number }) {
    const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)]));
    return apiFetch<{ lines: string[]; match: number | null }>(`/apps/${id}/logs/history/context?${qs.toString()}`);
  },
  getAppLogs(id: string, tail?: number) {
    return apiFetch<{ output: string }>(`/apps/${id}/logs${tail ? `?tail=${tail}` : ""}`);
  },
  listAppFiles(id: string, volume: string, path = "") {
    const qs = new URLSearchParams({ volume, ...(path ? { path } : {}) });
    return apiFetch<FileListing>(`/apps/${id}/files?${qs}`);
  },
  listAppContainers(id: string) {
    return apiFetch<{ containers: { name: string; state: string }[] }>(`/apps/${id}/containers`);
  },
  getAppClusterStatus(id: string) {
    return apiFetch<AppClusterStatus>(`/apps/${id}/cluster-status`);
  },
  renameApp(id: string, name: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/name`, { method: "PUT", body: JSON.stringify({ name }) });
  },
  setAppDescription(id: string, description: string | null) {
    return apiFetch<{ ok: true }>(`/apps/${id}/description`, { method: "PUT", body: JSON.stringify({ description }) });
  },
  // Custom app icon: `data` is a base64 PNG (no data: prefix). The server validates it is a real square
  // 32-512px PNG under 64KB. deleteAppIcon clears it (falls back to the template/source logo).
  setAppIcon(id: string, data: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/icon`, { method: "PUT", body: JSON.stringify({ data }) });
  },
  // Pick a brand icon from the shared set (null clears the pick). A pick replaces an uploaded icon.
  setAppIconKey(id: string, iconKey: string | null) {
    return apiFetch<{ ok: true }>(`/apps/${id}/icon-key`, { method: "PUT", body: JSON.stringify({ iconKey }) });
  },
  deleteAppIcon(id: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/icon`, { method: "DELETE" });
  },
  setProjectIcon(id: string, data: string) {
    return apiFetch<{ ok: true }>(`/projects/${id}/icon`, { method: "PUT", body: JSON.stringify({ data }) });
  },
  deleteProjectIcon(id: string) {
    return apiFetch<{ ok: true }>(`/projects/${id}/icon`, { method: "DELETE" });
  },
  setTeamColor(id: string, color: string | null) {
    return apiFetch<{ ok: true }>(`/teams/${id}/color`, { method: "PUT", body: JSON.stringify({ color }) });
  },
  setProjectColor(id: string, color: string | null) {
    return apiFetch<{ ok: true }>(`/projects/${id}/color`, { method: "PUT", body: JSON.stringify({ color }) });
  },
  setTeamIcon(id: string, data: string) {
    return apiFetch<{ ok: true }>(`/teams/${id}/icon`, { method: "PUT", body: JSON.stringify({ data }) });
  },
  deleteTeamIcon(id: string) {
    return apiFetch<{ ok: true }>(`/teams/${id}/icon`, { method: "DELETE" });
  },
  setDatabaseIcon(id: string, data: string) {
    return apiFetch<{ ok: true }>(`/databases/${id}/icon`, { method: "PUT", body: JSON.stringify({ data }) });
  },
  setDatabaseIconKey(id: string, iconKey: string | null) {
    return apiFetch<{ ok: true }>(`/databases/${id}/icon-key`, { method: "PUT", body: JSON.stringify({ iconKey }) });
  },
  deleteDatabaseIcon(id: string) {
    return apiFetch<{ ok: true }>(`/databases/${id}/icon`, { method: "DELETE" });
  },
  regenerateWebhook(id: string) {
    return apiFetch<Application>(`/apps/${id}/webhook/regenerate`, {
      method: "POST",
    });
  },
  setAppTags(id: string, tags: string[]) {
    return apiFetch<{ ok: true }>(`/apps/${id}/tags`, {
      method: "PUT",
      body: JSON.stringify({ tags }),
    });
  },
  getAppPreviews(id: string) {
    return apiFetch<Application[]>(`/apps/${id}/previews`);
  },
  setPreviewEnabled(id: string, enabled: boolean, rules: { excludeEnvKeys?: string[]; limit?: number | null; ttlHours?: number | null; labels?: string[] } = {}) {
    return apiFetch<{ ok: true }>(`/apps/${id}/preview-config`, {
      method: "PUT",
      body: JSON.stringify({ enabled, ...rules }),
    });
  },
  deletePreview(id: string, previewId: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/previews/${previewId}`, {
      method: "DELETE",
    });
  },
  getAppEnv(id: string) {
    return apiFetch<Record<string, string>>(`/apps/${id}/env`);
  },
  getAppEnvFlags(id: string) {
    return apiFetch<EnvFlagsResponse>(`/apps/${id}/env-flags`);
  },
  // `flags` is sent ONLY when provided: a present `flags` replaces every stored flag, an omitted one keeps them.
  // `hidden` likewise: without it every write-only variable stays as it is, also one missing from `env`.
  setAppEnv(id: string, env: Record<string, string>, flags?: Record<string, Partial<EnvFlagView>>, hidden: WriteOnlyChange = {}) {
    return apiFetch<{ ok: true }>(`/apps/${id}/env`, {
      method: "PUT",
      body: JSON.stringify({ env, ...(flags === undefined ? {} : { flags }), ...hidden }),
    });
  },
  getAppDatabaseLinks(id: string) {
    return apiFetch<DatabaseLinkView[]>(`/apps/${id}/database-links`);
  },
  linkAppDatabase(id: string, input: { databaseId: string; envVar?: string; adoptEnv?: boolean }) {
    return apiFetch<DatabaseLinkView>(`/apps/${id}/database-links`, { method: "POST", body: JSON.stringify(input) });
  },
  unlinkAppDatabase(id: string, linkId: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/database-links/${linkId}`, { method: "DELETE" });
  },
  getAppSecretRefs(id: string) {
    return apiFetch<SecretRefView[]>(`/apps/${id}/secret-refs`);
  },
  bindAppSecret(id: string, input: { providerId: string; remoteKey: string; envVar?: string; wholePath?: boolean; prefix?: string; onlyIfSame?: boolean }) {
    return apiFetch<SecretRefView>(`/apps/${id}/secret-refs`, { method: "POST", body: JSON.stringify(input) });
  },
  getAppSecretPathFields(id: string, input: { providerId: string; remoteKey: string; prefix?: string }) {
    return apiFetch<{ fields: SecretPathField[] }>(`/apps/${id}/secret-refs/fields`, { method: "POST", body: JSON.stringify(input) });
  },
  unbindAppSecret(id: string, refId: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/secret-refs/${refId}`, { method: "DELETE" });
  },
  getAppBuildArgs(id: string) {
    return apiFetch<Record<string, string>>(`/apps/${id}/build-args`);
  },
  /** Move build arguments into build secrets (their values leave the image history). Dockerfile builds only. */
  moveAppBuildArgsToSecrets(id: string, keys: string[]) {
    return apiFetch<{ moved: string[] }>(`/apps/${id}/build-args/move-to-secrets`, { method: "POST", body: JSON.stringify({ keys }) });
  },
  setAppBuildArgs(id: string, buildArgs: Record<string, string>) {
    return apiFetch<{ ok: true }>(`/apps/${id}/build-args`, {
      method: "PUT",
      body: JSON.stringify({ buildArgs }),
    });
  },
  // Build-time SECRETS (BuildKit --secret mounts, Dockerfile builds): never in image layers / history.
  getAppBuildSecrets(id: string) {
    return apiFetch<Record<string, string>>(`/apps/${id}/build-secrets`);
  },
  setAppBuildSecrets(id: string, buildSecrets: Record<string, string>) {
    return apiFetch<{ ok: true }>(`/apps/${id}/build-secrets`, {
      method: "PUT",
      body: JSON.stringify({ buildSecrets }),
    });
  },
  setAppDockerOptions(id: string, dockerOptions: string | null) {
    return apiFetch<{ ok: true }>(`/apps/${id}/docker-options`, {
      method: "PUT",
      body: JSON.stringify({ dockerOptions }),
    });
  },
  // Container labels: the read-only view of what Tugra applies + the custom ones (writer-only), and the editor's PUT
  // (replace semantics; {} = reset to defaults). The reserved prefixes/limits ride along in the GET.
  getAppLabels(id: string) {
    return apiFetch<AppLabelsView>(`/apps/${id}/labels`);
  },
  setAppCustomLabels(id: string, labels: Record<string, string>) {
    return apiFetch<{ ok: true }>(`/apps/${id}/custom-labels`, {
      method: "PUT",
      body: JSON.stringify({ labels }),
    });
  },
  // Instance-owner only (the hub enforces session + owner): lift the docker-options host-escape denylist.
  setAppAllowPrivilegedDockerOptions(id: string, allow: boolean) {
    return apiFetch<{ ok: true }>(`/apps/${id}/allow-privileged-docker-options`, {
      method: "PUT",
      body: JSON.stringify({ allow }),
    });
  },
  // Instance-owner only (the hub enforces session + owner): accept this app's own traefik.* labels.
  setAppAllowProxyLabels(id: string, allow: boolean) {
    return apiFetch<{ ok: true }>(`/apps/${id}/allow-proxy-labels`, {
      method: "PUT",
      body: JSON.stringify({ allow }),
    });
  },
  setAppDeployHooks(id: string, hooks: { preDeployCommand: string | null; postDeployCommand: string | null; composeHookService?: string | null }) {
    return apiFetch<{ ok: true }>(`/apps/${id}/deploy-hooks`, {
      method: "PUT",
      body: JSON.stringify(hooks),
    });
  },
  /** Resolved compose preview (redacted, never resolves ${VAR}). Runs on the app's agent: a click, never automatic. */
  previewAppCompose(id: string) {
    return apiFetch<ComposePreviewResult>(`/apps/${id}/compose-preview`, { method: "POST" });
  },
  setAppContainerCommand(id: string, body: { containerEntrypoint: string[] | null; containerCommand: string[] | null }) {
    return apiFetch<{ ok: true }>(`/apps/${id}/container-command`, {
      method: "PUT",
      body: JSON.stringify(body),
    });
  },
  setAppRestartPolicy(id: string, restartPolicy: string | null, maxRetries?: number | null) {
    return apiFetch<{ ok: true }>(`/apps/${id}/restart-policy`, { method: "PUT", body: JSON.stringify({ restartPolicy, ...(maxRetries !== undefined ? { maxRetries } : {}) }) });
  },
  setAppComposeFile(id: string, composeFile: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/compose-file`, {
      method: "PUT",
      body: JSON.stringify({ composeFile }),
    });
  },
  getAppConfigMounts(id: string) {
    return apiFetch<AppConfigMount[]>(`/apps/${id}/config-mounts`);
  },
  setAppConfigMount(id: string, body: { target: string; content: string }) {
    return apiFetch<{ ok: true }>(`/apps/${id}/config-mounts`, { method: "PUT", body: JSON.stringify(body) });
  },
  setAppPlacement(id: string, body: { constraints: PlacementConstraint[]; spreadLabelKey: string | null }) {
    return apiFetch<{ ok: boolean }>(`/apps/${id}/placement`, { method: "PUT", body: JSON.stringify(body) });
  },
  setAppLimits(id: string, limits: { memoryMb?: number | null; cpus?: number | null; reserveMemoryMb?: number | null; reserveCpus?: number | null; memorySwapMb?: number | null; pidsLimit?: number | null; shmSizeMb?: number | null; cpuShares?: number | null; cpusetCpus?: string | null; gpus?: string | null; deployTimeoutSec?: number | null }) {
    return apiFetch<{ ok: true }>(`/apps/${id}/limits`, {
      method: "PUT",
      body: JSON.stringify(limits),
    });
  },
  setAppHealthCheck(
    id: string,
    hc: {
      type?: string | null; path?: string | null; port?: number | null; command?: string | null;
      method?: string | null; scheme?: string | null; responseText?: string | null;
      interval?: number | null; timeout?: number | null; retries?: number | null; startPeriod?: number | null; expectedStatus?: number | null;
    },
  ) {
    return apiFetch<{ ok: true }>(`/apps/${id}/health-check`, {
      method: "PUT",
      body: JSON.stringify(hc),
    });
  },
  setDatabaseLimits(id: string, limits: { healthCmd?: string | null; memoryMb?: number | null; cpus?: number | null }) {
    return apiFetch<{ ok: true }>(`/databases/${id}/limits`, {
      method: "PUT",
      body: JSON.stringify(limits),
    });
  },
  setDatabasePort(id: string, hostPort: number | null) {
    return apiFetch<{ ok: true }>(`/databases/${id}/port`, {
      method: "PUT",
      body: JSON.stringify({ hostPort }),
    });
  },
  renameDatabase(id: string, name: string) {
    return apiFetch<{ ok: true }>(`/databases/${id}/name`, { method: "PUT", body: JSON.stringify({ name }) });
  },
  cloneDatabase(id: string, body: { name?: string; environmentId?: string }) {
    return apiFetch<{ id: string; warnings: string[] }>(`/databases/${id}/clone`, { method: "POST", body: JSON.stringify(body) });
  },
  getDatabaseEnv(id: string) {
    return apiFetch<Record<string, string>>(`/databases/${id}/env`);
  },
  setDatabaseEnv(id: string, env: Record<string, string>) {
    return apiFetch<{ ok: true }>(`/databases/${id}/env`, { method: "PUT", body: JSON.stringify({ env }) });
  },
  getDatabaseConfigFile(id: string) {
    return apiFetch<{ supported: boolean; content: string | null }>(`/databases/${id}/config-file`);
  },
  setDatabaseConfigFile(id: string, content: string | null) {
    return apiFetch<{ restartRequired: boolean }>(`/databases/${id}/config-file`, { method: "PUT", body: JSON.stringify({ content }) });
  },
  setDatabaseVolumes(id: string, volumes: { name: string; path: string }[]) {
    return apiFetch<{ ok: true }>(`/databases/${id}/volumes`, { method: "PUT", body: JSON.stringify({ volumes }) });
  },
  renameServer(id: string, name: string) {
    return apiFetch<{ ok: true }>(`/servers/${id}/name`, { method: "PUT", body: JSON.stringify({ name }) });
  },
  setServerDetails(id: string, body: { description?: string | null; timezone?: string | null }) {
    return apiFetch<{ ok: true }>(`/servers/${id}/details`, { method: "PUT", body: JSON.stringify(body) });
  },
  /** How many image builds the server runs at once (null = automatic, by RAM). */
  /** Protect a server from fleet-wide operations, or lift it. */
  setServerProtection(id: string, bulkProtected: boolean) {
    return apiFetch<{ ok: true }>(`/servers/${id}/protection`, { method: "PUT", body: JSON.stringify({ bulkProtected }) });
  },
  setServerBuildSlots(id: string, maxConcurrentBuilds: number | null) {
    return apiFetch<{ ok: true }>(`/servers/${id}/builds`, { method: "PUT", body: JSON.stringify({ maxConcurrentBuilds }) });
  },
  setServerBuildMemory(id: string, buildMemoryLimitMb: number | null) {
    return apiFetch<{ ok: true }>(`/servers/${id}/builds`, { method: "PUT", body: JSON.stringify({ buildMemoryLimitMb }) });
  },
  // Move a server to another team. The teams it may go to, a dry run (blockers + links that get dropped), the move
  // itself (409 `server_transfer_blocked` when resources of the old team are still on it) and the bulk form (one
  // result per server) that the Servers list calls.
  getServerTeamTargets(id: string) {
    return apiFetch<{ id: string; name: string }[]>(`/servers/${id}/team-targets`);
  },
  previewServerTeamChange(id: string, teamId: string) {
    return apiFetch<TransferPlan>(`/servers/${id}/team/preview`, { method: "POST", body: JSON.stringify({ teamId }) });
  },
  changeServerTeam(id: string, teamId: string) {
    return apiFetch<{ ok: true; serverId: string; fromTeamId: string; toTeamId: string }>(`/servers/${id}/team`, { method: "PUT", body: JSON.stringify({ teamId }) });
  },
  changeServersTeam(serverIds: string[], teamId: string) {
    return apiFetch<BulkTransferResponse>("/servers/bulk/team", { method: "POST", body: JSON.stringify({ serverIds, teamId }) });
  },
  importDatabaseFromUrl(id: string, body: { url: string; gzip: boolean; encrypted: boolean; encryptionKey?: string }) {
    return apiFetch<{ ok: true }>(`/databases/${id}/backups/import-from-url`, { method: "POST", body: JSON.stringify(body) });
  },
  setAppVolumes(id: string, volumes: AppVolume[], accepted?: { acknowledgeDataLeftBehind: true }) {
    return apiFetch<{ ok: true }>(`/apps/${id}/volumes`, {
      method: "PUT",
      body: JSON.stringify({ volumes, ...accepted }),
    });
  },
  setAppHostMounts(id: string, hostMounts: HostMount[]) {
    return apiFetch<{ ok: true }>(`/apps/${id}/host-mounts`, {
      method: "PUT",
      body: JSON.stringify({ hostMounts }),
    });
  },
  listAppTasks(id: string) {
    return apiFetch<ScheduledTask[]>(`/apps/${id}/tasks`);
  },
  createAppTask(id: string, task: { name: string; schedule: string; command: string; enabled?: boolean; timeoutSec?: number | null }) {
    return apiFetch<ScheduledTask>(`/apps/${id}/tasks`, { method: "POST", body: JSON.stringify(task) });
  },
  updateAppTask(id: string, taskId: string, patch: { name?: string; schedule?: string; command?: string; enabled?: boolean; timeoutSec?: number | null }) {
    return apiFetch<ScheduledTask>(`/apps/${id}/tasks/${taskId}`, { method: "PUT", body: JSON.stringify(patch) });
  },
  deleteAppTask(id: string, taskId: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/tasks/${taskId}`, { method: "DELETE" });
  },
  runAppTask(id: string, taskId: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/tasks/${taskId}/run`, { method: "POST" });
  },
  listAppTaskRuns(id: string, taskId: string) {
    return apiFetch<ScheduledTaskRun[]>(`/apps/${id}/tasks/${taskId}/runs`);
  },
  setAppCredentials(
    id: string,
    creds: { gitToken?: string | null; registry?: { url?: string; user: string; token: string } | { registryId: string } | null },
  ) {
    return apiFetch<{ ok: true }>(`/apps/${id}/credentials`, {
      method: "PUT",
      body: JSON.stringify(creds),
    });
  },
  setAppEnvironment(id: string, environmentId: string) {
    return apiFetch<{ ok: true }>(`/apps/${id}/environment`, {
      method: "PUT",
      body: JSON.stringify({ environmentId }),
    });
  },
  listDomains() {
    return apiFetch<DomainView[]>("/apps/domains");
  },
  diagnoseDomain(id: string, hostname?: string) {
    return apiFetch<DomainDiagnosis>(`/apps/${id}/domains/diagnose`, { method: "POST", body: JSON.stringify(hostname ? { hostname } : {}) });
  },
  retryDomainCertificate(id: string, hostname: string) {
    return apiFetch<RetryCertificateResult>(`/apps/${id}/domains/retry-certificate`, { method: "POST", body: JSON.stringify({ hostname }) });
  },
  setAppDomain(id: string, domain: string | null) {
    return apiFetch<{ ok: true }>(`/apps/${id}/domain`, {
      method: "PUT",
      body: JSON.stringify({ domain }),
    });
  },
  exposeApp(id: string, cfg: { mode: "magic" | "port" | "none" | "custom"; domain?: string }) {
    return apiFetch<Application>(`/apps/${id}/expose`, {
      method: "PUT",
      body: JSON.stringify(cfg),
    });
  },
  setAppDomainOptions(
    id: string,
    opts: { domainRedirect?: "www" | "root" | "both" | null; securityHeaders?: boolean; gzip?: boolean; forwardAuth?: string | null; ipAllowlist?: string[]; cloudflareAop?: boolean; cloudflareAopCa?: string | null; pathPrefix?: string | null; stripPrefix?: boolean; dnsChallenge?: boolean; rateLimit?: { average: number; burst: number; period: "1s" | "1m" | "1h" } | null },
  ) {
    return apiFetch<{ ok: true }>(`/apps/${id}/domain-options`, {
      method: "PUT",
      body: JSON.stringify(opts),
    });
  },
  setDatabaseTags(id: string, tags: string[]) {
    return apiFetch<{ ok: true }>(`/databases/${id}/tags`, {
      method: "PUT",
      body: JSON.stringify({ tags }),
    });
  },
  setDatabaseEnvironment(id: string, environmentId: string) {
    return apiFetch<{ ok: true }>(`/databases/${id}/environment`, {
      method: "PUT",
      body: JSON.stringify({ environmentId }),
    });
  },
  moveDatabaseToServer(id: string, serverId: string) {
    return apiFetch<{ ok: true }>(`/databases/${id}/server`, {
      method: "PUT",
      body: JSON.stringify({ serverId }),
    });
  },

  // ── projects / environments ──
  listProjects() {
    return apiFetch<Project[]>("/projects");
  },
  getProject(id: string) {
    return apiFetch<Project>(`/projects/${id}`);
  },
  /** The settings of the project as one YAML file; no values of variables and other secrets are in it. */
  exportProject(id: string) {
    return apiFetch<{ fileName: string; yaml: string }>(`/projects/${id}/export`);
  },
  /** What applying the file would change. Nothing is written. */
  planProjectFile(input: ProjectFileInput) {
    return apiFetch<ProjectFilePlan>("/project-file/plan", { method: "POST", body: JSON.stringify(input) });
  },
  applyProjectFile(input: ProjectFileInput & { fingerprint: string; delete: string[] }, runKey?: string) {
    return apiFetch<ProjectFileResult>("/project-file/apply", { ...followedBy(runKey), method: "POST", body: JSON.stringify(input) });
  },
  createProject(teamId: string, name: string) {
    return apiFetch<Project>("/projects", { method: "POST", body: JSON.stringify({ teamId, name }) });
  },
  renameProject(id: string, name: string) {
    return apiFetch<Project>(`/projects/${id}`, { method: "PUT", body: JSON.stringify({ name }) });
  },
  deleteProject(id: string) {
    return apiFetch<{ ok: true }>(`/projects/${id}`, { method: "DELETE" });
  },
  /** Move an empty project to another team (409 while it still has apps or databases). */
  moveProject(id: string, teamId: string) {
    return apiFetch<Project>(`/projects/${id}/team`, { method: "PUT", body: JSON.stringify({ teamId }) });
  },
  /** Empty, never-customised "Default" projects in teams the caller owns (the one-time cleanup suggestion). */
  listEmptyDefaultProjects() {
    return apiFetch<EmptyDefaultProject[]>("/projects/empty-defaults");
  },
  removeEmptyDefaultProjects(ids: string[]) {
    return apiFetch<{ removed: string[]; skipped: string[] }>("/projects/empty-defaults/remove", { method: "POST", body: JSON.stringify({ ids }) });
  },
  addEnvironment(projectId: string, name: string) {
    return apiFetch<Project>(`/projects/${projectId}/environments`, { method: "POST", body: JSON.stringify({ name }) });
  },
  deleteEnvironment(envId: string) {
    return apiFetch<{ ok: true }>(`/projects/environments/${envId}`, { method: "DELETE" });
  },
  renameEnvironment(envId: string, name: string) {
    return apiFetch<{ ok: true }>(`/projects/environments/${envId}`, { method: "PUT", body: JSON.stringify({ name }) });
  },
  cloneEnvironment(envId: string, body: { name?: string }) {
    return apiFetch<{ environmentId: string; projectId: string; apps: { cloned: number; failed: string[] }; databases: { cloned: number; failed: string[] }; relinked: number }>(
      `/projects/environments/${envId}/clone`,
      { method: "POST", body: JSON.stringify(body) },
    );
  },

  // ── databases ──
  listDatabases() {
    return apiFetch<Database[]>("/databases");
  },
  getDatabase(id: string) {
    return apiFetch<Database>(`/databases/${id}`);
  },
  createDatabase(input: {
    name: string;
    serverId: string;
    engine: DbEngine;
    version?: string;
    hostPort?: number;
    environmentId?: string;
    passwordFrom?: { providerId: string; remoteKey: string };
  }) {
    return apiFetch<Database>("/databases", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
  provisionDatabase(id: string) {
    return apiFetch<Database>(`/databases/${id}/provision`, { method: "POST" });
  },
  stopDatabase(id: string) {
    return apiFetch<{ ok: true }>(`/databases/${id}/stop`, { method: "POST" });
  },
  resetDatabase(id: string, confirm: string) {
    return apiFetch<Database>(`/databases/${id}/reset`, { method: "POST", body: JSON.stringify({ confirm }) });
  },
  deleteDatabase(id: string, keepVolume = false) {
    return apiFetch<{ ok: true }>(`/databases/${id}${keepVolume ? "?keepVolume=1" : ""}`, { method: "DELETE" });
  },

  // ── database backups ──
  listBackups(dbId: string) {
    return apiFetch<Backup[]>(`/databases/${dbId}/backups`);
  },
  getBackupUsage(dbId: string) {
    return apiFetch<BackupUsage>(`/databases/${dbId}/backup-usage`);
  },
  listRestores(dbId: string) {
    return apiFetch<Restore[]>(`/databases/${dbId}/restores`);
  },
  backupNow(dbId: string) {
    return apiFetch<Backup>(`/databases/${dbId}/backups`, { method: "POST" });
  },
  // Restore-verify drill: prove the latest successful backup actually restores (into a disposable throwaway).
  // Returns the VERIFY attestation; a FAILED status means the drill ran and the backup did not restore.
  verifyLatestBackup(dbId: string) {
    return apiFetch<Restore>(`/databases/${dbId}/backups/verify-latest`, { method: "POST" });
  },
  restoreBackup(dbId: string, backupId: string) {
    return apiFetch<{ ok: true }>(`/databases/${dbId}/backups/${backupId}/restore`, { method: "POST" });
  },
  restoreBackupTo(sourceId: string, backupId: string, targetId: string) {
    return apiFetch<{ ok: true }>(`/databases/${sourceId}/backups/${backupId}/restore-to/${targetId}`, { method: "POST" });
  },
  deleteBackup(dbId: string, backupId: string) {
    return apiFetch<{ ok: true }>(`/databases/${dbId}/backups/${backupId}`, { method: "DELETE" });
  },
  exportDatabaseBackupUrl(dbId: string, backupId: string, expireHours?: number) {
    return apiFetch<{ url: string; expiresAt: string }>(`/databases/${dbId}/backups/${backupId}/export-url`, {
      method: "POST",
      body: JSON.stringify(expireHours ? { expireHours } : {}),
    });
  },
  setBackupConfig(dbId: string, cfg: { enabled: boolean; intervalHours?: number; cron?: string | null; retention?: number; retentionDays?: number | null; maxSizeGb?: number | null; destinationId?: string | null }) {
    return apiFetch<{ ok: true }>(`/databases/${dbId}/backup-config`, {
      method: "PUT",
      body: JSON.stringify(cfg),
    });
  },
  // Arm/disarm the scheduled restore-verify drill (prove the latest backup restores, on a cron/interval).
  // `mode` wins over `enabled`: "default" follows the team.
  setVerifyConfig(dbId: string, cfg: { enabled: boolean; mode?: "default" | "on" | "off"; intervalHours?: number; cron?: string | null }) {
    return apiFetch<{ ok: true }>(`/databases/${dbId}/verify-config`, {
      method: "PUT",
      body: JSON.stringify(cfg),
    });
  },
  getBackupHealth() {
    return apiFetch<BackupHealth>("/backup-health");
  },
  // One answer per database; what is left out stays as each database has it.
  fixBackups(input: { databaseIds: string[]; schedule?: { cron: string | null; intervalHours?: number }; destinationId?: string }) {
    return apiFetch<BackupFixResult[]>("/backup-health/bulk", { method: "POST", body: JSON.stringify(input) });
  },
  getRestoreTest(dbId: string) {
    return apiFetch<RestoreTestSetting>(`/databases/${dbId}/restore-test`);
  },
  listRestoreTestRuns(dbId: string) {
    return apiFetch<RestoreTestRun[]>(`/databases/${dbId}/restore-tests`);
  },
  getRestoreTestRun(dbId: string, runId: string) {
    return apiFetch<RestoreTestDetail>(`/databases/${dbId}/restore-tests/${runId}`);
  },
  listRestoreTests() {
    return apiFetch<TeamRestoreTests[]>("/backup-health/restore-tests");
  },
  setTeamRestoreTests(cfg: { teamId: string; enabled: boolean; cron?: string | null }) {
    return apiFetch<TeamRestoreTests>("/backup-health/restore-tests", { method: "PUT", body: JSON.stringify(cfg) });
  },
  dismissRestoreTestNotice(teamId: string) {
    return apiFetch<{ ok: true }>("/backup-health/restore-tests/dismiss-notice", { method: "POST", body: JSON.stringify({ teamId }) });
  },
  // Scheduled physical base backups (the PITR anchors). Postgres-only; at most once every 6 hours.
  setBaseBackupConfig(dbId: string, cfg: { enabled: boolean; intervalHours?: number; cron?: string | null }) {
    return apiFetch<{ ok: true }>(`/databases/${dbId}/base-backup-config`, {
      method: "PUT",
      body: JSON.stringify(cfg),
    });
  },
  // PITR (Postgres): status + the enable/disable switch. Enable recreates the container with WAL archiving on
  // (a one-time restart) and verifies it end to end; disable drains the un-shipped WAL first. Both are
  // synchronous and can take a minute or more.
  getDatabasePitr(dbId: string) {
    return apiFetch<PitrStatus>(`/databases/${dbId}/pitr`);
  },
  setDatabasePitr(dbId: string, cfg: { enabled: boolean; purgeSpool?: boolean }) {
    return apiFetch<PitrStatus>(`/databases/${dbId}/pitr`, {
      method: "PUT",
      body: JSON.stringify(cfg),
    });
  },
  // Physical base backup (pg_basebackup) — the anchor a PITR recovery replays WAL onto. Long-running.
  baseBackupNow(dbId: string) {
    return apiFetch<{ id: string; status: string }>(`/databases/${dbId}/base-backups`, { method: "POST" });
  },
  // The recoverable window (approximate bounds) and the point-in-time restore itself: ASYNC — the hub answers
  // 202 with the new database + Restore ids and replays in the background; progress is the Restore row (kind
  // PITR, listed under this database) and the new database's status.
  getPitrWindow(dbId: string) {
    return apiFetch<PitrWindow>(`/databases/${dbId}/pitr/window`);
  },
  pitrRestoreToTime(dbId: string, input: { targetTime: string; name?: string; environmentId?: string }) {
    return apiFetch<{ restoreId: string; databaseId: string }>(`/databases/${dbId}/pitr/restore`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
  // ── fleet rollouts ──
  listRollouts(filter: { teamId?: string | null; status?: string } = {}) {
    const qs = new URLSearchParams();
    if (filter.teamId) qs.set("teamId", filter.teamId);
    if (filter.status) qs.set("status", filter.status);
    const q = qs.toString();
    return apiFetch<Rollout[]>(`/rollouts${q ? `?${q}` : ""}`);
  },
  getRollout(id: string) {
    return apiFetch<Rollout>(`/rollouts/${id}`);
  },
  planRollout(input: RolloutCreateInput) {
    return apiFetch<RolloutPlan>("/rollouts/plan", { method: "POST", body: JSON.stringify(input) });
  },
  createRollout(input: RolloutCreateInput) {
    return apiFetch<Rollout>("/rollouts", { method: "POST", body: JSON.stringify(input) });
  },
  haltRollout(id: string) {
    return apiFetch<Rollout>(`/rollouts/${id}/halt`, { method: "POST" });
  },
  resumeRollout(id: string) {
    return apiFetch<Rollout>(`/rollouts/${id}/resume`, { method: "POST" });
  },
  cancelRollout(id: string) {
    return apiFetch<Rollout>(`/rollouts/${id}/cancel`, { method: "POST" });
  },
  rollbackRollout(id: string) {
    return apiFetch<Rollout>(`/rollouts/${id}/rollback`, { method: "POST" });
  },
  bulkSetBackupConfig(databaseIds: string[], cfg: { enabled: boolean; intervalHours?: number; retention?: number }) {
    return apiFetch<{ applied: string[]; skipped: string[] }>(`/fleet/backup-config`, {
      method: "POST",
      body: JSON.stringify({ databaseIds, ...cfg }),
    });
  },

  // ── backup destinations ──
  listDestinations() {
    return apiFetch<BackupDestination[]>("/backup-destinations");
  },
  createDestination(
    input: { teamId: string; name: string; encryptionEnabled?: boolean } & (
      | { type: "S3"; s3Bucket: string; s3Region?: string; s3Endpoint: string; s3AccessKey: string; s3SecretKey: string; s3Prefix?: string }
      | { type: "SFTP"; sftpHost: string; sftpPort: number; sftpUsername: string; sftpPassword?: string; sftpPrivateKey?: string; sftpPath: string; sftpHostKey: string }
    ),
  ) {
    return apiFetch<CreatedDestination>("/backup-destinations", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
  updateDestination(id: string, input: {
    name?: string;
    s3Bucket?: string;
    s3Region?: string | null;
    s3Endpoint?: string;
    s3AccessKey?: string;
    s3SecretKey?: string;
    s3Prefix?: string | null;
    encryptionEnabled?: boolean;
    sftpPassword?: string;
    sftpPrivateKey?: string;
    sftpHostKey?: string;
  }) {
    return apiFetch<BackupDestination>(`/backup-destinations/${id}`, { method: "PUT", body: JSON.stringify(input) });
  },
  /** The SFTP server's host key fingerprint as an online server of the team sees it: to compare, not a verification. */
  readSftpHostKey(input: { teamId: string; host: string; port: number }) {
    return apiFetch<{ fingerprint: string; serverId: string }>("/backup-destinations/sftp-host-key", { method: "POST", body: JSON.stringify(input) });
  },
  // An encrypted destination that still has backups 409s unless discardBackups is true (deleting it destroys the key).
  deleteDestination(id: string, opts?: { discardBackups?: boolean }) {
    return apiFetch<{ ok: true }>(`/backup-destinations/${id}${opts?.discardBackups ? "?discardBackups=true" : ""}`, { method: "DELETE" });
  },
  testDestination(id: string) {
    return apiFetch<DestinationTestResult>(`/backup-destinations/${id}/test`, { method: "POST" });
  },

  // ── API tokens ──
  listSavedViews() {
    return apiFetch<SavedView[]>("/saved-views");
  },
  createSavedView(input: { name: string; status: SavedView["status"]; tags: string[]; teamId?: string }) {
    return apiFetch<SavedView>("/saved-views", { method: "POST", body: JSON.stringify(input) });
  },
  deleteSavedView(id: string) {
    return apiFetch<{ ok: true }>(`/saved-views/${id}`, { method: "DELETE" });
  },
  listApiTokens() {
    return apiFetch<ApiToken[]>("/api-tokens");
  },
  createApiToken(name: string, scopes: ApiTokenScope[], expiresInDays?: number, projectId?: string) {
    return apiFetch<{ token: string; view: ApiToken }>("/api-tokens", {
      method: "POST",
      body: JSON.stringify({ name, scopes, expiresInDays, projectId }),
    });
  },
  listApiTokenUsage(id: string) {
    return apiFetch<ApiTokenUse[]>(`/api-tokens/${encodeURIComponent(id)}/usage`);
  },
  renameApiToken(id: string, name: string) {
    return apiFetch<ApiToken>(`/api-tokens/${id}`, { method: "PATCH", body: JSON.stringify({ name }) });
  },
  /** Scopes can only be taken away from a token, never added. */
  narrowApiToken(id: string, scopes: ApiTokenScope[]) {
    return apiFetch<ApiToken>(`/api-tokens/${id}`, { method: "PATCH", body: JSON.stringify({ scopes }) });
  },
  /** A new secret; with `expiresInDays` also a new expiry (null = never). */
  rotateApiToken(id: string, expiresInDays?: number | null) {
    return apiFetch<{ token: string; view: ApiToken }>(`/api-tokens/${id}/rotate`, { method: "POST", ...(expiresInDays === undefined ? {} : { body: JSON.stringify({ expiresInDays }) }) });
  },
  deleteApiToken(id: string) {
    return apiFetch<{ ok: true }>(`/api-tokens/${id}`, { method: "DELETE" });
  },

  // ── MCP OAuth (consent screen + connected clients) ──
  oauthPreview(query: string) {
    return apiFetch<OAuthConsentPreview>(`/oauth/authorize/preview?${query}`);
  },
  oauthDecision(params: Record<string, string>, decision: { approve: boolean; teamId?: string; scopes?: string[] }) {
    return apiFetch<{ redirectTo: string }>("/oauth/authorize/decision", { method: "POST", body: JSON.stringify({ ...params, ...decision }) });
  },
  listOAuthGrants() {
    return apiFetch<OAuthGrantView[]>("/oauth/grants");
  },
  revokeOAuthGrant(id: string) {
    return apiFetch<{ ok: true }>(`/oauth/grants/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  // ── fleet importer (Coolify / Dokploy / local-docker) ──
  // Store an encrypted, short-lived connection to a source PaaS (the token is never returned/logged).
  importConnect(input: { sourceKind: ImportRemoteKind; teamId: string; baseUrl: string; token: string; scopeLabel?: string }) {
    return apiFetch<ImportSession>("/import/connect", { method: "POST", body: JSON.stringify(input) });
  },
  // Coolify through the agent on the Coolify host: no token, no URL. Reads that host's Coolify database once, read-only.
  importConnectAgent(input: { teamId: string; serverId: string; scopeLabel?: string; sourceTeamRef?: string }) {
    return apiFetch<ImportAgentSession>("/import/connect-agent", { method: "POST", body: JSON.stringify({ sourceKind: "coolify", ...input }) });
  },
  // The owner's own answer to "is this Coolify server that Tugra server" (agent session): a server, null for "not the same", or a reset.
  importHostLink(sessionId: string, input: { coolifyServerUuid: string; serverId: string | null; reset?: boolean }) {
    return apiFetch<{ hostLinks: Record<string, { serverId: string | null }> }>(`/import/sessions/${encodeURIComponent(sessionId)}/host-link`, { method: "PUT", body: JSON.stringify(input) });
  },
  // The owner's Coolify team to Tugra team mapping for an agent session (null = leave that Coolify team out). Replaces the whole map.
  importTeamMap(sessionId: string, teams: Array<{ sourceTeamRef: string; teamId: string | null }>) {
    return apiFetch<{ teamMap: Record<string, string | null> }>(`/import/sessions/${encodeURIComponent(sessionId)}/team-map`, { method: "PUT", body: JSON.stringify({ teams }) });
  },
  // Consent to the sealed read of Coolify's secret values for ONE import session (team owner; the host's name typed). Ends with the import.
  coolifySecretsGrant(input: { serverId: string; confirm: string; importSessionId?: string; classes?: CoolifySecretClass[] | string[]; hours?: number }) {
    return apiFetch<CoolifyHostGrantView>("/coolify-takeover/secrets/grants", { method: "POST", body: JSON.stringify(input) });
  },
  coolifySecretsGrants(teamId: string) {
    return apiFetch<CoolifyHostGrantView[]>(`/coolify-takeover/secrets/grants?teamId=${encodeURIComponent(teamId)}`);
  },
  coolifySecretsRevoke(grantId: string) {
    return apiFetch<CoolifyHostGrantView>(`/coolify-takeover/secrets/grants/${encodeURIComponent(grantId)}`, { method: "DELETE" });
  },
  // Beszel import (dry-run preview, then an apply bound to the reviewed preview's hash). Credentials are stored encrypted for the import only.
  beszelConnect(input: { teamId: string; baseUrl: string; identity: string; password: string; keepCredentials?: boolean }) {
    return apiFetch<BeszelConnectResult>("/import/beszel/connect", { method: "POST", body: JSON.stringify(input) });
  },
  beszelSessions() {
    return apiFetch<BeszelSavedConnection[]>("/import/beszel/sessions");
  },
  beszelPreview(input: { sessionId: string; serverOverrides?: Record<string, string | null> }) {
    return apiFetch<BeszelPreview>("/import/beszel/preview", { method: "POST", body: JSON.stringify(input) });
  },
  beszelApply(input: BeszelApplyInput, runKey?: string) {
    return apiFetch<BeszelApplyResult>("/import/beszel/apply", { ...followedBy(runKey), method: "POST", body: JSON.stringify(input) });
  },
  beszelDisconnect(sessionId: string) {
    return apiFetch<void>(`/import/beszel/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  },
  // Import from the project file of another platform. The hub reads the files on each call and stores none of them.
  previewPlatformFile(input: PlatformFileInput) {
    return apiFetch<PlatformFilePreview>("/import/platform-file/preview", { method: "POST", body: JSON.stringify(input) });
  },
  applyPlatformFile(input: PlatformFileInput & { apps: string[]; databases: string[] }, runKey?: string) {
    return apiFetch<PlatformFileResult>("/import/platform-file/apply", { ...followedBy(runKey), method: "POST", body: JSON.stringify(input) });
  },
  // The connection test: checks a pasted token (team, counts, read:sensitive) without storing anything.
  importTest(input: { sourceKind: ImportRemoteKind; teamId: string; baseUrl: string; token: string }) {
    return apiFetch<ImportTestResult>("/import/test", { method: "POST", body: JSON.stringify(input) });
  },
  // The hub's public egress IP for the wizard ("add this to the source's Allowed IPs"); `ip: null` = unknown, never guessed.
  importEgressIp() {
    return apiFetch<ImportEgressIp>("/import/egress-ip");
  },
  // Dry-run preview (secret-free) — local server to adopt, or a connected remote session.
  importPlan(input: { sourceKind: "local-docker"; serverId: string } | { sourceKind: ImportRemoteKind; sessionId: string; dbDataModes?: Record<string, "volume"> }) {
    return apiFetch<ImportPlan>("/import/plan", { method: "POST", body: JSON.stringify(input) });
  },
  // Apply a reviewed plan (planHash binds it to that exact preview). A remote apply may carry an editable mapping
  // (+ the mappingHash resolve returned for exactly it); the hub echoes `mappingApplied`, so a caller can catch a
  // hub that silently ignored the mapping (the review step does).
  importApply(
    input:
      | { sourceKind: "local-docker"; serverId: string; planHash: string }
      | {
          sourceKind: ImportRemoteKind;
          sessionId: string;
          targetServerId: string;
          environmentId?: string;
          planHash: string;
          acks?: ImportAck[];
          serviceChoices?: Record<string, ImportServiceChoice>;
          mapping?: ImportMappingDoc;
          mappingHash?: string;
          reconcile?: boolean;
          ignoreStoredMapping?: boolean;
          saveMapping?: boolean;
          dbDataModes?: Record<string, "volume">;
          /** Multi-host placement: source server ref to Tugra server id (same team as `targetServerId`, which stays the default). */
          serverMap?: Record<string, string>;
        },
  ) {
    return apiFetch<{ opId: string; mappingApplied?: boolean }>("/import/apply", { method: "POST", body: JSON.stringify(input) });
  },
  // Authoritative mapping preview: effective names/placement, every conflict, and the mappingHash apply must carry.
  importResolve(input: { sessionId: string; sourceKind: ImportRemoteKind; planHash: string; targetServerId: string; environmentId?: string; reconcile?: boolean; acks?: ImportAck[]; dbDataModes?: Record<string, "volume">; serverMap?: Record<string, string>; mapping: ImportMappingDoc }) {
    return apiFetch<ImportResolved>("/import/mapping/resolve", { method: "POST", body: JSON.stringify(input) });
  },
  /** End an import session now ("Start over"): the stored token can no longer be used. */
  importRevoke(sessionId: string) {
    return apiFetch<{ ok: true }>(`/import/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  },
  importMappingGet(sessionId: string) {
    return apiFetch<ImportStoredMapping>(`/import/sessions/${encodeURIComponent(sessionId)}/mapping`);
  },
  importMappingPut(sessionId: string, input: { mapping: ImportMappingDoc; label?: string; expectedVersion?: number }) {
    return apiFetch<{ ok: true; version: number; mappingHash: string }>(`/import/sessions/${encodeURIComponent(sessionId)}/mapping`, { method: "PUT", body: JSON.stringify(input) });
  },
  importMappingDelete(sessionId: string) {
    return apiFetch<{ ok: true; deleted: boolean }>(`/import/sessions/${encodeURIComponent(sessionId)}/mapping`, { method: "DELETE" });
  },
  // Resolve how each git app of the connected source would be linked on the target server's team (read-only).
  importGitLinks(input: { sessionId: string; targetServerId: string }) {
    return apiFetch<ImportGitLinksView>("/import/git-links", { method: "POST", body: JSON.stringify(input) });
  },
  // After an import: link the created apps that a connected source now covers (choices pick a source for ambiguous apps).
  relinkImportGit(opId: string, choices?: Record<string, string>) {
    return apiFetch<{ results: ImportRelinkResult[]; linked: number }>(`/import/operations/${encodeURIComponent(opId)}/git-links/relink`, { method: "POST", body: JSON.stringify(choices && Object.keys(choices).length ? { choices } : {}) });
  },
  // Preview the SERVICE import (read-only, secret-free): per service its verdict, members, variable names, volumes, domains.
  previewImportServices(input: { sessionId: string; sourceKind?: ImportRemoteKind; choices?: Record<string, ImportServiceChoice>; /** Only these stacks (plan itemRefs) are read and answered. */ itemRefs?: string[] }) {
    return apiFetch<{ services: ImportServicePreview[] }>("/import/services/preview", { method: "POST", body: JSON.stringify(input) });
  },
  // Settings the source can carry (notification channels, variables, storages, tasks, cleanup, tags, members): read-only, secret-free preview + apply.
  importSettingsPreview(input: { sessionId: string; sourceKind?: ImportRemoteKind; opId?: string; teamId?: string }) {
    return apiFetch<SettingsPreview>("/import/settings/preview", { method: "POST", body: JSON.stringify(input) });
  },
  importSettingsApply(input: SettingsApplyBody, runKey?: string) {
    return apiFetch<SettingsApplyResult>("/import/settings/apply", { ...followedBy(runKey), method: "POST", body: JSON.stringify(input) });
  },
  getImportOperation(opId: string) {
    return apiFetch<ImportOperation>(`/import/operations/${encodeURIComponent(opId)}`);
  },
  cancelImport(opId: string) {
    return apiFetch<ImportOperation>(`/import/operations/${encodeURIComponent(opId)}/cancel`, { method: "POST" });
  },
  rollbackImport(opId: string) {
    return apiFetch<ImportOperation>(`/import/operations/${encodeURIComponent(opId)}/rollback`, { method: "POST" });
  },
  // ── post-import: SSL/DNS cutover (Cloudflare-managed hosts are flipped by the hub; manual DNS gets copy-paste records) ──
  getCutover(opId: string) {
    return apiFetch<CutoverView>(`${cutoverBase(opId)}`);
  },
  cutoverInit(opId: string, body: { dnsCredentialId?: string } = {}) {
    return cutoverPost<CutoverView>(opId, "/init", body);
  },
  cutoverCertPrepare(opId: string, body: { hostnames?: string[]; challenge: "dns01" | "http01" }) {
    return cutoverPost<{ blocked: Array<{ hostname: string; reason: string }>; view: CutoverView }>(opId, "/cert-prepare", body);
  },
  cutoverCheck(opId: string, body: { hostnames?: string[]; probeVia?: "hub" | "agent"; healthPath?: string } = {}) {
    return cutoverPost<CutoverView>(opId, "/check", body);
  },
  cutoverTtl(opId: string, body: { hostnames?: string[]; ttl?: number } = {}) {
    return cutoverPost<{ guidance: CutoverTtlGuidance[]; view: CutoverView }>(opId, "/ttl", body);
  },
  getCutoverFlipPlan(opId: string, q: CutoverFlipPlanQuery = {}) {
    const p = new URLSearchParams();
    if (q.hostnames && q.hostnames.length > 0) p.set("hostnames", q.hostnames.join(","));
    if (q.targetTtl !== undefined) p.set("targetTtl", String(q.targetTtl));
    if (q.keepProxied !== undefined) p.set("keepProxied", q.keepProxied ? "true" : "false");
    const qs = p.toString();
    return apiFetch<CutoverFlipPlan>(`${cutoverBase(opId)}/flip-plan${qs ? `?${qs}` : ""}`);
  },
  cutoverFlip(opId: string, body: CutoverFlipInput) {
    return cutoverPost<{ runId: string; planHash: string; queued: boolean }>(opId, "/flip", body);
  },
  cutoverCancel(opId: string) {
    return cutoverPost<CutoverView>(opId, "/cancel");
  },
  cutoverFinalize(opId: string, body: { hostnames?: string[] } = {}) {
    return cutoverPost<CutoverView>(opId, "/finalize", body);
  },
  cutoverRevert(opId: string, body: { hostnames: string[]; force?: boolean; acknowledgeDataLoss: true }) {
    return cutoverPost<CutoverView>(opId, "/revert", body);
  },
  cutoverFixCounterpart(opId: string, body: { applicationId: string; direction: "root" | "www" }) {
    return cutoverPost<CutoverView>(opId, "/fix-counterpart", body);
  },
  cutoverExclude(opId: string, body: { hostnames: string[]; excluded: boolean }) {
    return cutoverPost<CutoverView>(opId, "/exclude", body);
  },
  cutoverSeedCerts(opId: string, body: { serverId?: string; acknowledgeProxyRestart: boolean }) {
    return cutoverPost<{ applied: number; view: CutoverView }>(opId, "/seed-certs", body);
  },

  // ── post-import: database-data migration (one-liner pasted on the source host) ──
  // Read-only state + a command TEMPLATE (never the live token); the live command is returned once by mint.
  getMigrateCommand(opId: string) {
    return apiFetch<MigrateCommand>(`/import/operations/${encodeURIComponent(opId)}/migrate-command`);
  },
  // Mint (or rotate) the one-time migration token; the full command is shown ONCE and the token is hashed at rest.
  mintMigrationToken(opId: string) {
    return apiFetch<MintedMigrationToken>(`/import/operations/${encodeURIComponent(opId)}/migration-token`, { method: "POST" });
  },
  reissueMigrationToken(opId: string) {
    return apiFetch<MintedMigrationToken>(`/import/operations/${encodeURIComponent(opId)}/migration-token/reissue`, { method: "POST" });
  },
  // ── post-import: streamed volume data (progress, dry-run inventory, abort / reset / explicit exclusion) ──
  getOpVolumes(opId: string) {
    return apiFetch<OpVolumes>(`/import/operations/${encodeURIComponent(opId)}/volumes`);
  },
  abortOpVolume(opId: string, itemRef: string) {
    return apiFetch<{ state: string }>(`/import/operations/${encodeURIComponent(opId)}/volumes/${encodeURIComponent(itemRef)}/abort`, { method: "POST" });
  },
  resetOpVolume(opId: string, itemRef: string) {
    return apiFetch<{ state: string; attempt?: number }>(`/import/operations/${encodeURIComponent(opId)}/volumes/${encodeURIComponent(itemRef)}/reset`, { method: "POST" });
  },
  diskCheckOpVolume(opId: string, itemRef: string, rawBytes?: number) {
    return apiFetch<VxDiskVerdict>(`/import/operations/${encodeURIComponent(opId)}/volumes/${encodeURIComponent(itemRef)}/disk-check`, { method: "POST", body: JSON.stringify(rawBytes === undefined ? {} : { rawBytes }) });
  },
  excludeOpVolume(opId: string, itemRef: string, reason?: string) {
    return apiFetch<{ itemRef: string; excluded: boolean }>(`/import/operations/${encodeURIComponent(opId)}/volumes/${encodeURIComponent(itemRef)}/exclude`, { method: "POST", body: JSON.stringify({ acknowledge: true, ...(reason ? { reason } : {}) }) });
  },
  includeOpVolume(opId: string, itemRef: string) {
    return apiFetch<{ itemRef: string; excluded: boolean }>(`/import/operations/${encodeURIComponent(opId)}/volumes/${encodeURIComponent(itemRef)}/include`, { method: "POST" });
  },
  // ── post-import: env remap (point migrated apps at their new Tugra databases) ──
  remapEnvPlan(opId: string) {
    return apiFetch<ImportRemapPlan>(`/import/operations/${encodeURIComponent(opId)}/remap-env/plan`);
  },
  remapEnvApply(opId: string, confirmToken: string) {
    return apiFetch<ImportRemapResult>(`/import/operations/${encodeURIComponent(opId)}/remap-env`, { method: "POST", body: JSON.stringify({ confirmToken }) });
  },
  remapEnvUndo(opId: string) {
    return apiFetch<ImportRemapResult>(`/import/operations/${encodeURIComponent(opId)}/remap-env/undo`, { method: "POST" });
  },

  // ── object (S3/MinIO) migration: mc mirror run by the target server's agent. No response carries a credential. ──
  listObjectMigrations(teamId?: string) {
    return apiFetch<ObjectMigrationView[]>(`/object-migrations${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  },
  getObjectMigration(id: string) {
    return apiFetch<ObjectMigrationView>(`/object-migrations/${encodeURIComponent(id)}`);
  },
  createObjectMigration(input: CreateObjectMigrationInput) {
    return apiFetch<ObjectMigrationView>("/object-migrations", { method: "POST", body: JSON.stringify(input) });
  },
  preflightObjectMigration(id: string, keepVersions?: boolean) {
    return apiFetch<ObjectMigrationView>(`/object-migrations/${encodeURIComponent(id)}/preflight`, { method: "POST", ...(keepVersions === undefined ? {} : { body: JSON.stringify({ keepVersions }) }) });
  },
  setObjectMigrationBuckets(id: string, buckets: Array<{ srcBucket: string; dstBucket?: string; selected: boolean; exclude?: string[] }>) {
    return apiFetch<ObjectMigrationView>(`/object-migrations/${encodeURIComponent(id)}/buckets`, { method: "PUT", body: JSON.stringify({ buckets }) });
  },
  startObjectMigration(id: string, input: StartObjectMigrationInput) {
    return apiFetch<ObjectMigrationView>(`/object-migrations/${encodeURIComponent(id)}/start`, { method: "POST", body: JSON.stringify(input) });
  },
  verifyObjectMigration(id: string) {
    return apiFetch<ObjectMigrationView>(`/object-migrations/${encodeURIComponent(id)}/verify`, { method: "POST" });
  },
  verifyObjectMigrationContent(id: string) {
    return apiFetch<ObjectMigrationView>(`/object-migrations/${encodeURIComponent(id)}/verify-content`, { method: "POST" });
  },
  carryObjectMigrationConfig(id: string) {
    return apiFetch<ObjectMigrationView>(`/object-migrations/${encodeURIComponent(id)}/carry-config`, { method: "POST" });
  },
  checkObjectMigrationIam(id: string) {
    return apiFetch<ObjectMigrationView>(`/object-migrations/${encodeURIComponent(id)}/iam/check`, { method: "POST" });
  },
  moveObjectMigrationIam(id: string, overwriteExisting: boolean) {
    return apiFetch<ObjectMigrationView>(`/object-migrations/${encodeURIComponent(id)}/iam/move`, { method: "POST", body: JSON.stringify({ overwriteExisting }) });
  },
  cancelObjectMigration(id: string) {
    return apiFetch<ObjectMigrationView>(`/object-migrations/${encodeURIComponent(id)}/cancel`, { method: "POST" });
  },
  deleteObjectMigration(id: string) {
    return apiFetch<{ ok: true }>(`/object-migrations/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  // ── object-storage backups: nightly encrypted incremental copy of app-backed MinIO buckets (no response carries a credential) ──
  listObjectBackups(teamId?: string) {
    return apiFetch<ObkPolicyView[]>(`/object-backups${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  },
  getObjectBackup(id: string) {
    return apiFetch<ObkPolicyView>(`/object-backups/${encodeURIComponent(id)}`);
  },
  listObjectBackupSources(teamId?: string) {
    return apiFetch<ObkSourceCandidate[]>(`/object-backups/sources${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  },
  listObjectBackupSourceBuckets(input: { appId: string; sourcePort: number; sourceService?: string | null }) {
    return apiFetch<ObkSourceBuckets>("/object-backups/sources/buckets", { method: "POST", body: JSON.stringify(input) });
  },
  createObjectBackup(input: ObkPolicyInput & { appId: string }) {
    return apiFetch<ObkPolicyView>("/object-backups", { method: "POST", body: JSON.stringify(input) });
  },
  updateObjectBackup(id: string, input: Partial<ObkPolicyInput>) {
    return apiFetch<ObkPolicyView>(`/object-backups/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(input) });
  },
  deleteObjectBackup(id: string) {
    return apiFetch<{ ok: true }>(`/object-backups/${encodeURIComponent(id)}`, { method: "DELETE" });
  },
  runObjectBackup(id: string) {
    return apiFetch<ObkRunView>(`/object-backups/${encodeURIComponent(id)}/run`, { method: "POST" });
  },
  listObjectBackupRuns(id: string) {
    return apiFetch<ObkRunView[]>(`/object-backups/${encodeURIComponent(id)}/runs`);
  },
  restoreObjectBackup(id: string, input: ObkRestoreInput) {
    return apiFetch<ObkRunView>(`/object-backups/${encodeURIComponent(id)}/restore`, { method: "POST", body: JSON.stringify(input) });
  },

  // ── P7 guided migration runs (Coolify -> Tugra orchestrator; secret-free views, codes + params only) ──
  listMigrationRuns(filter: { teamId?: string | null; status?: MigrationRunStatus; active?: boolean; campaign?: string; sessionId?: string; limit?: number } = {}) {
    const p = new URLSearchParams();
    if (filter.teamId) p.set("teamId", filter.teamId);
    if (filter.status) p.set("status", filter.status);
    if (filter.active !== undefined) p.set("active", String(filter.active));
    if (filter.campaign) p.set("campaign", filter.campaign);
    if (filter.sessionId) p.set("sessionId", filter.sessionId);
    if (filter.limit) p.set("limit", String(filter.limit));
    const q = p.toString();
    return apiFetch<MigrationRunSummary[]>(`/migration-runs${q ? `?${q}` : ""}`);
  },
  getMigrationRun(id: string) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}`);
  },
  getMigrationRunEvents(id: string, afterSeq = 0, limit = 200) {
    return apiFetch<MigrationRunEventsPage>(`/migration-runs/${encodeURIComponent(id)}/events?afterSeq=${afterSeq}&limit=${limit}`);
  },
  /** `start: true`: the hub starts the run in the same request; a start it refuses comes back as `startError` with the created run. */
  createMigrationRun(input: MigrationRunCreateInput & { start?: boolean }) {
    return apiFetch<MigrationRunView & { startError?: string }>("/migration-runs", { method: "POST", body: JSON.stringify(input) });
  },
  // ── Coolify hub takeover: placement per source server and the campaign of runs it becomes (lane E) ──
  campaignPlacement(sessionId: string, planHash: string, dbDataModes?: Record<string, "volume">) {
    const q = new URLSearchParams({ sessionId, planHash, ...(dbDataModes && Object.keys(dbDataModes).length ? { dbDataModes: JSON.stringify(dbDataModes) } : {}) });
    return apiFetch<{ planHash: string; views: SourceServerPlacementView[] }>(`/migration-campaigns/placement?${q.toString()}`);
  },
  planCampaign(body: Pick<CampaignCreateBody, "sessionId" | "planHash" | "placements" | "rebuild" | "dbDataModes" | "scope">) {
    return apiFetch<CampaignPreview>("/migration-campaigns/plan", { method: "POST", body: JSON.stringify(body) });
  },
  createCampaign(body: CampaignCreateBody) {
    return apiFetch<CampaignCreated>("/migration-campaigns", { method: "POST", body: JSON.stringify(body) });
  },
  listCampaigns(teamId: string) {
    return apiFetch<CampaignView[]>(`/migration-campaigns?teamId=${encodeURIComponent(teamId)}`);
  },
  getCampaign(id: string) {
    return apiFetch<CampaignView>(`/migration-campaigns/${encodeURIComponent(id)}`);
  },
  cancelCampaign(id: string) {
    return apiFetch<CampaignView>(`/migration-campaigns/${encodeURIComponent(id)}/cancel`, { method: "POST" });
  },
  /** "Start all": the hub starts each queued run in wave order and goes on by itself while the earlier waves are safe. */
  startCampaign(id: string) {
    return apiFetch<CampaignView>(`/migration-campaigns/${encodeURIComponent(id)}/start`, { method: "POST" });
  },
  /** Stop starting new servers; runs already started keep going. */
  /** "Make a new run for <server>": the server's run was aborted or given back; a new one is made, queued for its turn. */
  remakeCampaignServer(id: string, sourceServerRef: string) {
    return apiFetch<CampaignView>(`/migration-campaigns/${encodeURIComponent(id)}/remake-server`, { method: "POST", body: JSON.stringify({ sourceServerRef }) });
  },
  /** "Leave <server> on Coolify and go on". */
  leaveCampaignServer(id: string, sourceServerRef: string) {
    return apiFetch<CampaignView>(`/migration-campaigns/${encodeURIComponent(id)}/leave-server`, { method: "POST", body: JSON.stringify({ sourceServerRef }) });
  },
  /** "Reconnect all servers": every open run whose read access to Coolify ended reads through a new session. */
  reconnectCampaign(id: string) {
    return apiFetch<CampaignView & { reconnected: number; failed: Array<{ runId: string; code: string }> }>(`/migration-campaigns/${encodeURIComponent(id)}/reconnect`, { method: "POST" });
  },
  pauseCampaign(id: string) {
    return apiFetch<CampaignView>(`/migration-campaigns/${encodeURIComponent(id)}/pause`, { method: "POST" });
  },
  // ── Coolify hub takeover: guided "Move off Coolify" progress and the consent to read secrets ──
  coolifyMoveStatus(teamId: string) {
    return apiFetch<MoveOffStatusView>(`/coolify-move/status?teamId=${encodeURIComponent(teamId)}`);
  },
  // ── Coolify hub takeover: take a server over in place (lane F) ──
  planInPlace(body: { serverId: string; opId: string; rebuild?: string[] }) {
    return apiFetch<TakeoverView>("/coolify-inplace/plan", { method: "POST", body: JSON.stringify({ ...body, rebuild: body.rebuild ?? [] }) });
  },
  listInPlace(serverId: string) {
    return apiFetch<TakeoverView[]>(`/coolify-inplace?serverId=${encodeURIComponent(serverId)}`);
  },
  getInPlace(id: string) {
    return apiFetch<TakeoverView>(`/coolify-inplace/${encodeURIComponent(id)}`);
  },
  testInPlace(id: string) {
    return apiFetch<TakeoverView>(`/coolify-inplace/${encodeURIComponent(id)}/test`, { method: "POST" });
  },
  swapInPlace(id: string, confirm: string) {
    return apiFetch<TakeoverView>(`/coolify-inplace/${encodeURIComponent(id)}/swap`, { method: "POST", body: JSON.stringify({ confirm }) });
  },
  verifyInPlace(id: string) {
    return apiFetch<TakeoverView>(`/coolify-inplace/${encodeURIComponent(id)}/verify`, { method: "POST" });
  },
  giveBackInPlace(id: string, confirm: string) {
    return apiFetch<TakeoverView>(`/coolify-inplace/${encodeURIComponent(id)}/give-back`, { method: "POST", body: JSON.stringify({ confirm }) });
  },
  /** The environment integrity of the imported apps of one server against their own Coolify containers: names and classes only. */
  envIntegrityServer(serverId: string) {
    return apiFetch<EnvIntegrityReport>(`/coolify-move/env-integrity?serverId=${encodeURIComponent(serverId)}`);
  },
  /** The same for every in-place server of a campaign. */
  envIntegrityCampaign(campaignId: string) {
    return apiFetch<EnvIntegrityCampaignReport>(`/coolify-move/env-integrity?campaignId=${encodeURIComponent(campaignId)}`);
  },
  /** Set one app's foreign and differing variables back to the values of its own Coolify container (owner only); the answer is the app's check afterwards. */
  repairEnvInPlace(id: string, itemRef: string) {
    return apiFetch<EnvRepairResult>(`/coolify-inplace/${encodeURIComponent(id)}/env-repair`, { method: "POST", body: JSON.stringify({ itemRef }) });
  },
  /** The takeover a guided run carries (null until the run planned one): per app, the image was reused or the app was rebuilt and verified. */
  async getRunInPlace(runId: string): Promise<RunInPlaceView | null> {
    try {
      return await apiFetch<RunInPlaceView>(`/coolify-inplace/run/${encodeURIComponent(runId)}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  },
  getMigrationRunVerification(id: string) {
    return apiFetch<VerificationView>(`/migration-runs/${encodeURIComponent(id)}/verification`);
  },
  getMigrationRunSnapshot(id: string) {
    return apiFetch<SnapshotView>(`/migration-runs/${encodeURIComponent(id)}/snapshot`);
  },
  planMigrationRunSnapshot(id: string, body: { destinationId: string | null; skip?: boolean }) {
    return apiFetch<SnapshotView>(`/migration-runs/${encodeURIComponent(id)}/snapshot`, { method: "POST", body: JSON.stringify(body) });
  },
  captureMigrationRunSnapshot(id: string) {
    return apiFetch<SnapshotView>(`/migration-runs/${encodeURIComponent(id)}/snapshot/capture`, { method: "POST" });
  },
  restoreMigrationRunSnapshot(id: string, itemId: string) {
    return apiFetch<SnapshotView>(`/migration-runs/${encodeURIComponent(id)}/snapshot/restore`, { method: "POST", body: JSON.stringify({ itemId }) });
  },
  runMigrationRunVerification(id: string, paths: string[] = []) {
    return apiFetch<VerificationView>(`/migration-runs/${encodeURIComponent(id)}/verification`, { method: "POST", body: JSON.stringify({ paths }) });
  },
  /** QUEUED -> RUNNING; on a DRY_RUN_DONE run it promotes and returns a NEW run (its id differs). */
  startMigrationRun(id: string, body: { sessionId?: string } = {}) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/start`, { method: "POST", body: JSON.stringify(body) });
  },
  approveMigrationRunStep(id: string, key: MigrationRunStepKey, body: MigrationRunApproveInput) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/steps/${key}/approve`, { method: "POST", body: JSON.stringify(body) });
  },
  retryMigrationRunStep(id: string, key: MigrationRunStepKey) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/steps/${key}/retry`, { method: "POST", body: JSON.stringify({}) });
  },
  skipMigrationRunStep(id: string, key: MigrationRunStepKey, body: { reason?: string } = {}) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/steps/${key}/skip`, { method: "POST", body: JSON.stringify(body) });
  },
  attestMigrationRunStep(id: string, key: MigrationRunStepKey, body: { checkId: string; subject?: string; note?: string }) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/steps/${key}/evidence`, { method: "POST", body: JSON.stringify(body) });
  },
  attachMigrationRunStep(id: string, key: MigrationRunStepKey, body: { kind: "object-migration"; resourceId: string }) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/steps/${key}/attach`, { method: "POST", body: JSON.stringify(body) });
  },
  /** Mints (or reissues) the migrator token; the command carrying it is returned ONCE. */
  migrationRunCommand(id: string, key: MigrationRunStepKey, body: { reissue?: boolean; kind?: MigrationRunCommandKind } = {}) {
    return apiFetch<MigrationRunCommandResult>(`/migration-runs/${encodeURIComponent(id)}/steps/${key}/command`, { method: "POST", body: JSON.stringify(body) });
  },
  setMigrationRunInputs(id: string, body: MigrationRunInputsRequest) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/inputs`, { method: "POST", body: JSON.stringify(body) });
  },
  pauseMigrationRun(id: string) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/pause`, { method: "POST" });
  },
  resumeMigrationRun(id: string) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/resume`, { method: "POST" });
  },
  abortMigrationRun(id: string, body: { confirmName: string }) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/abort`, { method: "POST", body: JSON.stringify(body) });
  },
  cleanupMigrationRun(id: string, body: { confirmName: string; includeData?: boolean; dataConfirmNames?: string[] }) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/cleanup`, { method: "POST", body: JSON.stringify(body) });
  },
  reverseMigrationRun(id: string, body: { confirmName: string; acknowledgeDataLoss: true }) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/reverse`, { method: "POST", body: JSON.stringify(body) });
  },
  decommissionMigrationRun(id: string, body: { confirmName: string }) {
    return apiFetch<MigrationRunView>(`/migration-runs/${encodeURIComponent(id)}/decommission`, { method: "POST", body: JSON.stringify(body) });
  },
  /** Give the run a live source session again: re-enter the source token (never returned), or `{ agent: true }` to reconnect through the agent on the Coolify host (no token). */
  migrationRunSourceSession(id: string, body: { token: string } | { agent: true }) {
    return apiFetch<{ sessionId: string; expiresAt: string }>(`/migration-runs/${encodeURIComponent(id)}/source-session`, { method: "POST", body: JSON.stringify(body) });
  },
  /** A finished dry run: the source servers without an online agent (what its promotion refuses on). `unverified` while the session ended or the source cannot be read. */
  getMigrationRunSourceAgents(id: string, sessionId?: string) {
    return apiFetch<{ gaps: SourceAgentGap[]; unverified: boolean }>(`/migration-runs/${encodeURIComponent(id)}/source-agents${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`);
  },
  /** Does the owner's consent for secret values stand for the import session this run reads through (or the renewed one a promotion would use)? Classes only. */
  getMigrationRunSecretsConsent(id: string, sessionId?: string) {
    return apiFetch<MigrationRunSecretsConsent>(`/migration-runs/${encodeURIComponent(id)}/secrets-consent${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`);
  },
  getMigrationRunSafetyHints(id: string) {
    return apiFetch<MigrationRunSafetyHints>(`/migration-runs/${encodeURIComponent(id)}/safety-hints`);
  },
  /** Record (or, with `digest: null`, remove) the digest the SOURCE runs for a floating image. */
  setMigrationRunImagePins(id: string, body: { pins: Array<{ image: string; scope?: string; digest: string | null; evidence?: "operator-attested" | "host-loop-reported" }> }) {
    return apiFetch<MigrationRunSafetyHints>(`/migration-runs/${encodeURIComponent(id)}/image-pins`, { method: "PUT", body: JSON.stringify(body) });
  },
  /** Mark an app a job runner (held until after the cutover) or a web app; `role: null` removes the mark. */
  setMigrationRunWorkerMarks(id: string, body: { marks: Array<{ itemRef: string; role: "job-runner" | "web" | null }> }) {
    return apiFetch<MigrationRunSafetyHints>(`/migration-runs/${encodeURIComponent(id)}/worker-marks`, { method: "PUT", body: JSON.stringify(body) });
  },
  /** Accept (or take back) warnings of a finished dry run; the promoted run reads them from it. */
  setMigrationRunWarningAcks(id: string, body: { acks: Array<{ key: string; accepted: boolean }> }) {
    return apiFetch<MigrationRunSafetyHints>(`/migration-runs/${encodeURIComponent(id)}/warning-acks`, { method: "PUT", body: JSON.stringify(body) });
  },
  /** Pin (or, with `ref: null`, unpin) floating members of the compose stacks a finished dry run lists. */
  setMigrationRunServicePins(id: string, body: { pins: Array<{ itemRef: string; member: string; ref: string | null }> }) {
    return apiFetch<MigrationRunSafetyHints>(`/migration-runs/${encodeURIComponent(id)}/service-pins`, { method: "PUT", body: JSON.stringify(body) });
  },
  /** Tick (`keep: true`, the default) or untick "keep the exact image" per app, database or stack of the run. */
  setMigrationRunExactImages(id: string, body: { items: Array<{ itemRef: string; keep: boolean }> }) {
    return apiFetch<MigrationRunSafetyHints>(`/migration-runs/${encodeURIComponent(id)}/exact-images`, { method: "PUT", body: JSON.stringify(body) });
  },
  getMigrationRunReport(id: string) {
    return apiFetch<MigrationRunReport>(`/migration-runs/${encodeURIComponent(id)}/report`);
  },

  // ── shared variables (a team's, a project's or an environment's) ──
  listSharedVars(teamId: string, scope: VariableScope = {}) {
    return apiFetch<SharedVariable[]>(`/shared-variables?${new URLSearchParams({ teamId, ...scope })}`);
  },
  setSharedVar(teamId: string, key: string, value: string, scope: VariableScope = {}, writeOnly?: boolean) {
    return apiFetch<SharedVariable>("/shared-variables", {
      method: "POST",
      body: JSON.stringify({ teamId, key, value, ...scope, ...(writeOnly === undefined ? {} : { writeOnly }) }),
    });
  },
  getVariableRotation(teamId: string) {
    return apiFetch<VariableRotation>(`/variable-rotation?${new URLSearchParams({ teamId })}`);
  },
  deleteSharedVar(id: string) {
    return apiFetch<{ ok: true }>(`/shared-variables/${id}`, { method: "DELETE" });
  },
};

/** `POST /migration-campaigns/plan`: what each source server offers, and (when the placement is accepted) the runs it would create. */
export interface CampaignPreview {
  planHash: string;
  views: SourceServerPlacementView[];
  runs: CampaignRunPlan[] | null;
  /** The same runs per Tugra team (one campaign each). Absent from an older hub. */
  teams?: CampaignTeamPlan[] | null;
  failure: { code: string; ref?: string; withRef?: string; reason?: string } | null;
  /** Apps of one server that use a database or service of another server the campaign moves at another time. Absent from an older hub. */
  links?: Array<{ itemRef: string; name: string; serverRef: string; usesRef: string; usesName: string; usesServerRef: string }>;
}
