import type { SourceDeployment } from "./sources/coolify-map";
import type { AgentPlanAdditions } from "@tugra/shared";
import type { ForeignEnv, ForeignFleet, ServiceBundle } from "./foreign-fleet";
import type { Unmapped } from "./reason";
import type { RawSettings, SettingsSection } from "./settings/settings-types";

/** What transports/data a source adapter offers, so the planner/UI can adapt (e.g. warn that volume data
 *  cannot move without SSH, or that DB passwords need a `read:sensitive` token). */
export interface ImportSourceCapabilities {
  apiRead: boolean; // can enumerate the fleet over an API/CLI
  sshRead: boolean; // has host access for volume/data movement
  dbDataDump: boolean; // can dump database contents from the source
  volumeRead: boolean; // can read app volume data from the source
}

export type ImportSourceKind = "coolify" | "dokploy" | "caprover" | "portainer" | "dokku" | "local-docker" | "compose-file";

export type DumpFormat = "pg_custom" | "sql" | "rdb" | "mongo_archive" | "clickhouse_zip";
/** A handle to a source DB dump stream, for the DB-data mover. */
export interface DumpHandle {
  format: DumpFormat;
  stream: NodeJS.ReadableStream;
  sizeHint?: number;
  close(): Promise<void>;
}
/** A handle to read a source volume's bytes, for the volume mover. */
export interface VolumeHandle {
  tarStream: NodeJS.ReadableStream;
  sizeHint?: number;
  close(): Promise<void>;
}

/** Resolved secrets for one resource, plus the refs that could not be resolved (e.g. a vault reference) so
 *  the caller can fail loud rather than deploy with a missing value. */
export interface FetchedSecrets {
  values: Record<string, string>;
  unresolved: ForeignEnv[];
  /** Keys that are not valid env names (Coolify strict mode; absent otherwise). NAMES only. */
  invalidKeys?: string[];
  /** Preview-deployment twin rows that were not imported (Coolify; absent when 0). */
  previewSkipped?: number;
  /** Per-variable flags the source carried alongside the values (key -> flags). Absent for sources with none. */
  flags?: Record<string, { buildTime?: boolean; runtime?: boolean; literal?: boolean; multiline?: boolean }>;
}

/** A source database's REAL credentials, for the apply-time secret path only (never the discovered fleet, a
 *  task result, the plan, an audit row or a log). Every field is optional: a source that cannot read one
 *  (restricted API key, engine without that concept) simply omits it. */
export interface FetchedDbCredentials {
  user?: string;
  password?: string;
  /** The engine's superuser password when the source keeps it separate from `password` (MySQL/MariaDB). */
  rootPassword?: string;
  database?: string;
}

/** What a repository already trusts for push-to-deploy (see ImportSource.fetchPushCredentials). Values, in memory only. */
export interface SourcePushCredentials {
  webhookSecret?: string;
  deployKey?: string;
}

/** Secret-capable per-app extras, re-fetched SERVER-SIDE at apply time (same pattern as fetchBasicAuthCredentials).
 *  NEVER part of discover()/the fleet/the plan/logs/task output. In-memory only: source -> setter -> DB.
 *  Field names are `labels`/`dockerfile`, NOT customLabels/inlineDockerfile (those key names are scrubbed by
 *  RedactSecretsInterceptor and the MCP sanitizer; keep them out of anything that could be serialised). */
export interface SourceAppExtras {
  labels?: Array<{ key: string; value: string }>; // source order
  dockerfile?: string; // already decoded
  /** The source's custom `docker run` options, as written (carried through Tugra's own safety check). */
  runOptions?: string;
  /** The source's deploy commands, as written: run before / after a deploy. */
  hooks?: { before?: string; after?: string };
  unmapped: Unmapped[]; // fixed reasons only
}

/** How a source resource was doing when the run looked (P7 health baseline): the enum is the one `SourceBaseline` stores. */
export type SourceHealth = "healthy" | "unhealthy" | "unknown" | "exited";

/** A container restarted this often and not currently healthy is crash-looping, whatever its status string says. */
export const CRASH_LOOP_RESTARTS = 10;

