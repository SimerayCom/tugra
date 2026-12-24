/**
 * Everything the in-place takeover touches outside its own row, behind one small port: the agent shell, the server's proxy settings,
 * the Tugra apps (adopt an image, start, stop, rebuild) and the import op's app list. The service never imports the real services;
 * the specs bind this to an in-memory fake and the module binds it to `InPlaceWorldService`.
 */
import type { ComposeNetworkRow } from "../deploy/deploy-script";
import type { HostContext } from "../common/host-exec";
import type { DbRunSpec } from "../databases/db-run-spec";
import type { CoolifySchedule } from "../importer/sources/coolify-control";
import type { AppRunCarry } from "../deploy/run-carry";

export const INPLACE_WORLD = Symbol("INPLACE_WORLD");

export interface WorldServer {
  id: string;
  teamId: string;
  name: string;
  /** `ONLINE` when the agent is connected. */
  status: string;
  capabilities: string[];
  proxyBind: string;
}

/**
 * What {@link InPlaceWorld.pinExact} is asked to keep. `local` is a Tugra-owned local tag (`localhost/tugra-exact/...`) the takeover gave the exact image
 * id Coolify's container runs, for an image whose registry ref cannot be pinned (no single digest) or whose tag has moved since: the record is
 * then written with that tag (it replaces only the image name `image` the record holds) and the digests are not used for it.
 */
export type PinExactTarget =
  | { kind: "app" | "database"; id: string; image: string; repoDigests?: string[]; version?: string; local?: string }
  | { kind: "service"; id: string; members: Array<{ service: string; image: string; repoDigests?: string[]; version?: string; local?: string }> };

export interface WorldApp {
  id: string;
  teamId: string;
  serverId: string;
  name: string;
  /** The hosts the app serves: its domain, the extra domains and the compose service hosts (lower-case, unvalidated). */
  hosts: string[];
  /** The path a host is routed at (the app's path prefix on its primary domain), by host. Absent = every host at its root. */
  paths?: Record<string, string>;
  volumes: Array<{ name: string; path: string }>;
  hostMounts: Array<{ hostPath: string; containerPath: string; readOnly?: boolean }>;
  /** The git branch the record builds (what Coolify's `COOLIFY_BRANCH` holds), when it has one. */
  gitBranch?: string | null;
  /** `IMAGE` for an app that deploys a prebuilt image (its record can hold an exact image); absent = unknown (treated as an image app). */
  source?: string;
}

/** A Tugra database as the takeover needs it: what it runs on, where its data lives and which extra volumes it declares. */
export interface WorldDatabase {
  id: string;
  teamId: string;
  serverId: string;
  name: string;
  /** `POSTGRES`, `MYSQL`, ... */
  engine: string;
  /** The image Tugra runs it on (the row's own, else the engine's default for its version). */
  image: string;
  /** Where the image keeps its data (the engine's data directory, or the parent directory for the newer Postgres layout). */
  dataMount: string;
  volumes: Array<{ name: string; path: string }>;
  /** The host port the record publishes the database on (Coolify's public port, carried); null/absent = none. */
  hostPort?: number | null;
}

/**
 * Coolify's own settings of a moved resource, through Coolify's API with the token of the move's import session (see `CoolifyControl`):
 * git-push auto-deploy, scheduled tasks, scheduled database backups. Every call throws a `ControlError` with a fixed code on a refusal.
 */
export interface CoolifySettingsPort {
  autoDeploy(uuid: string): Promise<boolean | null>;
  setAutoDeploy(uuid: string, on: boolean): Promise<void>;
  scheduledTasks(kind: "application" | "service", uuid: string): Promise<CoolifySchedule[]>;
  setScheduledTask(kind: "application" | "service", uuid: string, taskUuid: string, enabled: boolean): Promise<void>;
  databaseBackups(uuid: string): Promise<CoolifySchedule[]>;
  setDatabaseBackup(uuid: string, backupUuid: string, enabled: boolean): Promise<void>;
}

/**
 * A compose service the import created on the server (a Coolify one-click service or docker-compose app, a stopped COMPOSE app in Tugra): the
 * app as the takeover knows every app, plus what it needs to map the Coolify containers to the compose services.
 */
export interface WorldService extends WorldApp {
  /** The compose project Tugra runs it under (its containers carry this as their project label). */
  project: string;
  /** The stored compose file; null when the app has none (a git compose, an adopted project: not for this takeover). */
  composeFile: string | null;
  /** The compose app's named volumes: the key, the docker volume it stands for and whether it is external. */
  composeVolumes: Array<{ key: string; dockerName: string; external: boolean }>;
  /** The network attachments the compose app has (hub-owned: the import's private network, say). */
  networks: ComposeNetworkRow[];
  /** A stored-compose app the takeover can drive: no git compose, no adopted project, no swarm cluster. */
  usable: boolean;
  /** The per-service domains the compose app routes (service, host, container port). */
  serviceDomains: Array<{ service: string; hostname: string; port: number }>;
}

