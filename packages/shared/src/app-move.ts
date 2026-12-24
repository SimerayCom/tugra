/**
 * App move (relocate an app to another server) — the stable machine codes the hub emits and the web UI translates.
 * Single source of truth: the hub imports these lists to type what it returns, and a web test asserts every code
 * has an i18n key (`moveBlocker_<code>`, `moveWarn_<code>`, `moveErr_<code>`), so neither side can drift.
 */

export const APP_MOVE_PHASES = [
  "QUEUED",
  "PRECHECK",
  "STOPPING_SOURCE",
  "TRANSFERRING",
  "DEPLOYING",
  "FINALIZING",
  "COMPLETED",
  "ROLLING_BACK",
  "ROLLED_BACK",
  "FAILED",
] as const;
export type AppMovePhaseName = (typeof APP_MOVE_PHASES)[number];

/** Phases in which a move is still live (the one-active-move-per-app partial index excludes the rest). */
export const APP_MOVE_ACTIVE_PHASES = ["QUEUED", "PRECHECK", "STOPPING_SOURCE", "TRANSFERRING", "DEPLOYING", "FINALIZING", "ROLLING_BACK"] as const;
export const APP_MOVE_TERMINAL_PHASES = ["COMPLETED", "ROLLED_BACK", "FAILED"] as const;

/** Acknowledgements a move can require (each is one risk the operator accepts explicitly). */
export const APP_MOVE_ACKS = [
  "hostMounts",
  "externalVolumes",
  "dropPrivilegedOptions",
  "dropGpus",
  "resetCpuset",
  "hostPortChanged",
  "domainChanges",
] as const;
export type AppMoveAck = (typeof APP_MOVE_ACKS)[number];

/**
 * Acknowledgements only a PROJECT move asks for: its own plan raises the blocker (an app's preflight never does). The move's
 * `acknowledge` body takes these beside the app ones.
 */
export const PROJECT_MOVE_ACKS = [
  /** A MongoDB replica set is moved to ONE node: its member list and set name are not carried. */
  "mongoReplicaSet",
  /** MySQL / MariaDB: objects whose definer account exists nowhere (not on the source either) belong to the database's own application login, never to root. */
  "mysqlOrphanDefiners",
] as const;
export type ProjectMoveAck = (typeof PROJECT_MOVE_ACKS)[number];

/** Blockers of a project move's plan that disappear once the matching acknowledgement is ticked (blocker code → ack key). */
export const PROJECT_MOVE_ACK_BLOCKERS = {
  db_replica_set: "mongoReplicaSet",
  db_definer_missing: "mysqlOrphanDefiners",
} as const satisfies Record<string, ProjectMoveAck>;

/** Blockers that disappear once the matching acknowledgement is ticked (blocker code → ack key). */
export const APP_MOVE_ACK_BLOCKERS = {
  external_volume: "externalVolumes",
  host_mounts: "hostMounts",
  privileged_options: "dropPrivilegedOptions",
  gpus_unavailable: "dropGpus",
  cpuset_exceeds: "resetCpuset",
  host_port_changed: "hostPortChanged",
  domain_changes: "domainChanges",
} as const satisfies Record<string, AppMoveAck>;

export const APP_MOVE_BLOCKER_CODES = [
  "same_server",
  "cross_team",
  "app_is_preview",
  "agent_offline_source",
  "agent_offline_target",
  "probe_failed",
  "agent_too_old",
  "capability_missing",
  "no_curl",
  "no_tool",
  "cluster_app",
  "adopted_compose",
  "target_in_cluster",
  "previews_exist",
  "db_links_exist",
  "db_network",
  "rollout_active",
  "deploy_active",
  "move_active",
  "move_active_on_server",
  "move_needs_attention",
  "migration_import_active",
  "alias_conflict",
  "network_alias_conflict",
  "option_names_taken",
  "ports_conflict",
  "extra_port_address_missing",
  "target_volume_exists",
  "bad_volume_name",
  "disk_insufficient",
  "build_server_offline",
  "link_probe_failed",
  "privileged_not_owner",
  // The fit checks (move-preflight-fit.ts): engine, agent, network, images and the build source, all decided before anything stops.
  "agent_version_too_old",
  "docker_too_old",
  "fit_probe_failed",
  "target_unreachable",
  "image_not_pullable",
  "arch_mismatch",
  "image_too_large",
  "git_branch_missing",
  "git_auth_failed",
  "git_repo_missing",
  "git_commit_missing",
  "git_unverified",
  "dns01_unavailable",
  "cloudflare_lock_proxy",
  // The app asks for GPUs and the target's GPU report is older than its TTL (or dated in the future): detect again before judging it.
  "gpu_report_stale",
  // The running image's or the target's CPU architecture is still unknown and the app cannot be built on the target (fail-closed).
  "arch_unknown",
  ...(Object.keys(APP_MOVE_ACK_BLOCKERS) as (keyof typeof APP_MOVE_ACK_BLOCKERS)[]),
] as const;
export type AppMoveBlockerCode = (typeof APP_MOVE_BLOCKER_CODES)[number];