/** Was the resource already failing at the source: unhealthy or exited, or restarting without being healthy? */
export const isDegradedHealth = (health: SourceHealth, restartCount: number | null): boolean =>
  health === "unhealthy" || health === "exited" || (health !== "healthy" && restartCount !== null && restartCount >= CRASH_LOOP_RESTARTS);

/** One resource's health at the source, read-only and secret-free (refs, an enum and a counter). */
export interface SourceHealthRow {
  kind: "app" | "database" | "service";
  /** The resource's source ref (a Coolify uuid): the same ref the plan item uses. */
  ref: string;
  /** The source server the resource runs on, when the source says (the plan's `serverRef`). */
  serverRef?: string;
  health: SourceHealth;
  /** Container restart count at read time; null when the source does not report one. */
  restartCount: number | null;
}

/** The one-line "does this token work" facts shown right after a token is pasted: read-only, secret-free (a team name, counts, a flag). */
export interface SourceProbe {
  /** The source's own name for the team the token belongs to, when the source has teams. */
  team?: string;
  apps: number;
  databases: number;
  services: number;
  /** Whether the token can read sensitive fields (Coolify `read:sensitive`); null when no row exists to tell. */
  sensitive: boolean | null;
}

/**
 * One competitor adapter. Every source (Coolify/Dokploy/CapRover/Dokku + local-docker + a pasted compose
 * file) implements this, so the planner and executor stay source-independent. The adapter is constructed
 * with its credentials/connection already supplied (the importer service owns the encrypted session);
 * `verify()` is called before use. `discover()` returns a SECRET-FREE {@link ForeignFleet}; secret values
 * and bulk data are pulled server-side at apply time via the methods below, keyed by source ref.
 */
/** What a caller may narrow in a discover. */
export interface DiscoverOptions {
  /** The uuids (source refs) of the service stacks the caller will look at: a source that reads sealed text reads the compose text of these stacks only, not of every app and service. */
  stacks?: ReadonlySet<string>;
}