/** One service the import op created on the server, with the source item it came from. */
export interface OpService {
  appId: string;
  itemRef: string;
}

/** One database the import op created on the server, with the source item it came from. */
export interface OpDatabase {
  databaseId: string;
  itemRef: string;
}

/** One app the import op created on the server, with the source item it came from. */
export interface OpApp {
  appId: string;
  itemRef: string;
  /** The app's custom container name prefix at the source, when it has one. */
  containerPrefix?: string;
  /** Git commit Coolify built (hex), when the plan carried one. */
  commitSha?: string | null;
}

/**
 * The login a Tugra database record starts its container with (the stored credentials, decrypted, in memory only: it is compared by hash and
 * handed on, never put in a message, an event, an audit row or a check param).
 */
export interface WorldLogin {
  username: string;
  password: string;
  database: string;
  /** MySQL / MariaDB only: absent = the same as `password`. */
  rootPassword?: string;
}

/** What aligning one database's login did. `staleApps`: apps of the op whose environment still holds the password the record had before (0 = none). */
export interface AlignResult {
  result: "same" | "aligned" | "failed";
  staleApps: number;
}

/**
 * What carrying Coolify's settings onto an import made before this release did (see {@link InPlaceWorld.carryBackfill}). `current` / `carried`
 * = nothing is missing. `blocked` = an app's basic-auth gate could not be carried (`apps` names them), `failed` = a setting could not be written,
 * `session` / `consent` / `source` = the source could not be read again (the run's session ended, the owner's consent for secrets does not
 * stand, the source did not answer). Names and counts only.
 */
export interface CarryResult {
  state: "current" | "carried" | "blocked" | "failed" | "session" | "consent" | "source";
  carried: number;
  apps: string[];
}

export type DeployState = "QUEUED" | "RUNNING" | "SUCCESS" | "FAILED" | "unknown";

