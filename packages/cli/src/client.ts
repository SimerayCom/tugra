/** A row from a list endpoint (we render a subset of columns; the full object flows through `--json`). */
export type Row = Record<string, unknown>;

/** The hub's public version descriptor (GET /version). */
export interface HubVersion {
  version: string;
  protocol: number;
  channel: string;
  commit: string;
  edition: string;
}

/** The subset of GET /apps/:id/labels the CLI reads (the full object flows through `--json`). */
export interface AppLabelsView {
  engine: string;
  editable: boolean;
  tugra: { scope: string; key: string; value: string | null; masked: boolean; purpose: string }[];
  custom: { key: string; value: string }[];
  fromDockerOptions: { key: string; value: string }[];
  [k: string]: unknown;
}

/** The subset of a deployment row the CLI reads (the full object flows through `--json`). */
export interface DeploymentShape {
  id: string;
  status: "QUEUED" | "RUNNING" | "SUCCESS" | "FAILED" | "CANCELLED";
  [k: string]: unknown;
}
export interface DeploymentFailureShape {
  code: string | null;
  certain: boolean;
  variable: string | null;
  excerpt: { line: number | null; text: string }[];
  serving: string;
  [k: string]: unknown;
}

/** The subset of GET /apps/:id the domain and certificate commands read. */
export interface AppDomainsView {
  name: string;
  domain: string | null;
  extraDomains: string[];
  certType: string | null;
  hasCustomCert: boolean;
  certDomains: string[];
  certNotAfter: string | null;
}
export interface ServiceDomainRow {
  service: string;
  hostname: string;
  port: number;
}

/** The subset of GET /import/operations/:opId/volumes the CLI reads (the full object flows through `--json`). */
export interface ImportVolumesView {
  enabled: boolean;
  tokenExpiresAt: string | null;
  volumes: {
    itemRef: string;
    resourceName: string | null;
    state: string;
    phase: string | null;
    partsDone: number;
    rawBytesDone: number;
    rawBytesTotal: number | null;
    bps: number | null;
    etaSec: number | null;
    error: string | null;
    [k: string]: unknown;
  }[];
}

/** The subset of a ServerReboot view the CLI reads (the full object flows through `--json`). */
export interface RebootReportView {
  rebooted: boolean;
  docker: string;
  containers: { name: string; image: string; restartPolicy: string; verdict: string; detail?: string }[];
  domains: { host: string; verdict: string; status: number | null }[];
  domainsNote?: string;
  rebootRequired: string;
  reason?: string;
  summary: { containersOk: number; containersExpected: number; domainsOk: number; domainsExpected: number };
  [k: string]: unknown;
}
export interface RebootViewShape {
  id: string;
  mode: "now" | "scheduled";
  state: string;
  result: string | null;
  scheduledAt: string | null;
  startedAt: string | null;
  agentBackAt: string | null;
  verifiedAt: string | null;
  snapshot: { containers: number; domains: number; hostsHub: boolean } | null;
  report: RebootReportView | null;
  [k: string]: unknown;
}
export interface RebootStatusShape {
  active: RebootViewShape | null;
  last: RebootViewShape | null;
}
export interface RebootPreviewShape {
  containers: number;
  domains: number;
  hostsHub: boolean;
  agentOnline: boolean;
}

/** The out-of-band link + provider-side state of a server (GET /servers/:id/oob). */
/** The subset of a test run the CLI reads (the full object flows through `--json`). */
export interface TestRunShape {
  id: string;
  profileName: string;
  commit: string;
  state: "QUEUED" | "STARTING" | "RUNNING" | "CLEANING" | "FINISHED";
  result: "PASSED" | "FAILED" | "TIMED_OUT" | "CANCELLED" | "ERROR" | null;
  reason: string | null;
  serverName: string | null;
  waits: { reason: string; seconds: number }[];
  cpuMilli: number;
  memMb: number;
  cpuSec: number | null;
  memPeakMb: number | null;
  cleanup: "none" | "pending" | "unverified" | "verified";
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  duplicate?: boolean;
  [k: string]: unknown;
}
export interface TestInputs {
  profileId: string;
  commit: string;
  digest: string;
}
export interface TestPlanShape {
  profileName: string;
  image: string;
  command: string[];
  cpuMilli: number;
  memMb: number;
  timeoutSec: number;
  wait: string | null;
  queuedAhead: number;
  workers: { name: string; wait: string | null }[];
  history: { runs: number; medianSec: number; p95Sec: number } | null;
  previous: { id: string; result: string; endedAt: string } | null;
}

