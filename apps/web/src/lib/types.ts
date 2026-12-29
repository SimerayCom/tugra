export type Role = "OWNER" | "ADMIN" | "VIEWER";
export type ServerStatus = "PENDING" | "ONLINE" | "OFFLINE";
export type ProxyStatus = "running" | "stopped" | "absent";

export interface TunnelView {
  configured: boolean;
  provider: string | null;
  zoneName: string | null;
  wildcardDomain: string | null;
  tunnelId: string | null;
  status: string | null;
  lastError: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface Team {
  id: string;
  name: string;
  role: Role;
  memberCount?: number;
  iconUpdatedAt?: string | null;
  color?: string | null;
  /** Set when the caller is a Client of this team (customer portal): view only, or view + deploy. */
  clientAccess?: ClientAccess | null;
  /** What the caller may do with this team's resources (a custom role grants more or less than `role` says). Absent from an older hub. */
  permissions?: TeamPermission[];
}

/** Customer-portal access level of a Client member. */
export type ClientAccess = "view" | "deploy";

export interface TeamMember {
  userId: string;
  email: string;
  name: string | null;
  role: Role;
  teamRoleId: string | null;
  roleName: string | null; // the assigned custom role's name, when one is set
  clientAccess?: ClientAccess | null;
  projectScoped?: boolean; // the custom role is limited to accessedProjects
  restrictedAccess: boolean;
  accessedProjects: string[];
}

// The granular resource permissions a custom role can grant (mirrors @tugra/shared TEAM_PERMISSIONS).
export const TEAM_PERMISSIONS = [
  "apps:deploy",
  "apps:config",
  "databases",
  "backups",
  "servers:manage",
  "servers:ops",
  "terminal",
  "bulk",
  "monitors",
  "projects",
  "integrations",
  "variables",
] as const;
export type TeamPermission = (typeof TEAM_PERMISSIONS)[number];

/** What a role limited to projects can grant (mirrors @tugra/shared PROJECT_ROLE_PERMISSIONS). */
export const PROJECT_ROLE_PERMISSIONS: readonly TeamPermission[] = ["apps:deploy"];

export interface TeamRole {
  id: string;
  name: string;
  permissions: string[];
  portal?: boolean; // a Client (customer portal) preset
  projectScoped?: boolean; // limited to the projects each member is given; fixed when the role is made
}

export interface TeamInvitation {
  id: string;
  email: string;
  role: Role;
  clientAccess?: ClientAccess | null;
  token: string;
  expiresAt: string;
}

export interface MyInvitation {
  token: string;
  teamName: string;
  role: Role;
  expiresAt: string;
}

export interface InvitationPreview {
  teamName: string;
  inviterName: string | null;
  role: Role;
  clientAccess?: ClientAccess | null;
  email: string;
  expiresAt: string;
  expired: boolean;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string | null;
  twoFaEnabled: boolean;
  emailVerified: boolean;
  uiMode: "fleet" | "home";
  /** The user's own display time zone (IANA); null = follow the hub default. */
  timezone?: string | null;
  /** The zone the panel shows times in: own ?? hub default ?? "UTC". */
  effectiveTimezone?: string;
  /** The hub-wide default zone alone ("UTC" when none was chosen). */
  hubTimezone?: string;
  /** First registered user / sole owner of this self-hosted instance — gates owner-only UI. */
  isInstanceOwner: boolean;
  /** The instance requires 2FA for owners/admins and this account hasn't enrolled yet (GET /auth/me only). */
  twoFaSetupRequired?: boolean;
}

/** A server group (cluster) — fleet organization. */
export interface Cluster {
  id: string;
  teamId: string;
  name: string;
  description: string | null;
  nodeCount: number;
  swarmStatus: SwarmStatus;
  canWrite: boolean;
  createdAt: string;
}
export interface ClusterHealth {
  nodes: { online: number; offline: number; pending: number; total: number };
  apps: { running: number; stopped: number; failed: number; new: number; total: number };
}
export interface ClusterServerView {
  id: string;
  name: string;
  status: string;
  hostname: string | null;
  publicIp: string | null;
}
export interface ClusterDetail extends Cluster {
  servers: ClusterServerView[];
  health: ClusterHealth;
}

// ── Docker Swarm formation ──
export type SwarmStatus = "NONE" | "FORMING" | "ACTIVE" | "DEGRADED" | "DISSOLVING" | "JOINING";

/** One swarm task (replica) in the live cluster-deploy panel. */
export interface SwarmTask {
  slot: string;
  node: string;
  desiredState: string;
  currentState: string;
  error: string;
}
/** Live replica status for a swarm-deployed app. `reachable:false` = the manager could not be queried. */
export interface AppClusterStatus {
  desired: number;
  running: number;
  reachable: boolean;
  tasks: SwarmTask[];
}
export type SwarmRole = "MANAGER" | "WORKER";
export interface SwarmNodeView {
  serverId: string;
  name: string;
  status: string;
  swarmRole: SwarmRole | null;
  swarmError: string | null;
  swarmCapable: boolean;
  swarmNodeId: string | null;
}
/** What draining a node does to one service on it. */
export type NodeDrainEffect = "moves" | "waits" | "starts_empty" | "stops" | "global";

export interface NodeDrainPreview {
  serverId: string;
  name: string;
  role: string;
  availability: string;
  services: { id: string; name: string; app: { id: string; name: string } | null; ingress: boolean; tasks: number; effect: NodeDrainEffect }[];
  /** Apps whose volumes are on this server: they cannot start in the cluster once it leaves. */
  dataApps: { id: string; name: string }[];
  blocked: boolean;
  needsAcknowledgement: { drain: boolean; remove: boolean };
  /** Sent back to go on; it belongs to this very list. */
  confirm: string;
}

export interface SwarmLiveNode {
  id: string;
  hostname: string;
  role: string;
  state: string;
  availability: string;
  labels: Record<string, string>;
}

/** A structured Swarm placement rule. */
export type PlacementConstraint =
  | { type: "hostname"; op: "eq" | "ne"; value: string }
  | { type: "nodeId"; op: "eq" | "ne"; value: string }
  | { type: "role"; op: "eq" | "ne"; value: "manager" | "worker" }
  | { type: "label"; op: "eq" | "ne"; key: string; value: string };
export interface Placement {
  constraints: PlacementConstraint[];
  spreadLabelKey: string | null;
}
/** Raft manager-quorum health, derived live from the manager nodes' roles/status. */
export interface SwarmQuorum {
  managers: number;
  managersOnline: number;
  hasQuorum: boolean;
}
export interface SwarmView {
  clusterId: string;
  swarmStatus: SwarmStatus;
  managerServerId: string | null;
  swarmLastError: string | null;
  nodes: SwarmNodeView[];
  live: SwarmLiveNode[] | null;
  /** Manager-quorum health; null only when swarmStatus is NONE. */
  quorum: SwarmQuorum | null;
}

/** One node in the resolved swarm-ingress pool — point a DNS A record at each `ip` for failover. */
export interface IngressNode {
  id: string;
  name: string;
  ip: string | null;
}
export interface IngressView {
  replicas: number;
  clientIp?: boolean; // the ingress keeps the visitor's address (one task per node, ports on the node)
  nodes: IngressNode[];
}

/** Public onboarding state (GET /instance/status) — read before login to gate the welcome flow. */
export interface InstanceStatus {
  /** True once the first user has completed setup; false → a fresh install needs the owner account. */
  initialized: boolean;
  allowRegistration: boolean;
  edition: string;
  /** OIDC single sign-on is enabled + fully configured → show the SSO login button. */
  ssoEnabled: boolean;
  /** The instance was installed with a first-run setup code and no owner has claimed it yet → the welcome
   *  form must ask for the code. Only the boolean is exposed, never the code. */
  setupCodeRequired?: boolean;
  /** The setup code is past its time (SETUP_CODE_NOT_AFTER): a new one has to be set on the server. */
  setupCodeExpired?: boolean;
  /** The hub's public origin (HUB_PUBLIC_URL); empty when unset. Used for the terminal WS + webhook URLs. */
  hubPublicUrl?: string;
  /** Which SSO providers are CONFIGURED (booleans only, never secrets) — hide unconfigured buttons. */
  authProviders?: { github: boolean; oidc: boolean; /** Some account has a passkey to sign in with. */ passkey?: boolean };
  /** An outbound mailer (MAIL_HOST) is configured on the hub. `false` → reset/verification/invite email is
   *  never sent, so the UI must not imply it was. Optional: an older hub omits it (treated as unknown). */
  mailConfigured?: boolean;
}

/** Owner license status (GET/PATCH /instance/license). The token is write-only (never returned) —
 *  only the effective plan, validity and expiry are surfaced. */
export interface LicenseStatus {
  /** The effective edition the instance runs as (env signal raised by a valid license). */
  plan: string;
  /** Whether a currently-valid signed license is active. */
  valid: boolean;
  /** License expiry (ISO) when valid, else null. */
  expiresAt: string | null;
  /** Where a token was found: "db" (owner-pasted), "env", or null when none is present. */
  source: "db" | "env" | null;
}

/** Owner OIDC (SSO) config (GET/PATCH /instance/oidc). The client secret is write-only:
 *  never returned (`clientSecretSet` reveals only whether one is stored). */
export interface OidcConfig {
  oidcEnabled: boolean;
  oidcIssuer: string | null;
  oidcClientId: string | null;
  oidcAllowedDomains: string[];
  clientSecretSet: boolean;
  /** The callback URL to register at the identity provider. */
  redirectUri: string;
}

/** Owner-configurable instance settings (GET/PATCH /instance/settings) — API gating + onboarding basics. */
export interface OwnerInstanceSettings {
  /** Master switch for token (PAT) API access; the web session is never affected. */
  apiEnabled: boolean;
  /** Single IPs and/or CIDR ranges a PAT may connect from; empty = any address. */
  apiAllowedIps: string[];
  /** Public base URL the agent dials back to (e.g. https://hub.example.com); null when unset. */
  publicUrl: string | null;
  /** Let's Encrypt account email used when issuing SSL certs; null when unset. */
  acmeEmail: string | null;
  /** Owners/admins without two-factor are confined to account self-service until they enrol. */
  require2fa?: boolean;
  /** The IANA zone every user without their own choice sees times in; null = none chosen (UTC). */
  defaultTimezone?: string | null;
  /** What the installer already knew, to pre-fill the still-empty fields (GET only). */
  suggested?: { publicUrl: string | null; acmeEmail: string | null };
  /** Read-only env/license edition (surfaced by GET, never PATCHable). */
  edition?: string;
}

/** A signed operator notice from the release manifest, surfaced to the instance owner. */
export interface InstanceUpdateNotice {
  id: string;
  message: string;
  severity: "info" | "warning" | "critical";
  url: string | null;
}

/** The member-level slice of the update status (GET /instance/version): any signed-in user. */
export interface InstanceVersionSummary {
  /** The running hub version. */
  current: string;
  /** The release channel being tracked ("stable" | "beta" | …). */
  channel: string;
  /** Latest published version for the tracked channel; null until the owner's hub has checked. */
  latest: string | null;
  /** Whether `latest` is strictly newer than `current`. */
  updateAvailable: boolean;
}

/** One piece of work an update must not interrupt (a migration, takeover, cutover, move, transfer, deploy, backup, restore, rollout, ...). */
export type InFlightKind =
  | "migration-run" | "takeover" | "cutover" | "project-move" | "app-move" | "volume-transfer" | "object-migration" | "cleanup" | "import"
  | "deployment" | "backup" | "restore" | "pitr-restore" | "restore-verify" | "rollout" | "agent-update" | "swarm" | "patch" | "reboot" | "bulk-command";
export interface InFlightItem {
  kind: InFlightKind;
  id: string;
  /** A name to show next to the kind (an app, a database, a server, a host); never a secret. */
  label: string;
  /** The Tugra servers the work touches. */
  serverIds: string[];
  teamId: string | null;
  /** ISO time the work started. */
  since: string;
  /** Even a forced update waits for it. */
  critical?: boolean;
}
/** An automatic update that is waiting for the hub to be idle: since when, and what it saw on the latest tick. */
export interface InstanceUpdateHold {
  since: string;
  checkedAt: string;
  items: InFlightItem[];
}

/** Self-update status (GET /instance/update, PATCH .../update, POST .../update/check). Owner-only. */
export interface InstanceUpdateStatus {
  /** The running hub version. */
  current: string;
  /** Latest published version for the tracked channel (from the last signed check); null until checked. */
  latest: string | null;
  /** The release channel being tracked ("stable" | "beta" | …). */
  channel: string;
  /** "auto" = no channel pinned, derived from the running build; "explicit" = the owner pinned one. */
  channelSource: "auto" | "explicit";
  /** Whether `latest` is strictly newer than `current` (never a downgrade). */
  updateAvailable: boolean;
  /** Link to the release notes, or null. */
  changelogUrl: string | null;
  /** Whether patch releases are applied automatically (the updater is not yet available). */
  autoUpdate: boolean;
  agentAutoUpdate?: boolean | null; // the agents' own rollout switch; null = they follow autoUpdate
  /** Signed remote operator notice for the tracked channel, or null. */
  notice: InstanceUpdateNotice | null;
  /** False when update checks are switched off (TUGRA_UPDATE_CHECKS=0) or the manifest is unconfigured. */
  checksEnabled: boolean;
  /** Minutes between background checks. */
  checkIntervalMin: number;
  /** ISO time of the last successful signed check; null = never. */
  lastCheckedAt: string | null;
  /** Short reason the most recent check attempt failed, else null. */
  lastCheckError: string | null;
  /** The update helper (tugra-updater sidecar) as the hub last saw it through the local agent. */
  updater: InstanceUpdaterStatus;
  /** A half-finished update the helper found (.env names a newer release than the one running); null when none. */
  halfUpdate: InstanceHalfUpdate | null;
  /** Work running on the hub right now that an update would cut off (live on every read). Empty when the hub is idle. */
  inFlight: InFlightItem[];
  /** Set while an automatic update waits for `inFlight` to end; null otherwise. */
  hold: InstanceUpdateHold | null;
  /** "Update when idle" was asked for; `ended` says why it is over without an update (null = it still waits). */
  waiting: InstanceUpdateWait | null;
  /** The newest update this hub started. */
  lastRun: InstanceUpdateRunBrief | null;
}

export interface InstanceUpdateWait {
  target: string;
  since: string;
  until: string;
  ended: string | null;
}

export type InstanceUpdateRunStatus = "running" | "succeeded" | "rolled_back" | "failed" | "recovery";
export interface InstanceUpdateRunBrief {
  id: string;
  from: string;
  to: string;
  status: InstanceUpdateRunStatus;
  startedAt: string;
  finishedAt: string | null;
}

/** Apps a release refuses at their next deploy; the running version of each stays up. */
export interface UpdateAffectedApps {
  total: number;
  more: number;
  stopping: { appId: string; name: string; server: string; setting: "compose" | "options" | "folders" | "labels" | "networks" | "image" | "source"; reason: string; fix: string | null; already: boolean }[];
  unread: { appId: string; name: string; server: string; why: "git_compose" | "adopted" | "variables" | "error" }[];
}

/** GET /instance/update/preflight. */
export interface InstanceUpdatePreflight {
  status: "ready" | "up-to-date" | "needs-intermediate" | "unconfigured" | "error";
  current: string;
  target: string | null;
  publishedAt: string | null;
  changelogUrl: string | null;
  check: { state: "none" | "running" | "checked" | "unchecked"; startedAt: string | null; checkedAt: string | null; reason: string | null };
  apps: UpdateAffectedApps | null;
  disk: { state: "ok" | "short" | "off" | "unknown"; needBytes: number | null; haveBytes: number | null; path: string | null };
  agents: { total: number; offline: { id: string; name: string; lastSeenAt: string | null }[] };
  inFlight: InFlightItem[] | null;
  snapshot: { on: boolean | null; dir: string | null; last: { path: string; bytes: number | null; at: string | null } | null; checkout: string | null };
  scheduled: { enabled: boolean; destination: string | null; offServer: boolean; lastBackupAt: string | null; lastTestAt: string | null };
}

export type InstanceUpdateStep = "snapshot" | "pull" | "recreate";
/** GET /instance/update/runs/:id. */
export interface InstanceUpdateRun extends InstanceUpdateRunBrief {
  current: string;
  auto: boolean;
  phase: "queued" | "pulling" | "recreating" | null;
  steps: { step: InstanceUpdateStep; at: string; durationMs: number | null }[];
  code: string | null;
  error: string | null;
  needBytes: number | null;
  haveBytes: number | null;
  checkout: string | null;
  snapshot: string | null;
  files: string | null;
  recovery: { version: string; hubDigest: string; webDigest: string; pins: boolean; filesDir: string | null } | null;
  checkedBefore: boolean;
  apps: UpdateAffectedApps | null;
  interrupted: string[];
  notes: string | null;
  changelogUrl: string | null;
  agentsBehind: number | null;
}

/**
 * An earlier update stopped half-way (typically a full disk): the install's .env already names `envVersion` but the running
 * hub/web are still on `runningVersion`. "Finish update" resumes it; the helper puts .env back when the target cannot be pulled.
 */
export interface InstanceHalfUpdate {
  envVersion: string;
  runningVersion: string;
}

/**
 * The update helper's own release. `behind` = older than this hub (the hub then refreshes it itself after an update);
 * `state`: unknown (not probed / no sidecar) · current · behind (waiting, `reason` says on what when set) · refreshing
 * (`step` says which part) · failed (`reason` + `detail`; `attempts` of `maxAttempts`, `nextAttemptAt` null = the hub gave up).
 * The fields after `checkedAt` are optional: an older hub does not send them.
 */
export interface InstanceUpdaterStatus {
  version: string | null;
  behind: boolean;
  state: "unknown" | "current" | "behind" | "refreshing" | "failed";
  checkedAt: string | null;
  step?: "preparing" | "restarting" | null;
  attempts?: number;
  maxAttempts?: number;
  /** Machine code of why the helper is not (yet) on the hub's release; null when nothing is wrong. */
  reason?: string | null;
  /** The last thing the failing command printed (plain text). */
  detail?: string | null;
  startedAt?: string | null;
  nextAttemptAt?: string | null;
}

/** Result of POST /instance/update/updater/refresh. */
export interface InstanceUpdaterRefreshResult {
  status: "started" | "in-progress" | "current" | "unavailable";
  updater: InstanceUpdaterStatus;
}

/** Result of POST /instance/update (starting the updater). `started` = queued for the sidecar. */
export interface InstanceUpdateApply {
  status: "started" | "up-to-date" | "in-progress" | "unconfigured" | "error" | "notify-only" | "needs-intermediate" | "held" | "updater-not-ready" | "superseded" | "waiting";
  targetVersion: string | null;
  /** `started`: the record of this update. */
  runId?: string;
  /** `waiting`: what it waits for. */
  inFlight?: InFlightItem[];
  /** `started` with force: the work that was updated through. */
  overridden?: InFlightItem[];
}

/** The exact anonymous report sent to the stats endpoint — mirrored to the UI so what is shown is
 *  byte-for-byte what is sent. Only coarse aggregates + build metadata under a key-derived hub id; no PII. */
export interface TelemetryPayload {
  v: number;
  hubId: string;
  publicKey: string;
  sentAt: string;
  version: string;
  counts: {
    servers: number;
    applications: number;
    databases: number;
    services: number;
    teams: number;
    users: number;
  };
  features: {
    channel: string;
    edition: string;
    platform: string;
    arch: string;
    nodeMajor: number;
    deployments: number;
    clusters: number;
    monitors: number;
  };
}

/** Public white-label branding (GET /instance/branding). All null + hidePoweredBy=false → the Tugra
 *  defaults. Only applied while the instance is Pro+ (the server returns defaults below Pro). */
export interface Branding {
  name: string | null;
  logoUrl: string | null;
  faviconUrl: string | null;
  accentColor: string | null;
  hidePoweredBy: boolean;
}

/** Owner mail settings (GET/PATCH /instance/mail). The SMTP password and Resend key are write-only — only
 *  `hasPassword` / `hasResendKey` reveal whether one is stored. `effective` is where the mailer actually reads
 *  its config: "db" (these settings), "env" (MAIL_* fallback) or "none" (mail not configured). */
export type MailProvider = "none" | "smtp" | "resend";
export interface MailSettings {
  provider: MailProvider;
  host: string | null;
  port: number | null;
  secure: boolean;
  user: string | null;
  from: string | null;
  hasPassword: boolean;
  hasResendKey: boolean;
  effective: "db" | "env" | "none";
}

/** Control-panel HTTPS status (GET /instance/panel-tls, DİLİM 1). Owner-only. */
export interface PanelTlsStatus {
  enabled: boolean;
  domain: string | null;
  resolver: string | null; // "le" | "le-dns" | null
  originHost: string | null;
  originMatches: boolean;
  acmeEmailOk: boolean;
  localServerId: string | null;
  localServerOnline: boolean;
  proxyRunning: boolean;
  routerPresent: boolean;
}

/** Owner-set panel domain (GET/POST /instance/panel-domain): where the panel is served and the change in flight. */
export type PanelDomainPhase = "idle" | "proxy" | "certificate" | "switching" | "done" | "failed";
export type PanelDomainFailCode = "cert_timeout" | "proxy_failed" | "updater_stale" | "updater_failed" | "unreachable" | "restore_unverified" | "interrupted";
export interface PanelDomainJob {
  phase: PanelDomainPhase;
  action: "set" | "remove" | null;
  domain: string | null; // the host being switched to (null while removing)
  targetUrl: string | null; // where the panel is moving to: https://<domain>, or http://<ip> while removing
  error: string | null;
  code: PanelDomainFailCode | null; // why it failed; the previous URL kept working (restore_unverified: not confirmed)
  detail: string | null; // sanitized tail of the proxy's certificate log
  startedAt: string | null;
}
/** Remote agents moving to the panel's new address; the old address stays routable for them until all moved / 7 days / released. */
export type AgentMoveReason = "moved" | "waiting" | "offline" | "old_agent";
export interface AgentMoveStatus {
  primaryUrl: string; // the address agents are moving to (wss://…/agent)
  total: number;
  moved: number;
  pending: Array<{ id: string; name: string; reason: AgentMoveReason; error?: string | null }>;
  expiresAt: string; // the old address stops being routed for agents at the latest then
  switching: boolean; // the panel change itself is still running
}
export interface PanelDomainStatus {
  mode: "ip" | "domain" | "port"; // ip = http://<ip>/ via the proxy · domain = https://<domain> · port = a raw :3001 install
  domain: string | null;
  url: string | null;
  ipRoute: boolean;
  localServerOnline: boolean;
  acmeEmail: string | null;
  job: PanelDomainJob;
  agents: AgentMoveStatus | null;
}

/** Anonymous usage stats status (GET /instance/telemetry). Owner-only. On by default, opt-out. */
export interface TelemetryStatus {
  /** Effective state: on AND not env-forced-off. */
  enabled: boolean;
  /** TUGRA_STATS=0 — a deployment hard-off; the owner toggle is then inert. */
  forcedOff: boolean;
  /** The raw owner-UI toggle value (telemetryEnabled), shown even when forcedOff. */
  dbEnabled: boolean;
  /** The hub id (derived from the hub's public key); null until the key is first generated. */
  hubId: string | null;
  /** Last successful send (ISO), or null. */
  lastSentAt: string | null;
  /** Send cadence in minutes. */
  intervalMin: number;
  /** Where the stats are sent. */
  endpoint: string;
  /** A live preview of exactly what would be sent. */
  payload: TelemetryPayload;
}

export interface ServerView {
  id: string;
  name: string;
  status: ServerStatus;
  teamId: string;
  clusterId: string | null; // the cluster this server belongs to (null = standalone)
  clusterName: string | null; // resolved on the detail view; null in list views
  hostname: string | null;
  publicIp: string | null;
  publicIpv6: string | null;
  /** Where publicIp came from: manual | reported (network interface) | metadata (cloud) | observed. */
  ipSource: string;
  ipv6Source?: string;
  /** Every address the host reports (interfaces + cloud metadata), IPv4 and IPv6. */
  reportedIps?: string[];
  /** Name left blank at Add server; replaced by the host's real hostname once its agent connects. */
  nameAuto?: boolean;
  wildcardDomain: string | null;
  magicSuffix: string | null;
  certMode: string;
  dnsProvider: string | null;
  customCertResolver: string | null;
  hasDnsCreds: boolean;
  /** The team DNS credential this server's DNS-01 token was copied from (null/absent = none or typed by hand). */
  dnsCredentialId?: string | null;
  os: string | null;
  osVersion: string | null;
  arch: string | null;
  kernel: string | null;
  agentVersion: string | null;
  cpuCores: number | null;
  memTotalBytes: string | null;
  uptimeSeconds: number | null;
  cleanupEnabled: boolean;
  cleanupIntervalHours: number | null;
  cleanupCron: string | null;
  cleanupThresholdPct: number | null;
  maxConcurrentBuilds: number | null;
  /** The most memory (MiB) the server's builds may use together; null = automatic. */
  buildMemoryLimitMb?: number | null;
  /** Fleet-wide operations (bulk commands, fleet OS updates, automatic cleanup, agent rollouts) leave this server alone. */
  bulkProtected?: boolean;
  /** The last OS update check the hub keeps (manual, fleet or the daily scheduled one); null when never checked. */
  patchCheck?: { checkedAt: string; count: number | null; security: number | null; reboot: boolean | null; error: string | null } | null;
  /** The owner's nightly update window: on/off, the hour (the server's own time zone), when it last installed updates. */
  patchWindow?: { enabled: boolean; hour: number; reboot?: boolean; lastAppliedAt: string | null };
  cleanupCacheKeepGb?: number | null; // the server's own build cache limit for a cleanup (GB); null = 10
  cleanupJournalKeepMb?: number | null; // the server's own journal limit (MB); null = 500
  cleanupImagesKeep?: number | null; // rollback images an app without its own number keeps; null = 5
  cleanupVolumes: boolean;
  description: string | null;
  timezone: string | null;
  lastCleanupAt: string | null;
  lastSeenAt: string | null;
  createdAt: string;
  seal: string | null;
  tags: string[];
  capabilities: string[]; // granted agent capabilities; [] = all
  isLocal: boolean; // the box the hub runs on (auto-provisioned on a turnkey single-box install)
  proxyBind: string; // how the reverse proxy publishes :80/:443 — "public" | "loopback" | "none"
  trafficAnalytics: boolean; // Traffic Analytics opt-in: the proxy writes a local JSON access log (default off)
  provider: string | null; // cloud provider that created this VM (null = manually enrolled)
  /** Where the server runs (a provider slug): the provider above, else what its agent or host name says. */
  runsOn?: string | null;
  providerServerId: string | null; // provider-side id (present once created; enables destroy-VM)
  providerManualLink: boolean; // true = an operator linked an existing VM (out-of-band only; Tugra never destroys it)
  /** Public data-store / admin-UI / Docker-API ports in the last server scan (null/absent = never scanned or not checkable). */
  exposedServices?: number | null;
  /** Other panels the last server scan found on it (Coolify, Dokploy, CloudPanel, cPanel...); absent on an older hub. */
  panels?: { id: string; name: string; logo: string | null }[];
  canWrite: boolean;
  canOps: boolean; // servers:ops — gates host operations such as GPU re-detection
}

// Out-of-band (cloud provider) access to a server: power, rescue and console without the agent.
export type OobPowerAction = "power_on" | "power_off" | "reboot" | "shutdown";
export interface OobProviderState {
  providerServerId: string;
  name: string;
  status: string; // provider power word: running | off | starting | stopping | rebuilding | migrating | initializing | ...
  locked: boolean;
  rescueEnabled: boolean;
  publicIpv4: string | null;
  publicIpv6: string | null;
}
/** What a paid server order can choose from, with the listed price of each plan. */
export interface OrderOffer {
  provider: "contabo";
  periodMonths: number;
  currency: string;
  vatIncluded: boolean;
  priceDate: string;
  priceSource: string;
  locations: { value: string; label: string }[];
  images: { value: string; label: string }[];
  defaultImage: string;
  plans: { value: string; label: string; cores: number; memoryGb: number; diskGb: number | null; monthlyCents: number }[];
}

/** Contabo signs in with four values instead of one token. */
export interface ContaboLogin {
  clientId: string;
  clientSecret: string;
  apiUser: string;
  apiPassword: string;
}
export interface OobStatus {
  linked: boolean;
  provider: string | null;
  providerServerId: string | null;
  manual: boolean; // linked by hand (Tugra did not create the VM and never destroys it)
  supported: boolean;
  /** What the provider offers besides power; an older hub (Hetzner only) does not say, and has none of the later ones. */
  features?: { rescue: boolean; console: boolean; snapshots?: boolean; firewalls?: boolean; upgradeOffers?: boolean };
  credentialName: string | null;
  credentialMissing: boolean;
  canManage: boolean;
  canOps: boolean;
  state: OobProviderState | null;
  stateError: string | null;
}
export interface OobActionResult {
  ok: true;
  action: string;
  providerAction: { id: string; status: "running" | "success" | "error"; command: string };
}
/** Returned once by the hub; the page keeps it in component state only. */
export interface OobRescueResult extends OobActionResult {
  rootPassword: string;
  expiresInMinutes: number;
}
/** Returned once by the hub; the page keeps it in component state only. */
export interface OobConsoleResult extends OobActionResult {
  wssUrl: string;
  password: string;
  validForSeconds: number;
}
export interface OobCandidate extends OobProviderState {
  matchesIp: boolean;
  taken: boolean;
}
export interface OobSnapshot {
  id: string;
  name: string;
  description: string;
  createdAt: string | null;
  autoDeleteAt: string | null;
  imageName: string | null;
}
export type OobFirewallRisk = "ssh" | "replies";
export interface OobFirewall {
  id: string;
  name: string;
  description: string;
  active: boolean;
  assigned: boolean;
  serverCount: number;
  rules: { name: string; protocol: string; ports: string[]; sources: string[]; action: string; active: boolean }[];
  risks: OobFirewallRisk[];
}
/** The prices are the provider's numbers; its API names no currency or billing period. */
export interface OobUpgradeOffer {
  productId: string;
  name: string;
  category: string | null;
  cpuCores: number | null;
  ramGb: number | null;
  diskGb: number | null;
  price: number | null;
  priceDifference: number | null;
  priceDifferenceWithStorage: number | null;
  locationChangeRequired: boolean;
}

// A team's cloud-provider API credential. The token itself is never returned.
export interface CloudCredential {
  id: string;
  name: string;
  teamId: string;
  provider: string;
  createdAt: string;
  canWrite: boolean;
}

export type SecretStoreKind = "vault" | "infisical";

// A team's external secret store (HashiCorp Vault, Infisical). The credential is write-only — never returned by the API.
export interface SecretProvider {
  id: string;
  name: string;
  teamId: string;
  kind: string;
  address: string;
  lastVerifiedAt: string | null;
  refCount: number;
  createdAt: string;
  canWrite: boolean;
}

// A team's DNS-provider API credential (Cloudflare) for one-click custom-domain setup. The token is never returned.
export interface DnsCredential {
  id: string;
  name: string;
  teamId: string;
  provider: string;
  cfAccountId: string | null;
  lastVerifiedAt: string | null;
  createdAt: string;
  canWrite: boolean;
}

// A row in an auto-setup result. In a dry run it carries content/proxied/action (create|update|noop|delete|
// conflict); after an apply it carries recordId/action (created|updated|kept|deleted).
export interface DnsAutoSetupRecord {
  type: string;
  name: string;
  content?: string;
  proxied?: boolean;
  action: string;
  recordId?: string;
  existingId?: string | null;
}

// Result of POST /apps/:id/domain/auto-setup, discriminated by dryRun.
export interface DnsAutoSetupResult {
  dryRun: boolean;
  hostname: string;
  apex?: boolean;
  sslMode?: string;
  status?: string;
  records: DnsAutoSetupRecord[];
}

// The copy-paste records for a manual DNS setup at any provider.
export interface DnsManualRecords {
  hostname: string;
  records: Array<{ type: string; name: string; content: string }>;
}

// The drain targets the agent can ship to: http = Tugra batch JSON, loki = Grafana Loki push, datadog = Datadog
// intake, and (D7) the non-HTTP transports syslog (RFC 5424), gelf (GELF 1.1) and fluentd (Forward protocol).
export type LogDrainType = "http" | "loki" | "datadog" | "otlp" | "syslog" | "gelf" | "fluentd" | "cloudwatch";

/** Delivery state the hub derives for a drain (worst-of over the servers that ship it). */
export type DrainDelivery = "disabled" | "offline" | "agent_outdated" | "capability_revoked" | "pending" | "ok" | "error" | "invalid";

/** Closed set of failure classes an agent reports (no raw error text ever crosses the wire). */
export type DrainErrClass = "dns" | "dial" | "tls" | "timeout" | "refused" | "http" | "write" | "ack" | "policy" | "config" | "overflow";

export interface LogDrain {
  id: string;
  name: string;
  type: string;
  endpoint: string;
  enabled: boolean;
  hasToken: boolean;
  /** Custom request header names (the values are never returned). */
  headerNames?: string[];
  createdAt: string;
  // D7 (per-app drains): scope + container filter + per-transport options + egress flag + delivery.
  scope: "server" | "app";
  appId: string | null;
  containers: string[];
  options: Record<string, unknown> | null;
  allowPrivate: boolean;
  delivery: DrainDelivery;
  status: { sent: number; dropped: number; truncated?: number; errClass?: DrainErrClass; lastOkAt?: string } | null;
}

/** One app drain shipping logs off a server, as the SERVER operator sees it (no endpoint/options/token). */
export interface AppDrainSummary {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  appId: string;
  appName: string;
  delivery: DrainDelivery;
}

/** Create/update body of a log drain (server or app route). `options` carry NO secrets: the token field holds
 *  the http/loki/datadog bearer or the fluentd shared key. */
export interface LogDrainInput {
  name?: string;
  type?: LogDrainType;
  endpoint?: string;
  token?: string | null;
  /** Omitted keeps the stored headers, null clears them; an empty value keeps that header's stored value. */
  headers?: Record<string, string> | null;
  enabled?: boolean;
  containers?: string[];
  options?: Record<string, unknown> | null;
  allowPrivate?: boolean;
}

/** Where a pending package is listed: the container engine (updating it restarts Docker), kernel packages
 *  (need a reboot), everything else. Absent from a hub older than this field (treat as "other"). */
export type PackageGroup = "engine" | "kernel" | "other";
/** What an OS update run covers: everything, or everything except the container engine (apps keep running). */
export type PatchScope = "all" | "except-engine";

export interface UpgradablePackage {
  name: string;
  group?: PackageGroup;
  current: string;
  candidate: string;
}

export interface PatchInfo {
  supported: boolean;
  manager: string | null; // apt | dnf | yum | apk — the package manager detected on the server
  checkFailed: boolean; // the update check ran but errored (repo unreachable / bad GPG) — not "up to date"
  rebootRequired: boolean;
  /** Packages a normal update installs — excludes `phased`. */
  packages: UpgradablePackage[];
  /** `packages.length`: phased packages are not counted. */
  count: number;
  /** apt only: how many of `packages` are security updates; null/absent where the manager does not say. */
  securityCount?: number | null;
  /** apt only: upgradable packages Ubuntu is still rolling out gradually; a normal update defers them until this
   *  server's turn. Absent from a hub older than this field (treat as none). */
  phased?: UpgradablePackage[];
  /** apt only: packages a cut-off earlier run left half-configured; null when dpkg is clean. A check only REPORTS it —
   *  an update (which runs on the host and may restart the container engine) is what finishes it. */
  dpkgInterrupted: DpkgInterrupted | null;
  /** An update started earlier is still running on the host — this list is mid-flight, not final. */
  applyRunning: boolean;
}

export interface InterruptedPackage {
  name: string;
  state: "half-configured" | "unpacked" | "half-installed" | "triggers-pending";
}
export interface DpkgInterrupted {
  packages: InterruptedPackage[];
  /** Includes the container engine: finishing it restarts Docker, and with it every container. */
  containerEngine: boolean;
}

// Reboot server: a requested reboot, scheduled or in progress, and the verification report once the server is back.
export type RebootState = "SCHEDULED" | "STARTING" | "REBOOTING" | "WAITING_AGENT" | "VERIFYING" | "DONE";
export type RebootResult = "ok" | "degraded" | "failed" | "cancelled";
export type RebootContainerVerdict = "ok" | "missing" | "unhealthy" | "pending" | "skipped";
export type RebootDomainVerdict = "ok" | "not_answering" | "not_answering_before" | "pending" | "unverified";
export interface RebootReport {
  version: 1;
  checkedAt: string;
  rebooted: boolean;
  docker: "active" | "inactive" | "unknown";
  containers: { name: string; image: string; restartPolicy: string; hadHealthcheck: boolean; verdict: RebootContainerVerdict; detail?: string }[];
  domains: { host: string; verdict: RebootDomainVerdict; status: number | null }[];
  domainsNote?: "skipped_no_host_port" | "probe_unavailable";
  rebootRequired: "cleared" | "still_set" | "unknown";
  /** A closed failure code (rendered through reboot.reason.*), never raw output. */
  reason?: string;
  summary: { containersOk: number; containersExpected: number; domainsOk: number; domainsExpected: number };
}
export interface RebootView {
  id: string;
  serverId: string;
  mode: "now" | "scheduled";
  state: RebootState;
  result: RebootResult | null;
  requestedBy: string;
  scheduledAt: string | null;
  startedAt: string | null;
  agentBackAt: string | null;
  verifiedAt: string | null;
  createdAt: string;
  snapshot: { containers: number; domains: number; hostsHub: boolean } | null;
  report: RebootReport | null;
}
export interface RebootStatus {
  active: RebootView | null;
  last: RebootView | null;
}
export interface RebootPreview {
  containers: number;
  domains: number;
  hostsHub: boolean;
  agentOnline: boolean;
}
/** The algorithms a server relies on (GET /servers/:id/crypto-inventory). A line without names could not be read. */
export interface CryptoInventory {
  sshd: boolean;
  proxyCertificates: "read" | "none" | "unreadable";
  lines: Array<{
    item: "ssh_kex" | "ssh_host_key_algorithms" | "ssh_ciphers" | "ssh_macs" | "ssh_host_key" | "proxy_certificate" | "agent_identity";
    names: string[];
    bits: number | null;
    count: number | null;
    status: "pq_hybrid" | "classical" | "unknown";
  }>;
}

/** Post-quantum SSH only on a server (GET /servers/:id/ssh-kex). `keeps`: the hybrid key exchanges that stay; `drops`: what would no longer be accepted. */
export interface SshKexView {
  state: "off" | "native" | "trial" | "on";
  version: string | null;
  keeps: string[];
  drops: string[];
  trialEndsAt: string | null;
  blocker: "no_sshd" | "no_systemd" | "no_include" | "unsupported" | "tugra_sftp" | null;
  logins: Array<{ user: string; address: string; count: number }> | null;
  sftpDestinations: { names: string[]; others: number; unknown: number };
}
export type RebootRequest = { mode: "now"; confirmName: string } | { mode: "scheduled"; at: string; confirmName: string };

// Fleet-wide OS patching across many servers at once (non-writable servers are skipped, not errored).
/** One server's line in a background fleet job (GET /fleet/jobs/:id). */
export interface FleetJobItem<R = unknown> {
  serverId: string;
  state: "pending" | "running" | "done" | "failed" | "halted";
  /** Staged runs: 0 is the canary. */
  stage?: number;
  startedAt?: string;
  finishedAt?: string;
  result?: R;
  /** The last lines the operation printed, as they come in. */
  log?: string;
  /** The hub left the result and the log out: the server was removed or the reader lost access to it. */
  withheld?: boolean;
}
/** What a finished line of a "cleanup" job carries. */
export interface CleanupRunResult {
  reclaimed?: string;
  /** What became of the volumes that were approved. */
  volumes?: { removed: number; left: number };
  error?: string;
}
/** A fleet operation running in the hub: the request answers at once, the panel follows the job. */
export interface FleetJob<R = unknown> {
  id: string;
  kind: string;
  createdAt: string;
  finishedAt?: string;
  total: number;
  done: number;
  failed: number;
  skipped: string[];
  items: FleetJobItem<R>[];
  /** Staged runs: the stages in order; why the run stopped early (later servers are "halted"). */
  stages?: string[][];
  haltedReason?: string;
  /** Its starter stopped it: the servers that had not started are "halted". */
  stoppedAt?: string;
}
/** How far one long request got (GET /run-progress/:key); the work goes on in the hub when the request itself is cut off. */
export interface RunProgress {
  kind: string;
  startedAt: string;
  finishedAt?: string;
  total: number;
  done: number;
  failed: number;
  /** The hub stopped while it ran. */
  interrupted?: boolean;
  items: { id: string; name: string; state: "pending" | "running" | "done" | "failed" | "halted"; startedAt?: string; finishedAt?: string; error?: string }[];
}
/** One row of GET /fleet/jobs: a job the caller started, without its per-server lines. */
export type FleetJobSummary = Pick<FleetJob, "id" | "kind" | "createdAt" | "finishedAt" | "total" | "done" | "failed" | "haltedReason">;
export interface FleetPatchCheckRow {
  serverId: string;
  online: boolean; // false → the agent wasn't connected, so no check ran
  updates?: PatchInfo;
  error?: string;
}
export interface FleetPatchApplyRow {
  serverId: string;
  online: boolean;
  exitCode?: number; // 0 → applied cleanly
  error?: string;
  servicesRestarted?: string[]; // host services the update left stopped, started again
  servicesDown?: string[]; // host services still down after one start
}
export interface FleetPatchCheckResult {
  results: FleetPatchCheckRow[];
  skipped: string[]; // server ids the caller can't write (cross-team / insufficient role / unknown)
}
export interface FleetPatchApplyResult {
  results: FleetPatchApplyRow[];
  skipped: string[];
}

// Signed, digest-pinned self-update of the Go agent (one server or a fleet). The target version/image/sha256
// come only from the hub's ed25519-verified release manifest — never the request.
/** One server's outcome of a bulk capability grant/revoke (POST /servers/capabilities/bulk). */
export type BulkCapabilityResult =
  | { id: string; ok: true; capabilities: string[]; granted: string[]; revoked: string[] }
  | { id: string; ok: false; error: "not_found" | "forbidden" | "files_write_requires_files" | "failed" };

export interface AgentUpdateItem {
  serverId: string;
  status: "sent" | "offline" | "skipped" | "held"; // sent = dispatched; the new version shows once the agent reconnects; held = work is in flight on that server
  reason?: string; // skip reason: already-current | no-digest-for-arch | capability-not-granted | not-permitted; held reason: migration-active | force-not-permitted | restore-running (a forced update, and a restore nobody named)
  inFlight?: InFlightItem[]; // held: what is running on the server
}
/** How many remote agents run an older version than the hub (the "3/24 agents" notice). */
export interface AgentFleetStatus {
  current: string; // the hub's own release
  total: number; // remote servers with an enrolled agent, in teams the caller manages
  outdated: number;
  outdatedServerIds: string[];
  autoUpdate: boolean; // "Apply updates automatically" is on: the hub rolls them out one by one by itself
  hubBehind: boolean; // a newer release is published than the hub runs: the hub updates first, agents follow
  held: { serverId: string; inFlight: InFlightItem[] }[]; // servers with work in flight: no agent update starts on them until it ends
  failed?: AgentUpdateFailure[]; // agents whose last update failed before it handed over (the agent's own report)
}
export interface AgentUpdateFailure {
  serverId: string;
  to: string; // the version the update was for
  phase: string; // validate | pull | resolve | helper
  error: string; // the agent's own reason
  at: string;
}
export interface AgentUpdateResponse {
  status: "ok" | "unconfigured" | "error" | "hub-behind"; // unconfigured = no signed manifest; error = couldn't verify it; hub-behind = a newer release is published: update the hub first
  total: number;
  sent: number;
  offline: number;
  skipped: number;
  held: number; // servers left alone because work is in flight on them
  results: AgentUpdateItem[];
}

// Migrator discover/adopt: a foreign (non-Tugra) container found on a server.
export interface DiscoveredPort {
  host: number | null; // published host port, or null when only exposed
  container: number;
  protocol: "tcp" | "udp";
}
export interface DiscoveredEnv {
  key: string;
  value: string;
}
export interface DiscoveredMount {
  type: string;
  source: string;
  target: string;
}
export interface DiscoveredContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  ports: DiscoveredPort[];
  env: DiscoveredEnv[];
  mounts: DiscoveredMount[];
  restartPolicy: string;
  isTugra: boolean;
  composeProject: string | null;
  /** Coolify or Dokploy runs this container: it moves with that platform's import, not by adoption. */
  managedBy?: "coolify" | "dokploy" | null;
  /** The platform's own stack (not an app it deployed): it stays where it is. */
  platformInfra?: boolean;
  /** A Docker Swarm service task: not adopted one by one. */
  swarm?: boolean;
  adoptable: boolean; // false for compose-managed, platform-managed and Swarm containers
}