export interface ImportSource {
  readonly kind: ImportSourceKind;
  capabilities(): ImportSourceCapabilities;
  verify(): Promise<{ ok: boolean; version?: string; detail?: string; /** A stable code for why a read failed (the agent source), so the screen can say what to do. */ code?: string }>;
  discover(opts?: DiscoverOptions): Promise<ForeignFleet>;
  /** OPTIONAL cheap read-only summary for the connection test (team name, resource counts, `read:sensitive`). A source without it
   *  is only verified. A failure of the core reads MUST throw. */
  probe?(): Promise<SourceProbe>;
  /** OPTIONAL (agent transport only): what the one agent read adds to the plan, on top of the API-path plan (counts, schema version, the Coolify team of each project). Additive and outside planHash. */
  agentPlan?(): Promise<AgentPlanAdditions>;
  /** OPTIONAL one cheap read: the name of the team the credentials belong to (best effort; undefined when the source cannot tell). */
  currentTeam?(): Promise<string | undefined>;
  /** Re-fetch real secret values for one resource at apply time (never sent to the client). */
  fetchSecrets(ref: string): Promise<FetchedSecrets>;
  /** OPTIONAL secret path: a database's real credentials, re-fetched server-side at apply time and keyed by the
   *  discovered DB's `sourceRef`. `undefined` when unavailable. A source that does not implement it (Coolify,
   *  local-docker) makes the executor mint fresh credentials instead. */
  fetchDbCredentials?(ref: string): Promise<FetchedDbCredentials | undefined>;
  /** OPTIONAL secret path: a database's custom config file text (Coolify `redis_conf`, `postgres_conf`, ...), re-fetched server-side at apply time and keyed by
   *  the discovered DB's `sourceRef`. `undefined` when it has none or the token cannot read it. A genuine read error MUST throw (the
   *  executor turns it into a fixed note; it never fails the database task). NEVER part of discover()/the fleet: it can hold secrets. */
  fetchDbConfigFile?(ref: string, engine?: string): Promise<string | undefined>;
  /** OPTIONAL secret path: an app's HTTP basic-auth credentials (username + plaintext password), re-fetched
   *  server-side at apply time and keyed by the app's `sourceRef`. NEVER part of discover()/the fleet. `undefined`
   *  when the app has none. A genuine read error MUST throw (the executor reports it as unmapped rather than
   *  leaving the app silently public). */
  fetchBasicAuthCredentials?(ref: string): Promise<Array<{ user: string; password: string }> | undefined>;
  /** OPTIONAL secret path: an app's container labels / inline Dockerfile text, re-fetched server-side at apply time
   *  and keyed by the app's `sourceRef`. A genuine read error MUST throw; the executor records it as unmapped
   *  (fixed reason), never as a task failure. */
  fetchAppExtras?(ref: string): Promise<SourceAppExtras | undefined>;
  /** OPTIONAL secret path: what the app's repository already trusts for push-to-deploy at the source: the secret its manual push webhook
   *  signs with (for the app's git host) and its SSH deploy key (only with the owner's opt-in). Re-fetched SERVER-SIDE at apply time; in memory
   *  only (source -> setter -> encrypted column), never in the fleet, the plan, a log or a task output. `undefined` when there is none. */
  fetchPushCredentials?(ref: string): Promise<SourcePushCredentials | undefined>;
  /** OPTIONAL read-only: the app's past deployments at the source (status, commit, trigger, times, and the build log when the read may see it), newest first. The
   *  executor keeps them read-only on the created app. A failure MUST throw (the executor notes it; it never fails the app). */
  fetchDeployHistory?(ref: string): Promise<SourceDeployment[]>;
  /** OPTIONAL secret path: a service's env values + config files, re-fetched server-side at apply/preview time and keyed
   *  by the discovered service's `sourceRef`. `undefined` when the token cannot read them (403/404). Any other error is
   *  re-thrown with a FIXED message. Dokploy/local-docker do not implement it. */
  fetchServiceBundle?(ref: string): Promise<ServiceBundle | undefined>;
  /** OPTIONAL: what the PREVIEW of a service stack needs of {@link fetchServiceBundle}: the names of its variables and config files with `""` for a
   *  value, never a value. A source that can tell without a secret read (the agent source: from the read it already made) implements it, so the
   *  preview makes no sealed request; one that does not is previewed with `fetchServiceBundle`. */
  fetchServiceBundleNames?(ref: string): Promise<ServiceBundle | undefined>;
  /** OPTIONAL read-only: how every app, database and service is doing at the source right now (status string + restart
   *  counter), keyed by the same refs as the plan. Called by the run's PREFLIGHT to take the health baseline; a source that does
   *  not implement it simply has no baseline. A failure MUST throw (a half-read baseline would be read as "healthy"). */
  healthBaseline?(): Promise<SourceHealthRow[]>;
  /** OPTIONAL read-only: the SETTINGS of the source team (notification channels, shared variables, storages, scheduled tasks, server
   *  cleanup, tags, members), read with the session's token. The result holds secret values (a bot token, a variable value): it is
   *  consumed in memory by the settings import and NEVER serialised (the preview is derived from it by `buildSettingsPlan`). A
   *  section the source cannot answer is `{ ok: false, reason }`, never a guess. A source without it carries no settings. */
  readSettings?(only?: ReadonlySet<SettingsSection>): Promise<RawSettings>;
  /** OPTIONAL (agent transport): the source servers as one cheap read gives them (uuid, address, whether it is the Coolify host itself). Names and addresses stay on the hub. */
  sourceServers?(): Promise<Array<{ ref: string; address: string | null; controlPlane: boolean }>>;
  /** OPTIONAL (agent transport): the apply is about to start. Refuses (403 `consent_required`) when the owner's consent for this import is not standing. */
  beginApply?(): Promise<void>;
  /**
   * OPTIONAL (agent transport): the apply is over. Forgets every value read for it and, unless `keepConsent`, ends the owner's consent for this
   * import. A guided run keeps it: every run of a campaign, a retry and a promotion share one session and one consent, which ends with the
   * session or when the last run that uses it is over.
   */
  finishApply?(opts?: { keepConsent?: boolean }): Promise<void>;
  /** Dump a database's contents (requires capabilities().dbDataDump). */
  dumpDb?(ref: string): Promise<DumpHandle>;
  /** Open a volume's bytes as a tar stream (requires capabilities().volumeRead). */
  openVolume?(ref: string): Promise<VolumeHandle>;
  close(): Promise<void>;
}