export interface TestWorkerShape {
  serverId: string;
  serverName: string;
  enabled: boolean;
  cpuMilli: number;
  memMb: number;
  maxRuns: number;
  usedCpuMilli: number;
  usedMemMb: number;
  runs: number;
  /** Null: it takes runs. */
  wait: string | null;
}

/** The subset of a server row the fleet commands read (the full object flows through `--json` of `servers ls`). */
export interface FleetServerRow {
  id: string;
  name: string;
  status: string;
  teamId: string;
  clusterId?: string | null;
  agentVersion?: string | null;
  os?: string | null;
  osVersion?: string | null;
  isLocal?: boolean;
  canOps?: boolean;
  bulkProtected?: boolean;
  uptimeSeconds?: number | null;
  patchCheck?: { checkedAt: string; count: number | null; security: number | null; reboot: boolean | null; error: string | null } | null;
}
export interface FleetAppRow {
  id: string;
  name: string;
  status: string;
  teamId: string;
  serverId: string;
  clusterId?: string | null;
  domain?: string | null;
  tags?: string[];
  imageUpdate?: { updateAvailable: boolean } | null;
}
export interface AgentFleetShape {
  current: string;
  total: number;
  outdated: number;
  outdatedServerIds: string[];
  autoUpdate: boolean;
  held: { serverId: string }[];
  hubBehind: boolean;
  failed?: { serverId: string; to: string; phase: string; error: string }[];
}
/** A background job of the hub over one or more servers; `result` depends on `kind`. */
export interface FleetJobShape {
  id: string;
  kind: string;
  createdAt: string;
  finishedAt?: string;
  total: number;
  done: number;
  failed: number;
  skipped: string[];
  items: { serverId: string; state: "pending" | "running" | "done" | "failed" | "halted"; stage?: number; result?: unknown; log?: string; withheld?: boolean }[];
  stages?: string[][];
  haltedReason?: string;
}
export type FleetJobRow = Pick<FleetJobShape, "id" | "kind" | "createdAt" | "finishedAt" | "total" | "done" | "failed" | "haltedReason">;
export interface CleanupPreviewShape {
  preparedAt?: string;
  volumes?: { state: string; total: number; candidates: { name: string; createdAt: string }[] };
  items: { kind: string; count: number | null; bytes: number | null }[];
  totalBytes: number;
  cacheKeepGb: number;
  journalKeepMb: number;
}
export interface RolloutInput {
  name?: string;
  appIds: string[];
  config: { canary?: number; steps?: number[]; concurrency?: number; maxFailuresPerWave?: number; bakeSec?: number; allowUngated?: boolean };
}
export interface RolloutPlanShape {
  waveSizes: number[];
  targets: { appId: string; name: string; serverId: string; wave: number | null; blocked: string | null; warnings: string[] }[];
  blocked: number;
}
export interface RolloutShape {
  id: string;
  name: string | null;
  status: "RUNNING" | "HALTED" | "ROLLING_BACK" | "COMPLETED" | "ROLLED_BACK" | "ROLLBACK_FAILED" | "CANCELLED";
  haltReason: string | null;
  currentWave: number;
  waveCount: number;
  waveSizes: number[];
  bakeUntil: string | null;
  createdAt: string;
  finishedAt: string | null;
  summary: { total: number; pending: number; deploying: number; succeeded: number; failed: number; skipped: number; cancelled: number };
  targets: { appId: string; label: string; wave: number; status: string; outcome: string | null; detail: string | null }[];
}

export interface PolicyViolationShape {
  rule: string;
  severity: "critical" | "warning";
  field: string;
  message: string;
  fix: string;
}
export interface AppPolicyShape {
  appId: string;
  name: string;
  teamId: string;
  serverId: string;
  source: string;
  legacy: boolean;
  status: "compliant" | "needs_change" | "critical" | "unverifiable";
  violations: PolicyViolationShape[];
  notes: string[];
  exceptions: { id: string; rules: string[]; expiresAt: string; reason: string }[];
}
export interface PolicyImpactShape {
  generatedAt: string;
  graceEndsAt: string | null;
  summary: { apps: number; compliant: number; needsChange: number; critical: number; unverifiable: number; legacy: number };
  apps: AppPolicyShape[];
}
export interface PolicyExceptionShape {
  id: string;
  appId: string;
  appName: string | null;
  rules: string[];
  reason: string;
  grantedBy: string;
  grantedAt: string;
  expiresAt: string;
  status: "active" | "expired" | "revoked";
}

