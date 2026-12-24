import type { RollbackReport } from "./move-rollback";
/**
 * Coolify hub takeover (agent import), the cross-lane contract: how an import session reaches its source, what the agent read adds
 * to the plan, where each source server lands, and the campaign of runs a mixed placement becomes. Types and constants only.
 * Plan-side additions are optional and sit outside `planHash`, like the rest of the preflight. Lane A owns the session and plan
 * half, lane E the placement and campaign half.
 */
import type { HostEvidence, HostLinkedBy, HostMatchStatus } from "./coolify-match";
import type { CoolifySecretClass, UnreadableValue } from "./coolify-secrets";
import type { MoveDnsOutcome, MoveDnsReason, MoveDnsRecord, MoveDomainCert, MoveDomainTemp } from "./app-move";

// ── session transport (lane A) ─────────────────────────────────────────────────────────────────────

/** How an import session reads its source. `sourceKind` stays "coolify" for both: a new kind would split every union that names one. */
export const IMPORT_TRANSPORTS = ["api", "agent"] as const;
export type ImportTransport = (typeof IMPORT_TRANSPORTS)[number];

/** An agent session's synthetic base URL, so the mapping key and the URL checks keep working: `agent://<serverId>`. */
export const AGENT_SESSION_URL_PREFIX = "agent://";
export const agentSessionBaseUrl = (serverId: string): string => `${AGENT_SESSION_URL_PREFIX}${serverId}`;
export const isAgentSessionBaseUrl = (baseUrl: string): boolean => baseUrl.startsWith(AGENT_SESSION_URL_PREFIX) && baseUrl.length > AGENT_SESSION_URL_PREFIX.length;

/** What the agent read says about itself. Counts and versions only. Absent on an API session. */
export interface AgentReadMeta {
  transport: "agent";
  agentServerId: string;
  /** Last applied Coolify migration name and the `coolify` image tag the reader saw. */
  schemaVersion: string | null;
  coolifyImage: string | null;
  readAt: string;
  counts: { teams: number; projects: number; servers: number; applications: number; databases: number; services: number };
  /** Counts of secret values by consent class, before anything is read (the consent screen quotes these). */
  secretCounts?: Record<string, number>;
}

/** The Coolify team an item belongs to (the agent read sees every team in one pass). Name and ref only. */
export interface PlanTeam {
  ref: string;
  name: string;
}

/** Fields the agent read fills on top of the API-path plan. All optional so the API path stays valid unchanged. */
export interface AgentPlanAdditions {
  agentRead?: AgentReadMeta;
  teams?: PlanTeam[];
  unreadable?: UnreadableValue[];
  /** The owner's consent for reading secret values that stands for THIS import session right now (the classes it covers). Absent = none. Classes only. */
  secretsConsent?: { classes: CoolifySecretClass[] };
}

// ── placement and campaign (lane E) ────────────────────────────────────────────────────────────────

/** Where a source server's items land: on the same machine (proxy swap, no data copy) or on another Tugra server. */
export const PLACEMENT_KINDS = ["in-place", "other-server"] as const;
export type PlacementKind = (typeof PLACEMENT_KINDS)[number];

/** Why "in-place" is not offered for a server (the UI shows the line; the hub refuses the choice). */
export const PLACEMENT_LOCK_REASONS = ["match_uncertain", "agent_offline", "control_plane", "agent_missing"] as const;
export type PlacementLockReason = (typeof PLACEMENT_LOCK_REASONS)[number];

/** Why a placement is refused (the owner sees one line per code). */
export const PLACEMENT_FAILURE_CODES = [
  "placement_empty",
  "placement_duplicate",
  "placement_unknown_source",
  "placement_in_place_locked",
  "placement_in_place_target_mismatch",
  "placement_target_missing",
  "placement_target_unknown",
  "placement_target_not_ready",
  "placement_other_is_source_host",
  "placement_rebuild_not_in_place",
  "placement_rebuild_unknown_item",
  "placement_team_mismatch",
  /** Two source servers would land on the same Tugra machine (two in place, or one in place and another copied onto it). */
  "placement_target_shared",
  /** A same-machine server would move only part of what runs on it, while the proxy swap takes the whole machine. */
  "placement_in_place_partial",
  /** The first step's selection holds nothing of this run's source servers, or names something the plan does not have. */
  "placement_scope_empty",
  "placement_scope_invalid",
  /** The takeover of a same-machine server would be refused when it starts (another takeover or run holds the server, or Tugra's proxy already serves apps there). */
  "placement_takeover_busy",
  "placement_tugra_proxy_in_use",
] as const;
export type PlacementFailureCode = (typeof PLACEMENT_FAILURE_CODES)[number];

/** One source server's placement choice. `targetServerId` is the Tugra server: the matched one for in-place, the chosen one otherwise. */
export interface SourcePlacement {
  sourceServerRef: string;
  kind: PlacementKind;
  targetServerId: string | null;
}

/** What the screen needs to render one source server's choice. Verdict only; no address. */
export interface SourceServerPlacementView {
  sourceServerRef: string;
  name: string;
  matchStatus: HostMatchStatus;
  linkedBy: HostLinkedBy | null;
  evidence: HostEvidence[];
  matchedServerId: string | null;
  agentOnline: boolean;
  controlPlane: boolean;
  inPlaceLocked: PlacementLockReason | null;
  suggested: PlacementKind | null;
}

/** One guided run of a campaign: one source server, one target, one topology. */
export interface CampaignRunPlan {
  sourceServerRef: string;
  /** Every source server the run carries (more than one only for the group of other-server placements, one two-box run). Absent = just `sourceServerRef`. */
  sourceServerRefs?: string[];
  kind: PlacementKind;
  targetServerId: string;
  topology: "swap-proxy" | "two-box";
  /** Waves run in order; the runs of one wave may run together. */
  wave: number;
  /** In-place runs only: the apps (plan item refs) of this run that are built with Tugra and verified instead of reusing Coolify's image. Absent = none. */
  rebuild?: string[];
  /** The owner left this server on Coolify and let the campaign go on without it (after its run was given back or aborted). Absent = it takes part. */
  skipped?: true;
}

/** Why the hub stopped starting the next server of a campaign (a stable code the page words, never shown raw). */
export const CAMPAIGN_HOLD_CODES = ["run-failed", "run-paused", "run-ended", "dry-run-pending"] as const;
export type CampaignHoldCode = (typeof CAMPAIGN_HOLD_CODES)[number];

/** A held campaign: the code and the run that holds it. */
export interface CampaignHoldView {
  code: CampaignHoldCode;
  runId: string | null;
  /** The source server of the plan entry that run stands for (so the page can offer a new run for it, or to leave it on Coolify). */
  sourceServerRef?: string;
}

/** The last time the hub could not start the next server: the run, the refusal code (a stable code the page words), when and how often in a row. */
export interface CampaignStartRefusalView {
  runId: string;
  code: string;
  at: string;
  attempts: number;
}