export interface InPlaceWorld {
  server(serverId: string): Promise<WorldServer | null>;
  /** The apps the op created (team-checked by the caller) whose app row sits on `serverId`. */
  opApps(opId: string, teamId: string, serverId: string): Promise<OpApp[] | null>;
  app(appId: string): Promise<WorldApp | null>;
  /** The databases the op created (team-checked by the caller) whose row sits on `serverId`. */
  opDatabases(opId: string, teamId: string, serverId: string): Promise<OpDatabase[] | null>;
  /** The compose services the op created (team-checked by the caller) whose app row sits on `serverId`. */
  opServices(opId: string, teamId: string, serverId: string): Promise<OpService[] | null>;
  /** A compose service app as the takeover needs it. */
  service(appId: string): Promise<WorldService | null>;
  /** Replace the network attachments of the compose app's services (the whole list; empty clears). */
  setComposeNetworks(userId: string, appId: string, rows: ComposeNetworkRow[]): Promise<void>;
  /** Replace the per-service domains of the compose app (the whole list, validated like the app's own setting). Config only. */
  setServiceDomains(userId: string, appId: string, rows: Array<{ service: string; hostname: string; port: number }>): Promise<void>;
  /**
   * The extra user networks a Tugra app joins, and whether its record can take more: a classic docker-run app can; a compose app, a swarm app, a
   * preview, or one whose Docker options set a raw `--network` cannot. `null` when the app is gone.
   */
  appNetworks(appId: string): Promise<{ networks: string[]; settable: boolean } | null>;
  /** Replace the extra networks of a classic docker-run app (the whole list). Config only: a container made from the record afterwards joins them. */
  setAppNetworks(userId: string, appId: string, networks: string[]): Promise<void>;
  /**
   * Is the app on the server's database network (tugra-net, where a database taken over in place answers to the names Coolify gave it), and can its
   * record join it (a classic docker-run app can; a compose or swarm app, a preview, or one whose Docker options set a raw `--network` cannot)?
   * `null` when the app is gone.
   */
  appDbNetwork(appId: string): Promise<{ on: boolean; settable: boolean } | null>;
  /** Put the app on the database network, or take it off. Config only: a container made from the record afterwards joins it. */
  setAppDbNetwork(userId: string, appId: string, on: boolean): Promise<void>;
  /**
   * Give the app the host folders Coolify's container mounts on this same box (the whole list, validated like the app's own setting) and drop the
   * empty named volumes the import declared at those container paths. Config only: the container made at the switch mounts them.
   */
  carryAppHostMounts(appId: string, mounts: Array<{ hostPath: string; containerPath: string; readOnly: boolean }>, dropVolumePaths: string[]): Promise<void>;
  /** A successful deployment row that carries the app's current compose file, so the rollback path can run the stack. Returns its id. */
  createAdoptComposeDeployment(appId: string): Promise<string>;
  database(databaseId: string): Promise<WorldDatabase | null>;
  /** The login the Tugra record of the database starts its container with; null when the database is gone. */
  databaseLogin(databaseId: string): Promise<WorldLogin | null>;
  /**
   * Make the database record and everything of the import op that was built from it carry `login` (the one its DATA already has: Coolify's):
   * stop Tugra's container if a failed try left one up, set the record's login (config only: no container started, no data touched), mark the
   * op's task as carrying the source login, and, when the env remap already ran with another login, take it back and apply it again so the apps
   * keep their own credentials and only the host changes. Idempotent: a database that already has it, with the apps in order, answers `same` and
   * writes nothing. `failed` = it could not be done safely (nothing half-applied is left unrecorded: a retry continues).
   */
  alignDatabaseLogin(userId: string, opId: string, databaseId: string, login: WorldLogin): Promise<AlignResult>;
  /**
   * Record `spec` (what Coolify's container for this database runs: command, options, env, user, health check, read-only mounts) as the run spec of the
   * Tugra database, so every container Tugra creates for it runs exactly that (the managed login still wins). Stops Tugra's container first when a failed
   * try left one up with another spec. Answers `set` / `same`, or `refused` (another image, or it could not be stopped); `differs` = NAMES of what the
   * container created from the record would still run differently (empty = exactly the same). OPTIONAL: a world without it keeps Tugra's own command.
   */
  alignDatabaseRunSpec?(userId: string, databaseId: string, spec: DbRunSpec): Promise<{ result: "same" | "set" | "refused"; differs: string[] }>;
  /**
   * Record on the Tugra app what Coolify's container runs with beyond the app's record (HostConfig settings, read-only mounts the record does not
   * declare, Coolify's own non-secret variables): every container Tugra creates for the app adds it, the record's own settings win. Config only.
   * OPTIONAL: a world without it records nothing and the app's runtime is not compared.
   */
  alignAppRunCarry?(userId: string, appId: string, carry: AppRunCarry): Promise<"set" | "same" | "refused">;
  /**
   * The app's own environment as a map, read into memory only (the values are compared with what Coolify's container runs and never returned
   * to a caller, logged or put in a parameter); `null` when it cannot be read. OPTIONAL: a world without it carries no variables of Coolify's.
   */
  appEnvMap?(appId: string): Promise<Record<string, string> | null>;
  /**
   * Add these variables (name -> Coolify's exact value) to the app's encrypted environment, replacing a name it already has, keeping every other
   * variable and its flags. `set` when something was written, `same` when the app already had every one, `refused` when the app cannot take them
   * (the environment could not be written). Values are never logged or audited by the implementation. OPTIONAL.
   */
  carryAppEnv?(userId: string, appId: string, vars: Readonly<Record<string, string>>): Promise<"set" | "same" | "refused">;
  /**
   * Apply the import's env remap again, after an app's variables were set back to Coolify's values: undo what is pending and apply the plan, which
   * rewrites a host only to a resource THIS import made (never to another project's). `applied` / `nothing` (the plan had nothing to rewrite, or no
   * remap was ever applied) / `failed`. `between` runs after the undo and before the plan, once: the undo puts every rewritten variable back to the value
   * it had when the remap was applied, so what the repair set must be written AFTER it (and is what the new plan is made from). It runs even when no
   * remap is applied and even when the undo failed to complete; a failure of it is thrown after the plan was applied again. OPTIONAL: a world without it
   * leaves the values as Coolify's.
   */
  reapplyEnvRemap?(userId: string, opId: string, between?: () => Promise<void>): Promise<"applied" | "nothing" | "failed">;
  /**
   * An import made before the move carried what Coolify runs (the basic-auth gate, resource limits, published ports, health check, run options,
   * deploy hooks, host-name aliases) lacks it on its apps and databases. Set those, through the run's source session, before anything of Coolify's
   * is stopped; a resource that already has them (or an import made by this release) is not touched. OPTIONAL: a world without it carries nothing.
   */
  carryBackfill?(userId: string, runId: string, opId: string): Promise<CarryResult>;
  /** How many apps and databases of the import are still without what Coolify runs them with (read only, no source needed). OPTIONAL. */
  carryPending?(opId: string): Promise<number>;
  /** Names of the apps and services of this import that let no visitor in (see closedToVisitors). */
  closedApps?(opId: string): Promise<string[]>;
  /** Start Tugra's container for the database on its (aliased) data volume: the database's own provision. */
  runDatabase(userId: string, databaseId: string): Promise<{ ok: boolean }>;
  stopDatabase(userId: string, databaseId: string): Promise<void>;
  /**
   * Does the app's environment mention any of these names (the database container names it would connect to)? `null` when the environment could
   * not be read: the caller then treats the app as depending on them.
   */
  appMentions(appId: string, needles: readonly string[]): Promise<boolean | null>;
  /** Run a hub-built script on the host through the agent (`deploy` capability). */
  /** `hostNetwork`: the script must reach the box's own :443 or a proxy bridge address. `hostNamespaces`: it reads host files (see common/host-exec). */
  exec(serverId: string, script: string, timeoutMs?: number, opts?: HostContext): Promise<{ exitCode: number; output: string }>;
  setProxyBind(serverId: string, bind: "public" | "loopback" | "none"): Promise<void>;
  /** Recreate Tugra's proxy from the server's current settings (the same action as the Start button). */
  startProxy(userId: string, serverId: string): Promise<void>;
  /** `running`, `stopped` or `absent`. */
  proxyStatus(userId: string, serverId: string): Promise<"running" | "stopped" | "absent">;
  /** Names of the apps on this server locked to Cloudflare ("Only through Cloudflare"): the takeover's dark proxy would refuse them all. */
  lockedAppNames(serverId: string): Promise<string[]>;
  /** Another takeover or a guided run that holds this server. The guided run `exceptRunId` (the one that carries the takeover) does not count. */
  serverBusy(serverId: string, exceptRunId?: string): Promise<boolean>;
  /** Is this guided run still going (it may still act on its takeover)? A run that ended, or does not exist any more, is not live. */
  runLive(runId: string): Promise<boolean>;
  /** A successful deployment row that stands for the image Coolify built, so the rollback path can run it. Returns its id. */
  createAdoptDeployment(appId: string, commitSha: string | null): Promise<string>;
  dropAdoptDeployment(deploymentId: string): Promise<void>;
  /**
   * Give the Tugra app the restart policy Coolify's container ran with (the move changes nothing the container does): `unless-stopped` is Tugra's
   * own default. A failure is not fatal (the container still starts with the default); the caller does not wait on it. OPTIONAL: a world without it keeps the default.
   */
  setRestartPolicy?(userId: string, appId: string, policy: "no" | "always" | "unless-stopped" | "on-failure"): Promise<void>;
  /** Run the adopted version (the app's rollback path: Tugra's env, labels, volumes and health gate). */
  runAdopted(userId: string, appId: string, deploymentId: string): Promise<{ ok: boolean }>;
  /** Tugra's own build of the app (queued); the state is read back with {@link deployState}. */
  rebuild(userId: string, appId: string): Promise<{ deploymentId: string }>;
  deployState(deploymentId: string): Promise<DeployState>;
  stopApp(userId: string, appId: string): Promise<void>;
  /**
   * Keep the exact image the source runs in the record the import created: an IMAGE app's image, a never-started database's image, or the
   * member images of a stack's stored compose. `image` is what the Coolify container runs (its tag), `repoDigests` and `version` what its
   * image reports. Answers `unknown` when the host reported no digest (nothing is guessed), `same` when the record already runs it,
   * `pinned` when it was written, and `refused` when the host reported one and the record cannot take it (another repository, a database
   * that was started): the caller must not start what the record would then run. OPTIONAL: a world without it pins nothing.
   */
  pinExact?(userId: string, target: PinExactTarget): Promise<"pinned" | "same" | "unknown" | "refused">;
  /**
   * Coolify's API for the settings of the moved resources, with the token of the import session the takeover (or its run) was made from; null when
   * there is no such token (an agent-only connection, an expired session). OPTIONAL: a world without it switches nothing off on Coolify's side
   * (the guard on the box still keeps Coolify's copies stopped).
   */
  coolifySettings?(takeover: { actorId: string; runId: string | null; sessionId: string | null }): Promise<CoolifySettingsPort | null>;
  /** Does Tugra back this database up on a schedule? OPTIONAL: a world without it is read as "no". */
  databaseBackupOn?(databaseId: string): Promise<boolean>;
  /** The NAMES of the app's environment variables (never a value); null when they cannot be read. OPTIONAL. */
  appEnvKeys?(appId: string): Promise<string[] | null>;
  /** Raise a team notification (a fixed event id, names only in the context). OPTIONAL: a world without it raises none (the takeover still records it). */
  notify?(teamId: string, event: string, ctx: Record<string, unknown>): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): Date;
  /** A monotonic clock in ms (it never jumps with the system time): every deadline of a call is measured on it, never on `now()`. */
  mono(): number;
}