export const APP_MOVE_WARNING_CODES = [
  "dns_manual_repoint",
  "magic_domain_changes",
  "self_urls_rewritten",
  "env_may_reference_old_host",
  "local_backups_stranded",
  "history_splits",
  "image_may_differ",
  "git_rebuild",
  "dockerfile_rebuild",
  "downtime_estimate",
  "tunnel_resync",
  "xattrs_acl_not_preserved",
  "custom_cert_redelivered",
  "archive_overwritten",
  "source_volume_absent",
  "stopped_app_started_briefly",
  "tls_http01_gap",
  "proxy_will_be_installed",
  "running_image_carried",
  "image_will_be_built",
  "image_carried",
  "registry_unverified",
  "docker_version_skew",
  "registry_unreachable",
  "image_platform_unknown",
  // Recorded by the runner while it executes (never by preflight):
  "deploy_failed_after_move",
  "dns_repoint_failed",
  "source_cleanup_failed",
  "staging_cleanup_failed",
  "post_cutover_sync_failed",
  "target_stop_failed",
  "apply_snapshot_kept",
  // The destination held an unexpired archive of an earlier move: its previous generation is kept until that archive's own deadline.
  "prior_archive_kept",
  // The rollback could not give the source's containers their own restart policy back (they would not start after a reboot).
  "restart_policy_not_restored",
  // The app is built from Git but no commit it currently runs is known: the move builds the branch HEAD.
  "move_build_unpinned",
  // Domains, DNS and certificates (recorded by the runner while it executes):
  "dns_review_required",
  "dns_switched_early",
  "dns_points_at_target",
  "dns_repointed_back",
  "dns_repoint_back_failed",
  "cert_pending",
  "cert_failed",
  "temp_check_differs",
  // The new server did not answer for the app through its own address: the old container was kept on the old server (and its names left there).
  "source_container_kept",
  // The new server did not answer for the app's name by its address, before DNS was touched.
  "temp_probe_failed",
  // A compose app's running image could not be given its ref on the target: the target already holds another image under it, which the move never replaces.
  "compose_image_differs",
  "extra_port_address_unknown",
] as const;
export type AppMoveWarningCode = (typeof APP_MOVE_WARNING_CODES)[number];

/** Why a move rolled back / failed (AppMove.failureReason). */
export const APP_MOVE_FAILURE_REASONS = [
  "preflight_changed",
  "cancelled",
  "agent_offline",
  "stop_failed",
  "stop_unverified",
  "prepare_failed",
  "prebuild_failed",
  "pack_failed",
  "part_stat_failed",
  "transfer_failed",
  "transfer_stalled",
  "source_restarted",
  "size_mismatch",
  "sha_mismatch",
  "apply_aborted",
  "apply_rolled_back",
  "apply_rollback_failed",
  "apply_failed",
  "entry_count_mismatch",
  "changed_under_us",
  "cutover_failed",
  "deploy_failed",
  "deploy_timeout",
  "hub_restarted",
  "deadline_exceeded",
  "source_restart_failed",
  "internal_error",
] as const;
export type AppMoveFailureReason = (typeof APP_MOVE_FAILURE_REASONS)[number];

/** Per-volume state inside AppMove.volumes. */
export const APP_MOVE_VOLUME_STATES = ["PENDING", "PACKED", "TRANSFERRED", "APPLIED", "SKIPPED"] as const;

// ── Domains of a move: DNS repoint, certificate and temporary-address evidence (AppMove.domainsReport) ──

/** What happened to one domain's DNS records. `manual` = nothing was changed for you, the listed records are yours to change. */
export const MOVE_DNS_OUTCOMES = ["repointed", "already_target", "manual", "failed", "repointed_back", "points_at_target", "review"] as const;
export type MoveDnsOutcome = (typeof MOVE_DNS_OUTCOMES)[number];

/** Why a domain was left to you or could not be changed. Each code has a line in the web locale. */
export const MOVE_DNS_REASONS = [
  "not_requested",
  "no_provider",
  "no_zone",
  "no_record",
  "points_elsewhere",
  "cname_record",
  "tunnel_routed",
  "no_target_ip",
  "provider_error",
  "verify_failed",
  // A name is only changed when it is verifiably the app's own, in the right zone, unchanged since it was read:
  "alias",
  "competing_claim",
  "unverified",
  "edge_answer",
  "zone_ambiguous",
  "zone_inactive",
  "changed_meanwhile",
  "ipv6_unverified",
  "unreadable",
  "zone_not_delegated",
  // The new server did not answer for the app through its own address (the temporary-address probe failed): the automatic repoint was held back.
  "target_not_serving",
] as const;
export type MoveDnsReason = (typeof MOVE_DNS_REASONS)[number];

/** One record, in the form a person can type into a DNS panel. `newValue` null = remove it. */
export interface MoveDnsRecord {
  type: "A" | "AAAA" | "CNAME";
  name: string;
  oldValue: string | null;
  newValue: string | null;
  /** Proxy flag the record had and keeps (Cloudflare orange cloud), null when unknown. */
  proxied: boolean | null;
  /** TTL in seconds the record had and keeps (1 = automatic), null when unknown. */
  ttl: number | null;
}