export interface OobStatusShape {
  linked: boolean;
  provider: string | null;
  providerServerId: string | null;
  manual: boolean;
  supported: boolean;
  credentialName: string | null;
  credentialMissing: boolean;
  canManage: boolean;
  canOps: boolean;
  state: { providerServerId: string; name: string; status: string; locked: boolean; rescueEnabled: boolean; publicIpv4: string | null; publicIpv6: string | null } | null;
  stateError: string | null;
}
export type OobPowerAction = "power_on" | "power_off" | "reboot" | "shutdown";
export interface OobActionShape {
  ok: true;
  action: string;
  providerAction: { id: string; status: string; command: string };
  [k: string]: unknown;
}
export interface OobRescueShape extends OobActionShape {
  rootPassword: string;
  expiresInMinutes: number;
}
export interface OobConsoleShape extends OobActionShape {
  wssUrl: string;
  password: string;
  validForSeconds: number;
}
export interface OobCandidateShape {
  providerServerId: string;
  name: string;
  status: string;
  publicIpv4: string | null;
  matchesIp: boolean;
  taken: boolean;
  [k: string]: unknown;
}

/** An error carrying the hub's HTTP status + message. status 0 = the hub was unreachable. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The hub's machine-readable reason, when it gives one. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function errorCode(body: unknown): string | undefined {
  const code = body && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

function joinMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "message" in body) {
    const m = (body as { message: unknown }).message;
    if (typeof m === "string") return m;
    if (Array.isArray(m)) return m.filter((x) => typeof x === "string").join("; ");
  }
  return fallback;
}

/** What the hub said, and for a token that lacks a scope which one: "insufficient token scope" alone leaves the person guessing. */
function refusal(body: unknown, fallback: string): string {
  const said = joinMessage(body, fallback);
  const { missingScopes: missing } = (body ?? {}) as { missingScopes?: unknown };
  if (!Array.isArray(missing) || !missing.length) return said;
  return `${said}: this needs ${missing.join(" and ")}, which your token does not have. Create a token with it in the panel (Settings → API tokens) and run \`tugra login\` again`;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** A thin, hand-written client over the hub's public REST API, authenticated with a personal access token. */
export class TugraClient {
  private readonly base: string;

  constructor(
    private readonly opts: { hub: string; token: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    // Normalize: drop a trailing slash so `${base}/api/v1` never double-slashes.
    this.base = opts.hub.replace(/\/+$/, "");
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.base}/api/v1${path}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${this.opts.token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new ApiError(0, `cannot reach ${this.base}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const text = await res.text();
    const parsed = text ? safeJson(text) : undefined;
    if (!res.ok) throw new ApiError(res.status, refusal(parsed, res.statusText || `HTTP ${res.status}`), errorCode(parsed));
    return parsed as T;
  }

  /** Generic authenticated request to any API path (the `tugra api` passthrough). The caller may include or
   *  omit the `/api/v1` prefix and a leading slash; the query string is preserved. */
  requestRaw<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    let p = path.startsWith("/") ? path : `/${path}`;
    p = p.replace(/^\/api\/v1(?=[/?]|$)/, ""); // tolerate an included /api/v1 prefix
    if (!p.startsWith("/")) p = `/${p}`;
    return this.request<T>(method.toUpperCase(), p, body);
  }

  listServers(): Promise<Row[]> {
    return this.request("GET", "/servers");
  }
  /** GET /servers/:id — the CLI needs only the name (the typed confirmation of a reboot). */
  getServer(id: string): Promise<{ id: string; name: string } & Row> {
    return this.request("GET", `/servers/${encodeURIComponent(id)}`);
  }
  /** GET /servers/:id/reboot — the live reboot (if any) and the last finished one with its verification report. */
  getServerReboot(id: string): Promise<RebootStatusShape> {
    return this.request("GET", `/servers/${encodeURIComponent(id)}/reboot`);
  }
  /** GET /servers/:id/reboot/preview — what a reboot takes down (counts). */
  getServerRebootPreview(id: string): Promise<RebootPreviewShape> {
    return this.request("GET", `/servers/${encodeURIComponent(id)}/reboot/preview`);
  }
  /** POST /servers/:id/reboot — `confirmName` must equal the server's name (the hub refuses otherwise). */
  requestServerReboot(id: string, body: { mode: "now"; confirmName: string } | { mode: "scheduled"; at: string; confirmName: string }): Promise<RebootViewShape> {
    return this.request("POST", `/servers/${encodeURIComponent(id)}/reboot`, body);
  }
  /** DELETE /servers/:id/reboot — cancel a SCHEDULED reboot. */
  cancelServerReboot(id: string): Promise<RebootViewShape> {
    return this.request("DELETE", `/servers/${encodeURIComponent(id)}/reboot`);
  }
  listTestProfiles(teamId?: string): Promise<Row[]> {
    return this.request("GET", `/test-profiles${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  }
  /** POST /test-runs/plan — what a run would do and whether it would wait. Starts nothing. */
  planTestRun(body: TestInputs): Promise<TestPlanShape> {
    return this.request("POST", "/test-runs/plan", body);
  }
  /** POST /test-runs — the same idempotency key gives the same run. */
  submitTestRun(body: TestInputs & { idempotencyKey: string }): Promise<TestRunShape> {
    return this.request("POST", "/test-runs", body);
  }
  listTestRuns(q: { teamId?: string; profileId?: string; state?: string; cursor?: string; limit?: string }): Promise<{ enabled: boolean; runs: TestRunShape[]; nextCursor: string | null }> {
    const s = new URLSearchParams(Object.entries(q).filter((e): e is [string, string] => !!e[1])).toString();
    return this.request("GET", `/test-runs${s ? `?${s}` : ""}`);
  }
  getTestRun(id: string): Promise<TestRunShape> {
    return this.request("GET", `/test-runs/${encodeURIComponent(id)}`);
  }
  getTestRunResults(id: string): Promise<{ output: string; result: string | null; exitCode: number | null } & Row> {
    return this.request("GET", `/test-runs/${encodeURIComponent(id)}/results`);
  }
  cancelTestRun(id: string, reason?: string): Promise<TestRunShape> {
    return this.request("POST", `/test-runs/${encodeURIComponent(id)}/cancel`, reason ? { reason } : {});
  }
  listTestWorkers(teamId?: string): Promise<TestWorkerShape[]> {
    return this.request("GET", `/test-workers${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ""}`);
  }
  /** GET /fleet/agent-update/status: the agents of the teams the caller manages, against the hub's own version. */
  getAgentFleet(): Promise<AgentFleetShape> {
    return this.request("GET", "/fleet/agent-update/status");
  }
  listFleetJobs(): Promise<FleetJobRow[]> {
    return this.request("GET", "/fleet/jobs");
  }
  getFleetJob(id: string): Promise<FleetJobShape> {
    return this.request("GET", `/fleet/jobs/${encodeURIComponent(id)}`);
  }
  startFleetScan(serverIds: string[]): Promise<FleetJobShape> {
    return this.request("POST", "/fleet/scan/start", { serverIds });
  }
  startFleetCheck(serverIds: string[]): Promise<FleetJobShape> {
    return this.request("POST", "/fleet/updates/check/start", { serverIds });
  }
  /** `scope` is always sent: a hub that gets none takes "all", which restarts Docker. */
  startFleetPatch(serverIds: string[], scope: "all" | "except-engine"): Promise<FleetJobShape> {
    return this.request("POST", "/fleet/updates/apply/start", { serverIds, scope });
  }
  /** POST /servers/:id/cleanup/preview: what a cleanup would remove. Removes nothing. */
  previewCleanup(serverId: string): Promise<CleanupPreviewShape> {
    return this.request("POST", `/servers/${encodeURIComponent(serverId)}/cleanup/preview`);
  }
  /** With the `preparedAt` of a preview it is the approval of that preview: only then do the volumes it names go too. */
  startCleanup(serverId: string, preparedAt?: string): Promise<FleetJobShape> {
    return this.request("POST", "/fleet/cleanup/start", { serverId, ...(preparedAt ? { preparedAt } : {}) });
  }
  listRollouts(q: { teamId?: string; status?: string } = {}): Promise<RolloutShape[]> {
    const s = new URLSearchParams(Object.entries(q).filter((e): e is [string, string] => !!e[1])).toString();
    return this.request("GET", `/rollouts${s ? `?${s}` : ""}`);
  }
  getRollout(id: string): Promise<RolloutShape> {
    return this.request("GET", `/rollouts/${encodeURIComponent(id)}`);
  }
  /** POST /rollouts/plan: the waves and what cannot join. Starts nothing. */
  planRollout(body: RolloutInput): Promise<RolloutPlanShape> {
    return this.request("POST", "/rollouts/plan", body);
  }
  createRollout(body: RolloutInput): Promise<RolloutShape> {
    return this.request("POST", "/rollouts", body);
  }
  rolloutAction(id: string, action: "halt" | "resume" | "cancel" | "rollback"): Promise<RolloutShape> {
    return this.request("POST", `/rollouts/${encodeURIComponent(id)}/${action}`);
  }
  /** GET /admin/policy/impact — READ-ONLY: every existing app against the compose / tenant-isolation policy (instance owner, session). */
  getPolicyImpact(appId?: string): Promise<PolicyImpactShape> {
    return this.request("GET", `/admin/policy/impact${appId ? `?appId=${encodeURIComponent(appId)}` : ""}`);
  }
  /** GET /apps/:id/policy — the preflight for one app: which rules would block its next deploy, and the fix for each. */
  getAppPolicy(id: string): Promise<AppPolicyShape> {
    return this.request("GET", `/apps/${encodeURIComponent(id)}/policy`);
  }
  listPolicyExceptions(): Promise<PolicyExceptionShape[]> {
    return this.request("GET", "/admin/policy/exceptions");
  }
  grantPolicyException(body: { appId: string; rules: string[]; reason: string; days: number }): Promise<PolicyExceptionShape> {
    return this.request("POST", "/admin/policy/exceptions", body);
  }
  revokePolicyException(id: string): Promise<{ ok: true }> {
    return this.request("DELETE", `/admin/policy/exceptions/${encodeURIComponent(id)}`);
  }
  /** GET /servers/:id/oob — the cloud link and the provider-side power / rescue state. */
  getServerOob(id: string): Promise<OobStatusShape> {
    return this.request("GET", `/servers/${encodeURIComponent(id)}/oob`);
  }
  /** POST /servers/:id/oob/power — power_off / reboot (hard reset) / shutdown need `confirmName` = the server's name. */
  oobPower(id: string, body: { action: OobPowerAction; confirmName?: string }): Promise<OobActionShape> {
    return this.request("POST", `/servers/${encodeURIComponent(id)}/oob/power`, body);
  }
  /** POST /servers/:id/oob/rescue — enables rescue; the one-time root password is in the response only (needs read:secrets). */
  oobEnableRescue(id: string): Promise<OobRescueShape> {
    return this.request("POST", `/servers/${encodeURIComponent(id)}/oob/rescue`, {});
  }
  oobDisableRescue(id: string): Promise<OobActionShape> {
    return this.request("DELETE", `/servers/${encodeURIComponent(id)}/oob/rescue`);
  }
  /** POST /servers/:id/oob/console — a provider console session (url + password, valid ~1 minute; needs read:secrets). */
  oobConsole(id: string): Promise<OobConsoleShape> {
    return this.request("POST", `/servers/${encodeURIComponent(id)}/oob/console`, {});
  }
  oobCandidates(id: string, cloudCredentialId: string): Promise<OobCandidateShape[]> {
    return this.request("GET", `/servers/${encodeURIComponent(id)}/oob/candidates?cloudCredentialId=${encodeURIComponent(cloudCredentialId)}`);
  }
  oobLink(id: string, body: { cloudCredentialId: string; providerServerId: string; confirmProviderName?: string }): Promise<OobStatusShape> {
    return this.request("PUT", `/servers/${encodeURIComponent(id)}/oob/link`, body);
  }
  oobUnlink(id: string): Promise<OobStatusShape> {
    return this.request("DELETE", `/servers/${encodeURIComponent(id)}/oob/link`);
  }
  listApps(): Promise<Row[]> {
    return this.request("GET", "/apps");
  }
  /** The same two lists, typed for the fleet commands. */
  listFleetServers(): Promise<FleetServerRow[]> {
    return this.request("GET", "/servers");
  }
  listFleetApps(): Promise<FleetAppRow[]> {
    return this.request("GET", "/apps");
  }
  /** `detach`: the hub answers once the deploy has started or is queued; without it an idle app answers when the build is over. */
  deployApp(id: string, opts: { detach?: true } = {}): Promise<DeploymentShape> {
    return this.request("POST", `/apps/${encodeURIComponent(id)}/deploy`, opts);
  }
  /** GET /apps/:id/deployments: the newest ones, without their logs. */
  listDeployments(appId: string): Promise<DeploymentShape[]> {
    return this.request("GET", `/apps/${encodeURIComponent(appId)}/deployments?slim=1`);
  }
  getDeployment(appId: string, id: string): Promise<DeploymentShape> {
    return this.request("GET", `/apps/${encodeURIComponent(appId)}/deployments/${encodeURIComponent(id)}`);
  }
  /** GET /apps/:id/deployments/:depId/failure: why it failed; secret values in the quoted lines are hidden by the hub. */
  getDeploymentFailure(appId: string, id: string): Promise<DeploymentFailureShape> {
    return this.request("GET", `/apps/${encodeURIComponent(appId)}/deployments/${encodeURIComponent(id)}/failure`);
  }
  restartApp(id: string): Promise<Row> {
    return this.request("POST", `/apps/${encodeURIComponent(id)}/restart`);
  }
  autoSetupDomain(
    id: string,
    input: { domain: string; credentialId?: string; includeWww?: boolean; overwrite?: boolean; dryRun?: boolean },
  ): Promise<Row> {
    return this.request("POST", `/apps/${encodeURIComponent(id)}/domain/auto-setup`, input);
  }
  appLogs(id: string, tail?: number): Promise<unknown> {
    // Only forward a sane positive line count; a NaN (bad --tail) or 0 falls back to the hub default.
    const q = typeof tail === "number" && Number.isFinite(tail) && tail > 0 ? `?tail=${Math.floor(tail)}` : "";
    return this.request("GET", `/apps/${encodeURIComponent(id)}/logs${q}`);
  }
  /** GET /import/operations/:opId/volumes — the streamed volume copies of a fleet import (read-only). */
  getImportVolumes(opId: string): Promise<ImportVolumesView> {
    return this.request("GET", `/import/operations/${encodeURIComponent(opId)}/volumes`);
  }
  /** POST .../volumes/:itemRef/abort — stop one copy (a live migrator's next call exits). */
  abortImportVolume(opId: string, itemRef: string): Promise<Row> {
    return this.request("POST", `/import/operations/${encodeURIComponent(opId)}/volumes/${encodeURIComponent(itemRef)}/abort`);
  }
  /** POST .../volumes/:itemRef/reset — discard one volume's staged parts and the partial destination. */
  resetImportVolume(opId: string, itemRef: string): Promise<Row> {
    return this.request("POST", `/import/operations/${encodeURIComponent(opId)}/volumes/${encodeURIComponent(itemRef)}/reset`);
  }
  /** GET /apps/:id/labels — every label Tugra applies (read-only) + the custom ones (writer-only). */
  getAppLabels(id: string): Promise<AppLabelsView> {
    return this.request("GET", `/apps/${encodeURIComponent(id)}/labels`);
  }
  /** PUT /apps/:id/custom-labels — replaces the FULL custom-label map; `{}` resets to defaults. */
  setAppCustomLabels(id: string, labels: Record<string, string>): Promise<Row> {
    return this.request("PUT", `/apps/${encodeURIComponent(id)}/custom-labels`, { labels });
  }
  getApp(id: string): Promise<AppDomainsView> {
    return this.request("GET", `/apps/${encodeURIComponent(id)}`);
  }
  /** PUT /apps/:id/extra-domains — replaces the FULL list. */
  setAppExtraDomains(id: string, domains: string[]): Promise<Row> {
    return this.request("PUT", `/apps/${encodeURIComponent(id)}/extra-domains`, { domains });
  }
  getAppServiceDomains(id: string): Promise<ServiceDomainRow[]> {
    return this.request("GET", `/apps/${encodeURIComponent(id)}/service-domains`);
  }
  /** PUT /apps/:id/service-domains — replaces the FULL list. */
  setAppServiceDomains(id: string, domains: ServiceDomainRow[]): Promise<Row> {
    return this.request("PUT", `/apps/${encodeURIComponent(id)}/service-domains`, { domains });
  }
  setAppCert(id: string, cert: string, key: string): Promise<{ domains: string[]; notAfter: string }> {
    return this.request("PUT", `/apps/${encodeURIComponent(id)}/cert`, { cert, key });
  }
  clearAppCert(id: string): Promise<Row> {
    return this.request("DELETE", `/apps/${encodeURIComponent(id)}/cert`);
  }
  listDatabases(): Promise<Row[]> {
    return this.request("GET", "/databases");
  }
  backupNow(dbId: string): Promise<Row> {
    return this.request("POST", `/databases/${encodeURIComponent(dbId)}/backups`);
  }

  /** Public, unauthenticated hub version (bare /version, outside the /api/v1 prefix). */
  async getVersion(): Promise<HubVersion> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}/version`);
    } catch (e) {
      throw new ApiError(0, `cannot reach ${this.base}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
    return (await res.json()) as HubVersion;
  }
}