export type StackRefusal = "tugra" | "managed" | "no_config" | "unsafe_path" | "bad_name" | "name_clash";
/** A docker compose project found on a host, with whether Tugra can adopt it whole, in place. */
export interface DiscoveredStack {
  project: string;
  workingDir: string | null;
  configFiles: string[];
  services: { service: string; image: string; ports: number[]; state: string; containers: number }[];
  volumes: { service: string; name: string; target: string }[];
  /** The first member row in the adopt table: "Adopt stack" sits on it. */
  firstContainer: string;
  adoptable: boolean;
  reason: StackRefusal | null;
  managedBy: "coolify" | "dokploy" | null;
}

export interface MetricsSample {
  ts: number;
  cpu: number;
  memUsed: number;
  memTotal: number;
  diskUsed: number;
  diskTotal: number;
  netRx: number;
  netTx: number;
  diskRead: number;
  diskWrite: number;
  load1?: number;
  load5?: number;
  load15?: number;
  swapUsed?: number;
  swapTotal?: number;
  temp?: number;
  sensors?: Record<string, number>;
  gpus?: GpuStat[];
  battery?: BatterySample | null;
  /** Per-minute PEAK cpu % — only on rollup-backed (7d/30d) history reads, where `cpu` is the bucket average. */
  cpuMax?: number;
}