export const MOVE_CERT_STATES = ["issued", "pending", "waiting_dns", "failed", "skipped", "expired"] as const;
export type MoveCertState = (typeof MOVE_CERT_STATES)[number];

/** Why a certificate was not issued (yet). Each code has a line in the web locale. */
export const MOVE_CERT_REASONS = ["dns_not_propagated", "challenge_blocked", "proxy_redirect", "caa_blocks", "not_issued", "custom_cert", "dns_challenge", "agent_unreachable", "budget", "cert_invalid", "proxy_unverified"] as const;
export type MoveCertReason = (typeof MOVE_CERT_REASONS)[number];

export interface MoveDomainCert {
  state: MoveCertState;
  reason?: MoveCertReason;
  /** Times the proxy was asked again for this name after DNS was ready (the Let's Encrypt limit is 5 failed validations an hour). */
  attempts: number;
  attemptTimes: string[];
  nextAttemptAt: string | null;
  lastCheckedAt: string | null;
  /** Issuer of the certificate the new server serves for this name, when it was read. */
  issuer?: string;
  /** What the public challenge address answered when the certificate was missing (real evidence, not a guess). */
  probe?: { status: number | null; location?: string | null; via?: string | null };
}

export const MOVE_TEMP_VERDICTS = ["same", "similar", "differs", "unknown"] as const;
export type MoveTempVerdict = (typeof MOVE_TEMP_VERDICTS)[number];

/** The page as the new server answers it by address, against the page the old server gave before the move. */
export interface MoveDomainTemp {
  address: string;
  status: number | null;
  baselineStatus: number | null;
  verdict: MoveTempVerdict;
  /** Fixed comparison code (same-content, status, redirect, content, no-baseline, target-unreachable, ...). */
  code: string;
  checkedAt: string;
}

/** Where a name pointed before the move started. */
export type MoveDnsWhere = "source" | "target" | "mixed" | "other" | "unknown";

export interface MoveDomainBaseline {
  at: string;
  dnsAt: MoveDnsWhere;
  proxied: boolean | null;
  resolved: string[];
  status: number | null;
  hash: string | null;
  title: string | null;
  location: string | null;
  error: string | null;
  /** Where the page was read from: the old server by address (with the name as host), or unknown. */
  from?: "source_ip" | "unknown";
  /** The provider's A/AAAA/CNAME records at the exact name when the move started: the evidence that a record serves this app. Absent when no single delegated zone could be read. */
  providerRecords?: MoveDnsSnapRecord[];
}

/** One DNS record write of a move, kept BEFORE the first write so a crash or a rollback knows exactly what was changed. */
export interface MoveDnsLedgerStep {
  type: "A" | "AAAA";
  name: string;
  recordId: string;
  old: { content: string; ttl: number; proxied: boolean };
  /** null = the record is removed. TTL and proxy flag are always the record's own. */
  new: { content: string; ttl: number; proxied: boolean } | null;
  /** Stored BEFORE the provider is asked to write this step: a step with an intent and no `written` may or may not have reached the provider, and is reconciled by reading the record. */
  intent?: boolean;
  written: boolean;
  restored?: boolean;
}

/** One record of an RRset as the provider showed it (the evidence a move needs to act on a record). */
export interface MoveDnsSnapRecord {
  type: "A" | "AAAA" | "CNAME";
  recordId: string;
  content: string;
  ttl: number;
  proxied: boolean;
}

export interface MoveDnsLedger {
  credentialId: string;
  zoneId: string;
  direction: "forward" | "reverse";
  steps: MoveDnsLedgerStep[];
  /** The A/AAAA/CNAME records the provider should show at the exact name once the move has written its steps (unchanged ones included); a rollback acts only while this still holds. */
  after?: MoveDnsSnapRecord[];
}

export interface MoveDomainReport {
  hostname: string;
  /** The exact plan and what was written; restores only ever touch these records. */
  ledger?: MoveDnsLedger;
  baseline?: MoveDomainBaseline;
  /** The name already pointed at the new server before the move finished. */
  early?: boolean;
  dns?: { outcome: MoveDnsOutcome; reason?: MoveDnsReason; records: MoveDnsRecord[]; proxied: boolean | null; /** Addresses seen at the name when it is left for you to review (never copyable). */ observed?: string[]; direction?: "forward" | "reverse"; /** Short provider answer, printable ASCII, no secrets. */ detail?: string };
  temp?: MoveDomainTemp;
  /** The one question asked of the app through the new server's address before any DNS step (see move-temp-probe.ts). */
  probe?: MoveDomainProbe;
  cert?: MoveDomainCert;
}

/** What the new server answered, by address and with the app's name, once the app ran on it and before DNS changed. `status` null: no answer. */
export interface MoveDomainProbe {
  address: string;
  status: number | null;
  ok: boolean;
  checkedAt: string;
}

export interface MoveDomainsReport {
  v: 1;
  updatedAt: string;
  domains: MoveDomainReport[];
}