export const CAMPAIGN_STATUSES = ["draft", "running", "paused", "done", "cancelled"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/** A campaign as the API returns it. The run ids are MigrationRun ids; `label` is the value of `MigrationRun.campaign`. */
export interface CampaignView {
  id: string;
  /** The Tugra team the campaign belongs to (the team of its target servers). */
  teamId?: string;
  label: string;
  sessionId: string | null;
  status: CampaignStatus;
  plan: CampaignRunPlan[];
  runIds: string[];
  /** The owner pressed "Start all": the hub starts each wave itself (absent on an older hub = false). */
  driving?: boolean;
  createdAt: string;
  /** Why the hub does not start the next server now; null when nothing holds it (absent on an older hub). */
  hold?: CampaignHoldView | null;
  /** The hub tried to start the next server and was refused; cleared on the next start. */
  startRefusal?: CampaignStartRefusalView | null;
  /** The run that stands for each plan entry, in plan order (null where none was made yet): a dry run that was promoted, or a run made again, is replaced by the newest. */
  standingRunIds?: Array<string | null>;
  /** The earliest end of Tugra's read access to Coolify among the open runs (ISO); absent when no open run reads through a session. */
  sessionEndsAt?: string | null;
}

/**
 * What creating a campaign returns. A placement over servers of several Tugra teams is one campaign per team (same label); the response is
 * the first campaign (so a caller that knows one campaign keeps working) plus `campaigns`, every campaign made, first one included.
 */
export interface CampaignCreateResult extends CampaignView {
  campaigns: CampaignView[];
}

/** The runs a placement becomes inside one Tugra team (a campaign each). */
export interface CampaignTeamPlan {
  teamId: string;
  /** Source servers placed on this team's servers. */
  servers: number;
  runs: CampaignRunPlan[];
}

// ── takeover in place (lane F) ─────────────────────────────────────────────────────────────────────

export const TAKEOVER_STATUSES = ["PLANNED", "TESTING", "SWAPPING", "SWAPPED", "VERIFIED", "GIVING_BACK", "GIVEN_BACK", "FAILED"] as const;
export type TakeoverStatus = (typeof TAKEOVER_STATUSES)[number];

/** The sub-step a takeover is on right now (aligning a database's login, starting an app beside Coolify, testing the sites, switching, giving back). */
export const TAKEOVER_PHASES = ["aligning", "starting", "testing", "switching", "giving-back"] as const;
export type TakeoverPhase = (typeof TAKEOVER_PHASES)[number];
/** The live sub-step: its code, the item it is on (a name) or how many sites it tests. */
export interface TakeoverPhaseView {
  code: TakeoverPhase;
  name?: string;
  count?: number;
}

/**
 * Certificates. `kept`: Coolify's own certificate stays the one served while it is valid for more than the renewal window (30 days), so no
 * HTTPS client ever sees the proxy's default certificate during the move; Tugra renews it inside the window. `fallback`: Coolify's, until a
 * new one is issued (it ends within the window, or its end date could not be read). `issued`: a new Let's Encrypt one.
 */
export const TAKEOVER_CERT_STATES = ["pending", "fallback", "issued", "failed", "kept"] as const;
export type TakeoverCertState = (typeof TAKEOVER_CERT_STATES)[number];
/** A domain whose certificate needs nothing now: a new one is issued, or Coolify's valid one is kept until its renewal window. */
export const certDone = (s: TakeoverCertState): boolean => s === "issued" || s === "kept";

/** Per app: reuse the image Coolify built (default) or rebuild with Tugra and verify. */
export type TakeoverBuildMode = "reuse-image" | "rebuild-verify";

/** Why an app is left out of a takeover or needs the owner. Stable codes; the screen has a line for each. */
export const TAKEOVER_ISSUES = [
  "container_absent",
  // docker keeps starting Coolify's container again (it crashes): it is in use, so what depends on it is held back like on anything left out
  "container_restarting",
  /** its container is paused (`docker pause`): in use, not gone, but nothing can be taken over from it */
  "container_paused",
  "container_changed",
  "volume_unmapped",
  "bind_unmapped",
  "no_domain",
  "image_missing",
  "adopt_failed",
  "volume_alias_failed",
  "volume_alias_foreign",
  // the Coolify volume could not be pinned (kept in use) so Coolify's cleanup or "Delete volumes" could remove the data Tugra would run on
  "volume_pin_failed",
  // the exact image the item runs could not be kept on the server (it is not there, or no pin could be made), so a cleanup could delete it and Tugra could never run it again without a download
  "image_pin_failed",
  "prepare_failed",
  "rebuild_failed",
  // databases (their data volume is reused in place, Tugra's container runs on the same image)
  "db_image_differs",
  "db_engine_unsupported",
  "db_volume_unmapped",
  "db_start_failed",
  "db_verify_failed",
  // the login Tugra's database container starts with must be the one Coolify's has (the data only knows that one): not readable, or not alignable
  "db_login_unreadable",
  "db_login_unaligned",
  // Tugra's container must run exactly what Coolify's ran (command, settings, env): not readable, or not recordable
  "db_spec_unreadable",
  "db_spec_unaligned",
  // an app's container must run exactly like Coolify's (command, settings, env, mounts, names): Coolify's could not be read, or Tugra's runs differently
  "app_runtime_unreadable",
  "app_runtime_differs",
  // Coolify's proxy also forwards TCP or UDP traffic to the app's container (a custom `traefik.tcp.routers.*` / `traefik.udp.routers.*` label):
  // Tugra's app domains serve HTTP only, so the app is left out rather than lose that traffic at the swap
  "app_route_unsupported",
  // an app's environment holds the host of another project's resource (another Coolify resource that is not part of this move): it is never kept or carried, the owner repairs it (names only)
  "env_foreign_host",
  // services (every container of a Coolify compose service is mapped to a Tugra container on the same image, data reused in place)
  "service_member_unmapped",
  "service_member_absent",
  "service_member_ambiguous",
  "service_image_differs",
  "service_image_moved",
  "service_networks_unmapped",
  "service_compose_unsupported",
  // a service's containers must run with the credentials Coolify's run with (a master key, a password): not readable, or not alignable
  "service_env_unreadable",
  "service_env_differs",
  // the hosts Coolify's proxy routes to a service's containers (from their labels) must be the ones Tugra routes: a route Tugra's per-service domain
  // cannot say the same way (a path, two ports for one host), one the record routes differently, or one the record could not take
  "service_route_unsupported",
  "service_route_differs",
  "service_route_refused",
] as const;
export type TakeoverIssueCode = (typeof TAKEOVER_ISSUES)[number];

/** Why a takeover step failed (the takeover itself, not one app). */
export const TAKEOVER_FAILURE_CODES = [
  "probe_unavailable",
  "exclusive_policy_failed",
  "exclusive_stop_failed",
  "exclusive_start_failed",
  "swap_stop_failed",
  "swap_start_failed",
  "give_back_failed",
  "fallback_overdue",
  "cert_check_unavailable",
  "database_start_failed",
  "database_verify_failed",
  "database_not_ready",
  "database_login_failed",
  "database_rows_differ",
  "service_not_ready",
  "service_verify_failed",
  "app_not_ready",
  "swap_error",
  "swap_interrupted",
  "swap_lost",
  // the box's proxies could not be read for a long while after the switch: nothing can be proven either way (Coolify's side, Tugra's ports), so no domain is credited and the owner is told
  "source_unreadable",
  // a hostname is served at more than one path: one look per hostname cannot stand for each route, so no domain is credited and the step does not complete
  "route_ambiguous",
  // a switched domain has no usable reading of Coolify's answer (a takeover made before every routed domain was read before the switch): it cannot be verified, so nothing is credited and the owner decides
  "baseline_missing",
  "database_persistence_differs",
  // a Coolify container recorded at the test is gone or was replaced (a new deploy): it is never taken as stopped, the takeover is tested again
  "exclusive_gone",
  // another container still uses the data Tugra's copy was about to start on: nothing was started on it (`holder` on the Coolify side names it)
  "volume_in_use",
  // the guard that keeps Coolify's copies of moved resources stopped could not be put on the server
  "guard_failed",
  // the give-back could not prove Tugra's copy stopped, so Coolify's was not started on the same data (`holder` names what still runs)
  "give_back_unproven",
  // Tugra's container of a database or app does not run like Coolify's (settings, limits, variables, mounts)
  "database_runtime_differs",
  "database_unreadable",
  "app_runtime_differs",
] as const;
export type TakeoverFailureCode = (typeof TAKEOVER_FAILURE_CODES)[number];

/**
 * What blocks the switch on this server, found before anything is stopped (names of containers or databases, never a value):
 *  - `not_moved`: Coolify serves a domain from a container that is not part of this move; it would lose its address when Coolify's proxy stops,
 *  - `preview`: a preview deployment Coolify serves (it would lose its address too),
 *  - `deploying`: Coolify is deploying something on this server right now,
 *  - `uses_moved_db`: a container that is not switched with this move is connected to a database that is (it would lose it),
 *  - `db_left_out`: an app that is switched talks to a database that is left out (it would lose it),
 *  - `port_held`: another container holds a host port a database publishes,
 *  - `port_not_carried`: Coolify's container of a database publishes a host port itself that Tugra's copy would not publish (its clients would lose it),
 *  - `db_backup_missing`: Coolify backs this database up and Tugra has no backup for it yet (after the move Coolify cannot back it up),
 *  - `service_unreachable`: an app talks to a service that is switched, but Tugra cannot put the app on the service's network (a compose or swarm app, or one with its own `--network`): it would lose the service,
 *  - `db_unreachable`: an app reaches a database taken over in place by name, but Tugra cannot put the app on the database network (a compose or swarm app, or one with its own `--network`): it would lose the database,
 *  - `unreadable`: what runs on the server could not be read, so nothing can be said to be safe; its `name` says which part failed and the first line of the error (English, no secrets).
 */
export const TAKEOVER_BOX_REASONS = ["not_moved", "preview", "deploying", "uses_moved_db", "db_left_out", "port_held", "port_not_carried", "db_backup_missing", "service_unreachable", "db_unreachable", "unreadable"] as const;
export type TakeoverBoxReason = (typeof TAKEOVER_BOX_REASONS)[number];
/**
 * What the owner should know before the switch but that does not block it:
 *  - `external_client`: a client from outside the server is connected to a database,
 *  - `no_tugra_backup`: a database has no backup in Tugra,
 *  - `clients_unread`: who is connected to a database could not be read (an app that reaches it by the server's address would not be seen),
 *  - `tested_alongside`: an app is tested next to Coolify's copy until the switch; work it does on its own (a scheduler or a queue inside
 *    the app that no variable name gives away) would run twice for that time,
 *  - `service_left_out`: an app that is switched talks to a service that stays under Coolify (it could not be carried); Coolify's shared network is not carried, so the app would not reach it.
 */
export const TAKEOVER_BOX_WARNINGS = ["external_client", "no_tugra_backup", "clients_unread", "tested_alongside", "service_left_out"] as const;
export type TakeoverBoxWarning = (typeof TAKEOVER_BOX_WARNINGS)[number];
/** Why an app is switched (stopped on Coolify's side, started under Tugra) instead of being tested next to Coolify's copy. */
export const TAKEOVER_SWITCH_REASONS = ["shares_data", "database", "db_client", "service", "no_domain", "background", "memory"] as const;
export type TakeoverSwitchReason = (typeof TAKEOVER_SWITCH_REASONS)[number];
/** What the takeover switches off on Coolify's side for a moved resource, through Coolify's API, and gives back on the way back. */
export const TAKEOVER_COOLIFY_CONTROLS = ["auto_deploy", "scheduled_task", "backup"] as const;
export type TakeoverCoolifyControl = (typeof TAKEOVER_COOLIFY_CONTROLS)[number];
/**
 * How Coolify's own settings were handled: `done` = switched off through its API; `partial` = some could not be (listed); `no_token` = the move
 * has no Coolify API token that may change settings (an agent-only connection); `refused` = the token may not change settings; `none` = nothing done yet.
 */
export const TAKEOVER_COOLIFY_API_STATES = ["none", "done", "partial", "no_token", "refused"] as const;
export type TakeoverCoolifyApiState = (typeof TAKEOVER_COOLIFY_API_STATES)[number];

/**
 * What the takeover did on Coolify's side so Coolify can never start a second copy of a moved resource, and what stands in the way of the
 * switch. Names and fixed words only.
 */
export interface TakeoverCoolifySideView {
  /** The guard on the server that stops any Coolify container of a moved resource the moment it starts: on from the switch until the give-back. */
  guard: "off" | "on" | "failed";
  api: TakeoverCoolifyApiState;
  /** Switched off in Coolify through its API (given back on the way back). */
  switchedOff: Array<{ name: string; what: TakeoverCoolifyControl }>;
  /** Could not be switched off in Coolify (the guard still keeps Coolify's copies stopped; a task or backup of these fails in Coolify until it is turned off there). */
  notSwitched: Array<{ name: string; what: TakeoverCoolifyControl }>;
  /** Coolify containers of moved resources the guard stopped after they were started again (newest last, at most 20). */
  blockedStarts: Array<{ name: string; at: string }>;
  /** Coolify volumes kept in use by a Tugra pin, so neither Coolify's cleanup nor "Delete volumes" can remove the data Tugra runs on. */
  pinned: number;
  /** Local images kept in use by a Tugra pin, so neither Coolify's cleanup nor an image prune can delete what Tugra runs and no download is ever needed. Absent on a record from before. */
  imagesPinned?: number;
  /** Found before the switch: each blocks it, by name. */
  blockers: Array<{ name: string; reason: TakeoverBoxReason }>;
  warnings: Array<{ name: string; reason: TakeoverBoxWarning }>;
  /** The container that still used the data when a start or a give-back was refused. */
  holder?: string;
  /** The give-back could not start these again: Coolify's container that was stopped is gone (removed or replaced). Names only. */
  gone?: string[];
}

/** What an item of a takeover is: an app (default), a database whose data volume is reused in place, or a compose service (one-click service or docker-compose app) with several containers. */
export type TakeoverItemKind = "app" | "database" | "service";
/**
 * How a database is checked after Tugra's container took over its data: `counts` = the same tables with the same exact row counts as
 * Coolify's container had before (a hash of both, no names or values), `alive` = the engine answers (engines whose rows cannot be read with
 * the container's own environment: the redis family, mongo).
 */
export type TakeoverDbVerifyLevel = "counts" | "alive";
/**
 * Why a database did not look the same after the switch: it never became ready, its login was refused, it answered but its data differs (rows
 * or keys), or it does not persist the way Coolify's container did (a Redis without its append-only file would load older data). `unreadable`: the
 * reading BEFORE anything changed did not come back (the query failed, or no answer in time), so nothing could be compared.
 */
export const TAKEOVER_DB_VERIFY_REASONS = ["login_failed", "not_ready", "differs", "persistence_differs", "runtime_differs", "unreadable"] as const;
export type TakeoverDbVerifyReason = (typeof TAKEOVER_DB_VERIFY_REASONS)[number];
/** The login Tugra's database container would start with, compared with Coolify's (hashes only, never a value): the same, not the same, or Coolify's could not be read. */
export type TakeoverDbLoginState = "same" | "differs" | "unreadable";
/**
 * Does the container Tugra will create for a database run exactly what Coolify's runs (command, settings, env, user, health check, mounts)?
 * `same`, `differs` (NAMES of what differs, e.g. `--appendonly`, never a value) or `unreadable` (Coolify's container could not be read).
 */
export type TakeoverDbSpecState = "same" | "differs" | "unreadable";
/** What differs when the logins are not the same: field NAMES only. */
export const TAKEOVER_DB_LOGIN_FIELDS = ["user", "password", "database", "root_password"] as const;
export type TakeoverDbLoginField = (typeof TAKEOVER_DB_LOGIN_FIELDS)[number];

/** One container of a service. `ready` is judged after the switch (running, healthy where it has a health check); `verify` only for a database-like container. */
export interface TakeoverMemberView {
  /** The compose service name. */
  name: string;
  ready: "pending" | "ok" | "failed";
  verify?: { level: TakeoverDbVerifyLevel; state: "pending" | "ok" | "failed"; reason?: TakeoverDbVerifyReason };
  /**
   * Once Tugra's container of the member runs: was it read back next to Coolify's and does it run the same (settings, limits, variables,
   * mounts)? Option and variable NAMES when not, never a value. A warning, never a rollback: Tugra runs a service from its compose file and does
   * not carry what Coolify added to its containers beyond it. Absent until compared.
   */
  spec?: { state: TakeoverDbSpecState; flags?: string[] };
}

/** Why a domain's test through Tugra's dark proxy did not pass (or passed with a note). `not_ready`: the app's container never came up. */
export const TAKEOVER_CHECK_REASONS = ["ok", "status_only", "same_redirect", "preexisting", "unreachable", "server_error", "status_differs", "content_differs", "no_answer", "not_ready"] as const;
export type TakeoverCheckReason = (typeof TAKEOVER_CHECK_REASONS)[number];

/** What one side answered for a domain: the status (null = no answer), the size of the body in bytes and, for a redirect, where to (no query string, no secrets). */
export interface TakeoverAnswer {
  status: number | null;
  bytes: number | null;
  location: string | null;
}

/**
 * The last verdict of a domain's test that did not pass (absent once it passed): why, and what each side answered, so the screen can show
 * "Coolify answers 200 (4 KB), Tugra answers 502" next to the domain. While the app is still starting the domain stays `pending` and carries
 * the last verdict too; it becomes `failed` only after the readiness window.
 */
export interface TakeoverDomainCheck {
  reason: TakeoverCheckReason;
  coolify: TakeoverAnswer | null;
  tugra: TakeoverAnswer | null;
  /**
   * What the verdict rests on, over the tests since the domain last passed, in the phase it belongs to (before the switch, or after it): the looks
   * that found the copy not answering yet (`readyPolls`), and the looks that were compared with the live site (`comparisons`). A difference is a
   * verdict only after several comparisons in a row. Absent in a record written by an older hub.
   */
  checks?: { readyPolls: number; comparisons: number };
}

export interface TakeoverItemView {
  itemRef: string;
  name: string;
  /** The Tugra app behind the item (for its favicon). Absent for an item that has none. */
  appId?: string;
  /** The key of the brand icon of the image the item runs (the image itself is never sent). Absent when no brand fits. */
  iconKey?: string;
  /** Absent = an app. */
  kind?: TakeoverItemKind;
  /** Databases only: how it is checked and whether it passed after the switch. */
  verify?: { level: TakeoverDbVerifyLevel; state: "pending" | "ok" | "failed"; reason?: TakeoverDbVerifyReason };
  /** Databases only: does Tugra's container start with the same login as Coolify's (compared by hash)? Absent until it was compared. */
  login?: { state: TakeoverDbLoginState; fields?: TakeoverDbLoginField[] };
  /**
   * Kept on the exact image Coolify's container runs by a local tag Tugra gave that image (its registry tag has moved on since, or the image names no
   * single digest), so Tugra never starts a newer one. `version` is the image's own version label when it has one; a service lists the members kept
   * that way. Absent = the record holds the registry's own pin (or nothing to pin).
   */
  exactImage?: { via: "local"; version?: string; members?: string[] };
  /** Databases and apps: does the container Tugra creates run exactly what Coolify's runs (command, settings, env, mounts)? Option and variable NAMES when not. Absent until it was compared. */
  spec?: { state: TakeoverDbSpecState; flags?: string[] };
  /** Apps only: NAMES of the variables Coolify's deploy put into its container (COOLIFY_FQDN, HOST, ...) that the takeover added to the Tugra app so it runs exactly like Coolify's. Never a value. */
  envCarried?: string[];
  /** Services only: every container of the service, in start order (dependencies first), with whether it came up ready and, for a database-like one, whether it answered the same. */
  members?: TakeoverMemberView[];
  buildMode: TakeoverBuildMode;
  /** Left out of the takeover; `issues` says why. Absent = takes part. */
  skipped?: boolean;
  /** The app shares writable data with Coolify's copy, so it is switched rather than tested alongside. */
  exclusive?: boolean;
  /** A rebuild was asked for (a guided run's choice) but this app shares writable data with Coolify's copy, so it reuses the image instead. */
  rebuildDeclined?: boolean;
  /** The app talks to a database or a service that is taken over with it: it starts after them at the switch and is checked right after. */
  afterSwitch?: boolean;
  /** Why the app is switched rather than tested next to Coolify's copy. Absent for an app tested alongside. */
  switchReason?: TakeoverSwitchReason;
  /** An app with no domain (a worker, a cron runner, a bot) only: whether its container came up ready after the switch (running, healthy where it has a health check, stable on two polls). Absent for an app with a domain. */
  ready?: "pending" | "ok" | "failed";
  issues?: TakeoverIssueCode[];
  /** `path`: the path the domain is routed at (Coolify's `Host && PathPrefix`), probed instead of `/`; absent = the host root. */
  domains: Array<{ host: string; path?: string; tempCheck: "pending" | "ok" | "failed"; finalCheck: "pending" | "ok" | "failed"; cert: TakeoverCertState; check?: TakeoverDomainCheck; finalCheckInfo?: TakeoverDomainCheck; passedAt?: string; finalPassedAt?: string }>;
}

/** A takeover of one server. Secret-free. `giveBackAvailable` stays true until the cleanup lane removes Coolify's leftovers. */
/**
 * What Coolify's proxy serves from its own files and options, as the takeover read it on the server (names, hosts and counts only). A file
 * `not_carried` (it routes hosts or holds certificates Tugra does not serve) or `unreadable` keeps the swap from starting; `catchall` is
 * Coolify's own unknown-host answer, carried; `carried` changes nothing that is served. `unread`: the server could not be read (blocks too).
 */
export interface TakeoverProxyConfigView {
  unread?: boolean;
  files: Array<{ file: string; state: "catchall" | "carried" | "not_carried" | "unreadable"; routers: Array<{ name: string; hosts: string[] }>; middlewares: string[]; certs: number }>;
  /** Option names the owner added to Coolify's proxy (not carried; Tugra's proxy runs its own). */
  extraFlags: string[];
  /** `errorPage`: Coolify answered unknown hosts with its own page; `pageCarried`: Tugra serves that page too (false = a plain 503). */
  catchall: { kind: "503"; errorPage?: true; pageCarried?: boolean } | { kind: "redirect"; url: string } | null;
}

export interface TakeoverView {
  id: string;
  serverId: string;
  status: TakeoverStatus;
  tempPort: number | null;
  /** What the hub is doing on the box right now (a sub-step of the test, the switch or the give-back); null when nothing runs. Absent on an older hub. */
  phase?: TakeoverPhaseView | null;
  items: TakeoverItemView[];
  /** Coolify's proxy files and options (absent on a takeover planned before they were read). */
  proxyConfig?: TakeoverProxyConfigView;
  giveBackAvailable: boolean;
  /** Set when the last step failed. */
  failureCode?: TakeoverFailureCode | null;
  /** The guided run that drives this takeover while it is still running (it is then driven by the run only); null or absent when none does. */
  runId?: string | null;
  /** Everything the takeover did was put back (a swap that failed and reversed itself, or a give-back): it is never tested again, a new one is planned. */
  reversed?: boolean;
  /** What was switched off on Coolify's side, and what blocks the switch. */
  coolifySide?: TakeoverCoolifySideView;
  createdAt: string;
  finishedAt: string | null;
}

/**
 * What a guided run shows of the takeover that carries it (the in-place card): the takeover's state and, per app, whether Coolify's image was
 * reused or the app was rebuilt with Tugra and verified. Secret-free: names, refs, states and codes only. `null` from the API when the run has
 * no takeover planned yet.
 */
export interface RunInPlaceView {
  id: string;
  status: TakeoverStatus;
  failureCode: TakeoverFailureCode | null;
  /** Apps still being prepared (a rebuild that has not finished). */
  pending: number;
  /** Every domain works through Tugra's proxy and holds a new certificate. */
  verified: boolean;
  items: TakeoverItemView[];
  /** What was switched off on Coolify's side, and what blocks the switch. */
  coolifySide?: TakeoverCoolifySideView;
  /** What the hub is doing on the box right now (see {@link TakeoverView.phase}); null when nothing runs. Absent on an older hub. */
  phase?: TakeoverPhaseView | null;
}

// ── environment integrity (names only, never a value) ──────────────────────────────────────────────

/**
 * How a variable of an imported app that differs from the same variable of the app's own Coolify container is classified:
 *  - `expected`: Tugra's value names the app's own Tugra resource (the env remap rewrote a database or service host),
 *  - `carried_missing`: the Tugra record lacks it; the takeover carries it from Coolify's container,
 *  - `foreign`: it equals another app's value on the same server, or it names a resource of another project (another Coolify uuid, another Tugra resource),
 *  - `other`: it differs for no known reason,
 *  - `empty`: the Tugra record holds it with an empty value (even when Coolify's is empty too: an empty secret is a broken app waiting to happen).
 */
export const ENV_INTEGRITY_CLASSES = ["expected", "carried_missing", "foreign", "other", "empty"] as const;
export type EnvIntegrityClass = (typeof ENV_INTEGRITY_CLASSES)[number];

export interface EnvIntegrityKey {
  name: string;
  class: EnvIntegrityClass;
}

/** One imported app: `ok` = nothing differs, `differs` = names listed, `unreadable` = Coolify's container or Tugra's record could not be read (never taken as a pass). */
export interface EnvIntegrityApp {
  itemRef: string;
  name: string;
  appId?: string;
  state: "ok" | "differs" | "unreadable";
  keys: EnvIntegrityKey[];
}

export interface EnvIntegrityReport {
  serverId: string;
  serverName: string;
  takeoverId: string | null;
  /** The server has no takeover to compare against (nothing was planned yet). */
  none?: boolean;
  readAt: string;
  apps: EnvIntegrityApp[];
  /** Counts over the apps: how many keys are foreign / other / empty, and how many apps could not be read. */
  foreign: number;
  other: number;
  empty: number;
  unreadable: number;
}

/** The integrity of every server of a campaign (in-place runs): the servers that have no takeover are listed apart. */
export interface EnvIntegrityCampaignReport {
  campaignId: string;
  servers: EnvIntegrityReport[];
  foreign: number;
  other: number;
  empty: number;
  unreadable: number;
}

/** What repairing one app's environment did: the names set back to the app's own Coolify container, and the check read again afterwards. */
export interface EnvRepairResult {
  itemRef: string;
  name: string;
  repaired: string[];
  /** The check of the app after the repair: `ok` or the names still differing. */
  after: EnvIntegrityApp;
}

// ── cleanup and completeness (lane G) ──────────────────────────────────────────────────────────────

export const CLEANUP_STATUSES = ["CHECKING", "INCOMPLETE", "READY", "CLEANING", "CLEANED", "FAILED"] as const;
export type CleanupStatus = (typeof CLEANUP_STATUSES)[number];

/** The things compared one by one between Coolify and Tugra. */
export const COMPLETENESS_KINDS = ["application", "database", "service", "domain", "traffic", "env_keys", "volume", "scheduled_task", "backup", "notification"] as const;
export type CompletenessKind = (typeof COMPLETENESS_KINDS)[number];

export interface CompletenessRow {
  kind: CompletenessKind;
  coolify: number;
  tugra: number;
  /** Refs present in Coolify and missing in Tugra (names/refs only). */
  missing: string[];
  /** The Coolify side of this row could not be read (an older read, a section this Coolify lacks): the row can never count as complete. */
  unreadable?: boolean;
  /** Coolify items Tugra has no counterpart kind for (a notification channel it cannot send). Shown, never counted. */
  notCarried?: string[];
  /** Items the owner chose not to carry (only a notification channel can be): counted as settled, shown apart. */
  waived?: string[];
  /** Coolify services that mount the Docker socket: Tugra never takes one over, and its container keeps running as it is. Settled, shown apart. */
  socketKept?: string[];
  /** Coolify services with no container and no volume left on the host (removed there on purpose): nothing to carry. Settled, shown apart. */
  goneFromHost?: string[];
}

/** The checklist items an owner may leave out on purpose: a notification channel kind (`notification:email`). Data never can be. */
export const isWaivable = (item: string): boolean => /^notification:[a-z0-9_-]{1,40}$/.test(item);

/** What Coolify left on a server. Names and sizes; the owner confirms before anything is removed. */
export const REMNANT_KINDS = ["container", "network", "image", "directory"] as const;
export type RemnantKind = (typeof REMNANT_KINDS)[number];
/** Why a remnant is listed but will NOT be removed: it may hold the owner's data, something still uses it, or it belongs to Coolify's control plane. */
export const CLEANUP_KEEP_REASONS = ["user_data", "in_use", "running", "control_plane", "unknown"] as const;
export type CleanupKeepReason = (typeof CLEANUP_KEEP_REASONS)[number];

export interface CleanupRemnant {
  kind: RemnantKind;
  name: string;
  sizeBytes: number | null;
  /** Listed for the owner's information only: never removed. */
  keep?: boolean;
  reason?: CleanupKeepReason;
}

/** Fixed per-remnant outcome codes of a removal. */
export const CLEANUP_RESULT_CODES = ["ok", "absent", "in_use", "running", "mounted", "changed", "refused", "failed"] as const;
export type CleanupResultCode = (typeof CLEANUP_RESULT_CODES)[number];
export interface CleanupResult {
  kind: RemnantKind;
  name: string;
  code: CleanupResultCode;
  /** Removed with the last Coolify folders: the full object path (bucket and key) of the encrypted archive that holds it on the chosen destination. */
  archive?: string;
}

export interface CleanupView {
  id: string;
  serverId: string;
  status: CleanupStatus;
  completeness: CompletenessRow[];
  remnants: CleanupRemnant[];
  /** Fingerprint of the removable remnants the owner saw; the confirmation must quote it, so a changed list needs a fresh look. */
  listHash: string | null;
  results: CleanupResult[];
  /** True when every row is complete and the Coolify side was readable. */
  complete: boolean;
  failureCode: string | null;
  confirmedAt: string | null;
  cleanedAt: string | null;
  createdAt: string;
}

// ── retire a server from Coolify (lane G) ─────────────────────────────────────────────────────────────

/**
 * "Retire from Coolify": back Coolify up (verified), then archive the server in Coolify the way Coolify marks a server moved away
 * (transferred, force-disabled, sentinel and metrics off, proxy force-stopped). Nothing in Coolify is deleted; the archive can be undone.
 */
export const RETIRE_STATUSES = ["BACKING_UP", "ARCHIVING", "RETIRED", "UNDOING", "UNDONE", "FAILED"] as const;
export type RetireStatus = (typeof RETIRE_STATUSES)[number];

/** Why a retire could not start or stopped. Each code has a line in the web locale. */
export const RETIRE_FAILURE_CODES = [
  "check_first",
  "control_plane",
  "no_coolify_link",
  "destination_not_s3",
  "destination_not_encrypted",
  "destination_other_team",
  "retire_active",
  "coolify_row_missing",
  "backup_unverified",
  "archive_failed",
  "undo_failed",
  "agent_offline",
  "agent_error",
  "not_retired",
  "key_unreadable",
  "key_last",
  "key_mismatch",
  "key_still_accepted",
  "server_agent_offline",
] as const;
export type RetireFailureCode = (typeof RETIRE_FAILURE_CODES)[number];

export interface RetireBackupFileView {
  file: string;
  bytes: number;
  sha256: string;
  verified: boolean;
}

/**
 * Coolify's SSH key taken off the retired server: counts of authorized_keys lines, whether the owner's own key was added, whether password
 * logins were turned off, and what Coolify's key gets from the server now (`denied` is the goal). Never a key or fingerprint.
 */
export interface RetireKeyView {
  state: "REMOVING" | "REMOVED" | "FAILED";
  before: number;
  removed: number;
  after: number;
  added: boolean;
  /** ok | none (Coolify's key was not there) | last_key | nofile | mismatch | unreadable */
  result: string;
  /** Password logins after the hardening: "no" = off; null = not asked. */
  passwords: string | null;
  probe: "denied" | "accepted" | "unreachable" | null;
  backup: string | null;
}

export interface RetireView {
  id: string;
  serverId: string;
  status: RetireStatus;
  /** Where the backup went (destination id and the object stamp) and what it holds, each file verified by reading it back. */
  destinationId: string;
  backupStamp: string | null;
  backup: RetireBackupFileView[];
  /** A copy also stays on the Coolify host, in this folder. */
  hostCopy: string | null;
  failureCode: RetireFailureCode | null;
  /** The archive can be undone (the row's state before it is kept). */
  undoable: boolean;
  /** Coolify's SSH key on the server: null until it was asked for. */
  key: RetireKeyView | null;
  retiredAt: string | null;
  undoneAt: string | null;
  createdAt: string;
}

// ── project move inside Tugra (lane H) ─────────────────────────────────────────────────────────────

export const PROJECT_MOVE_PHASES = ["QUEUED", "PRECHECK", "MOVING", "VERIFYING", "CUTOVER", "COMPLETED", "ROLLING_BACK", "ROLLED_BACK", "FAILED"] as const;
export type ProjectMovePhase = (typeof PROJECT_MOVE_PHASES)[number];

/** Everything that can stop a project move before it starts (hub plan) and how a running one can end badly. Each code has a line in the web locale. */
export const PROJECT_MOVE_BLOCKERS = [
  "same_server",
  "empty_project",
  "items_on_several_servers",
  "agent_offline_source",
  "agent_offline_target",
  "server_not_ready",
  "db_engine_unsupported",
  "db_needs_s3_destination",
  "db_linked_outside",
  "db_not_ready",
  "app_preflight_failed",
  "app_move_active",
  "project_move_active",
  "image_unavailable",
  "db_used_outside",
  // The fit checks of the servers (agent, engine, tools, network) when the project has databases or no app to carry them, and the whole
  // project's disk need against what the target has free.
  "host_check_failed",
  "target_disk_insufficient",
  "target_disk_unknown",
  "db_extension_unavailable",
  "db_extension_version_differs",
  "db_not_inspectable",
  "db_template_database",
  "db_port_conflict",
  "db_port_invalid",
  /** A MongoDB replica set moves to one node: the owner has to accept it (`acknowledge.mongoReplicaSet`). */
  "db_replica_set",
  /** The copy would run an older server than the source (a dump of a newer server may not load). */
  "db_version_downgrade",
  /** Objects of a MySQL / MariaDB database are defined by an account that does not exist; the owner has to say who they belong to (`acknowledge.mysqlOrphanDefiners`). */
  "db_definer_missing",
  /** The accounts or ACL users of a database cannot be read, so they could not be carried. */
  "db_accounts_unreadable",
  /** The write fence needs a server that can hold one (Redis 6.2 or later). */
  "db_cannot_fence",
  /** A MongoDB replica set with more than one member (or one whose members cannot be counted): a lock on one member fences nothing, so it cannot be moved. */
  "db_replica_set_members",
  /** A MySQL / MariaDB account with SUPER writes through read_only: the fence cannot stop it, so the data could not be moved safely. */
  "db_privileged_writers",
  /** A Redis / KeyDB server that is a replica, or has replicas: the copy is one standalone server and nothing tells the replicas. */
  "db_redis_replication",
  /** A Redis / KeyDB server running as a Sentinel: not moved. */
  "db_redis_sentinel",
  /** A module the source loaded that the image of the copy does not have (the names are in `codes`). */
  "db_redis_module_unavailable",
] as const;
export type ProjectMoveBlockerCode = (typeof PROJECT_MOVE_BLOCKERS)[number];

export const PROJECT_MOVE_WARNINGS = ["app_redeploy_after_relink", "pitr_not_carried", "db_config_only", "db_extra_volumes_carried", "items_left_behind", "image_carried", "db_reached_by_address", "env_unreadable", "swarm_service_not_moved", "app_notice", "db_extensions_unverified", "db_port_kept", "db_port_changed", "db_port_internal", "db_ports_unverified", "db_replica_set_single_node", "db_source_secondary", "db_extra_schemas", "db_definer_remapped", "db_probe_unavailable", "db_redis_modules_unverified", "db_redis_maxmemory_exceeds_target", "db_redis_memory_not_carried", "db_published_port_writers"] as const;
export type ProjectMoveWarningCode = (typeof PROJECT_MOVE_WARNINGS)[number];

export const PROJECT_MOVE_FAILURE_CODES = [
  "access_check_failed",
  "db_copy_failed",
  "db_backup_failed",
  "db_restore_failed",
  "db_consistency_failed",
  "db_extension_failed",
  "db_fence_failed",
  /** The restored copy does not hold what the source holds (row counts, schema, accounts): found before any app moved. */
  "db_data_mismatch",
  /** A database was no longer locked against writes when the move was about to go on, so what was copied may lack writes. */
  "db_fence_lost",
  /** The copy's real server version could not be established or is older than the source's. */
  "db_version_blocked",
  "storage_quota",
  "storage_refused",
  "storage_timeout",
  "freeze_failed",
  "db_volume_failed",
  "image_carry_failed",
  "transfer_stalled",
  "prebuild_failed",
  "app_move_failed",
  "app_move_rolled_back",
  "verify_failed",
  "partial_move",
  "rollback_incomplete",
  "rolled_back_by_owner",
  "agent_offline",
  "timeout",
  "cancelled",
  "unexpected",
] as const;
export type ProjectMoveFailureCode = (typeof PROJECT_MOVE_FAILURE_CODES)[number];

export type ProjectMoveItemKind = "application" | "database" | "service";

/** One member of the move. `childId` is the id of the AppMove (or database move) that carries it. */
export interface ProjectMoveItemView {
  kind: ProjectMoveItemKind;
  refId: string;
  name: string;
  childId: string | null;
  phase: string;
  /** Where the item answers on the target right after its move, before DNS changes (the target's address or the app's generated host). */
  tempAddress?: string | null;
  /** A database's dump or restore, or an item's image travelling to the target: what moved so far, and the total when it is known exactly (never an estimate). */
  progress?: ProjectMoveItemProgress;
  /**
   * A database whose data is being dumped or restored: the bytes moved so far, counted by the pipe itself. Bytes only, never a percentage
   * (a dump has no known size until it ends); absent when the server cannot count.
   */
  bytes?: { stage: "backup" | "restore"; done: number } | null;
}

export interface ProjectMoveItemProgress {
  /**
   * `image`: the item's local image is travelling to the target in parts, before the item starts there. `build`: the app's image for the
   * commit it runs is being made (built, or the running one picked up) before anything stops; `startedAt` says since when, bytes stay 0.
   */
  step: "backup" | "restore" | "image" | "build";
  bytes: number;
  /** Known only for a restore (the size of the backup's main object); a dump has no known total, so no percentage is ever shown for it. An image's packed size is not known until its last part, so it is null there too. */
  total: number | null;
  /** `main_database`: the counter meters the main database's object only; the cluster's other databases are restored after it, unmetered. */
  scope?: "main_database";
  /** An image: the parts sent of all the parts it was cut into (a percentage, a rate and the time left are read from them). */
  parts?: { done: number; total: number };
  /** An image: when this image began to travel; a build: when it began (ISO). */
  startedAt?: string;
}

/** One line of the verification report. `code` is a fixed code (the web maps it to text); `ok` false blocks "completed". */
export const PROJECT_MOVE_CHECK_CODES = ["app_running", "db_running", "db_restored", "db_relinked", "source_stopped", "safety_copy_kept", "db_consistent", "db_counts_match", "db_schema_match", "db_users_match", "dns_repointed", "env_integrity", "log_drains_moved", "monitor_target", "temp_address"] as const;
export type ProjectMoveCheckCode = (typeof PROJECT_MOVE_CHECK_CODES)[number];

/**
 * What the comparison of a restored copy with its source found (MySQL / MariaDB, MongoDB, Redis / KeyDB): counts and names only, never a
 * value. `exactTables` were counted one by one, `estimatedTables` (large ones) by the engine's own estimate and are labelled so.
 */
export interface DbConsistencySummary {
  /** The tables (SQL), collections (Mongo) or keyspaces (Redis) compared. */
  objects: number;
  exactObjects: number;
  estimatedObjects: number;
  /** Rows (documents, keys) counted exactly on the source. */
  rows: number;
  schemaChecked: boolean;
  usersChecked: boolean;
  /** Accounts (SQL) or ACL users (Redis) the source holds that are not system accounts. */
  users: number;
  /** Objects (views, triggers, routines, events) whose DEFINER the move replaced because the copy lacks that account. */
  definersRewritten: number;
  /** Redis / KeyDB: the keys each logical database held on the source (only the ones that held any), in database order. */
  keyspaces?: Array<{ db: number; keys: number }>;
}

export interface ProjectMoveCheck {
  code: ProjectMoveCheckCode;
  itemRef: string;
  name: string;
  ok: boolean;
  /** For the consistency checks: what was compared (see {@link DbConsistencySummary}). */
  consistency?: DbConsistencySummary;
  /** A check that needs the owner's action but leaves the move completed (the work and the data are on the new server). */
  advisory?: boolean;
  /** Counts only (never a name or a value): the variables or drains before and after the move. */
  detail?: { before: number; after: number };
  /** `temp_address`: the HTTP status the new server answered through its temporary address; null = no answer. */
  status?: number | null;
  /** `false`: the line is shown but a failing one does not stop the move from completing (log drains, monitors). */
  blocking?: false;
}

/** A hostname the owner still has to point at the target (DNS was not repointed by the move). */
export interface ProjectMoveDnsStep {
  hostname: string;
  targetIp: string | null;
  repointed: boolean;
  /** What happened to the name (absent on a report written before domains were tracked). */
  outcome?: MoveDnsOutcome;
  reason?: MoveDnsReason;
  /** The records to change (or that were changed): type, name, old value, new value. */
  records?: MoveDnsRecord[];
  /** The name pointed at the new server before the move finished. */
  early?: boolean;
  /** `reverse`: the records point the name back at the old server (after a rollback or an undo). */
  direction?: "forward" | "reverse";
  /** Addresses seen at a name left for review (never copyable). */
  observed?: string[];
  temp?: MoveDomainTemp;
  cert?: MoveDomainCert;
}

/** Why a Postgres copy's point-in-time recovery could not be switched on by the move (the web maps each to the click that fixes it). */
export const PROJECT_MOVE_PITR_REASONS = ["agent_offline", "capability_missing", "no_destination", "enable_failed"] as const;
export type ProjectMovePitrReason = (typeof PROJECT_MOVE_PITR_REASONS)[number];

/**
 * What became of a database's point-in-time recovery when the move copied it. The copy archives WAL under its own id (a new storage prefix,
 * a new cluster: the old timeline can never collide), so recovery is switched on again on the new database, anchored by a fresh base backup.
 * `state: "not_enabled"` carries the reason; `baseSchedule`: `carried` = the source's schedule runs on the copy, `not_set` = the source had
 * one and the copy does not, `none` = the source had none.
 */
export interface ProjectMovePitrResult {
  itemRef: string;
  name: string;
  state: "active" | "not_enabled";
  baseBackup: "taken" | "failed" | "skipped";
  baseSchedule: "carried" | "not_set" | "none";
  reason?: ProjectMovePitrReason;
  /** A short, scrubbed line from the step that failed (never a credential). */
  detail?: string;
}

/**
 * One thing that differs between a database and its copy. `kind`: `count` (the table's exact row counts differ), `content` (equal counts, different
 * checksum: a value changed or rows were swapped), `missing` (the table or sequence exists on one side only), `sequence` (a sequence stands at another
 * position), `extension` (another version or schema). `source` and `copy` are the two values as text (a count, a position, `1.2@public`), null where
 * the side has none. `sampled`: the table is above the size threshold, so its checksum covers a sample of its rows (its count is still exact).
 */
export interface ProjectMoveTableDiff {
  table: string;
  kind: "count" | "content" | "missing" | "sequence" | "extension";
  source: string | null;
  copy: string | null;
  sampled: boolean;
}

/**
 * The comparison of ONE database of a cluster with its copy, made while the writers are fenced and before anything is cut over. `state`: `ok`;
 * `missing` (the copy lacks the database); `schema_differs` (the catalogs' hash or an extension's version or schema differs); `data_differs` (a table's
 * rows, a sequence's position or a table's presence differs, named in `tables`; at most 20 are listed). Every table is counted exactly and checksummed:
 * completely when it is below the size threshold (`tablesFull`), by sample above it (`tablesSampled`). `rows` is the exact total on the source.
 */
export interface ProjectMoveConsistencyDb {
  database: string;
  state: "ok" | "missing" | "schema_differs" | "data_differs";
  tablesFull: number;
  tablesSampled: number;
  rows: number;
  tables: ProjectMoveTableDiff[];
}

export interface ProjectMoveConsistency {
  itemRef: string;
  name: string;
  databases: ProjectMoveConsistencyDb[];
}

/**
 * What became of a Postgres cluster's roles on the copy. `applied`: every role of the source is on the copy (the login itself keeps its own
 * password). `partial`: some are not, named in `missing`, or some statements failed (`errors`). `none`: the backup carried no roles (an older
 * backup) and the source had none besides the login. Object privileges (GRANTs) are not part of a backup: a role arrives without them.
 */
export interface ProjectMoveRolesResult {
  itemRef: string;
  name: string;
  state: "applied" | "partial" | "none";
  missing: string[];
  errors: number;
}

/**
 * What became of a Postgres database's scheduled jobs (backups, restore-verify drill, base backups) at the handover. `moved`: the copy holds every
 * job the source had (read back from its row) and the source's were switched off. `kept_on_source`: something is not on the copy, so the source's
 * stay on (nothing is left without backups); `reasons` names what is missing there.
 */
export interface ProjectMoveJobsResult {
  itemRef: string;
  name: string;
  state: "moved" | "kept_on_source";
  reasons: Array<"backup_not_set" | "verify_not_set" | "base_not_set">;
}

/**
 * The outage a project move measured for one app whose writers it stopped (an app that never stopped has no entry). `stoppedAt`: its stop was
 * confirmed; `servedAt`: it ran again (on the target after its redeploy, or on the source after a rollback); null = it did not (yet).
 */
export interface ProjectMoveAppDowntime {
  itemRef: string;
  name: string;
  stoppedAt: string;
  servedAt: string | null;
  /** Whole seconds between the two; null while the app has not served again. */
  seconds: number | null;
}

/** What a project move measured: per app, over the whole move (first stop to last app serving again) and for the database freeze window. */
export interface ProjectMoveDowntime {
  apps: ProjectMoveAppDowntime[];
  /** From the first stop to the last app serving again; null while one is still down. */
  totalSeconds: number | null;
  /** The database freeze: from the moment the freeze deadline was set to the moment the apps were back. Absent when no database was copied. */
  databaseFreeze?: { startedAt: string; endedAt: string | null; seconds: number | null };
}

export interface ProjectMoveReport {
  checks: ProjectMoveCheck[];
  dns: ProjectMoveDnsStep[];
  warnings: string[];
  /** Per Postgres database moved by a copy: every database of the cluster, compared with its source. */
  consistency?: ProjectMoveConsistency[];
  /** One entry per Postgres database that had point-in-time recovery on the source. */
  pitr?: ProjectMovePitrResult[];
  /** One entry per Postgres database whose cluster has roles besides the login. */
  roles?: ProjectMoveRolesResult[];
  /** One entry per Postgres database that had scheduled jobs on the source. */
  jobs?: ProjectMoveJobsResult[];
  /** DNS needs the owner's hands (a repoint failed or a name is left for review): the move is completed, this is the open work. */
  actionRequired?: boolean;
  /** The measured outage (see {@link ProjectMoveDowntime}); absent when the move stopped no app and froze no database. */
  downtime?: ProjectMoveDowntime;
}

export interface ProjectMoveRequest {
  projectId: string;
  targetServerId: string;
  /** Needed only when the project has items on several servers: the move takes the items that sit here. */
  sourceServerId?: string;
  /** Days the source copy is kept as a safety copy (default 7). */
  retainDays?: number;
  repointDns?: boolean;
}

export interface ProjectMoveView {
  id: string;
  projectId: string;
  sourceServerId: string;
  targetServerId: string;
  phase: ProjectMovePhase;
  items: ProjectMoveItemView[];
  retainDays: number;
  archiveUntil: string | null;
  /** Fixed failure code (the web maps it to text) when the move failed or was rolled back. */
  failureCode: string | null;
  /** For a build that failed before anything stopped: which app and the last lines of its build (scrubbed). */
  failureDetail?: { app: string; detail: string } | null;
  report: ProjectMoveReport | null;
  /**
   * The owner can undo a move that ended FAILED (some apps moved, some did not, or the automatic undo did not finish): the apps that moved
   * go back to the source, the databases are brought up to date there, the links are put back and the copies are removed.
   */
  rollbackAvailable?: boolean;
  /** What an undo that did not finish (or a partial move) leaves to be done, and the owner's step-by-step instructions; null when nothing is left. */
  rollback?: RollbackReport | null;
  /** The owner's own note on this move, and when they marked it as dealt with (a finished move only); null when not. */
  note?: string | null;
  completedAt?: string | null;
  createdAt: string;
  finishedAt: string | null;
}