export interface GpuStat {
  name: string;
  util: number;
  memUsed: number;
  memTotal: number;
  temp?: number;
  power?: number;
}

export interface BatterySample {
  percent: number;
  state: string;
}

export type MetricsRange = "1h" | "6h" | "24h" | "7d" | "30d";

/** One row of GET /fleet/metrics/trend: a server's recent per-minute CPU / memory % (sparkline source). */
export interface FleetTrendRow {
  serverId: string;
  points: { ts: number; cpu: number; mem: number | null }[];
}

/** One row of GET /fleet/metrics/latest: a server's newest sample, for the fleet overview table. */
export interface FleetLatestRow {
  serverId: string;
  sample: MetricsSample;
}

/** One row of GET /fleet/containers/hottest: a live container on a visible server, ranked by CPU. */
export interface HottestContainerRow {
  serverId: string;
  serverName: string;
  containerName: string;
  label: string; // friendly name ("WordPress · db", "hub-api") — show this, not the raw tugra_ name
  kind: "app" | "db" | "system" | "other";
  resourceId?: string;
  service?: string;
  /** Project / environment the container belongs to when its labels say so (Coolify-managed containers). */
  project?: string;
  environment?: string;
  /** What the row's icon needs, for an app or a database. */
  icon?: { updatedAt: string | null; key: string | null; imageKey: string | null; brand: string | null; favicon: string | null };
  cpu: number;
  memUsed: number;
  memTotal: number;
  memPct: number;
  netRx: number;
  netTx: number;
  blkRead: number;
  blkWrite: number;
}

/** GET /dashboard/insights: read-only digests behind the Command Center cards. */
export interface DashboardDiskForecastRow {
  serverId: string;
  serverName: string;
  usedPct: number;
  freeBytes: number;
  growthBytesPerDay: number | null;
  /** null = not filling up / not enough history; 0 = already full. */
  daysToFull: number | null;
}
export interface DashboardBackupRow {
  id: string;
  kind: "database" | "volume";
  resourceId: string;
  resourceName: string;
  status: "PENDING" | "RUNNING" | "SUCCESS" | "FAILED";
  createdAt: string;
  sizeBytes: number | null;
}
export interface DashboardDeployRow {
  id: string;
  appId: string;
  appName: string;
  status: "QUEUED" | "RUNNING" | "SUCCESS" | "FAILED" | "CANCELLED";
  trigger: string | null;
  createdAt: string;
  durationMs: number | null;
}
export type AttentionSeverity = "down" | "failed" | "at_risk" | "heads_up";
export type AttentionKind =
  | "server_offline" | "monitor_down" | "ping_missed"
  | "deploy_failed" | "restore_test_failed" | "update_failed" | "certificate_error"
  | "disk_filling" | "no_backup_schedule" | "backup_overdue" | "exposed_service" | "hub_health"
  | "certificate_expiring" | "app_stopping";
export interface AttentionItem {
  key: string;
  kind: AttentionKind;
  id: string;
  name: string;
  since: string | null;
  canAct: boolean;
  /** The deployment, restore test or app setting it is about. */
  ref?: string;
  days?: number;
  usedPct?: number;
  count?: number;
  outcome?: string;
  warning?: HubHealthWarning;
  until?: string;
}
/** GET /dashboard/attention: worst first; three or more of a kind share a row. */
export interface Attention {
  rows: { kind: AttentionKind; severity: AttentionSeverity; total: number; items: AttentionItem[] }[];
  counts: Record<AttentionSeverity, number>;
  snoozed: AttentionItem[];
  /** What could not be read. */
  unread: ("servers" | "monitors" | "pings" | "deploys" | "backups" | "updates" | "certificates" | "disks" | "hub" | "apps")[];
}
export interface DashboardInsights {
  diskForecast: DashboardDiskForecastRow[];
  backups: { windowDays: number; ok: number; failed: number; running: number; recent: DashboardBackupRow[] };
  deploys: DashboardDeployRow[];
}

export interface ContainerMetricSample {
  ts: number;
  cpu: number;
  memUsed: number;
  memTotal: number;
  memPct: number;
  netRx: number;
  netTx: number;
  blkRead: number;
  blkWrite: number;
  /** Per-minute PEAK cpu % — only on rollup-backed (7d/30d) reads. */
  cpuMax?: number;
}

export interface AppContainerMetrics {
  containers: { name: string; samples: ContainerMetricSample[] }[];
}

export interface ContainerInventoryRow extends ContainerMetricSample {
  name: string;
  containerId: string;
  label: string; // friendly name ("WordPress · db", "hub-api") — show this, not the raw tugra_ name
  kind: "app" | "db" | "system" | "other";
  resourceId?: string;
  service?: string;
  // Last-known crash/health state (from the container-health poll), joined server-side for badges.
  // Optional: absent when the poll hasn't recorded this container yet, so a row with none shows no badge.
  restartCount?: number;
  exitCode?: number;
  oomKilled?: boolean;
  health?: string | null;
  finishedAt?: string | null;
}

export interface ServerContainers {
  containers: ContainerInventoryRow[];
}

// Host-wide list INCLUDING stopped containers (live `docker ps -a`), so the Containers tab can show a
// stopped container and offer Start. No stats — state is docker's own (running/exited/created/paused/…).
export interface HostContainer {
  name: string;
  state: string;
  kind: "app" | "db" | "system" | "other";
  label: string;
  resourceId?: string;
  // Last-known crash/health state (from the container-health poll), joined server-side so a stopped
  // container can be badged "Exit 137" / "OOM" / restart count. Optional — absent when not yet recorded.
  restartCount?: number;
  exitCode?: number;
  oomKilled?: boolean;
  health?: string | null;
  finishedAt?: string | null;
}
export interface HostContainers {
  containers: HostContainer[];
}

/** A Docker volume of a server. `keep` says why it cannot be removed there; null: nothing uses it. */
export interface HostVolume {
  name: string;
  driver: string;
  createdAt: string | null;
  kind: "app" | "db" | "system" | "leftover" | "other";
  label?: string;
  resourceId?: string;
  project?: string;
  /** The folder or remote export behind a volume that is only a link to it. */
  device?: string;
  usedBy: { name: string; running: boolean }[];
  keep: "used" | "alias" | "app" | "db" | "system" | "stack" | "swarm" | "unsure" | null;
}
export interface HostVolumes {
  canRemove: boolean;
  volumes: HostVolume[];
}

// Read-only runtime view of an app's containers + recent crash/OOM episodes, surfaced from the
// container-health poll (ContainerState / ContainerEvent). Dates are ISO strings. The raw log tail is
// gated server-side: `logTail` is null + `logRedacted` true for callers without read:secrets + apps:config.
export interface ContainerRuntimeState {
  containerName: string;
  status: string;
  exitCode: number;
  oomKilled: boolean;
  restartCount: number;
  health: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}
export interface ContainerCrashEvent {
  id: string;
  containerName: string;
  ts: string;
  kind: string; // "crash" | "oom"
  exitCode: number;
  oomKilled: boolean;
  restartCount: number;
  restartDelta: number;
  reason: string | null;
  logTail: string | null;
  logRedacted: boolean;
}
/** Do the app's settings differ from what its serving deployment dispatched? `unknown` when that cannot be told cheaply. */
export interface AppPendingChanges {
  state: "same" | "changed" | "unknown";
}
export interface AppRuntimeState {
  containers: ContainerRuntimeState[];
  events: ContainerCrashEvent[];
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export type MonitorType = "HTTP" | "TCP" | "METRIC" | "KEYWORD" | "PING" | "DNS" | "HEARTBEAT";
export type MonitorStatus = "UP" | "DOWN" | "PENDING";

export interface Monitor {
  id: string;
  name: string;
  type: MonitorType;
  target: string;
  serverId: string | null;
  metric: string | null;
  thresholdPct: number | null;
  /** DISK/CPU/MEM: usage from which a warning is sent; the monitor stays up until thresholdPct. */
  warnPct?: number | null;
  thresholdValue?: number | null; // load average, °C or MB/s limit for LOAD*, TEMP and NET metric monitors
  status: MonitorStatus;
  intervalSec: number;
  retries: number;
  /** Consecutive good checks before a DOWN monitor counts as recovered (1..10). */
  recoveryChecks?: number;
  timeoutMs: number;
  resendEvery: number;
  enabled: boolean;
  method?: string | null;
  keyword?: string | null;
  keywordInvert?: boolean;
  acceptedStatus?: string[];
  /** Headers / basic auth / body are set (their values are never returned). */
  hasRequestOptions?: boolean;
  ignoreTls?: boolean;
  maxRedirects?: number;
  upsideDown?: boolean;
  dnsRecordType?: string | null;
  dnsServer?: string | null;
  dnsExpect?: string | null;
  auto: boolean;
  appId: string | null;
  channelIds: string[];
  teamId: string;
  role: Role;
  canWrite: boolean;
  createdAt: string;
  /** Who else is told while nobody takes an outage. These three are absent from an older hub. */
  escalation?: { channelId: string; afterMin: number }[];
  /** The outage it is in now. */
  outage?: { startedAt: string; acknowledgedAt: string | null; acknowledgedBy: string | null; escalated: number } | null;
  /** Its alerts wait for the end of this maintenance. */
  silence?: { until: string; title: string } | null;
  /** The servers it is also checked from. Absent from an older hub, empty for members whose access is limited. */
  points?: MonitorPoint[] | null;
  /** HEARTBEAT only: when the scheduled job is expected to ping, and what its pings say now. */
  job?: {
    everySec: number | null;
    cron: string | null;
    timezone: string | null;
    graceSec: number;
    lastPingAt: string | null;
    nextExpectedAt: string | null;
    state: "waiting" | "up" | "late" | "down";
    failed: boolean;
  } | null;
}

/** A server a monitor is also checked from, and what it saw last. `unknown`: it could not look, and has no vote. */
export interface MonitorPoint {
  serverId: string;
  name: string;
  state: "up" | "down" | "unknown";
  reason: "waiting" | "offline" | "outdated" | "not_granted" | "blocked" | "own_address" | "busy" | "no_answer" | null;
  ms: number;
  msg: string | null;
  checkedAt: string | null;
}

export interface Heartbeat {
  ts: number;
  status: MonitorStatus;
  ms: number;
  msg: string | null;
  /** Machine-readable failure class, e.g. "cf:522" (Cloudflare to origin). */
  cause?: string | null;
  important: boolean;
}

// ── Uptime Kuma import ──
export type KumaSource =
  | { kind: "backup"; json: string }
  | { kind: "server"; serverId: string; container?: string };

export interface KumaWarning {
  code: string;
  params?: Record<string, string | number>;
}

export interface KumaPlanMonitor {
  ref: string;
  name: string;
  kumaType: string;
  type: string | null;
  target: string | null;
  action: "create" | "exists" | "unsupported" | "group";
  reason?: string;
  warnings: KumaWarning[];
  channelRefs: string[];
}

export interface KumaPlanChannel {
  ref: string;
  name: string;
  kumaType: string;
  type: string | null;
  action: "create" | "reuse" | "unsupported";
  reason?: string;
  warnings: KumaWarning[];
  usedBy: number;
  existingId?: string;
}

export interface KumaPlan {
  monitors: KumaPlanMonitor[];
  channels: KumaPlanChannel[];
  totals: { monitors: number; create: number; exists: number; unsupported: number; channelsToCreate: number };
}

export interface KumaApplyItem {
  ref: string;
  name: string;
  status: "created" | "reused" | "exists" | "skipped" | "failed";
  id?: string;
  error?: string;
}

export interface KumaApplyResult {
  channels: KumaApplyItem[];
  monitors: KumaApplyItem[];
  totals: { monitorsCreated: number; monitorsFailed: number; channelsCreated: number; channelsFailed: number };
}

export interface KumaContainer {
  container: string;
  image: string;
  state: string;
  hasData: boolean;
}

export interface Channel {
  id: string;
  name: string;
  type: string;
  teamId: string;
  enabled: boolean;
  eventTypes: string[];
  /** Routing rule: category ids (empty = eventTypes only), minimum severity, Telegram topic per category. */
  categories: string[];
  minSeverity: string;
  topics: Record<string, number> | null;
  /** Delivery rules: quiet hours, per-minute rate limit and repeat window. {} = hub defaults. */
  policy?: ChannelPolicy;
  canWrite: boolean;
}

/** A channel's delivery rules (all optional; absent = the service default). */
export interface ChannelPolicy {
  quietHours?: { from: string; to: string; tz: string; allowCritical: boolean };
  rateLimitPerMin?: number;
  /** Seconds in which a repeat of the same alert folds into one summary; 0 = off. */
  dedupeWindowSec?: number;
}

/** The body of a policy save: null clears a field back to its default. */
export interface ChannelPolicyInput {
  quietHours?: { from: string; to: string; tz: string; allowCritical: boolean } | null;
  rateLimitPerMin?: number | null;
  dedupeWindowSec?: number | null;
}

/** POST /channels/parse-url: what a pasted Shoutrrr/Apprise URL would create. Credentials are masked. */
export interface ParsedChannelUrl {
  type: string;
  suggestedName: string;
  config: Record<string, string>;
}

/** GET /teams/:id/digest: the weekly team digest setting. */
export interface TeamDigest {
  teamId: string;
  enabled: boolean;
  channelId: string | null;
  channelName: string | null;
  lastSentAt: string | null;
  /** Hour of day (hub time zone) it goes out, on Mondays. */
  hour: number;
  timezone: string;
}

/** One passkey of the signed-in user (GET /auth/passkeys). */
export interface Passkey {
  id: string;
  name: string;
  /** The panel host it works on. */
  host: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** What the hub asks the browser to make a passkey with (binary fields as base64url). */
export interface PasskeyCreateOptions {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: "public-key"; alg: number }[];
  excludeCredentials: { type: "public-key"; id: string }[];
  authenticatorSelection: { residentKey: "required"; requireResidentKey: boolean; userVerification: "required" };
  attestation: "none";
  timeout: number;
}

export interface PasskeyLoginOptions {
  challenge: string;
  rpId: string;
  userVerification: "required";
  timeout: number;
}

/** One browser/device registered for Web Push by the signed-in user (GET /push/devices). */
export interface PushDevice {
  id: string;
  deviceLabel: string | null;
  /** The push service host (the full endpoint URL is never returned). */
  service: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** GET /channels/events — the subscribable event ids plus the routing vocabulary (category + severity ids). */
export interface ChannelVocabulary {
  events: string[];
  categories?: string[];
  eventCategories?: Record<string, string>;
  severities?: string[];
}

export type DeliveryStatus = "PENDING" | "SENT" | "FAILED" | "DEAD";

/** A single notification-delivery attempt row (GET /channels/:id/deliveries). Read-only history:
 *  title/summary/level are the snapshot frozen at enqueue; lastError is server-side sanitized. */
export interface Delivery {
  id: string;
  channelId: string;
  event: string;
  level: string;
  title: string;
  summary: string;
  status: DeliveryStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string; // ISO
  sentAt: string | null; // ISO
}

export interface AuditEntry {
  id: string;
  actor: string;
  action: string;
  target: string | null;
  meta: unknown;
  createdAt: string;
  /** More than one: the same thing repeated within the hour, the last time at `lastAt`. An older hub sends neither. */
  count?: number;
  lastAt?: string | null;
}

export interface AuditPage {
  entries: AuditEntry[];
  nextCursor: string | null;
}

export interface GitSource {
  id: string;
  name: string;
  teamId: string;
  provider: string;
  /** Provider kind: a GitHub App or a token provider of the Gitea family. */
  kind: GitSourceKind;
  /** GitHub App id (github only; null for a token source). */
  appId: string | null;
  appSlug: string | null;
  installationId: string | null;
  htmlUrl: string | null;
  /** Token providers: the instance base URL. */
  apiUrl: string | null;
  /** A credential is stored. The credential itself is write-only and never returned. */
  hasToken: boolean;
  /** The only repository host this source's credential authenticates (github.com for a GitHub App, the instance host otherwise). */
  cloneHost: string;
  createdAt: string;
  canWrite: boolean;
  /** Shared with every team by the instance owner (absent on an older hub). */
  sharedAllTeams?: boolean;
  /** GitHub App: the accounts / organizations it is installed on (absent on an older hub). */
  installations?: GitSourceInstallation[];
  /** GitHub App: where GitHub delivers push events (null when no webhook secret is stored). */
  webhookUrl?: string | null;
  hasWebhook?: boolean;
}

export interface GitSourceInstallation {
  installationId: string;
  accountLogin: string | null;
  accountType: string | null;
  avatarUrl: string | null;
}

/** The pre-filled GitHub App manifest the browser posts to GitHub (opaque to the UI). */
export interface GithubManifestStart {
  postUrl: string;
  manifest: Record<string, unknown>;
  /** false when the hub cannot receive webhooks from the internet. */
  webhookActive: boolean;
}

export type GitSourceKind = "github" | "gitea" | "forgejo" | "codeberg";

export interface SourceRepo {
  fullName: string;
  cloneUrl: string;
  private: boolean;
  defaultBranch: string | null;
}

export interface SourceBranch {
  name: string;
}

export interface Registry {
  id: string;
  name: string;
  teamId: string;
  type: string;
  url: string | null;
  username: string;
  imagePrefix: string | null;
  createdAt: string;
  canWrite: boolean;
}

export type BulkTaskStatus =
  | "PENDING"
  | "RUNNING"
  | "DONE"
  | "FAILED"
  | "SKIPPED";

export interface BulkTask {
  id: string;
  serverId: string;
  status: BulkTaskStatus;
  exitCode: number | null;
  output: string | null;
  finishedAt?: string | null;
  /** The hub left the output out: the server was removed or the reader may no longer run commands there. */
  withheld?: boolean;
}

export interface BulkOperation {
  id: string;
  command: string;
  /** When its starter stopped it; the servers it had not reached are SKIPPED. */
  cancelRequestedAt?: string | null;
  tasks: BulkTask[];
}

// ── importer (Coolify / local-docker fleet import) ──
export type ImportRiskLevel = "info" | "warn" | "blocker";
export interface ImportRisk {
  level: ImportRiskLevel;
  code: string;
  message: string;
}
export interface ImportPlanItem {
  itemRef: string;
  kind: "app" | "database" | "volume" | "service";
  name: string;
  proposed: Record<string, unknown>;
  risks: ImportRisk[];
  dependsOn: string[];
}
export type DbDataPlane = "one-click" | "manual" | "blocked" | "volume";
/** How a Coolify service stack imports: ready, imported without some members / data, or not imported at all. */
export type ImportServiceVerdict = "importable" | "partial" | "skipped";
/** Per-service operator choices, keyed by plan itemRef (mirrors the hub's ServiceChoice). They can only narrow or rename. */
export interface ImportServiceChoice {
  skip?: boolean;
  name?: string;
  environmentId?: string;
  targetServerId?: string;
  serviceDomains?: Array<{ service: string; hostname: string; port: number }>;
  hostnameMap?: Record<string, string>;
  volumes?: Record<string, { policy: "copy" | "empty" | "skip"; owner?: { uid: number; gid: number } }>;
  dropMembers?: string[];
  pinImages?: boolean;
  pins?: Record<string, string>;
  privateNetwork?: boolean;
  hold?: boolean;
  /** Variables of the stack read from a secret store at each deploy instead of copied (Pro). */
  secrets?: Record<string, ImportSecretBinding>;
}
/** One service's review card (variable NAMES, compose keys, volume keys, hostnames and fixed reasons only: never a value). */
export interface ImportServicePreview {
  itemRef: string;
  name: string;
  sourceServer?: string;
  verdict: ImportServiceVerdict;
  compat: "template" | "passthrough" | "blocked";
  members: Array<{ name: string; status: "kept" | "dropped"; reason?: string }>;
  env: { resolved: string[]; missing: string[]; secretsAvailable: boolean };
  domains: Array<{ service: string; hostname: string; port: number }>;
  domainHints: Array<{ service: string; port: number }>;
  volumes: Array<{ key: string; origin: "named" | "host-bind"; policy: "copy" | "empty" | "skip"; dataPlane: string; mounts: Array<{ service: string; path: string }>; /** Size at the source, where it says. */ bytes?: number }>;
  /** The host ports it publishes; `inUse`: something on the chosen target server has the port already. Absent on an older hub. */
  ports?: Array<{ service: string; hostPort: number; hostPortEnd?: number; protocol: "tcp" | "udp"; inUse?: true; usedBy?: string }>;
  files: { needed: string[]; available: string[] };
  notCarried: ImportCoverageEntry[];
  blockers: Array<{ code: string; message: string }>;
  floating: string[];
  pinned: string[];
  hold: boolean;
  /** The name it would be created with is taken: an app of that name is on the target team, or another item of this import uses it. */
  nameClash?: "team" | "import";
}
/** A post-import checklist row: i18n kind + short params only (no source free text). */
export interface ImportChecklistItem {
  kind: "deploy-after-data" | "data-step" | "quiesce" | "dns" | "tunnel" | "repoint-dependents" | "unpinned-image" | "not-carried" | "reach";
  severity: "info" | "warn";
  params: Record<string, string | number | string[]>;
}
/** An applied service task's secret-free summary. */
export interface ImportServiceTaskView {
  members: string[];
  dropped: Array<{ field: string; reason: string; reasonCode?: string; reasonParams?: Record<string, string | number> }>;
  configMounts: number;
  serviceDomains: { applied: number; unmapped: Array<{ field: string; reason: string }> };
  privateNetwork?: { network: string; alias: string };
  volumes: Array<{ key: string; dockerName: string; policy: string; dataPlane: string; state: string }>;
  hold: boolean;
  checklist: ImportChecklistItem[];
  steps: Array<{ name: string; status: string }>;
}
/** The remote PaaS sources the wizard can connect to (local-docker adoption has its own UI on a server's page). */
export type ImportRemoteKind = "coolify" | "dokploy" | "caprover" | "portainer";
/** One field present on the source that Tugra does not carry: a field NAME + a fixed reason, never a value. */
export interface ImportCoverageEntry {
  field: string;
  /** English fallback; the UI translates `reasonCode` (+ `reasonParams`) and only shows this for an unknown code. */
  reason: string;
  reasonCode?: string;
  reasonParams?: Record<string, string | number>;
  level: "warn" | "info";
}
export interface ImportCoverageApp {
  itemRef: string;
  name: string;
  notCarried: ImportCoverageEntry[];
}
export type ImportEnvReason = "NO_VALUE" | "SHARED_UNEXPANDED" | "MAGIC" | "LOCKED";
/** Strict-env summary (Coolify): variable NAMES + reason codes only, never values. */
export interface ImportCoverageEnvApp {
  itemRef: string;
  name: string;
  unresolved: Array<{ key: string; reason: ImportEnvReason }>;
  invalidKeys: string[];
  previewSkipped: number;
  tokenReadOnly: boolean;
}
export interface ImportCoverage {
  apps: ImportCoverageApp[];
  env?: { apps: ImportCoverageEnvApp[] };
  git?: { apps: number; https: number; ssh: number; githubApp: number };
}
/** An operator acknowledgement of an ackable plan blocker ("create the app WITHOUT these variables"). */
export interface ImportAck {
  code: "app.env.unresolved" | "app.env.key.invalid";
  itemRef?: string;
}

/** The plan-step choices an apply must carry whichever screen sends it (one-click or "Review & rename"): env acks,
 *  per-service choices and the physical-copy data modes. Computed once in the plan view; each part only when set. */
export interface ImportApplyExtras {
  acks?: ImportAck[];
  serviceChoices?: Record<string, ImportServiceChoice>;
  dbDataModes?: Record<string, "volume">;
}
/** One source project of the plan: its name and the itemRefs that live in it. */
export interface ImportSourceProject {
  ref: string;
  name: string;
  itemRefs: string[];
  /** The Coolify team the project belongs to (agent read only). */
  team?: { ref: string; name: string };
}
/** What one agent read of a Coolify host says about itself: counts and versions only (mirrors @tugra/shared AgentReadMeta). */
export interface ImportAgentRead {
  transport: "agent";
  agentServerId: string;
  schemaVersion: string | null;
  coolifyImage: string | null;
  readAt: string;
  counts: { teams: number; projects: number; servers: number; applications: number; databases: number; services: number };
  secretCounts?: Record<string, number>;
}
/** How sure the hub is that a source server is a Tugra server (mirrors @tugra/shared HostMatchStatus and HostEvidence). */
export interface ImportHostMatch {
  status: "certain" | "probable" | "ambiguous" | "none";
  linkedBy: "auto" | "user" | null;
  evidence: Array<{ kind: "ssh_host_key" | "machine_id" | "docker_engine_id" | "ip" | "hostname" | "cloud_instance_id"; equal: boolean }>;
}
/** The registered Tugra server that is the same machine as a source server, found by the hub (a verdict, never the source's address). */
export interface ImportTugraMatch {
  serverId: string;
  name: string;
  teamId: string;
  via: "public-ip" | "reported-ip" | "hostname" | "owner";
  /** certain: a public address matched; probable: a private range or only the host name matched. */
  confidence: "certain" | "probable";
}
export interface ImportPreflight {
  databases: Array<{ name: string; /** The plan itemRef of the database: a scoped preview keeps the rows of the items it keeps, whatever their names. */ itemRef?: string; engine: string; dataPlane: DbDataPlane; reason: string; backup?: { schedules?: number; s3?: boolean; interval?: string; targets?: string[] } }>;
  services: Array<{ name: string; /** The plan itemRef of the stack. */ itemRef?: string; members: number; note: string; objectStore?: true; verdict?: ImportServiceVerdict; hold?: boolean; volumes?: Array<{ key: string; dataPlane: string; origin?: "host-bind"; /** Size at the source, where it says. */ bytes?: number }> }>;
  appsWithVolumeData: number;
  volumeDataNote?: string;
  volumes?: Array<{ app: string; /** The plan itemRef of the app that owns the volume. */ itemRef?: string; mountPath: string; type?: "named" | "bind"; dataPlane: "hub-staged" | "manual-large" | "manual" | "unknown-size" | "stream"; reason: string; fidelity?: string }>;
  /** Per-app "what is not carried over" (advisory; presence-only). */
  coverage?: ImportCoverage;
  /** Coolify: apps whose variables are unreadable because the API token lacks read:sensitive. */
  env?: { tokenReadOnlyApps: number };
  /** Git hosts the apps clone from (host + app count). */
  git?: { hosts: Array<{ host: string; apps: number }> };
  /** The source servers by name (Coolify, Dokploy), so a host is shown by its name and not by its uuid. */
  hosts?: Array<{ ref: string; name?: string; controlPlane?: true; unreachableCount?: number; os?: string; /** The Coolify team the server belongs to (agent read only). */ team?: { ref: string; name: string }; tugra?: ImportTugraMatch; match?: ImportHostMatch; /** The matched registered server's agent is online (a move needs an agent on both ends). */ agentOnline?: boolean }>;
  /** Agent transport only: what the one agent read found, and the Coolify teams of the projects. */
  agentRead?: ImportAgentRead;
  teams?: Array<{ ref: string; name: string }>;
  /** The consent for reading secret values that stands for this session now (the classes it covers); absent = none. */
  secretsConsent?: { classes: string[] };
  /** Values the agent could not open (names and a fixed code only). */
  unreadable?: Array<{ itemRef: string; field: string; code: string }>;
  /** The Tugra server the source's own panel box is (Dokploy: items that live on no named server). A verdict only, never an address. */
  panel?: { tugra: ImportTugraMatch };
  /** The source team's name (Coolify), to default the target team by name. */
  sourceTeam?: string;
  /** The ref of the Coolify team picked for an agent session (several teams). */
  sourceTeamRef?: string;
  /** The owner's Coolify team to Tugra team mapping (agent session): Coolify team ref to Tugra team id, null = that team is left out. Absent until saved. */
  teamMap?: Record<string, string | null>;
  /** The source projects with the plan items (apps, databases, services) in each, so the first import step can select whole projects. */
  projects?: ImportSourceProject[];
  /** Apps already failing at the source (exited, unhealthy, crash-looping): they migrate as they are. */
  sourceHealth?: Array<{ itemRef: string; name: string; health: "unhealthy" | "unknown" | "exited"; status?: string; restartCount: number | null }>;
}
/** Something the source has that the import leaves behind (a Swarm stack, a container outside any stack, a registry login), with the reason. */
export interface ImportNotMoved {
  kind: "environment" | "stack" | "container" | "volume" | "registry";
  name: string;
  serverRef?: string;
  reason: string;
  reasonCode?: string;
  reasonParams?: Record<string, string | number>;
}
export interface ImportPlan {
  sourceKind: string;
  mode: "copy" | "takeover";
  items: ImportPlanItem[];
  totals: { apps: number; databases: number; volumes: number; blockers: number; services?: number };
  warnings: string[];
  /** What stays at the source (additive, outside planHash). Absent for a source that does not list it, and on an older hub. */
  notMoved?: ImportNotMoved[];
  /** The notes of `warnings` that are about specific items, with the itemRefs they are about (additive, outside planHash). Absent on an older hub. */
  scopedWarnings?: Array<{ text: string; itemRefs: string[] }>;
  planHash: string;
  preflight?: ImportPreflight;
  /** Additive, outside planHash. Absent on a hub that predates editable mappings (the review step is then hidden). */
  mapping?: { features: string[]; stored: ImportMappingDoc | null; storedVersion: number | null; scopeKey: string };
}

// ── editable import mapping (names + placement only — never a secret) ──
/** Where one value is read from instead of being copied: a connected secret store and a locator in it. */
export interface ImportSecretBinding {
  providerId: string;
  remoteKey: string;
}
export interface ImportMappingItem {
  include?: boolean;
  name?: string;
  project?: string;
  environment?: string;
  containerAlias?: string | null;
  dbIdentifier?: string;
  /** apps: variable name to the store it is read from */
  secrets?: Record<string, ImportSecretBinding>;
  /** databases: the store the password is read from */
  passwordFrom?: ImportSecretBinding;
}
export interface ImportMappingDoc {
  version: 1;
  scope?: { sourceKind: ImportRemoteKind; scopeKey?: string };
  items: Record<string, ImportMappingItem>;
  projects: Record<string, { name?: string; environments?: Record<string, string> }>;
  gitSources: Record<string, { name: string }>;
  acks: string[];
}
export type ImportConflictLevel = "error" | "warn" | "info";
export interface ImportConflict {
  code: string;
  level: ImportConflictLevel;
  itemRef?: string;
  ref?: string;
  field?: "name" | "project" | "environment" | "containerAlias" | "dbIdentifier" | "secrets" | "passwordFrom";
  params: Record<string, string | number>;
  requiresAck?: boolean;
  ackKey?: string;
  acked?: boolean;
}
export interface ImportEffectiveItem {
  itemRef: string;
  kind: "app" | "database";
  sourceName: string;
  include: boolean;
  name: string;
  project: string | null;
  environment: string | null;
  containerAlias?: string | null;
  dbIdentifier?: string;
  /** The source's variable names (apps). Never a value. */
  envKeys?: string[];
  secrets?: Record<string, ImportSecretBinding>;
  passwordFrom?: ImportSecretBinding;
  origin: { name: "source" | "mapping"; placement: "mapping" | "tree" | "default" | "selected"; alias?: "mapping"; dbIdentifier?: "mapping" | "derived" };
  status: "pending" | "blocked" | "already_imported" | "excluded";
  existing?: { resourceType: string; resourceId: string; name: string };
  changed: Array<"name" | "project" | "environment" | "containerAlias" | "include">;
  drift?: Array<"name" | "environment" | "containerAlias">;
}
export interface ImportResolved {
  version: 1;
  effective: ImportEffectiveItem[];
  projects: Array<{ name: string; environments: string[]; willCreate: boolean; envsToCreate: string[]; itemCount: number }>;
  gitSources: Array<{ ref: string; sourceName: string; name: string; exists: boolean }>;
  conflicts: ImportConflict[];
  orphans: string[];
  mappingHash: string;
  counts: { renamed: number; moved: number; excluded: number; aliased: number; newProjects: number; newEnvironments: number };
}
export interface ImportStoredMapping {
  doc: ImportMappingDoc | null;
  version: number | null;
  label: string | null;
  lastAppliedAt: string | null;
}
/** The short-lived encrypted connection returned by import_connect. */
/** `GET /import/egress-ip`: the address the source sees this hub connect from. `ip: null` = the hub cannot tell (never guessed). */
export interface ImportEgressIp {
  ip: string | null;
  source: "env" | "server" | "unknown";
}

/** Why a source refused the connection (a stable code from the hub); drives which single note the wizard shows. */
export type ImportConnectFailureCode = "allowed-ips" | "api-disabled" | "scoped-token" | "exceeds-access" | "ability" | "forbidden" | "unauthorized" | "rate-limited" | "other";
/** The one-line connection test: a refusal with its code, or the facts a pasted token can see (null = the source cannot tell). */
export type ImportTestResult =
  | { ok: false; code: ImportConnectFailureCode; message: string }
  | { ok: true; team?: string; suggestedLabel?: string; apps: number | null; databases: number | null; services: number | null; sensitive: boolean | null };

export interface ImportSession {
  sessionId: string;
  expiresAt: string;
}
/** The answer of connecting Coolify through its host's agent: the session plus what the first read found. */
export interface ImportAgentSession extends ImportSession {
  read: ImportAgentRead;
  /** The Coolify teams that have projects (a settings import reads one of them). */
  teams?: Array<{ ref: string; name: string }>;
}
export type ImportTaskStatus =
  | "PENDING" | "RUNNING" | "DONE" | "FAILED" | "SKIPPED" | "ROLLED_BACK" | "FAILED_VERIFY" | "AWAITING_CUTOVER" | "CANCELLED";
/** What an applied app could (applied) and could not (unmapped) carry — field names + fixed reasons only. */
export interface ImportApplyReport {
  applied: string[];
  unmapped: ImportUnmapped[];
}
/** One field an apply could not carry: a field NAME + a fixed reason (code + params for the UI), never a value. */
export interface ImportUnmapped {
  field: string;
  reason: string;
  reasonCode?: string;
  reasonParams?: Record<string, string | number>;
}
export type ImportGitStatus = "linked" | "public_ok" | "needs_source" | "ambiguous" | "ssh_deploy_key" | "unsupported_host" | "unknown";
/** One git app's link resolution (before apply: `POST /import/git-links`). Names + fixed text only, never a credential. */
export interface ImportGitLinkRow {
  itemRef: string;
  name: string;
  repo: { host: string; owner: string; name: string } | null;
  status: ImportGitStatus;
  sourceId?: string;
  sourceName?: string;
  candidates?: { id: string; name: string }[];
  rewriteUrl?: string;
  reason: string;
}
export interface ImportGitLinksView {
  rows: ImportGitLinkRow[];
  groups: Array<{ host: string; owner: string; apps: number; status: ImportGitStatus; sourceName?: string }>;
}
export type ImportRelinkOutcome = "linked" | "already_linked" | "not_linked" | "invalid_choice" | "failed";
export interface ImportRelinkResult {
  itemRef: string;
  name: string;
  outcome: ImportRelinkOutcome;
  status: ImportGitStatus;
  sourceName?: string;
  candidates?: { id: string; name: string }[];
}
export interface ImportTaskGit {
  status: ImportGitStatus;
  sourceName?: string;
  rewritten?: boolean;
  deployKeyPublic?: string;
  /** The source's own deploy key was kept (the repository already trusts it). */
  deployKeyCarried?: boolean;
}
export interface ImportOpTask {
  itemRef: string | null;
  kind: string;
  name: string | null;
  /** Under an editable mapping: the source-side name, and a marker. Absent without one. */
  sourceName?: string;
  mapped?: boolean;
  status: ImportTaskStatus;
  resourceType: string | null;
  resourceId: string | null;
  message: string | null;
  unresolvedEnv?: number;
  /** Strict env: the NAMES of the variables the app was created without (acknowledged). */
  unresolvedKeys?: string[];
  droppedInvalidKeys?: string[];
  /** Git link outcome (git apps): status, source name and the PUBLIC deploy key. */
  git?: ImportTaskGit;
  postCreate?: ImportApplyReport;
  ingress?: ImportApplyReport;
  /** Set for an applied Coolify service: its members, volumes and the post-import checklist. */
  service?: ImportServiceTaskView;
  startedAt: string | null;
  finishedAt: string | null;
}
export type ImportOpState = "RUNNING" | "SUCCEEDED" | "PARTIAL" | "FAILED" | "CANCELLED";
export interface ImportOperation {
  id: string;
  sourceKind: string | null;
  serverId: string | null;
  planHash: string | null;
  status: ImportOpState;
  cancelRequested: boolean;
  createdAt: string;
  totals: { total: number; done: number; failed: number; skipped: number; running: number; pending: number; cancelled: number; rolledBack: number };
  tasks: ImportOpTask[];
  /** The secret-free plan captured at apply time — the durable record of what the import found + intended. */
  plan?: ImportPlan | null;
}

// ── post-import: database-data migration (the one-liner pasted on the source host) ──
/** Read-only migration state + a command TEMPLATE (never a live token). */
export interface MigrateCommand {
  opId: string;
  active: boolean; // a token is currently live
  expiresAt: string | null;
  commandTemplate: string; // the command with a <token> placeholder (shown as guidance)
  /** Streamed volume copy: dry-run / run / resume with a <TOKEN> placeholder (absent when the stream is off). */
  commandsTemplate?: VxCommands;
}
/** The three commands of the streamed volume copy (the "Move data" step). */
export interface VxCommands {
  dryRun: string;
  run: string;
  resume: string;
}
/** The minted token response — the full `command` is shown ONCE (the token is hashed at rest). */
export interface MintedMigrationToken {
  opId: string;
  token: string;
  expiresAt: string;
  command: string; // ready-to-paste one-liner carrying the live token
  /** Streamed volume copy commands carrying the same live token (absent when the stream is off). */
  commands?: VxCommands;
}

// ── post-import: streamed volume data (the migrator streams a stopped source in resumable parts) ──
export type VxGateStatus = "pass" | "fail" | "unknown";
export interface VxGate {
  id: "inventory" | "credentials" | "major" | "layout" | "image" | "state" | "quiesced";
  status: VxGateStatus;
  text: string;
}
export type VolumeTransferState = "NONE" | "EXCLUDED" | "PENDING" | "COPYING" | "COPIED" | "APPLYING" | "DONE" | "FAILED" | "ABORTED";
/** The facts the migrator reported about one source volume (untrusted: the UI labels them as reported by it). */
export interface VxInventoryView {
  found: boolean;
  rawBytes: number;
  entries: number;
  mountType: "volume" | "bind";
  running: boolean;
  exitCode?: number;
  image?: string;
  pgMajor?: string;
  pgLayout?: "root" | "nested" | "none";
  mountDest?: string;
  specials: { sockets: number; fifos: number; devices: number };
}
export interface VxDiskVerdict {
  ok: boolean;
  unknown: boolean;
  details: Record<string, number | boolean | string | null>;
}
export interface VolumeTransferView {
  itemRef: string;
  resourceName: string | null;
  mountPath: string;
  destType: "app-volume" | "db-data";
  destVolume: string;
  state: VolumeTransferState;
  phase: "verifying" | "skipping" | "streaming" | "applying" | "provisioning" | string | null;
  partsDone: number;
  bytesDone: number;
  rawBytesDone: number;
  rawBytesTotal: number | null;
  bps: number | null;
  etaSec: number | null;
  inventory: VxInventoryView | null;
  diskVerdict: VxDiskVerdict | null;
  gates: VxGate[] | null;
  evidenceNote: "reported by the migrator";
  excluded: { reason: string } | null;
  error: string | null;
  steps: Array<{ name: string; status: string }>;
  canAbort: boolean;
  canReset: boolean;
}
export interface OpVolumes {
  volumes: VolumeTransferView[];
  tokenExpiresAt: string | null;
  enabled: boolean;
}

// ── post-import: env remap (point migrated apps at their new Tugra databases) ──
export interface RemapChange {
  key: string;
  rule: string;
  targetItemRef: string;
  targetName: string;
  targetKind: string;
  oldMasked: string;
  newMasked: string;
  confidence: string;
}
export interface RemapNeedsManual {
  key: string;
  reason: string;
  targetItemRef?: string;
}
export interface RemapAppDbNetwork {
  willLink: boolean;
  reason?: string;
  databases: string[];
  serverDbCount: number;
  hasUnauthEngine: boolean;
}
export interface RemapApp {
  itemRef: string;
  appId: string;
  name: string;
  changes: RemapChange[];
  unchangedCount: number;
  needsManual: RemapNeedsManual[];
  dbNetwork: RemapAppDbNetwork | null;
}
export interface RemapDatabase {
  itemRef: string;
  name: string;
  engine: string;
  mode: "preserve" | "rotate";
}
/** Secret-masked env-remap preview + the planHash the apply must confirm against. */
export interface ImportRemapPlan {
  opId: string;
  planHash: string;
  databases: RemapDatabase[];
  skipped: unknown[];
  apps: RemapApp[];
  note: string;
}
/** Result of applying (or undoing) the env remap — secret-free counts + keys. */
export interface ImportRemapResult {
  opId: string;
  applied?: boolean;
  undone?: boolean;
  planHash?: string;
  apps: { appId: string; name: string; written?: number; keys?: string[]; needsRedeploy?: boolean; linked?: boolean }[];
  failed: { appId: string; name: string }[];
  linkFailed?: { appId: string; name: string }[];
  note: string;
}

export type AppStatus = "NEW" | "RUNNING" | "STOPPED" | "FAILED";

export type AppSource = "IMAGE" | "GIT" | "COMPOSE";
export type SourceCommitMode = "OFF" | "RUNTIME" | "BUILD";
export type BuildType = "NIXPACKS" | "DOCKERFILE" | "STATIC" | "RAILPACK" | "HEROKU";

export interface AppVolume {
  name: string;
  path: string;
}

export interface HostMount {
  hostPath: string;
  containerPath: string;
  readOnly?: boolean;
}

/** One entry in an app-volume file listing (metadata only — never content). */
export interface FileEntry {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mode: string; // rwx permission string
  mtime: number; // unix seconds
  // Absent from an older agent: no uid means "owner unknown".
  perm?: string; // octal with setuid/setgid/sticky
  uid?: number;
  gid?: number;
  uname?: string;
  gname?: string;
}
export interface FileListing {
  entries: FileEntry[];
  truncated: boolean; // the folder had more entries than the agent's cap
}

export interface ScheduledTask {
  id: string;
  name: string;
  schedule: string;
  command: string;
  enabled: boolean;
  timeoutSec: number | null;
  /** The IANA zone the schedule is read in (a moved task keeps its source server's); null = the hub's zone. */
  timezone?: string | null;
  /** The compose service the command runs in (a stack); null = the app's own container. */
  container?: string | null;
  lastRunAt: string | null;
}

export interface ScheduledTaskRun {
  id: string;
  status: string; // RUNNING | SUCCESS | FAILED
  trigger: string; // schedule | manual
  exitCode: number | null;
  output: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface ProjectResource {
  id: string;
  name: string;
  kind: "app" | "database";
  source: AppSource | null;
  status: string;
  url: string | null;
  serverName: string | null;
  tags: string[];
  engine: string | null;
  iconUpdatedAt: string | null;
  templateSlug: string | null;
  templateLogo: string | null;
  /** Brand icon picked from the shared set; image drives the automatic one; a domain enables the site favicon. */
  iconKey?: string | null;
  image?: string | null;
  domain?: string | null;
}

export interface Environment {
  id: string;
  name: string;
  isDefault: boolean;
  appCount: number;
  dbCount: number;
  /** Databases and deployed apps (no previews), how many of them run and how many failed; only the list sends them. */
  statusCount?: number;
  runningCount?: number;
  failedCount?: number;
  resources?: ProjectResource[];
  /** Its own shared variables; only the detail view sends it. */
  variableCount?: number;
  createdAt: string;
}

export type AppLinkKind = "primary" | "alias" | "service" | "port";

/** One externally-openable address of an app (always http or https). */
export interface AppLink {
  kind: AppLinkKind;
  url: string;
  /** Hostname of a domain-backed link; null for a raw IP:port. */
  host: string | null;
  /** The compose service (`service`) or `service:containerPort` (`port`); null otherwise. */
  label: string | null;
}

export interface Project {
  id: string;
  teamId: string;
  name: string;
  isDefault: boolean;
  environments: Environment[];
  /** The project's own shared variables (not those of its environments); only the detail view sends it. */
  variableCount?: number;
  role: Role;
  canWrite: boolean;
  /** The caller may export its settings; absent from a hub of an earlier version. */
  canExport?: boolean;
  /** The caller may read the logs of the apps in it; absent from a hub of an earlier version. */
  canReadLogs?: boolean;
  iconUpdatedAt: string | null;
  color?: string | null;
  createdAt: string;
}

/** An empty, never-customised "Default" project the owner may clear away. */
export interface EmptyDefaultProject {
  id: string;
  teamId: string;
  createdAt: string;
}

export type DiagnosisStatus = "ok" | "info" | "warning" | "failed" | "unknown" | "waiting" | "skipped";
/** A request for one of an app's domains, followed step by step. */
export interface DomainDiagnosis {
  hostname: string;
  hostnames: string[];
  checkedAt: string;
  result: "ok" | "partial" | "failed";
  failedStep: string | null;
  steps: Array<{ key: string; status: DiagnosisStatus; code: string; expected: string[]; found: string[] }>;
  special: "cloudflare_proxy" | "origin_certificate" | "full_strict" | "no_dns_token" | null;
  sslMode: string | null;
  certificate: { issuer: string | null; validTo: string | null; daysRemaining: number | null; names: string[] } | null;
  records: Array<{ type: "A" | "AAAA"; name: string; content: string }>;
  canRetryCertificate: boolean;
  nextAttemptAt: string | null;
  /** Post-quantum key exchange at the address visitors connect to; absent from a hub of an earlier version. */
  pq?: { answer: "yes" | "no" | "unknown"; edge: boolean } | null;
}
export interface RetryCertificateResult {
  state: "issued" | "asked" | "waiting";
  reason: "dns" | "proxy" | "limit" | "server_offline" | null;
  nextAttemptAt: string | null;
}

export interface DomainView {
  id: string;
  appId: string;
  appStatus: AppStatus;
  teamId: string;
  name: string;
  domain: string;
  https: boolean;
  url: string | null;
  domainRedirect: "www" | "root" | "both" | null;
  securityHeaders: boolean;
  ssl: {
    state: "ok" | "expiring" | "error" | "none";
    daysRemaining: number | null;
    validTo: string | null;
    issuer: string | null;
  };
}

export interface Template {
  slug: string;
  name: string;
  description: string;
  category: string;
  icon?: string;
  logo?: string;
  documentation?: string;
  tagline?: string;
  tags?: string[];
  featured?: boolean;
  badges?: string[];
}

// Mirrors the hub's PublicManifest / FormField (apps/hub-api/src/templates/template-manifest.ts) —
// the typed install form is driven by these field definitions. It never carries resolved secret
// VALUES (resolution happens server-side at install); composeFile is present only when the caller can
// write to the ?serverId= team.
export type FieldType =
  | "text" | "password" | "number" | "boolean" | "email"
  | "url" | "fqdn" | "port" | "select" | "random" | "hidden";

export interface FormField {
  key: string;
  type: FieldType;
  label: string;
  hint?: string;
  required?: boolean;
  default?: string;
  min?: number;
  max?: number;
  regex?: string;
  options?: { value: string; label: string }[];
  generate?: string; // blank ⇒ the server generates it
  secret?: boolean;
}

export interface ExposePort {
  serviceName: string;
  containerPort: number;
  defaultMode: "domain" | "hostPort";
  public?: boolean;
}

export interface TemplateManifest extends Template {
  fields?: FormField[];
  exposure?: ExposePort[];
  variables?: Record<string, string>;
  mounts?: { serviceName: string; target: string; mode?: string }[];
  composeFile?: string; // only when the caller can write to the server's team
}

export interface AppConfigMount {
  serviceName: string;
  target: string;
  mode: string | null;
  content: string;
}

export interface AppContainerHealth {
  state: "healthy" | "unhealthy" | "starting" | "none" | "unknown";
  checkType: "CMD" | "HTTP" | "NONE";
  containers: number;
  observedAt: string | null;
}

export type PrProvider = "github" | "gitlab" | "gitea" | "forgejo" | "bitbucket" | "bitbucket-server";
/** Per-app "image update available" verdict (IMAGE apps; null for every other app). Digests are writer-only. */
export type ImageUpdateState = "disabled" | "pinned" | "unsupported" | "no_baseline" | "pending" | "up_to_date" | "update_available" | "error";
export type ImageUpdateError = "auth" | "notfound" | "unsupported" | "timeout" | "failed";
export interface ImageUpdate {
  enabled: boolean;
  state: ImageUpdateState;
  updateAvailable: boolean;
  checkedAt: string | null;
  changedAt: string | null; // when the current upstream digest was first seen
  error: ImageUpdateError | null; // only when state === "error"
  upstreamDigest: string | null; // writer-only
  deployedDigest: string | null; // writer-only
}

export interface Application {
  id: string;
  name: string;
  description: string | null;
  templateSlug: string | null;
  templateLogo: string | null;
  // ISO timestamp when a custom icon was last uploaded (null = no custom icon); cache-busts the icon URL.
  iconUpdatedAt: string | null;
  /** Brand icon picked from the shared set (null = automatic). Optional so older fixtures type-check. */
  iconKey?: string | null;
  source: AppSource;
  image: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  gitCommit: string | null; // pinned commit SHA; null = deploy the branch HEAD
  gitSubmodules: boolean;
  gitLfs: boolean;
  gitShallowClone: boolean;
  disableBuildCache: boolean;
  injectEnvAsBuildArgs: boolean;
  sourceCommitMode: SourceCommitMode;
  gitSourceId: string | null;
  buildType: BuildType;
  buildCommand: string | null;
  nixpacksInstallCmd: string | null;
  nixpacksBuildCmd: string | null;
  nixpacksStartCmd: string | null;
  dockerfilePath: string | null;
  dockerBuildTarget: string | null;
  inlineDockerfile: string | null; // DOCKERFILE build: inline Dockerfile text (writer-only; null for read-only members)
  hasInlineDockerfile: boolean; // an inline Dockerfile overrides the repository's (visible to everyone)
  baseDirectory: string | null;
  watchPaths: string[];
  autoDeploy: boolean;
  /** Opt-in: a verified GitHub push of the tree and inputs that already run is not rebuilt. */
  skipUnchangedPush?: boolean;
  /** Whether this hub offers the setting at all (false in this release: every push deploys). The checkbox is hidden unless true. */
  skipUnchangedPushAvailable?: boolean;
  imageUpdate?: ImageUpdate | null; // optional so older fixtures/clients still type-check; the hub always sends it
  /** The app's live (non-terminal) move, null when none. Drives the lock on edit/lifecycle controls. */
  move?: { id: string; phase: AppMovePhase } | null;
  previewExcludeKeys: string[];
  previewLimit: number | null;
  previewTtlHours: number | null;
  previewLabels: string[];
  /** Detail view of a compose app: ports its compose file publishes on every address of the server (absent in lists). */
  composeOpenPorts?: { service: string; published: string; target: string }[];
  /** Where the main host port is published: every interface, or 127.0.0.1 only ("loopback"). */
  hostPortBind?: "public" | "loopback";
  extraPorts: { hostPort: number; hostPortEnd?: number; containerPort: number; protocol: "tcp" | "udp"; bind?: "public" | "loopback"; hostIp?: string }[];
  networkAliases: string[];
  stopGracePeriodSec: number | null; // graceful-stop window; null = Docker's default (10s)
  drainSec: number | null; // rolling deploys: seconds both versions serve before the old one stops
  restartMaxRetries: number | null; // on-failure retry cap
  containerAlias: string | null; // stable DNS name on every network the app joins
  networks: string[]; // extra user Docker networks
  networkingLocked: boolean; // a raw --network in Docker options owns networking; the alias/networks inputs are disabled
  // Where other containers reach this app; null when unknown (compose / swarm / custom --network in Docker options).
  internalHost: { host: string; port: number; networks: string[]; aliases: string[] } | null;
  outputDir: string | null;
  composeFile: string | null;
  composePath: string | null;
  /** Automatic compose path only: the file the serving deploy found. */
  composeFileUsed?: string;
  /** A compose project adopted in place from the server (host paths; writer-only). null = Tugra's own compose. */
  composeAdopt?: { project: string; workingDir: string; files: string[]; services: { name: string; image: string; ports: number[] }[] } | null;
  healthCmd: string | null;
  healthCheckType: string | null;
  healthCheckPath: string | null;
  healthCheckPort: number | null;
  healthCheckMethod: string | null;
  healthCheckScheme: string | null;
  healthCheckResponseText: string | null;
  healthInterval: number | null;
  healthTimeout: number | null;
  healthRetries: number | null;
  healthStartPeriod: number | null;
  healthExpectedStatus: number | null;
  /** When the running version went live although it did not pass the health check (only an app older than the strict check). */
  healthSilentAt?: string | null;
  memoryMb: number | null;
  cpus: number | null;
  reserveMemoryMb: number | null;
  reserveCpus: number | null;
  memorySwapMb: number | null;
  pidsLimit: number | null;
  shmSizeMb: number | null;
  cpuShares: number | null;
  cpusetCpus: string | null;
  /** Read-only root filesystem with a tmpfs /tmp and these writable paths (classic apps). Absent from an older hub. */
  readOnlyRootfs?: boolean;
  /** TUGRA_PROXY_CIDR opt-in (classic apps) */
  proxyCidrEnv?: boolean;
  writablePaths?: string[];
  gpus: string | null;
  deployTimeoutSec: number | null;
  dockerOptions: string | null;
  /** Instance-owner opted this app into privileged docker options (--privileged, host devices, docker.sock…). Default false. */
  allowPrivilegedDockerOptions: boolean;
  /** The instance owner allowed this app's own traefik.* labels (Docker options, compose file). */
  allowProxyLabels: boolean;
  // Pre/post-deploy hook commands (writer-only in the API → null for read-only members). Single-server apps.
  preDeployCommand: string | null;
  postDeployCommand: string | null;
  // COMPOSE hooks: the service they run in (writer-only) + the pasted-compose service names for the picker ([] for git-compose).
  composeHookService: string | null;
  composeServices: string[];
  // Container ENTRYPOINT/CMD override, exec-form argv (writer-only; null for read-only members). null = image
  // default; containerEntrypoint [] clears the image entrypoint.
  containerEntrypoint: string[] | null;
  containerCommand: string[] | null;
  // Operator custom container labels {key: value} (writer-only; null for read-only members and when none are set).
  customLabels: Record<string, string> | null;
  restartPolicy: string | null; // Docker restart policy; null = the "unless-stopped" default
  volumes: AppVolume[];
  hostMounts: HostMount[];
  // Named volumes a COMPOSE app declares (empty for non-compose); browsable=false → external/custom.
  composeVolumes: { key: string; browsable: boolean; backedUp?: boolean; backupable?: boolean; mounts: { service: string; path: string }[] }[];
  hasConfigMounts: boolean;
  hasGitToken: boolean;
  hasGitSshKey: boolean;
  gitSshPublicKey: string | null;
  registryUrl: string | null;
  registryUser: string | null;
  registryId: string | null;
  pushToRegistry: boolean;
  pushImageName: string | null; // custom pushed repo path (null = tugra_<id>)
  pushImageTag: string | null; // mutable alias tag template, {sha}/{branch} (null = no alias)
  buildServerId: string | null;
  clusterId: string | null;
  replicas: number | null;
  placement: Placement;
  constraintServerId: string | null;
  deployStrategy: string;
  rollbackOnFailure: boolean;
  imagesToKeep: number | null;
  postCutoverSoakSec: number;
  zeroDowntime: boolean;
  environmentId: string;
  projectId: string | null;
  projectName: string | null;
  environmentName: string | null;
  serverId: string;
  teamId: string;
  status: AppStatus;
  /** Aggregated Docker container health from the hub's poll. `unknown` = no fresh data. */
  containerHealth: AppContainerHealth;
  hostPort: number | null;
  containerPort: number | null;
  domain: string | null;
  extraDomains: string[];
  /** Every openable address, primary first (aliases, per-service domains, published compose ports follow). */
  links: AppLink[];
  domainRedirect: "www" | "root" | "both" | null;
  securityHeaders: boolean;
  gzip: boolean;
  /** Custom-domain certificate issued with DNS-01 per host (needs DNS-01 credentials on the server). */
  dnsChallenge: boolean;
  forwardAuth: string | null;
  ipAllowlist: string[];
  /** The Cloudflare lock is on but the running container does not admit what it asks for yet (turned on since the last deploy, or older Cloudflare ranges). */
  originLockOutdated?: boolean;
  /** Authenticated Origin Pulls on top of the Cloudflare lock. */
  cloudflareAop?: boolean;
  /** The owner's own origin-pull certificate(s) (PEM), null = Cloudflare's shared certificate. */
  cloudflareAopCa?: string | null;
  /** Detail view: the certificate setting waits for a deploy, or is not checked because of another app on the same hostname. Absent = nothing to say. */
  originPull?: { pending: boolean; sharedHost: { apps: string[]; others: number } };
  basicAuthUsers: string[]; // usernames only (password hashes never returned)
  pathPrefix: string | null;
  stripPrefix: boolean;
  rateLimit: { average: number; burst: number; period: "1s" | "1m" | "1h" } | null;
  redirects: { regex: string; replacement: string; permanent: boolean }[];
  https: boolean;
  domainKind: string;
  exposeMode: string;
  tunnelExposed: boolean;
  certType: string;
  certDomains: string[];
  certNotAfter: string | null;
  hasCustomCert: boolean;
  url: string | null;
  webhookToken: string | null;
  webhookSecret: string | null;
  isPreview: boolean;
  previewEnabled: boolean;
  prNumber: number | null;
  /** Which git host's event created this preview (null = legacy / GitHub-era row). */
  prProvider: PrProvider | null;
  /** The head commit the preview last built (lowercase hex), for display only. */
  prHeadSha: string | null;
  parentAppId: string | null;
  tags: string[];
  volumeBackupEnabled: boolean;
  volumeBackupIntervalHours: number | null;
  volumeBackupRetention: number;
  volumeBackupDestinationId: string | null;
  envCount: number;
  canWrite: boolean;
  canDeploy: boolean; // apps:deploy — gates Check now / Pull & redeploy (the API enforces the same right)
  createdAt: string;
}

export interface VolumeBackup {
  id: string;
  volumeName: string;
  status: BackupStatus;
  filename: string;
  sizeBytes: string | null;
  sizeNote: string | null; // why sizeBytes is empty on a SUCCESS row (output_cut | unreadable | not_reported)
  destinationId: string | null; // set → stored on a destination
  destinationType: string | null; // "S3" | "SFTP" | "LOCAL" | null — only an S3 backup can export a migration URL
  createdBy: string;
  createdAt: string;
  completedAt: string | null;
  exitCode: number | null;
  durationMs: number | null; // run start → completedAt
  errorTail: string | null; // scrubbed failure output; null for read-only members (writer-only server-side)
  // A run that stops the app has a second result; absent or null: it stopped nothing, or an older row or hub.
  copyExitCode?: number | null; // how the copy, storing it included, ended
  appRestart?: AppRestart | null;
  restartTriedAt?: string | null; // when the hub tried once more to start the app's containers
  runServerId?: string | null;
}

/** Are the containers a volume backup stopped up again? */
export type AppRestart = "WAITING" | "STARTED" | "DOWN" | "CLOSED" | "SKIPPED";

export type DeploymentStatus = "QUEUED" | "RUNNING" | "SUCCESS" | "FAILED" | "CANCELLED";

export interface HubBackupItem {
  id: string;
  status: string;
  filename: string;
  sizeBytes: string | null;
  errorTail: string | null;
  createdAt: string;
  completedAt: string | null;
}
export interface HubBackupView {
  enabled: boolean;
  intervalHours: number;
  cron: string | null;
  retention: number;
  retentionDays: number | null;
  maxSizeGb: number | null;
  destinationId: string | null;
  extraDestinationId: string | null;
  offBox: boolean;
  drillEnabled: boolean;
  drill: { last: HubDrillItem | null; overdue: boolean };
  deadman: HubDeadmanView;
  last: { status: string; at: string | null; sizeBytes: string | null } | null;
  items: HubBackupItem[];
}
export interface HubDrillItem {
  id: string;
  status: string;
  trigger: string;
  backupFilename: string | null;
  tables: number | null;
  checks: Record<string, number> | null;
  errorTail: string | null;
  durationMs: number | null;
  createdAt: string;
  completedAt: string | null;
}
export interface HubDeadmanView {
  enabled: boolean;
  intervalMinutes: number;
  urlSet: boolean;
  urlHost: string | null;
  lastPingAt: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  failStreak: number;
}

export interface ConfigChange {
  field: string;
  kind: "added" | "removed" | "changed";
  before?: string;
  after?: string;
}

/** Why a queued deploy waits for its build (hub build admission): not enough free memory, the server's limit, or no fresh memory reading. */
export interface BuildWait {
  code: "ram" | "cap" | "unknown" | "cleanup";
  needBytes: number;
  freeBytes: number | null;
  running: number;
  limit: number | null;
}

export interface Deployment {
  id: string;
  status: DeploymentStatus;
  kind: string; // "DEPLOY" | "ROLLBACK" | "AUTO_ROLLBACK"
  /** Full build/deploy log. null for a RUNNING row and for a `slim` list row (use hasLogs + the detail endpoint). */
  logs: string | null;
  exitCode: number | null;
  imageTag: string | null;
  registryImage: string | null;
  imageDigest: string | null; // resolved upstream digest of the pulled image (nginx@sha256:…) — provenance
  rollbackable: boolean; // artifact retained → can be a rollback target (image tag/registry, or compose snapshot)
  /** Ran on the app's PREVIOUS server (an app move) and only has a local tag there: it can no longer be rolled back to. */
  rollbackPredatesMove?: boolean;
  runServerId?: string | null; // server the deploy ran on; null = the app's current server
  durationMs?: number | null; // wall-clock ms (start → terminal status); null for legacy/RUNNING rows
  trigger?: string | null; // origin: "manual" | "webhook" | "preview" | "rollback" | "rollout" | "move" | "origin-lock"; null for legacy rows
  commitSha?: string | null; // deployed git commit (GIT source); null otherwise
  commitMessage?: string | null; // first line of the deployed commit message (GIT source)
  configChanges?: ConfigChange[];
  createdAt: string;
  startedAt?: string | null; // QUEUED → RUNNING moment; null while queued
  buildFinishedAt?: string | null; // the image build was over; null when nothing was built or it is not known
  stageTimings?: DeploymentStageTimings | null; // how long each stage took; null when it was not measured (or an older hub)
  noCache?: boolean;
  /** QUEUED only: why the build waits (null = it does not, or an older hub). */
  waitReason?: BuildWait | null;
  /** QUEUED only: what it waits for at the app's gate (null or missing = nothing, or an older hub). */
  gate?: GateWait[] | null;
  /** Peak memory of this deploy's image build, bytes (null = not measured). */
  buildPeakBytes?: number | null;
  /** Unpacked size of the built image, bytes; without an imageEngine its meaning depended on the server's Docker. */
  imageBytes?: number | null;
  /** Packed (compressed) size of that image, bytes; null = not measured, or the server does not keep it. */
  imageContentBytes?: number | null;
  /** Docker version and image store that held it, e.g. `29.1.3/containerd`. */
  imageEngine?: string | null;
  /** Why a FAILED deploy failed, when the hub knows (a DeploymentFailure code). */
  failureReason?: string | null;
  /** What points at why it failed without proving it (`oom_kill` or a DeploymentFailure code). */
  failureEvidence?: string | null;
  /** Rollout state the deploy script reported (healthy | converged | rolled_back | rollback_failed | failed), hub-parsed. */
  rollout?: string | null;
  /** The row has a persisted log (a slim list row carries logs: null even when true). */
  hasLogs?: boolean;
}

/** The stages of a deployment, in the order they run. */
export const DEPLOYMENT_STAGES = ["source", "pull", "build", "push", "hook", "start", "health", "cutover", "soak"] as const;
export type DeploymentStage = (typeof DEPLOYMENT_STAGES)[number];
export interface DeploymentStageTimings {
  v: 1;
  ms: Partial<Record<DeploymentStage, number>>;
  /** What BuildKit said about the build: Dockerfile steps, how many came from the cache, time in installing packages and in writing the image. */
  build: { steps: number; cached: number; installMs: number | null; exportMs: number | null } | null;
}

/** A deployment the log search names. */
export interface LogSearchDeployment {
  id: string;
  status: DeploymentStatus;
  kind: string;
  commitSha: string | null;
  commitMessage: string | null;
  /** When it ended (ISO). */
  at: string;
}

/** What a log search answers: the running lines as one text, and by deployment how the build and running lines follow each other in time. */
export interface LogSearch {
  output: string;
  /** The server keeps lines of this app. */
  stored: boolean;
  /** More lines matched than were returned. */
  more: boolean;
  /** The server could not be asked: only build lines are here. */
  offline: boolean;
  containers: string[];
  /** Set when the search reaches back further than what is kept; `removed` = older lines are known to be gone. */
  keptFrom: { at: string; removed: boolean } | null;
  sections: { deploymentId: string | null; build: { line: number; text: string }[]; run: number }[];
  deployments: LogSearchDeployment[];
}

/** GET /apps/:id/deployments/:depId/failure: why a FAILED deployment failed, for the box above its log. */
export interface DeploymentFailure {
  code: "build_oom" | "build_failed" | "app_exited" | "source_not_found" | "registry_login" | "health_check" | "port_problem" | "missing_env" | "disk_full" | "interrupted" | null;
  /** false = the log points at the cause but does not prove it. */
  certain: boolean;
  detail: string | null;
  variable: string | null;
  excerpt: { line: number | null; text: string }[];
  serving: "previous" | "newer" | "this" | "running" | "down" | "none" | "offline" | "unknown";
  rollback: { id: string; commitSha: string | null; createdAt: string } | null;
  noRollback: "serving" | "no_earlier" | "other_server" | "image_gone" | null;
}

/** GET /apps/:id/deployments/:depId/analysis-preview: what an AI analysis would send, before it is sent. */
export interface AnalysisPreview {
  /** The service outside that gets the text. */
  provider: string;
  model: string;
  /** The part of the log that is sent, secret values hidden. */
  text: string;
  /** The log is longer: `text` is its end. */
  cut: boolean;
  /** Stands for exactly this request; the analysis is refused when it no longer matches. */
  digest: string;
}

export type DeploymentNote = "interrupted" | "recovering" | "auto_rollback" | "cancelled";
export type DeploymentActorKind = "user" | "webhook" | "preview" | "rollout" | "system" | "unknown";

/** GET /apps/:id/deployments/:depId — one deployment with the derived facts the detail page shows. */
export interface DeploymentDetail extends Deployment {
  appId: string;
  diffBase: { id: string; createdAt: string } | null;
  isCurrent: boolean;
  cancellable: boolean;
  finishedAt: string | null;
  actor: { kind: DeploymentActorKind; name: string | null };
  note: DeploymentNote | null;
  /** The measured image of the nearest older deployment (absent from an older hub). */
  imageBefore?: { imageBytes: number; imageEngine: string | null } | null;
}

export type DbEngine =
  | "POSTGRES"
  | "MYSQL"
  | "REDIS"
  | "MONGO"
  | "MARIADB"
  | "KEYDB"
  | "DRAGONFLY"
  | "CLICKHOUSE"
  | "LIBSQL";
export type DbStatus = "NEW" | "PROVISIONING" | "RUNNING" | "STOPPED" | "FAILED";

/** One app secret-ref as returned by GET /apps/:id/secret-refs — the locator only, never a secret value. */
/** "Deploy only when the checks pass" of one app, and the push that waits for its checks now. */
/** Whether deployments are shown on their commits and pull requests (GET /apps/:id/git-report). */
export interface GitReportView {
  available: boolean;
  reason: "not_git" | "preview" | "no_credential" | "choose_provider" | null;
  enabled: boolean;
  kind: "github" | "gitlab" | "gitea" | null;
  provider: "gitlab" | "gitea" | null;
  problem: "no_permission" | "not_found" | "rate_limited" | "refused" | "unreachable" | null;
  permissionsUrl: string | null;
}

/** What a deployment waits for before it starts; `until` is null when nobody knows. */
export interface GateWait {
  code: "commit" | "tests" | "approval" | "freeze";
  until: string | null;
}

export type DeployFreeze =
  | { repeat: "once"; startsAt: string; endsAt: string }
  | { repeat: "weekly"; weekdays: number[]; startTime: string; durationMin: number; timezone: string };

export type ScanLevel = "critical" | "high" | "medium" | "low";
/** Known vulnerabilities in its image: what stops a deployment. `ignore`: these stop nothing until then. */
export interface DeployScanRule {
  from: ScanLevel;
  onlyFixable: boolean;
  whenUnknown: "stop" | "pass";
  ignore: { id: string; until: string }[];
}

export interface DeployGateSettings {
  approval: boolean;
  testProfileId: string | null;
  testWaitMin: number;
  whenUnknown: "stop" | "pass";
  freezes: DeployFreeze[];
  scan: DeployScanRule | null;
}

export interface GatedDeployment {
  deploymentId: string;
  state: "waiting" | "stopped";
  since: string;
  commit: string | null;
  target: string;
  commitState: "none" | "looking" | "known" | "unknown";
  waits: GateWait[];
  stopped: "tests_failed" | "no_test_result" | "commit_unknown" | "approval_expired" | "vulnerable" | "not_scanned" | null;
  /** What was found in the image it was stopped for: how many, and the worst of them. `gaps`: what could not be judged. */
  scan: { total: number; findings: { id: string; severity: ScanLevel | "unknown"; pkg: string; version: string; fixed: string | null }[]; gaps: string[] } | null;
  approved: boolean;
  run: { id: string; state: string; result: string | null } | null;
}

export interface DeployGateView {
  available: boolean;
  testsAvailable: boolean;
  /** Why the image cannot be looked at: scanning is off here, or the app has no single image on one server. */
  scanUnavailable: "off" | "kind" | null;
  settings: DeployGateSettings;
  profiles: { id: string; name: string }[];
  deployments: GatedDeployment[];
}

export interface DeployChecksView {
  available: boolean;
  reason: "not_git" | "no_github_app" | "pinned_commit" | "preview" | null;
  enabled: boolean;
  held: { commit: string; message: string | null; state: "waiting" | "failed" | "none" | "no_permission" | "expired"; detail: string | null; since: string; checkedAt: string | null } | null;
}

export interface SecretRefView {
  refId: string;
  envVar: string;
  providerId: string;
  providerName: string;
  kind: string;
  remoteKey: string;
  overridesAppEnv: boolean;
  createdAt: string;
  // present on a whole-path binding only (envVar then reads "<prefix>*")
  wholePath?: boolean;
  prefix?: string;
}

/** One field of a secret as POST /apps/:id/secret-refs/fields names it — never a value. */
export interface SecretPathField {
  field: string;
  envVar: string;
  status: "ok" | "invalid" | "single" | "database";
}

/** One app<->database link as returned by GET /apps/:id/database-links — never carries a secret. */
export interface DatabaseLinkView {
  linkId: string;
  envVar: string;
  restricted?: boolean;
  databaseId?: string;
  name?: string;
  engine?: DbEngine;
  serverId?: string;
  route?: "internal" | null;
  reason?: string;
  shadowedBy?: "app-env" | null;
  dbStatus?: DbStatus;
  createdAt?: string;
}

export interface Database {
  id: string;
  name: string;
  engine: DbEngine;
  version: string;
  environmentId: string;
  projectId: string | null;
  projectName: string | null;
  environmentName: string | null;
  serverId: string;
  teamId: string;
  status: DbStatus;
  port: number;
  hostPort: number | null;
  connectionUri: string | null;
  internalHost: string | null;
  publicHost: string | null;
  publicUri: string | null;
  username: string | null;
  password: string | null;
  database: string | null;
  healthCmd: string | null;
  memoryMb: number | null;
  cpus: number | null;
  backupEnabled: boolean;
  backupIntervalHours: number | null;
  backupCron: string | null;
  backupRetention: number;
  backupRetentionDays: number | null;
  backupMaxSizeGb: number | null;
  backupDestinationId: string | null;
  backupSupported: boolean;
  verifyEnabled: boolean;
  verifyIntervalHours: number | null;
  verifyCron: string | null;
  lastVerifiedAt: string | null;
  pitrEnabled: boolean;
  pitrEnabledAt: string | null;
  baseBackupEnabled: boolean;
  baseBackupIntervalHours: number | null;
  baseBackupCron: string | null;
  tags: string[];
  volumes: { name: string; path: string }[];
  /** A custom config file is set / this engine takes one (the text itself is fetched on demand). */
  hasConfigFile: boolean;
  configFileSupported: boolean;
  dataLayoutWarning?: "pg_anonymous_volume" | null;
  role: Role;
  canWrite: boolean;
  iconUpdatedAt: string | null;
  /** Brand icon picked from the shared set (null = automatic); image drives the automatic one. */
  iconKey?: string | null;
  image?: string;
  createdAt: string;
}

/** Least-privilege API-token scopes. `admin` implies everything; `read` is implied by any grant. */
export type ApiTokenScope = "read" | "write" | "deploy" | "admin" | "read:secrets" | "read:logs" | "tests" | "delete";

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiTokenScope[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  /** The user who minted it (tokens are personal). Null only if the owner row is unavailable. */
  createdBy?: { id: string; name: string | null; email: string } | null;
  /** Set: the token reads this one project only. `name` is null once the project was deleted (the token then opens nothing). */
  project?: { id: string; name: string | null } | null;
}

/** One entry of a token's bounded recent-use history (never contains the token). */
export interface ApiTokenUse {
  id: string;
  at: string;
  ip: string | null;
  userAgent: string | null;
  /** `mcp:<tool>` or `<METHOD> <route>`. */
  action: string | null;
  /** Identical back-to-back calls are coalesced into one entry. */
  count: number;
}

export interface SavedView {
  id: string;
  name: string;
  status: ServerStatus | null;
  tags: string[];
  teamId: string | null;
  canDelete: boolean;
  createdAt: string;
}

/** Where a shared variable applies: the whole team (neither id), one project, or one environment. */
export interface VariableScope {
  projectId?: string;
  environmentId?: string;
}

export interface SharedVariable {
  id: string;
  teamId: string;
  projectId: string | null;
  environmentId: string | null;
  key: string;
  value: string | null;
  /** Deploys use the value and nobody gets it back. An older hub sends none of these three. */
  writeOnly?: boolean;
  valueChangedAt?: string | null;
  lastReadAt?: string | null;
  canWrite: boolean;
  createdAt: string;
}

/** One variable of a team, for deciding what to renew. Never a value. */
export interface VariableAge {
  scope: "app" | "environment" | "project" | "team";
  id: string;
  name: string;
  projectName: string | null;
  key: string;
  writeOnly: boolean;
  valueChangedAt: string | null;
  lastReadAt: string | null;
}
export interface VariableRotation {
  items: VariableAge[];
  unread: string[];
}

export type DestType = "LOCAL" | "S3" | "SFTP";

export interface BackupDestination {
  id: string;
  name: string;
  type: DestType;
  teamId: string;
  s3Bucket: string | null;
  s3Region: string | null;
  s3Endpoint: string | null;
  s3Prefix: string | null;
  // SFTP destinations only (absent from an older hub). The host key is the server's SHA256 fingerprint, without the prefix.
  sftpHost?: string | null;
  sftpPort?: number | null;
  sftpUsername?: string | null;
  sftpPath?: string | null;
  sftpHostKey?: string | null;
  encryptionEnabled: boolean;
  hasCredentials: boolean;
  role: Role;
  canWrite: boolean;
  createdAt: string;
}

/** POST /backup-destinations only: the one-time plaintext data key (null when created unencrypted). */
export type CreatedDestination = BackupDestination & { recoveryKey: string | null };

export interface DestinationTestResult {
  ok: boolean;
  message: string;
  encryption?: "OK" | "FAILED" | "SKIPPED";
}

export interface VolumeBackupPolicy {
  volumeName: string;
  enabled: boolean;
  intervalHours: number | null;
  cron: string | null;
  retention: number | null;
  retentionDays: number | null;
  maxSizeGb: number | null;
}

export interface BackupUsage {
  pool: string;
  /** null/absent = the shared app pool; else the volume that owns this pool (a volume may itself be named "app"). */
  volume?: string | null;
  usedBytes: string;
  backupCount: number;
  unknownSizeCount: number;
  budgetGb: number | null;
  overBudget: boolean;
}

/** GET /apps/:id/volume-backups/config — app-wide volume-backup schedule/retention + per-volume policies + usage. */
export interface VolumeBackupConfig {
  /** A compose app's database dumps (empty for any other app). */
  composeDumps?: Array<{ service: string; dump: string; restore: string }>;
  enabled: boolean;
  intervalHours: number | null;
  cron: string | null;
  retention: number;
  retentionDays: number | null;
  maxSizeGb: number | null;
  /** "stop": the containers that mount a volume are stopped until its backup is stored; "snapshot": only for a copy on the server's disk. */
  quiesce?: "none" | "stop" | "snapshot";
  destinationId: string | null;
  destinationEncrypted: boolean | null;
  policies: VolumeBackupPolicy[];
  usage: BackupUsage[];
  nextRun: string | null;
}

export interface SchedulePreview {
  valid: boolean;
  error?: string;
  timezone: string;
  nextRuns: string[];
  minGapSeconds: number | null;
}

export interface SealedKeyExport {
  filename: string;
  format: string;
  contentBase64: string;
  destinationCount: number;
  undecryptable: string[];
}

export type BackupStatus = "PENDING" | "RUNNING" | "SUCCESS" | "FAILED";

export interface Backup {
  id: string;
  status: BackupStatus;
  filename: string;
  sizeBytes: string | null;
  sizeNote: string | null; // why sizeBytes is empty on a SUCCESS row (output_cut | unreadable | not_reported)
  destinationId: string | null; // which destination stored it (null = local disk)
  destinationType: string | null; // "S3" | "SFTP" | "LOCAL" | null — only an S3 backup can export a migration URL
  createdBy: string;
  createdAt: string;
  completedAt: string | null;
  exitCode: number | null;
  durationMs: number | null; // run start → completedAt
  errorTail: string | null; // scrubbed failure output; null for read-only members (writer-only server-side)
}

export type RestoreKind = "RESTORE" | "RESTORE_TO" | "IMPORT_URL" | "VERIFY" | "PITR";
export type RestoreStatus = "RUNNING" | "SUCCESS" | "FAILED";
export interface Restore {
  id: string;
  kind: RestoreKind;
  /** The database the row is homed on; for cross-database restores the other side. A PITR replay is homed on
   *  the SOURCE and names the NEW database it produced, the moment restored to, and the base used. */
  databaseId: string;
  sourceDatabaseId: string | null;
  targetDatabaseId: string | null;
  targetTime: string | null;
  baseBackupId: string | null;
  status: RestoreStatus;
  exitCode: number | null;
  errorTail: string | null;
  /** Set on a SUCCESS row that wants something said, e.g. `legacy_unverified:3` (restored from a backup written before manifests, without verification, 3 other databases). */
  note?: string | null;
  backupId: string | null;
  createdAt: string;
  completedAt: string | null;
}

/** What a cleanup would remove (POST /servers/:id/cleanup/preview): estimates, null = not counted or not known. */
export interface CleanupPreview {
  preparedAt: string;
  items: { kind: "images" | "buildCache" | "volumes" | "journal"; count: number | null; bytes: number | null }[];
  totalBytes: number;
  cacheKeepGb: number;
  journalKeepMb: number;
  /** The unused volumes: only the ones named here go, and only when the run names this preview. Absent when the server keeps them all. */
  volumes?: { state: "listed" | "agent_outdated" | "unreadable"; total: number; candidates: { name: string; createdAt: string }[] };
}

/** `docker system df` breakdown (GET /servers/:id/disk-usage) — docker's own human sizes, surfaced as-is. */
export interface DiskUsageRow {
  totalCount: number;
  active: number;
  size: string;
  reclaimable: string;
}
export interface DiskUsage {
  images: DiskUsageRow;
  containers: DiskUsageRow;
  volumes: DiskUsageRow;
  buildCache: DiskUsageRow;
  /** null = could not be measured (absent from an older hub). */
  logsBytes?: number | null;
}

/** GET /servers/:id/events: what ran out of disk or memory on a server, and its cleanups, newest first. */
export type ServerEvent =
  | { kind: "deploy"; at: string; appId: string; appName: string; deploymentId: string; shortage: "memory" | "disk"; proven: boolean }
  | { kind: "cleanup"; at: string; ok: boolean; reclaimed: string };

/** Persisted GPU detection snapshot (GET /servers/:id/gpus). `inventory: null` + readiness "unknown" = never probed — NOT "no GPU". */
export interface GpuDevice {
  index: number | null;
  uuid: string | null;
  name: string;
  vendor: "nvidia" | "amd" | "intel" | "other";
  kind: "gpu" | "virtual";
  memoryMb: number | null;
  driver: string | null;
  pci: string | null;
  source: "nvidia-smi" | "pci";
}
export interface GpuInventory {
  v: 1;
  gpus: GpuDevice[];
  runtimes: string[];
  defaultRuntime: string | null;
  nvidiaRuntime: boolean;
  nvidiaDriverLoaded: boolean;
  nvidiaModuleVersion: string | null;
  error: string | null;
}
export type GpuReadiness = "unknown" | "none" | "driver_missing" | "runtime_missing" | "ready" | "non_nvidia" | "probe_failed";
export interface GpuReport {
  inventory: GpuInventory | null;
  readiness: GpuReadiness;
  checkedAt: string | null;
  ageSeconds: number | null;
  stale: boolean;
  ttlSeconds: number;
  throttled?: boolean;
  busy?: boolean;
}

/** Server scan ("What runs on this server", GET /servers/:id/scan). `report: null` = never scanned. Read-only inventory: no env values. */
export type ScanSoftwareKind = "platform" | "panel" | "web" | "runtime" | "database" | "app" | "tool";
export interface ScanSoftware {
  id: string;
  label: string;
  kind: ScanSoftwareKind;
  logo: string | null;
  count: number;
  containers: string[];
}
export interface ScanContainer {
  name: string;
  image: string;
  state: string;
  project: string | null;
  service: string | null;
  software: string | null;
  managedBy: "coolify" | "dokploy" | null;
  ports: number[];
  adoptable: boolean;
  /** The platform's own container (Coolify's proxy, database ...): it stays where it is. Absent on reports stored before it existed. */
  platformInfra?: boolean;
  /** A Docker Swarm service task (Dokploy's apps). Absent on older reports. */
  swarm?: boolean;
}
export interface ScanPm2Proc {
  name: string;
  script: string;
  cwd: string;
  mode?: "fork" | "cluster";
  instances?: number;
  status: "online" | "stopped";
  port?: number;
  envCount: number;
}
export interface ScanPm2User {
  user: string;
  daemon: boolean;
  procs: ScanPm2Proc[];
}
export interface ScanSite {
  server: "nginx" | "apache";
  names: string[];
  root: string;
  kind: "php" | "proxy" | "static" | "other";
  port?: number;
  php?: string;
  ssl: boolean;
  panel?: "cloudpanel";
  siteUser?: string;
}
export interface ScanService {
  unit: string;
  kind: "web" | "php" | "database" | "runtime" | "panel" | "tool" | "app";
  enabled: boolean;
  running?: boolean;
  exec?: string;
  workDir?: string;
}
export type ExposedKind = "database" | "cache" | "queue" | "search" | "storage" | "admin" | "docker" | "app";
export interface ExposedService {
  port: number;
  service: string;
  kind: ExposedKind;
  severity: "critical" | "high" | "medium";
  container: string | null;
  basis: "container" | "account" | "port";
  fix: "publish_local" | "bind_local" | "docker_api";
}
export interface ScanReport {
  v: 1;
  scannedAt: string;
  host: { status: "ok" | "unavailable"; reason: "agent_outdated" | "no_image" | "failed" | null };
  docker: { available: boolean; total: number; running: number; tugra: number; truncated: boolean };
  software: ScanSoftware[];
  containers: ScanContainer[];
  composeProjects: { name: string; services: number; running: number }[];
  pm2: ScanPm2User[];
  sites: ScanSite[];
  services: ScanService[];
  ports: { port: number; scope: "public" | "private" | "local"; owner: string | null; firewall?: "blocked" }[]; // private: bound to a private or Tailscale address only; firewall: ufw drops outside traffic to it
  /** Public ports owned by a database / cache / queue / admin UI / Docker API. Absent on a report stored before the check existed. */
  exposed?: ExposedService[];
  /** The apps' domains the hub asked directly at the server's address (it is not Cloudflare); null or absent when not asked. */
  origin?: OriginReport | null;
}
export interface OriginCheck {
  host: string;
  app: string;
  /** Locked to Cloudflare; else the domain points only at Cloudflare without the lock. */
  locked: boolean;
  outcome: "closed" | "refused" | "open";
  status: number | null;
}
export interface OriginReport {
  address: string;
  checks: OriginCheck[];
  skipped: number;
}
export interface ScanView {
  report: ScanReport | null;
}

// ── PM2 "Move to Tugra (in place)" (instance owner only) ────────────────────────────────────────────────────────────
export type Pm2MoveReason =
  | "not-running"
  | "cluster-instances"
  | "duplicate-name"
  | "name-unsafe"
  | "interpreter"
  | "script-kind"
  | "script-missing"
  | "script-outside"
  | "no-cwd"
  | "cwd-missing"
  | "cwd-unsafe"
  | "args-unsafe";
export type Pm2MoveWarning = "root" | "node-eol" | "no-port" | "owner-differs" | "cluster-single" | "node-guessed" | "shared-env";
export interface Pm2MovePlan {
  key: string;
  user: string;
  name: string;
  status: "ready" | "needs-node" | "unsupported";
  reasons: Pm2MoveReason[];
  warnings: Pm2MoveWarning[];
  interpreter: string | null;
  nodeMajor: number | null;
  nodeSource: "interpreter" | "nvmrc" | "engines" | "override" | "none";
  image: string | null;
  command: string[];
  workDir: string | null;
  mountDir: string | null;
  uid: number | null;
  gid: number | null;
  groups: number[];
  port: number | null;
  portSource: "env" | "site" | "none";
  probePath: string | null;
  domains: string[];
  envCount: number;
  /** Team shared variables Tugra adds to every app of the team (up to this many; the process's own keys win). */
  sharedEnvCount: number;
  planHash: string;
}
export interface Pm2MovePlanView {
  plans: Pm2MovePlan[];
  truncated: boolean;
}
export interface Pm2MoveChoice {
  user: string;
  name: string;
  nodeMajor?: number;
  probePath?: string | null;
}
export type Pm2MoveItemStatus = "queued" | "running" | "moved" | "rolled_back" | "aborted" | "plan_changed" | "rollback_failed" | "unknown" | "failed";
export interface Pm2MoveJobItem {
  key: string;
  user: string;
  name: string;
  status: Pm2MoveItemStatus;
  step: string | null;
  reason: string | null;
  appId: string | null;
  pm2Left: boolean;
  logTail: string[];
  errTail: string[];
}
export interface Pm2MoveJob {
  id: string;
  serverId: string;
  state: "running" | "done";
  startedAt: string;
  finishedAt: string | null;
  items: Pm2MoveJobItem[];
}

// ── Traffic Analytics (proxy access-log based, read-level, team-scoped) ─────────────────────────────
export interface TrafficTotals {
  requests: number;
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  bytes: number;
  botRequests: number;
  humanRequests: number;
  /** Overall p95 latency (ms) over the range; 0 = no latency data. */
  p95Ms: number;
  /** Distinct visitors over the range (merged HyperLogLog estimate, about +-1.6%); 0 = none. Absent on an older hub. */
  uniqueVisitors?: number;
}
/** GET /traffic/summary: index i of every series is the bucket starting at times[i] (unix ms). */
export interface TrafficSummary {
  range: string;
  stepSec: number;
  times: number[];
  requests: number[];
  s2xx: number[];
  s3xx: number[];
  s4xx: number[];
  s5xx: number[];
  bytes: number[];
  /** p95 latency (ms) per bucket; 0 where a bucket has no latency data. */
  p95Ms: number[];
  /** Distinct visitors per bucket (each its own estimate, NOT additive); 0 = none. Absent on an older hub. */
  uniqueVisitors?: number[];
  totals: TrafficTotals;
}
export type TrafficBreakdownDim = "browser" | "os" | "device" | "referrer" | "city" | "network";
/** GET /traffic/breakdown: top keys of one visitor dimension; `other` = overflow the agent folded into "(other)". */
export interface TrafficBreakdown {
  range: string;
  dim: TrafficBreakdownDim;
  items: { key: string; requests: number }[];
  other: { requests: number };
}
export interface TrafficPaths {
  range: string;
  paths: { path: string; requests: number; bytes: number }[];
  other: { requests: number; bytes: number }; // overflow the agent folded into "(other)"
}
export interface TrafficCountries {
  range: string;
  countries: { country: string; requests: number }[]; // ISO-3166 alpha-2; "ZZ" = overflow bucket (countries beyond the per-minute top set) or an invalid code; requests with no resolved country are not counted here
}
export interface TrafficDomainRow {
  domain: string;
  appId: string | null;
  appName: string | null;
  requests: number;
}
export type TrafficApplyState = "applied" | "deferred" | "failed" | "not-in-pool" | "cluster-shared";
export interface TrafficAnalyticsState {
  trafficAnalytics: boolean;
  apply: TrafficApplyState;
  applyError: string | null;
}

/** PITR (point-in-time recovery) switch state for a Postgres database — GET /databases/:id/pitr. */
export type PitrState = "OFF" | "ARMING" | "ACTIVE";
export interface PitrStatus {
  enabled: boolean;
  state: PitrState;
  enabledAt: string | null;
  destinationType: DestType;
  /** ACTIVE but no base backup taken since enabling — WAL alone cannot anchor a recovery. */
  needsBaseBackup: boolean;
}

/** The recoverable window — GET /databases/:id/pitr/window. Both bounds are approximate (upper bounds). */
export interface PitrWindow {
  earliest: string | null;
  latest: string | null;
  approx: true;
  reason: "not_enabled" | "no_base" | "agent_offline" | "capability" | "list_failed" | "no_wal" | null;
  bases: { id: string; from: string; to: string; startLsn: string; timeline: number }[];
}

// ── Fleet rollouts (GET/POST /rollouts) ──
export type RolloutStatus = "RUNNING" | "HALTED" | "ROLLING_BACK" | "COMPLETED" | "ROLLED_BACK" | "ROLLBACK_FAILED" | "CANCELLED";
export type RolloutTargetStatus = "PENDING" | "DEPLOYING" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "SKIPPED" | "REVERTING" | "ROLLED_BACK" | "ROLLBACK_FAILED";
export interface RolloutConfig {
  canary: number;
  steps: number[];
  concurrency: number;
  maxFailuresPerWave: number;
  bakeSec: number;
  dispatchTimeoutSec: number;
  waitOnlineSec: number;
  allowUngated: boolean;
  noCache: boolean;
}
export interface RolloutTarget {
  id: string;
  appId: string;
  serverId: string;
  label: string;
  wave: number;
  position: number;
  status: RolloutTargetStatus;
  attempt: number;
  deploymentId: string | null;
  baselineDeploymentId: string | null;
  rollbackDeploymentId: string | null;
  outcome: string | null;
  detail: string | null;
  dispatchedAt: string | null;
  finishedAt: string | null;
}
export interface Rollout {
  id: string;
  teamId: string;
  createdBy: string;
  name: string | null;
  kind: string;
  status: RolloutStatus;
  haltReason: string | null;
  haltDetail: Record<string, unknown> | null;
  config: RolloutConfig;
  currentWave: number;
  waveCount: number;
  waveSizes: number[];
  bakeUntil: string | null;
  createdAt: string;
  finishedAt: string | null;
  summary: { total: number; pending: number; deploying: number; succeeded: number; failed: number; skipped: number; cancelled: number };
  targets: RolloutTarget[];
}
export interface RolloutPlan {
  teamId: string;
  waveSizes: number[];
  targets: { appId: string; name: string; serverId: string; wave: number | null; blocked: string | null; warnings: string[] }[];
  blocked: number;
}
export interface RolloutCreateInput {
  name?: string;
  appIds: string[];
  config: Partial<RolloutConfig>;
}

// ── Master-key rotation (GET /instance/secrets-key) ──
export interface SecretsKeyCounts {
  current: number;
  stale: number;
  unreadable: number;
}
export type SecretsKeyRole = "active" | "decrypt-only" | "root" | "retired";
export type SecretsKeyBlockedReason = "referenced" | "grace" | "running" | "degraded";
export interface SecretsKeyInfo {
  id: string;
  source: "env" | "ring";
  role: SecretsKeyRole;
  createdAt: string | null;
  activatedAt: string | null;
  demotedAt: string | null;
  retiredAt: string | null;
  referenced: number;
  retirable: boolean;
  retireBlockedReason: SecretsKeyBlockedReason | null;
}
export interface SecretsKeyStatus {
  currentKeyId: string;
  previousKeyIds: string[];
  /** Keyring epoch (0 until an owner first rotates). */
  epoch: number;
  /** Non-null when a stored data key cannot be unwrapped with the configured root key (rotation is blocked). */
  degraded: string | null;
  /** Stored values counted per key id ("legacy" for unprefixed ciphertexts). */
  byKey: Record<string, number>;
  /** True when no stored secret is under a keyring data key (an older release can read everything). */
  downgradeSafe: boolean;
  keys: SecretsKeyInfo[];
  models: ({ model: string } & SecretsKeyCounts)[];
  totals: SecretsKeyCounts;
  hmacRowsOnOldKeys: { model: string; column: string; count: number | null }[];
  previousKeyRemovable: boolean;
  running: boolean;
  lastRun: {
    startedAt: string;
    finishedAt: string | null;
    actor: string;
    rewritten: number;
    alreadyCurrent: number;
    unreadable: number;
    skipped: number;
    errors: number;
    unreadableRefs: string[];
    error: string | null;
  } | null;
}

/** One label Tugra itself applies (read-only). `value` is null when `masked` (basic-auth hashes, forward-auth address). */
export interface AppliedLabel {
  scope: string; // "container" | "service:<name>" | "swarm-service"
  key: string;
  value: string | null;
  masked: boolean;
  purpose: "traefik_routing" | "proxy_network_pin" | "alias" | "config_mount_fp";
}

/** GET /apps/:id/labels — the labels Tugra applies plus the custom ones, with the rules the editor validates against. */
export interface AppLabelsView {
  engine: "docker" | "compose" | "swarm";
  editable: boolean;
  editableReason: "compose" | "preview" | null;
  applyMode: "next_deploy";
  tugra: AppliedLabel[];
  custom: { key: string; value: string }[];
  fromDockerOptions: { key: string; value: string }[];
  /** Reserved label namespaces (lower-case, with the trailing dot) — the server is the single source. */
  reservedPrefixes: string[];
  limits: { maxCount: number; keyMax: number; valueMax: number; totalBytes: number; keyPattern: string };
  notes: ("rolling_health_labels" | "needs_domain" | "compose_user_labels" | "image_labels_not_shown" | "swarm_container_labels" | "swarm_runtime_labels")[];
}

/** POST /apps/:id/compose-preview: the REDACTED `docker compose config --no-interpolate` output. */
export interface ComposePreviewResult {
  resolvedCompose: string;
  services: string[];
  sha256: string;
  redactions: number;
  warnings: string[];
  generatedAt: string;
  /** Git stack with an automatic compose path: the file that was rendered. */
  composeFile?: string;
}

// ── App move (relocate an app + its data to another server) ──
export type AppMovePhase = "QUEUED" | "PRECHECK" | "STOPPING_SOURCE" | "TRANSFERRING" | "DEPLOYING" | "FINALIZING" | "COMPLETED" | "ROLLING_BACK" | "ROLLED_BACK" | "FAILED";
export type MoveAckKey = "hostMounts" | "externalVolumes" | "dropPrivilegedOptions" | "dropGpus" | "resetCpuset" | "hostPortChanged" | "domainChanges";
export type MoveAcks = Partial<Record<MoveAckKey, boolean>>;

export interface MoveBlocker {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  /** The operator can accept this consequence (tick the matching acknowledgement). */
  ack?: boolean;
}
export interface MoveWarning {
  code: string;
  details?: Record<string, unknown>;
}
export interface MovePlanVolume {
  name: string;
  dockerName: string;
  kind: "app" | "compose";
  sizeBytes: number | null;
  state: "move" | "absent_skip" | "external_skip";
}
export interface MovePreflightResult {
  ok: boolean;
  blockers: MoveBlocker[];
  warnings: MoveWarning[];
  requiredAcks: MoveAckKey[];
  plan: {
    cheap: boolean;
    volumes: MovePlanVolume[];
    totalBytes: number;
    partBytes: number;
    estimatedParts: number;
    sourceStagingFreeBytes: number | null;
    targetFreeBytes: number | null;
    estimatedDowntimeSec: { low: number; high: number };
    domain: { kind: string; from: string | null; to: string | null };
    hostPort: { from: number | null; to: number | null };
    targetIp: string | null;
    link: { ok: boolean; mbps: number | null } | null;
    /** What happens to the app's image (carried as it runs, built again, pulled by the target). */
    image?: { mode: "carry" | "build" | "pull" | "none"; sizeBytes: number | null; buildHost?: "source" | "target" | null } | null;
  };
}
export interface AppMoveVolume {
  name: string;
  state: string;
  sizeBytes: number | null;
  parts: number;
  partsDone: number;
  bytesDone: number;
}
export interface AppMove {
  id: string;
  appId: string;
  appName: string;
  phase: AppMovePhase;
  prevStatus: string;
  sourceServerId: string;
  targetServerId: string;
  volumes: AppMoveVolume[];
  progress: { volumeIndex: number; volumeCount: number; bytesDone: number; bytesTotal: number };
  warnings: MoveWarning[];
  failureReason: string | null;
  failurePhase: AppMovePhase | null;
  deploymentId: string | null;
  cutoverAt: string | null;
  finishedAt: string | null;
  archiveUntil: string | null;
  sourcePurgedAt: string | null;
  createdAt: string;
  canCancel: boolean;
  needsAttention: boolean;
  /** An apply rollback snapshot is kept on the new server (the only intact copy of data an apply wiped). */
  snapshotKept?: boolean;
  /** What a rollback that did not finish left behind and the owner's steps (writers only); null when nothing is left. */
  rollback?: { cause: string | null; remaining: { kind: string; server?: string; name?: string }[]; steps: { code: string; server: string; name: string; command: string }[] } | null;
  /** The optional build on the new server after the move, for its build cache; null when it was not asked for. */
  warmBuild?: { state: "asked" | "running" | "done" | "failed" | "skipped"; at: string; reason?: string } | null;
  /** writer-only (null for read-only members) */
  plan: Record<string, unknown> | null;
  acks: Record<string, boolean> | null;
  logTail: string | null;
}

// ── object (S3/MinIO) migration ──
export type ObjectMigrationStatus = "DRAFT" | "PREFLIGHTED" | "SEEDING" | "SEEDED" | "FINALIZING" | "FINAL" | "VERIFYING" | "DONE" | "FAILED";
export type ObjectBucketStatus = "PENDING" | "QUEUED" | "SEEDING" | "SEEDED" | "FINALIZING" | "FINAL" | "VERIFIED" | "DIFFERS" | "FAILED";
export interface ObjectMigrationWarning {
  code: string;
  level: "blocker" | "warn" | "info";
  bucket?: string;
}
export interface ObjectBucketView {
  idx: number;
  srcBucket: string;
  dstBucket: string;
  exclude: string[];
  selected: boolean;
  status: ObjectBucketStatus;
  srcObjects: number | null;
  srcBytes: number | null;
  dstObjects: number | null;
  dstBytes: number | null;
  doneObjects: number | null;
  doneBytes: number | null;
  diffMissing: number | null;
  diffDiffer: number | null;
  diffExtra: number | null;
  /** The content check: objects read on both sides and hashed, and how many hashed differently (null until verified). */
  sampleChecked?: number | null;
  sampleMismatched?: number | null;
  /** The full content check (optional, after the final pass): every object read on both sides. Null when it has not run since the last copy. */
  contentStatus?: "QUEUED" | "RUNNING" | "CLEAN" | "DIFFERS" | "FAILED" | null;
  contentChecked?: number | null;
  contentMismatched?: number | null;
  contentUnread?: number | null;
  contentFinishedAt?: string | null;
  versioning: string | null;
  /** Copied version by version: its copy and full check count versions. Absent from an older hub. */
  history?: boolean;
  /** A copy into the destination has been started. Absent from an older hub. */
  copied?: boolean;
  configSummary: { policy: boolean; lifecycle: boolean; tags: boolean } | null;
  configStatus: string | null;
  lastError: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}
/** No credentials, ever: endpoints, names, counts and fixed codes only. */
export type ObjectIamKind = "users" | "groups" | "policies" | "svcaccts";
export type ObjectIamError = "no-agent-image" | "no-tool" | "export-src" | "export-dst" | "unreadable" | "conflicts" | "import" | "verify" | "helper" | "incomplete";
/** The last look at (or move of) users and policies: names and counts, never a secret key. */
export interface ObjectIamRecord {
  checkedAt: string;
  movedAt: string | null;
  error: ObjectIamError | null;
  overwrote: boolean;
  skippedServiceAccounts: number;
  kinds: Record<ObjectIamKind, { total: number; conflicts: number; names: Array<{ name: string; exists: boolean }> }> | null;
}
export interface ObjectMigrationView {
  id: string;
  name: string;
  teamId: string;
  targetServerId: string;
  status: ObjectMigrationStatus;
  phase: "seed" | "final" | null;
  srcEndpoint: string;
  dstEndpoint: string;
  preserve: boolean;
  removeExtraneous: boolean;
  mergeIntoExisting: boolean;
  /** Absent from a hub that cannot keep versions. */
  keepVersions?: boolean;
  cancelRequested: boolean;
  warnings: ObjectMigrationWarning[];
  buckets: ObjectBucketView[];
  /** Absent from a hub that has no users-and-policies step. */
  iam?: ObjectIamRecord | null;
  canWrite: boolean;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}
export interface CreateObjectMigrationInput {
  name: string;
  targetServerId: string;
  preserve: boolean;
  source: { endpoint: string; accessKey: string; secretKey: string };
  destination: { endpoint: string; accessKey: string; secretKey: string };
}
export interface StartObjectMigrationInput {
  phase: "seed" | "final";
  acknowledgeWritesFrozen?: boolean;
  removeExtraneous?: boolean;
  mergeIntoExisting?: boolean;
}

// ── Object-storage backups (mirrors hub-api object-backups/dto.ts; no credential or object key ever) ──
export type ObkRunStatus = "RUNNING" | "SUCCESS" | "PARTIAL" | "FAILED";
export interface ObkBucketStat {
  bucket: string;
  status: "ok" | "partial" | "failed";
  srcObjects: number;
  srcBytes: number;
  uploaded: number;
  uploadedBytes: number;
  deleted: number;
  skipped: number;
  failed: number;
  kept: number;
  dstObjects: number;
  dstBytes: number;
  manifestObjects: number;
  manifestBytes: number;
  manifestState: "ok" | "missing" | "corrupt" | null;
  verified: { sampled: number; ok: number; md5Checked: number };
  errorCode: string | null;
  issues: string[];
}
export interface ObkRunStats {
  buckets: ObkBucketStat[];
  restore?: { bucket: string; total: number; restored: number; skipped: number; failed: number; bytes: number } | null;
  lifecycle: "ok" | "fail" | null;
  progress: { bucket: string; done: number; total: number; bytes: number } | null;
  issues: string[];
}
export interface ObkRunView {
  id: string;
  policyId: string;
  kind: "BACKUP" | "RESTORE";
  trigger: "schedule" | "manual";
  status: ObkRunStatus;
  startedAt: string;
  finishedAt: string | null;
  stats: ObkRunStats | null;
  error: string | null;
}
export interface ObkPolicyView {
  id: string;
  name: string;
  teamId: string;
  serverId: string;
  serverName: string | null;
  appId: string | null;
  appName: string | null;
  sourceService: string | null;
  sourcePort: number;
  buckets: string[];
  destinationId: string;
  destinationName: string | null;
  targetBucket: string;
  targetPrefix: string;
  cron: string;
  nextRun: string | null;
  enabled: boolean;
  uploadLimitMiBps: number;
  lastRunAt: string | null;
  lastStatus: ObkRunStatus | null;
  latestRun: ObkRunView | null;
  canWrite: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface ObkSourceCandidate {
  appId: string;
  teamId: string;
  appName: string;
  serverId: string;
  serverName: string | null;
  source: string;
  services: string[];
}
export interface ObkSourceBuckets {
  buckets: string[];
  reachable: boolean;
  error: string | null;
}
export interface ObkPolicyInput {
  name: string;
  sourceService?: string | null;
  sourcePort: number;
  buckets: string[];
  destinationId: string;
  targetBucket: string;
  targetPrefix?: string;
  cron: string;
  enabled: boolean;
  uploadLimitMiBps: number;
}
export interface ObkRestoreInput {
  bucket: string;
  targetBucket: string;
  prefix?: string;
  overwrite: boolean;
  confirm: string;
}

// ── P7 guided migration runs (mirrors hub-api migration-runs/core/dto.ts; secret-free, codes + params only) ──
export type MigrationRunStatus =
  | "QUEUED" | "RUNNING" | "WAITING" | "PAUSED" | "ABORTING" | "ABORTED" | "ROLLING_BACK" | "ROLLED_BACK" | "REVERSING" | "REVERSED" | "COMPLETED" | "FAILED" | "DRY_RUN_DONE";
export type MigrationRunStepStatus = "PENDING" | "RUNNING" | "WAITING_OPERATOR" | "WAITING_APPROVAL" | "WAITING_TIMER" | "PASSED" | "FAILED" | "SKIPPED" | "COMPENSATED";
export type MigrationRunStepKey =
  | "PREFLIGHT" | "IMPORT" | "DNS_PREPARE" | "DATA_SEED" | "FREEZE" | "DATA_FINAL" | "REMAP_ENV" | "DEPLOY_DARK" | "TLS_PREISSUE" | "VERIFY" | "CUTOVER" | "OBSERVE" | "FINALIZE" | "DECOMMISSION";
export type MigrationRunStepKind = "auto" | "operator" | "approval" | "timer";
export type MigrationRunRollbackClass = "FREE" | "UNDOABLE" | "LOSSY_AFTER_PONR" | "IRREVERSIBLE";
export type MigrationRunMode = "copy" | "takeover";
export type MigrationRunTopology = "two-box" | "swap-proxy";
export type MigrationRunEvidenceKind = "hub-verified" | "migrator-reported" | "operator-attested" | "source-api-reported" | "host-loop-reported";
export type MigrationRunCheckStatus = "pass" | "fail" | "warn" | "unknown";
export type MigrationRunOwnerInputKey =
  | "acmeEmail" | "allowBind" | "allowLiveShapeProbe" | "sourceController" | "minioPolicy" | "workerPolicy" | "unlistedDbPolicy" | "orphanVolumePolicy";
export type MigrationRunMinioPolicy = "hold" | "mirror" | "external";
export type MigrationRunWorkerPolicy = "hold-dark" | "start-dark" | "exclude";
export type MigrationRunUnlistedDbPolicy = "block" | "carry" | "skip";
export type MigrationRunOrphanVolumePolicy = "block" | "skip";
export type MigrationRunSourceRunner = "operator" | "agent" | "coolify-host-loop";
export type MigrationRunCommandKind = "migrator" | "host-loop" | "inventory";
export type MigrationRunLargeDbMode = "refuse" | "stream-logical";
/** Which imported compose services DEPLOY_DARK starts, before the apps that need them. */
export type MigrationRunServiceStart = "dependencies" | "none" | "all";
export type MigrationRunSourceVersionVerdict = "supported" | "newer" | "too-old" | "unknown" | "unchecked";
/** Source server (Coolify server uuid) to Tugra target server id. */
export type MigrationRunServerMap = Record<string, string>;
/** What a guided run moves when it is not the whole source (the hub turns it into exclusions): source servers, source projects, items pulled in, items left out. */
export interface MigrationRunScope {
  sourceServers?: string[];
  projects?: string[];
  include?: string[];
  exclude?: string[];
}
export type MigrationRunConfirmKind = "none" | "run-id" | "target-server" | "target-servers" | "target-server+source-host" | "target-servers+source-host" | "source-host";
export type MigrationRunProgressUnit = "item" | "byte" | "volume" | "host" | "app" | "database" | "bucket" | "second";

export type MigrationRunParamValue = string | number | boolean | null | Array<string | number | boolean | null>;
export type MigrationRunParams = Record<string, MigrationRunParamValue>;

export interface MigrationRunGateCheck {
  id: string;
  status: MigrationRunCheckStatus;
  code: string;
  params?: MigrationRunParams;
  subject?: string;
  evidence?: MigrationRunEvidenceKind;
  ownerInput?: MigrationRunOwnerInputKey;
  /** The attestation check ids an operator may record for this check (one row per check and subject). */
  attestable?: string[];
  ackable?: boolean;
  acked?: boolean;
}
export interface MigrationRunApprovalBinding {
  inputHash: string;
  ponr: boolean;
  confirm: MigrationRunConfirmKind;
  ttlSec: number | null;
  requiresDataRisk: boolean;
  ackable: string[];
  requiredAcks: string[];
  review: MigrationRunParams;
}
export type MigrationRunWait =
  | { kind: "operator"; code: string; params?: MigrationRunParams; offersCommand?: boolean; commandKind?: MigrationRunCommandKind; attest?: string[] }
  | { kind: "approval"; binding: MigrationRunApprovalBinding }
  | { kind: "timer"; notBefore: string; code: string; params?: MigrationRunParams };
export interface MigrationRunGate {
  passed: boolean;
  checks: MigrationRunGateCheck[];
  wait?: MigrationRunWait;
}
export interface MigrationRunApproval {
  byUserId: string;
  at: string;
  boundHash: string;
  acks: string[];
  acceptDataRisk: boolean;
  expiresAt: string | null;
}
export interface MigrationRunDryRunItem {
  code: string;
  level: "info" | "warn" | "block" | "unknown";
  subject?: string;
  params?: MigrationRunParams;
}
export interface MigrationRunProgress {
  done: number;
  total: number;
  unit: MigrationRunProgressUnit;
  etaSec?: number | null;
  dryRun?: MigrationRunDryRunItem[];
}
export interface MigrationRunStepEvidence {
  attestations: Array<{ checkId: string; subject?: string; note?: string; byUserId: string; at: string }>;
  attachments: Array<{ kind: "object-migration"; resourceId: string; byUserId: string; at: string }>;
}
export interface MigrationRunStepAllowed {
  approve: boolean;
  retry: boolean;
  skip: boolean;
  evidence: boolean;
  attach: boolean;
  command: boolean;
}
export interface MigrationRunStepView {
  key: MigrationRunStepKey;
  idx: number;
  kind: MigrationRunStepKind;
  status: MigrationRunStepStatus;
  rollbackClass: MigrationRunRollbackClass;
  attempt: number;
  skippedCode: string | null;
  gate: MigrationRunGate | null;
  approval: MigrationRunApproval | null;
  wait: MigrationRunWait | null;
  progress: MigrationRunProgress | null;
  evidence: MigrationRunStepEvidence;
  notBefore: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
  /** What fills the `{placeholders}` of `lastError`'s sentence (a host, an app); absent when the hub sent none. */
  lastErrorParams?: MigrationRunParams;
  allowed: MigrationRunStepAllowed;
}
export interface MigrationRunNextAction {
  kind: "operator" | "approval" | "timer" | "gate" | "session" | "paused" | "failed" | "engine" | "none";
  stepKey: MigrationRunStepKey | null;
  code: string;
  params?: MigrationRunParams;
  since: string;
  notBefore?: string | null;
  approval?: MigrationRunApprovalBinding;
  attest?: string[];
  offersCommand?: boolean;
  /** On the VERIFY approval of an in-place campaign run while another server of the campaign holds the swap turn (`stopped`: it failed half way). */
  turn?: { runId: string; serverName: string | null; stopped: boolean };
}
export interface MigrationRunAllowed {
  start: boolean;
  pause: boolean;
  resume: boolean;
  abort: boolean;
  cleanup: boolean;
  reverse: boolean;
  decommission: boolean;
  setInputs: boolean;
  sourceSession: boolean;
}
export interface MigrationRunInputRecord<T> {
  value: T | "unknown";
  source: "request" | "default" | "derived";
  setBy: string | null;
  at: string;
}
export interface MigrationRunOwnerInputs {
  acmeEmail?: MigrationRunInputRecord<string>;
  allowBind?: MigrationRunInputRecord<boolean>;
  allowLiveShapeProbe?: MigrationRunInputRecord<boolean>;
  sourceController?: MigrationRunInputRecord<"manual" | "api" | "agent">;
  minioPolicy?: MigrationRunInputRecord<MigrationRunMinioPolicy>;
  workerPolicy?: MigrationRunInputRecord<MigrationRunWorkerPolicy>;
  unlistedDbPolicy?: MigrationRunInputRecord<MigrationRunUnlistedDbPolicy>;
  orphanVolumePolicy?: MigrationRunInputRecord<MigrationRunOrphanVolumePolicy>;
}
export interface MigrationRunHostLoopOptions {
  keyDir: string;
  parallel: number;
  connectTimeoutSec: number;
  retries: number;
}
export interface MigrationRunOptions {
  ttlPolicy: "wait" | "skip-ack";
  deployWaves: "single" | "earlyStateless" | "earlyBuild";
  warmDbSeed: boolean;
  stopSource: boolean;
  sourceRunner: MigrationRunSourceRunner;
  hostLoop?: MigrationRunHostLoopOptions;
  deployConcurrency?: number;
  largeDbMode?: MigrationRunLargeDbMode;
  serviceStart?: MigrationRunServiceStart;
  certs: "none" | "seed";
  acceptHttp01Gap: boolean;
  freezeAt?: string;
  observeMinutes: number;
  manualFinalize: boolean;
  batchSize: number;
  intervalSec: number;
  dnsCredentialId?: string;
  healthPath?: string;
  rowCountMode: "exact" | "estimate";
  decommissionMinAgeHours: number;
  stuckOperatorMinutes: number;
  /** In-place runs only: the apps (plan item refs) built with Tugra and verified instead of reusing Coolify's image. Absent = none. */
  rebuild?: string[];
}
export interface MigrationRunWindowEstimate {
  freezeToFlipSec: number | null;
  basis: Array<{ code: string; params?: MigrationRunParams }>;
  estimatedAt: string;
}
export interface MigrationRunFailure {
  step: MigrationRunStepKey | null;
  code: string;
}
export interface MigrationRunView {
  id: string;
  teamId: string;
  actorId: string;
  targetServerId: string;
  targetServerName: string | null;
  /** Source server (Coolify server uuid) to target server id; `{}` for a single-target run. */
  serverMap: MigrationRunServerMap;
  /** Every target server of the run, the default first. */
  targetServers: Array<{ serverId: string; serverName: string | null; primary: boolean }>;
  sourceKind: ImportRemoteKind;
  sourceHost: string | null;
  sourceVersion: string | null;
  sourceVersionVerdict: MigrationRunSourceVersionVerdict;
  campaign: string | null;
  /** When the source health baseline was captured; null until then. */
  baselineAt: string | null;
  /** The import session the run reads the source with (only its own actor can use it). */
  sessionId: string | null;
  opId: string | null;
  opHistory: string[];
  planHash: string;
  mode: MigrationRunMode;
  topology: MigrationRunTopology;
  dryRun: boolean;
  /** An in-place takeover (same machine, no data copy): set by a campaign. */
  inPlace: boolean;
  promotedFromId: string | null;
  status: MigrationRunStatus;
  currentStep: MigrationRunStepKey | null;
  ponrAt: string | null;
  pauseRequested: boolean;
  abortRequested: boolean;
  options: MigrationRunOptions;
  inputs: MigrationRunOwnerInputs;
  windowEstimate: MigrationRunWindowEstimate | null;
  freezeStartedAt: string | null;
  freezeEndedAt: string | null;
  measuredDowntimeSec: number | null;
  failure: MigrationRunFailure | null;
  nextAction: MigrationRunNextAction;
  allowed: MigrationRunAllowed;
  steps: MigrationRunStepView[];
  eventSeq: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  /** Only on a finished dry run: can it be promoted with its session, or must the source be reconnected first. */
  sourceSession?: MigrationRunSourceSession | null;
}
/** Does the owner's consent for secret values stand for the import session a run reads through? `applies` is false for a token session. Classes only. */
export interface MigrationRunSecretsConsent {
  applies: boolean;
  standing: boolean;
  classes: string[];
  sessionId: string | null;
  /** The Tugra server whose agent reads Coolify (the name the owner types to allow it). */
  serverId: string | null;
}
/** The source session a finished dry run is promoted with (states and ids only). */
export interface MigrationRunSourceSession {
  state: "active" | "expired" | "missing";
  expiresAt: string | null;
  viaAgent: boolean;
  /** The Tugra server whose agent reads Coolify, for an agent session. */
  agentServerId: string | null;
  sourceTeamRef: string | null;
}
export interface MigrationRunSummary {
  id: string;
  teamId: string;
  targetServerId: string;
  targetServerName: string | null;
  targetServerCount: number;
  /** Every target server of the run (default first): the servers a live run holds. */
  targetServerIds?: string[];
  sourceKind: ImportRemoteKind;
  sourceHost: string | null;
  sourceVersion: string | null;
  campaign: string | null;
  mode: MigrationRunMode;
  topology: MigrationRunTopology;
  dryRun: boolean;
  inPlace: boolean;
  status: MigrationRunStatus;
  currentStep: MigrationRunStepKey | null;
  ponrAt: string | null;
  stepsPassed: number;
  stepsTotal: number;
  nextActionKind: MigrationRunNextAction["kind"];
  failure: MigrationRunFailure | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}
export interface MigrationRunEvent {
  seq: number;
  at: string;
  stepKey: MigrationRunStepKey | null;
  level: "info" | "warn" | "error";
  code: string;
  params: MigrationRunParams | null;
  actorId: string | null;
}
export interface MigrationRunEventsPage {
  events: MigrationRunEvent[];
  lastSeq: number;
  hasMore: boolean;
}
/** `POST /migration-runs` body (the apply fields, frozen server-side, plus the run switches). */
export interface MigrationRunCreateInput extends ImportApplyExtras {
  sessionId: string;
  sourceKind: ImportRemoteKind;
  targetServerId: string;
  environmentId?: string;
  planHash: string;
  mapping?: ImportMappingDoc;
  mappingHash?: string;
  mode?: MigrationRunMode;
  topology?: MigrationRunTopology;
  dryRun?: boolean;
  options?: Partial<MigrationRunOptions>;
  inputs?: Partial<{
    acmeEmail: string | "unknown";
    allowBind: boolean | "unknown";
    allowLiveShapeProbe: boolean | "unknown";
    sourceController: "manual" | "api" | "agent" | "unknown";
    minioPolicy: MigrationRunMinioPolicy | "unknown";
    workerPolicy: MigrationRunWorkerPolicy | "unknown";
    unlistedDbPolicy: MigrationRunUnlistedDbPolicy | "unknown";
    orphanVolumePolicy: MigrationRunOrphanVolumePolicy | "unknown";
  }>;
  /** Multi-host placement: source server uuid to Tugra target server id (the run's `targetServerId` stays the default). */
  serverMap?: MigrationRunServerMap;
  /** Groups the runs of one campaign. */
  campaign?: string;
  /** Narrow the run to some source servers / projects / items. Absent = the whole source. */
  scope?: MigrationRunScope;
}
export type MigrationRunInputsRequest = NonNullable<MigrationRunCreateInput["inputs"]>;
export interface MigrationRunApproveInput {
  boundHash: string;
  acks: string[];
  confirmName?: string;
  acceptDataRisk?: boolean;
}
export interface MigrationRunCommandResult {
  stepKey: MigrationRunStepKey;
  /** Which command this is; absent on a hub that predates the host-loop runner (read as `migrator`). */
  kind?: MigrationRunCommandKind;
  opId: string;
  expiresAt: string;
  command: string;
  commands?: { dryRun: string; run: string; resume: string };
  shownOnce: true;
}
export interface MigrationRunReport {
  runId: string;
  generatedAt: string;
  status: MigrationRunStatus;
  mode: MigrationRunMode;
  topology: MigrationRunTopology;
  dryRun: boolean;
  source: { kind: ImportRemoteKind; host: string | null; version?: string | null };
  target: { serverId: string; serverName: string | null };
  /** Every target server of the run (default first); empty in a report stored before multi-host runs. */
  targets?: Array<{ serverId: string; serverName: string | null }>;
  campaign?: string | null;
  ponrAt: string | null;
  window: { estimatedSec: number | null; measuredSec: number | null };
  steps: Array<{ key: MigrationRunStepKey; status: MigrationRunStepStatus; attempts: number; durationSec: number | null; code: string | null }>;
  items: Array<{ kind: "app" | "database" | "service" | "volume" | "bucket" | "domain"; name: string; outcome: "moved" | "skipped" | "acked" | "failed" | "not-cut-over"; code: string | null; evidence: MigrationRunEvidenceKind | null }>;
  /** Per database: how its data travelled, its size, one checksum of the whole artifact and the row check against the source. Absent on a hub that predates it. */
  dataIntegrity?: MigrationRunDataIntegrity[];
  evidenceSummary: Partial<Record<MigrationRunEvidenceKind, number>>;
  manual: Array<{ code: string; params?: MigrationRunParams }>;
}
export interface MigrationRunDataIntegrity {
  itemRef: string;
  name: string;
  engine: string;
  /** `dump`: one gzip dump; `stream`: a checked stream of parts; `files`: a copy of the data directory. */
  lane: "dump" | "stream" | "files";
  bytes: number | null;
  parts: number | null;
  sha256: string | null;
  rows: {
    status: "match" | "close" | "mismatch" | "unverified";
    mode: "exact" | "estimate" | null;
    relations: number | null;
    differing: number | null;
    sourceRows: number | null;
    targetRows: number | null;
    names: string[];
  };
}

/** `GET /migration-runs/:id/safety-hints`: facts attested by the people who can see the SOURCE HOST (secret-free). */
export interface MigrationRunSafetyHints {
  imagePins: Array<{ image: string; scope: string; digest: string; evidence: string }>;
  workerMarks: Array<{ itemRef: string; role: "job-runner" | "web" }>;
  /** The dry-run warnings (see `warningKey`) the operator accepted on the result screen. */
  warningAcks: string[];
  /** Pins of compose-stack members recorded on a finished dry run (absent on a hub that predates them). */
  servicePins?: Array<{ itemRef: string; member: string; ref: string; evidence: string }>;
  /** Warning keys of a finished dry run that a pin fixed: they need no acceptance (absent on a hub that predates them). */
  warningsFixed?: string[];
  /**
   * The exact image the source runs for every app, database and stack member the source host reported on (absent on a hub that predates
   * it). `ref` is `repo:tag@sha256:...` (or `repo:<version>`); `member` is empty for an app or a database; `kept` is false when the owner
   * unticked "keep the exact image" for the item.
   */
  exactImages?: MigrationRunExactImage[];
  /** Items the host's inventory covered but reported no exact image for: they keep the image the source writes ("unknown"). */
  exactUnknown?: Array<{ itemRef: string; name: string; member: string; image: string }>;
  /** Items that started (or will start) on an image the source does not necessarily run, named once each, with why (`reason` is a hub code, see `migrationRun.exactReason`). */
  exactSkipped?: Array<{ itemRef: string; name: string; kind: "app" | "database" | "service"; reason: string }>;
}
export interface MigrationRunExactImage {
  itemRef: string;
  name: string;
  member: string;
  ref: string;
  tag: string;
  version: string | null;
  digest: string | null;
  kept: boolean;
}

// ───────────── migration safety: verification report (92) and pre-migration snapshot (93) ─────────────
export type VerifyVerdict = "same" | "similar" | "differs" | "unknown";
export interface VerifyPageSample {
  status: number | null;
  hash: string | null;
  bytes: number;
  title: string | null;
  location: string | null;
  truncated: boolean;
  error: string | null;
}
export interface VerifyPageRow { host: string; path: string; source: VerifyPageSample; target: VerifyPageSample; verdict: VerifyVerdict; code: string }
export interface VerifyDbRow { itemRef: string; name: string | null; engine: string | null; verdict: VerifyVerdict; code: string; sourceRows: number | null; targetRows: number | null; tables: Array<{ name: string; source: number; target: number }> }
export interface VerifyVolumeRow { itemRef: string; name: string | null; verdict: VerifyVerdict; code: string; files: number | null; sourceBytes: number | null; targetBytes: number | null }
export interface VerifyEnvRow { itemRef: string; name: string | null; verdict: VerifyVerdict; code: string; targetKeys: number | null; missing: Array<{ key: string; reason: string }> }
export interface VerificationReport {
  runId: string;
  at: string;
  state: "match" | "differences" | "incomplete";
  counts: { checked: number; same: number; similar: number; differs: number; unknown: number };
  pages: VerifyPageRow[];
  databases: VerifyDbRow[];
  volumes: VerifyVolumeRow[];
  env: VerifyEnvRow[];
  previewHosts: string[];
}
export interface VerificationView {
  report: VerificationReport | null;
  previews: Array<{ host: string; url: string | null }>;
}

export interface SnapshotItemView { id: string | null; kind: "database" | "volume"; name: string | null; status: "SUCCESS" | "FAILED"; sizeBytes: string | null; error: string | null }
export interface SnapshotInfo {
  status: "PLANNED" | "CAPTURING" | "SUCCESS" | "PARTIAL" | "FAILED" | "EXPIRED" | "SKIPPED";
  destinationId: string | null;
  destinationName: string | null;
  destinationType: DestType;
  items: SnapshotItemView[];
  keepDays: number;
  capturedAt: string | null;
  expiresAt: string | null;
  restoredAt: string | null;
  note: string | null;
}
export interface SnapshotView {
  snapshot: SnapshotInfo | null;
  destinations: Array<{ id: string; name: string; type: DestType }>;
}

// ── Planned maintenance: alerts wait for its end ────────────────────────────────────────────────────
export interface MaintenanceWindow {
  id: string;
  title: string;
  everything: boolean;
  monitorIds: string[];
  serverIds: string[];
  repeat: "once" | "weekly";
  weekdays: number[];
  startTime: string | null;
  durationMin: number | null;
  timezone: string | null;
  state: "scheduled" | "active" | "completed";
  startsAt: string | null;
  endsAt: string | null;
}
type MaintenanceTarget = { teamId: string; title: string; everything: boolean; monitorIds: string[]; serverIds: string[] };
export type MaintenanceInput =
  | (MaintenanceTarget & { repeat: "once"; startsAt: string; endsAt: string })
  | (MaintenanceTarget & { repeat: "weekly"; weekdays: number[]; startTime: string; durationMin: number; timezone: string });

// ── Public status page ──────────────────────────────────────────────────────────────────────────────
export type StatusOverall = "operational" | "partial" | "outage" | "maintenance" | "unknown";
export type StatusMonitorState = "up" | "down" | "checking" | "waiting" | "paused";
export type MaintenanceState = "scheduled" | "active" | "completed";

export interface StatusMaintenanceView {
  id: string;
  title: string;
  body: string | null;
  startsAt: string;
  endsAt: string;
  state: MaintenanceState;
}

/** What the public page shows: names, states, uptime, incident times, maintenance notices. */
export interface PublicStatus {
  title: string;
  description: string | null;
  overall: StatusOverall;
  updatedAt: string;
  monitors: { name: string; status: StatusMonitorState; uptime: number | null; days: { date: string; uptime: number | null }[] }[];
  incidents: { monitor: string; startedAt: string; resolvedAt: string | null }[];
  maintenance: StatusMaintenanceView[];
  emailUpdates: boolean;
}

/** A team's status page settings (owner side). */
export interface StatusPageSettings {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  enabled: boolean;
  monitors: { monitorId: string; label: string | null }[];
  maintenance: (StatusMaintenanceView & { silence: boolean })[];
  subscribers: { confirmed: number; pending: number };
  url: string;
  rssUrl: string;
}
export interface StatusPageManage {
  page: StatusPageSettings | null;
  emailAvailable: boolean;
}
export interface StatusPageList {
  pages: { id: string; slug: string; title: string; enabled: boolean; url: string }[];
  emailAvailable: boolean;
}
export interface StatusPageInput {
  slug: string;
  title: string;
  description: string | null;
  enabled: boolean;
  monitors: { monitorId: string; label: string | null }[];
}

/** GET /instance/hub-health (owner only): the hub's own vital signs. */
export interface HubHealthWarning {
  code: "heap_high" | "loop_lag" | "pg_connections" | "redis_memory" | "restarts" | "queue_backlog";
  value: number;
  limit: number;
  detail?: string;
}
export interface HubHealth {
  sampledAt: string;
  healthy: boolean;
  warnings: HubHealthWarning[];
  startedAt: string;
  uptimeSec: number;
  /** `last24h`: unexpected starts (a crash or an out-of-memory kill), the only warning; updates and planned restarts are counted apart. */
  restarts: { last24h: number; updates?: number; planned?: number; lastBootAt: string | null; lastCause?: "install" | "update" | "planned" | "crash" | "unknown" | null };
  process: { rssMb: number; heapUsedMb: number; heapLimitMb: number; heapPct: number; externalMb: number; gcMs: number };
  eventLoop: { p50Ms: number; p99Ms: number; maxMs: number };
  history: { t: number; rssMb: number; heapUsedMb: number; loopP99Ms: number }[];
  postgres: { connectionsUsed: number; connectionsMax: number; dbSizeBytes: number; tables: { name: string; bytes: number }[] } | null;
  redis: { usedMemoryBytes: number; maxMemoryBytes: number; connectedClients: number } | null;
  queues: { name: string; waiting: number; active: number; delayed: number; failed: number; lastDurationMs: number | null }[];
}

/** One past deployment of the source platform a move kept for an app (read-only; its build log, when kept, is read on its own). */
export interface ArchivedDeployment {
  id: string;
  source: string;
  status: string;
  commitSha: string | null;
  commitMessage: string | null;
  trigger: string | null;
  pullRequest: number | null;
  startedAt: string;
  finishedAt: string | null;
  /** A build log was kept for it. */
  hasLog?: boolean;
  /** Only the newest part of a long log was kept. */
  logCut?: boolean;
}

/** A test run (GET /test-runs). */
export interface TestRunView {
  id: string;
  teamId: string;
  profileId: string | null;
  profileName: string;
  commit: string;
  image: string;
  revisionMatch: boolean | null;
  state: "QUEUED" | "STARTING" | "RUNNING" | "CLEANING" | "FINISHED";
  result: "PASSED" | "FAILED" | "TIMED_OUT" | "CANCELLED" | "ERROR" | null;
  reason: string | null;
  waits: { reason: string; seconds: number }[];
  os: string;
  arch: string | null;
  priority: "interactive" | "gate" | "background";
  attempt: number;
  exitCode: number | null;
  cancelRequested: boolean;
  requestedBy: string;
  serverId: string | null;
  serverName: string | null;
  cpuMilli: number;
  memMb: number;
  timeoutSec: number;
  cpuSec: number | null;
  memPeakMb: number | null;
  cleanup: "none" | "pending" | "unverified" | "verified";
  canCancel: boolean;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  finishedAt: string | null;
  /** Into how many parts it was split; 1, or not there from an older hub: it was not. */
  shards?: number;
  /** Of a split run: how each part stands, by its number from 0. */
  parts?: TestRunPart[];
}
export interface TestRunPart {
  index: number;
  state: TestRunView["state"];
  result: TestRunView["result"];
  /** Why it waits, or why it has no verdict of its own. */
  reason: string | null;
}
/** What a run may be (GET /test-profiles). */
export interface TestProfileView {
  id: string;
  teamId: string;
  projectId: string | null;
  name: string;
  image: string;
  os: string;
  arch: string | null;
  command: string[];
  cpuMilli: number;
  memMb: number;
  scratchMb: number;
  pids: number;
  timeoutSec: number;
  priority: TestRunView["priority"];
  /** How many parts a run is split into; 1: it is not. */
  shards: number;
  createdAt: string;
  updatedAt: string;
}
export type SaveTestProfileInput = Omit<TestProfileView, "id" | "teamId" | "createdAt" | "updatedAt">;
export interface TestRunList {
  enabled: boolean;
  runs: TestRunView[];
  nextCursor: string | null;
}
export interface TestRunResults {
  id: string;
  result: TestRunView["result"];
  exitCode: number | null;
  output: string;
  command: string[];
  /** Each time the run, or a part of it, was given room on a server. */
  attempts?: TestRunAttempt[];
}
export interface TestRunAttempt {
  /** Which part of a split run it was, from 1; null: the run was not split. */
  shard?: number | null;
  attempt: number;
  serverId: string;
  acquiredAt: string;
  /** When the server was shown to hold nothing of it any more. */
  releasedAt: string | null;
}
