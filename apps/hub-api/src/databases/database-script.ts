/**
 * Pure builders for the shell scripts the agent runs to provision a managed
 * database container with a persistent named volume. Each engine has its own
 * image, port, data dir and credential-passing convention (env vars, except
 * Redis which takes a `--requirepass` command argument).
 */

import { isReservedName } from "../deploy/reserved-names";
import { pullOrLocalSteps } from "../deploy/image-fallback";
import { containerHasImage, isForeignPrivate } from "../deploy/private-images";
import { runSpecArgs, withManagedPassword, type DbRunSpec } from "./db-run-spec";
import { binlogServerArgs } from "./binlog-args";
import { MONGO_KEY_CONTAINER_SRC, mongoKeyHostDir, mongoKeyPrepareScript, mongoReplWrapper } from "./mongo-replset";

export const DB_NET = "tugra-net";

// PITR WAL archive layout. Each completed WAL segment is copied by Postgres's archive_command into a per-DB
// host spool under /etc/tugra/wal/<id> (a bind mount — the agent has /etc/tugra at the host path, so the 5.5
// shipper reads/drains it directly). Deliberately NOT under /etc/tugra/backups, so the LOCAL-backup list/prune
// never sees WAL files. The dir is mounted into the container at WAL_CONTAINER_DIR.
export const WAL_HOST_ROOT = "/etc/tugra/wal";
export const WAL_CONTAINER_DIR = "/tugra-wal";
// How long an idle Postgres waits before force-switching to a new WAL segment (so PITR has a bounded recovery
// granularity even with little write activity).
const ARCHIVE_TIMEOUT_SEC = 300;

/** The per-database host spool dir (bind-mounted into the container). Keyed on the row id, never user input. */
export function walHostDir(dbId: string): string {
  return `${WAL_HOST_ROOT}/${dbId}`;
}

/**
 * The archive_command Postgres runs (inside its own container, via /bin/sh) for each completed WAL segment.
 * %p = the segment's path (relative to the data dir), %f = its filename — both expanded by Postgres, not the
 * shell here. Idempotent (an already-archived segment is a success, so a retry after a crash never loops),
 * atomic (copy to a .part then rename, so the shipper never reads a half-written segment) and DURABLE: the
 * .part is fsync'd before the rename. Postgres treats exit 0 as "this segment is safely archived" and may
 * recycle it from pg_wal at the next checkpoint, so the host spool is then the ONLY copy — without the sync a
 * power loss inside the writeback window could leave a truncated segment that the `[ -f ]` guard would treat as
 * archived forever, silently breaking the WAL chain. `sync <file>` fsyncs just that file on GNU coreutils (the
 * stock postgres image) and falls back to a global flush on busybox — correct either way.
 */
export function pgArchiveCommand(): string {
  const dest = `${WAL_CONTAINER_DIR}/%f`;
  return `[ -f "${dest}" ] && exit 0; cp %p "${dest}.part" && sync "${dest}.part" && mv "${dest}.part" "${dest}"`;
}

/** Postgres server args that enable WAL archiving. Placed in the engine-command slot (after the image) when a
 *  DB has PITR on. wal_level is deliberately NOT forced (replica is the stock default; forcing it could
 *  downgrade a logical setup) — an off-default wal_level is caught by the enable-path preflight (slice 5.4b). */
export function pgArchiveArgs(): string {
  return `-c archive_mode=on -c archive_timeout=${ARCHIVE_TIMEOUT_SEC} -c archive_command=${shq(pgArchiveCommand())}`;
}

// PITR REPLAY staging layout. Restored WAL segments (downloaded + decrypted + gunzipped by the hub-driven staging
// script) are placed in a per-target host dir, OUTSIDE both the archive spool (/etc/tugra/wal) and the backup tree
// (/etc/tugra/backups) so neither the shipper nor LOCAL prune ever sees them, and bind-mounted read-only into the
// recovering container at WAL_RESTORE_CONTAINER_DIR.
export const WAL_RESTORE_HOST_ROOT = "/etc/tugra/wal-restore";
export const WAL_RESTORE_CONTAINER_DIR = "/tugra-wal-restore";

/** The per-target host staging dir. Keyed on the NEW row id, never user input. */
export function walRestoreHostDir(dbId: string): string {
  return `${WAL_RESTORE_HOST_ROOT}/${dbId}`;
}

/** Format a target time for recovery_target_time: UTC with an EXPLICIT offset (a bare timestamp would be read in
 *  the server's session time zone) and millisecond precision. Always built from a Date — never a user string. */
export function pgRecoveryTargetTime(t: Date): string {
  const iso = t.toISOString(); // 2026-11-13T10:20:30.123Z
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}+00`;
}

/**
 * Postgres server args for a point-in-time REPLAY, placed in the engine-command slot (after the image) like the
 * archive args. restore_command must exit non-zero for a segment that is not staged (`test -f` does), which is
 * how Postgres learns the archive is exhausted. recovery_target_timeline=current: we stage the base's own
 * timeline only. recovery_target_action=promote: the cluster comes up read-write at the target and, because these
 * are `-c` flags rather than postgresql.auto.conf lines, carries no recovery settings into its later life.
 */
export function pgRecoveryArgs(targetTime: Date): string {
  const d = WAL_RESTORE_CONTAINER_DIR;
  const restoreCmd = `test -f "${d}/%f" && cp "${d}/%f" "%p"`;
  return [
    `-c restore_command=${shq(restoreCmd)}`,
    `-c recovery_target_time=${shq(pgRecoveryTargetTime(targetTime))}`,
    "-c recovery_target_action=promote",
    "-c recovery_target_timeline=current",
    "-c archive_mode=off",
  ].join(" ");
}

// TLS (Postgres only, R22). A source database whose clients say sslmode=require needs a server that speaks TLS. The cert is a
// per-database self-signed pair generated ONCE on the host (kept across container recreates) and copied by a tiny wrapper into a
// directory the postgres user owns (Postgres refuses a key file it does not own), then the stock entrypoint starts the server
// with ssl=on. sslmode=require and prefer connect; verify-ca / verify-full need a CA the client trusts and stay a manual step.
export const SSL_HOST_ROOT = "/etc/tugra/dbssl";
export const SSL_CONTAINER_SRC = "/tugra-ssl-src";
const SSL_CONTAINER_DIR = "/var/lib/tugra-ssl";

/** The per-database host dir holding the self-signed pair. Keyed on the row id, never user input. */
export function sslHostDir(dbId: string): string {
  return `${SSL_HOST_ROOT}/${dbId}`;
}

/** Host-side step: create the self-signed pair once (idempotent; the key is 0600 and the dir 0700). Fails loudly without openssl. */
export function sslPrepareScript(dbId: string): string {
  const d = sslHostDir(dbId);
  return [
    "command -v openssl >/dev/null 2>&1 || { echo 'openssl is required on the host to enable database TLS' >&2; exit 1; }",
    `mkdir -p ${d} && chmod 700 ${d}`,
    `[ -s ${d}/server.crt ] && [ -s ${d}/server.key ] || openssl req -new -x509 -days 3650 -nodes -subj '/CN=tugra-db' -out ${d}/server.crt -keyout ${d}/server.key`,
    `chmod 600 ${d}/server.key && chmod 644 ${d}/server.crt`,
  ].join("\n");
}

// ── Custom engine config file ──────────────────────────────────────────────────────────────────────────────────────────
// The text is stored encrypted on the row and written to the host at every provision (so a recreate or a restore always gets the
// current text), then bind-mounted READ-ONLY at the path the engine loads. Redis/KeyDB/Mongo are told to load it on the command
// line, Postgres via `-c config_file=`, MySQL/MariaDB pick it up from conf.d (no flag). The managed credentials always win:
// Redis/KeyDB keep the password as a command-line argument, the SQL engines and Mongo take theirs from the env.
export const DB_CONFIG_HOST_ROOT = "/etc/tugra/dbconf";
export const REDIS_CONFIG_CONTAINER_PATH = "/usr/local/etc/redis/redis.conf";
/** Larger than any real config file; it rides inside the provision command, so it is bounded. */
export const DB_CONFIG_MAX_BYTES = 64 * 1024;

interface ConfigFileDef {
  /** File name under the per-database host dir. */
  hostFile: string;
  /** Where the engine reads it inside the container. */
  containerPath: string;
}

const CONFIG_FILES: Partial<Record<DbEngine, ConfigFileDef>> = {
  REDIS: { hostFile: "redis.conf", containerPath: REDIS_CONFIG_CONTAINER_PATH },
  KEYDB: { hostFile: "keydb.conf", containerPath: "/etc/keydb/keydb.conf" },
  POSTGRES: { hostFile: "postgresql.conf", containerPath: "/etc/postgresql/postgresql.conf" },
  // The official mysql/mariadb images `!includedir /etc/mysql/conf.d/`, so a file dropped there is read on top of the defaults.
  MYSQL: { hostFile: "tugra-custom.cnf", containerPath: "/etc/mysql/conf.d/tugra-custom.cnf" },
  MARIADB: { hostFile: "tugra-custom.cnf", containerPath: "/etc/mysql/conf.d/tugra-custom.cnf" },
  MONGO: { hostFile: "mongod.conf", containerPath: "/etc/mongo/mongod.conf" },
};

/** Whether an engine can load a custom config file. */
export function supportsConfigFile(engine: DbEngine): boolean {
  return CONFIG_FILES[engine] !== undefined;
}

/** The config file's container path for an engine (null when it takes none). */
export function configFileContainerPath(engine: DbEngine): string | null {
  return CONFIG_FILES[engine]?.containerPath ?? null;
}

/** The per-database host dir holding the config file. Keyed on the row id, never user input. */
export function dbConfigHostDir(dbId: string): string {
  return `${DB_CONFIG_HOST_ROOT}/${dbId}`;
}

/** Host-side step: write the config file (base64 on the wire, so no quoting or heredoc can break out of it). Readable by the container's user, writable by root only. */
export function dbConfigPrepareScript(dbId: string, content: string, engine: DbEngine = "REDIS"): string {
  const d = dbConfigHostDir(dbId);
  const f = `${d}/${(CONFIG_FILES[engine] ?? CONFIG_FILES.REDIS!).hostFile}`;
  const b64 = Buffer.from(content, "utf8").toString("base64");
  return [`mkdir -p ${d} && chmod 755 ${d}`, `printf %s ${shq(b64)} | base64 -d > ${f}`, `chmod 644 ${f}`].join("\n");
}

/** The wrapper the container runs instead of the image's default command: install the pair, then hand over to the stock entrypoint. */
export function pgSslWrapper(): string {
  const d = SSL_CONTAINER_DIR;
  return [
    "set -e",
    `mkdir -p ${d}`,
    `cp ${SSL_CONTAINER_SRC}/server.crt ${SSL_CONTAINER_SRC}/server.key ${d}/`,
    `chown postgres:postgres ${d}/server.crt ${d}/server.key`,
    `chmod 600 ${d}/server.key`,
    `exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=${d}/server.crt -c ssl_key_file=${d}/server.key "$@"`,
  ].join("; ");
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

export interface EngineDef {
  imagePrefix: string; // e.g. "postgres" → image = "postgres:<version>"
  alpineSuffix?: boolean; // redis uses "<version>-alpine"
  port: number;
  dataDir: string;
  scheme: string; // connection URI scheme
  defaultVersion: string;
}

export const ENGINES: Record<DbEngine, EngineDef> = {
  POSTGRES: { imagePrefix: "postgres", port: 5432, dataDir: "/var/lib/postgresql/data", scheme: "postgresql", defaultVersion: "16" },
  MYSQL: { imagePrefix: "mysql", port: 3306, dataDir: "/var/lib/mysql", scheme: "mysql", defaultVersion: "8" },
  REDIS: { imagePrefix: "redis", alpineSuffix: true, port: 6379, dataDir: "/data", scheme: "redis", defaultVersion: "7" },
  MONGO: { imagePrefix: "mongo", port: 27017, dataDir: "/data/db", scheme: "mongodb", defaultVersion: "7" },
  MARIADB: { imagePrefix: "mariadb", port: 3306, dataDir: "/var/lib/mysql", scheme: "mysql", defaultVersion: "11" },
  KEYDB: { imagePrefix: "eqalpha/keydb", port: 6379, dataDir: "/data", scheme: "redis", defaultVersion: "latest" },
  DRAGONFLY: { imagePrefix: "docker.dragonflydb.io/dragonflydb/dragonfly", port: 6379, dataDir: "/data", scheme: "redis", defaultVersion: "latest" },
  CLICKHOUSE: { imagePrefix: "clickhouse/clickhouse-server", port: 9000, dataDir: "/var/lib/clickhouse", scheme: "clickhouse", defaultVersion: "24" },
  // libSQL server (sqld) — SQLite over HTTP/Hrana. No username/password model (optional JWT auth, a
  // follow-up); v1 runs on the internal tugra-net with no built-in auth, reachable by co-located apps.
  LIBSQL: { imagePrefix: "ghcr.io/tursodatabase/libsql-server", port: 8080, dataDir: "/var/lib/sqld", scheme: "http", defaultVersion: "latest" },
};

/** Whether a dump/restore backup pipeline exists for this engine — all 8 engines are supported
 *  (Postgres/MySQL/MariaDB/Mongo/Redis/KeyDB + Dragonfly `SAVE RDB`/`DFLY LOAD` + ClickHouse
 *  `BACKUP … TO File`/`RESTORE`). Kept as a function so a future unsupported engine can opt out. */
export function supportsBackup(engine: DbEngine): boolean {
  // libSQL has no dump/restore pipeline (its data is a single SQLite file captured by volume backups).
  return engine !== "LIBSQL";
}

export interface DbCredentials {
  username: string;
  password: string;
  database: string;
  /** MySQL / MariaDB only: the superuser password when the data directory keeps it apart from the user's (an in-place takeover keeps Coolify's). Absent = the same as `password`. */
  rootPassword?: string;
}

export interface DbSpec {
  id: string;
  engine: DbEngine;
  image: string;
  port: number;
  hostPort?: number | null;
  credentials: DbCredentials;
  healthCmd?: string | null;
  memoryMb?: number | null;
  cpus?: number | null;
  // User-set container env, injected BEFORE credentialEnv so it can never shadow the managed credentials.
  env?: Record<string, string> | null;
  // Extra persistent named volumes (beyond the managed data volume). Name is a short label; the real docker
  // volume name is derived per-database so it can never collide with another DB's (or infra) volumes.
  volumes?: DbVolume[] | null;
  // PITR: when true the container is (re)created as a one-node replica set (MongoDB), with the binary log on (MySQL / MariaDB) or with WAL ARCHIVING (Postgres: archive_mode=on + an
  // archive_command that copies each completed WAL segment to a host spool the shipper drains. Default/false →
  // the run script is byte-identical to a non-PITR database. Set only from the real-DB path (never throwaways).
  pitr?: boolean;
  // PITR REPLAY (Postgres only, never persisted): start this container in archive recovery — mount the host
  // staging dir of restored WAL segments read-only and pass the recovery targets as ephemeral `-c` flags, so the
  // cluster promotes at `targetTime` and carries NO recovery settings afterwards. Absent → byte-identical script.
  recovery?: { targetTime: Date } | null;
  // TLS (Postgres only): serve TLS with the per-database self-signed pair (see sslPrepareScript). Absent/false → the run script is
  // byte-identical to a non-TLS database.
  ssl?: boolean;
  // PostgreSQL data layout (see PgDataLayout). Absent → "data": the run script is byte-identical to a pre-18 database.
  pgLayout?: PgDataLayout;
  // Custom config file text (see supportsConfigFile). Absent/empty → the run script is byte-identical to today.
  configFile?: string | null;
  // Extra DNS names the container answers to on the database network (`--network-alias`), beside its own name. Absent/empty → byte-identical.
  networkAliases?: string[] | null;
  // What the container of the SOURCE ran with (an in-place takeover records it): the container is created with exactly that command, entrypoint, env,
  // user, health check and read-only mounts instead of Tugra's own (the managed login still wins). The caller sets it only for a database that runs
  // the image it was recorded on. Absent → byte-identical.
  runSpec?: DbRunSpec | null;
  /** Repositories only other projects are known to have a login for (private-images.ts). */
  foreignImageRepos?: string[];
  // Redis / KeyDB only: run with the append-only file on (`--appendonly yes` after the password), as a Coolify server without a custom config file does.
  // A config file or a recorded run spec decides on its own (the flag is not added). Absent/false → byte-identical.
  appendOnly?: boolean;
}

/** A name docker accepts as a network alias and that cannot break out of the run line: a valid DNS name, never a reserved `tugra-` / `tugra_` one. */
/** A managed database container's own name (`tugra_db_<id>`): the name a project move's copy keeps answering to on the target. Never user-set. */
export function isFormerDbContainerName(a: string): boolean {
  return /^tugra_db_[a-z0-9]{20,32}$/.test(a);
}

export function isDbNetworkAlias(a: string): boolean {
  return a.length >= 1 && a.length <= 253 && !isReservedName(a) && a.split(".").every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l));
}

export interface DbVolume {
  name: string;
  path: string;
}

// ── PostgreSQL data layout ─────────────────────────────────────────────────────────────────────────────────────
// Up to PostgreSQL 17 the official image keeps PGDATA at /var/lib/postgresql/data, which is also the path Tugra mounts its
// named volume on. PostgreSQL 18 moved PGDATA to /var/lib/postgresql/<major>/docker and declares VOLUME /var/lib/postgresql, so
// the data volume has to be mounted one level up. A 18+ cluster written under a /var/lib/postgresql/data mount lands in an
// anonymous volume and is orphaned the day the container is recreated.
//   "data"        PG <= 17 (and every other engine's equivalent): mount /var/lib/postgresql/data. The default.
//   "parent"      a NEW PG >= 18 database: mount /var/lib/postgresql, PGDATA stays the image default.
//   "legacy-anon" a PG >= 18 database created before the fix: it keeps its /var/lib/postgresql/data mount (switching it would hide
//                 the live cluster) and, on recreate, re-attaches the anonymous volume that holds the cluster.
export type PgDataLayout = "data" | "parent" | "legacy-anon";
export const PG_LEGACY_DATA_MOUNT = "/var/lib/postgresql/data";
export const PG_PARENT_MOUNT = "/var/lib/postgresql";
const PG_NEW_LAYOUT_FROM_MAJOR = 18;

/** What a floating tag (`latest`, `alpine`, a bare `postgres`, `bookworm`...) of the official image resolves to: the major published today. Only the ">= 18" decision matters. */
export const PG_FLOATING_MAJOR = 18;

/** The PostgreSQL major an image reference says: `postgres:18-alpine` 18, `postgis/postgis:17-3.5` 17, `...:2.17-pg16` 16, `postgres:latest` the floating major; null when it names none. */
function pgMajorOfImage(image: string | null | undefined): number | null {
  const ref = (image ?? "").trim().toLowerCase().replace(/@sha256:[a-f0-9]+$/, "");
  if (!ref) return null;
  const slash = ref.lastIndexOf("/");
  const tagAt = ref.indexOf(":", slash + 1);
  const base = tagAt === -1 ? ref.slice(slash + 1) : ref.slice(slash + 1, tagAt);
  const tag = tagAt === -1 ? "" : ref.slice(tagAt + 1);
  // pgvector/timescaledb style tags carry the major as a `pg<N>` token (`pg18`, `0.8.0-pg17`, `2.17.0-pg16-oss`).
  const pg = /(?:^|[-_.])pg(\d{1,2})(?:$|[-_.])/.exec(tag);
  if (pg) return Number(pg[1]);
  const official = base === "postgres";
  if (!official && base !== "postgis") return null; // an unknown image: its tag proves nothing, the stored version decides
  const lead = /^(\d{1,2})(?:[.-]|$)/.exec(tag);
  if (lead) return Number(lead[1]);
  // The official image with no numeric tag follows the newest major (`postgres`, `postgres:latest`, `postgres:alpine`, `postgres:bookworm`).
  return official && !/^\d/.test(tag) ? PG_FLOATING_MAJOR : null;
}

/**
 * The PostgreSQL major of a database. The IMAGE is the truth (a row created with a custom `postgres:18` image carries the default
 * version "16"), so its tag is read first and a floating tag counts as the newest major; the stored version only decides when the
 * image names none. Null when neither says.
 */
export function pgMajorOfDb(version: string | null | undefined, image?: string | null): number | null {
  const fromImage = pgMajorOfImage(image);
  if (fromImage !== null) return fromImage;
  const v = (version ?? "").trim().toLowerCase();
  const n = /^(\d{1,2})(?:[.-]|$)/.exec(v);
  if (n) return Number(n[1]);
  // A floating version ("latest") names the newest official image, but only when no other image was given.
  return !(image ?? "").trim() && /^(latest|alpine|bookworm|trixie|bullseye)(?:[.-]|$)/.test(v) ? PG_FLOATING_MAJOR : null;
}

/** Whether a NEW database of this version/image must use the parent mount. */
export function pgWantsParentMount(version: string | null | undefined, image?: string | null): boolean {
  const major = pgMajorOfDb(version, image);
  return major !== null && major >= PG_NEW_LAYOUT_FROM_MAJOR;
}

/** The layout of a stored Postgres row (`pgParentMount` = the row was created with the parent mount). */
export function pgDataLayout(db: { engine: string; version?: string | null; image?: string | null; pgParentMount?: boolean | null }): PgDataLayout {
  if (db.engine !== "POSTGRES") return "data";
  if (db.pgParentMount) return "parent";
  return pgWantsParentMount(db.version, db.image) ? "legacy-anon" : "data";
}

/**
 * Only a row that was never provisioned (NEW) is known to have no cluster: its layout is settled at its first provision. A FAILED row is NOT
 * unsettled: a provision that fails after the old container was removed leaves a cluster in a dangling anonymous volume, and a missing
 * container proves nothing, so a started-or-failed row keeps the layout it was created with.
 */
export function pgLayoutUnsettled(status: string): boolean {
  return status === "NEW";
}

/** The container path the managed data volume is mounted on. */
export function dataMountFor(engine: DbEngine, layout?: PgDataLayout): string {
  return engine === "POSTGRES" && layout === "parent" ? PG_PARENT_MOUNT : ENGINES[engine].dataDir;
}

export function dbContainerName(db: { id: string }): string {
  return `tugra_db_${db.id}`;
}

export function dbVolumeName(db: { id: string }): string {
  return `tugra_dbv_${db.id}`;
}

/** Docker volume name for a database's EXTRA named volume — derived per-database so a tenant label can
 *  never name another database's (or an infra) volume. */
export function dbExtraVolumeName(db: { id: string }, name: string): string {
  return `tugra_dbv_${db.id}_${name}`;
}

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

/**
 * Is `image` the standard image for this engine and version? An exact pin of it (`<standard>@sha256:...`, written when an import keeps
 * the image the source ran) is still the standard image: the digest only freezes which build of it runs.
 */
export function isStandardDbImage(engine: DbEngine, version: string | null | undefined, image: string | null | undefined): boolean {
  return (image ?? "").replace(/@sha256:[0-9a-f]{64}$/, "") === resolveImage(engine, version);
}

export function resolveImage(engine: DbEngine, version?: string | null): string {
  const def = ENGINES[engine];
  const ver = version || def.defaultVersion;
  return def.alpineSuffix ? `${def.imagePrefix}:${ver}-alpine` : `${def.imagePrefix}:${ver}`;
}

export function enginePort(engine: DbEngine): number {
  return ENGINES[engine].port;
}

/** Env vars the engine reads to bootstrap credentials (Redis uses a command instead). */
export function credentialEnv(engine: DbEngine, creds: DbCredentials): Record<string, string> {
  switch (engine) {
    case "POSTGRES":
      return { POSTGRES_USER: creds.username, POSTGRES_PASSWORD: creds.password, POSTGRES_DB: creds.database };
    // the image refuses MYSQL_USER=root: a login whose user IS root is only the root password
    case "MYSQL":
      return {
        MYSQL_ROOT_PASSWORD: creds.rootPassword ?? creds.password,
        MYSQL_DATABASE: creds.database,
        ...(creds.username === "root" ? {} : { MYSQL_USER: creds.username, MYSQL_PASSWORD: creds.password }),
      };
    case "MARIADB":
      return {
        MARIADB_ROOT_PASSWORD: creds.rootPassword ?? creds.password,
        MARIADB_DATABASE: creds.database,
        ...(creds.username === "root" ? {} : { MARIADB_USER: creds.username, MARIADB_PASSWORD: creds.password }),
      };
    case "MONGO":
      return { MONGO_INITDB_ROOT_USERNAME: creds.username, MONGO_INITDB_ROOT_PASSWORD: creds.password };
    case "CLICKHOUSE":
      return { CLICKHOUSE_USER: creds.username, CLICKHOUSE_PASSWORD: creds.password, CLICKHOUSE_DB: creds.database };
    case "REDIS":
    case "KEYDB":
    case "DRAGONFLY":
      return {};
    case "LIBSQL":
      // sqld runs with its defaults (HTTP listener on 8080, data at dataDir); no credential env.
      return {};
  }
}

/** Every variable name {@link credentialEnv} can set for the engine (any login): what Tugra adds to a container by itself. */
export function managedEnvNames(engine: DbEngine): string[] {
  const a = Object.keys(credentialEnv(engine, { username: "u", password: "p", database: "d" }));
  const b = Object.keys(credentialEnv(engine, { username: "root", password: "p", database: "d" }));
  return [...new Set([...a, ...b])];
}

// Beyond the exact credential vars that credentialEnv() emits, each official image reads further env vars
// that DISABLE, RANDOMIZE, or re-source the managed credentials (so a stored password would no longer
// protect the DB, or the entrypoint would crash-loop). Users may not set these — rejected up front so the
// Tugra-managed credential always protects the database. Redis-family/libSQL carry auth via server args,
// not env, so they have nothing extra to block.
const AUTH_OVERRIDE_ENV: Record<DbEngine, readonly string[]> = {
  POSTGRES: ["POSTGRES_HOST_AUTH_METHOD", "POSTGRES_PASSWORD_FILE", "POSTGRES_USER_FILE", "POSTGRES_DB_FILE"],
  MYSQL: [
    "MYSQL_ALLOW_EMPTY_PASSWORD", "MYSQL_RANDOM_ROOT_PASSWORD", "MYSQL_ONETIME_PASSWORD", "MYSQL_ROOT_HOST",
    "MYSQL_ROOT_PASSWORD_FILE", "MYSQL_PASSWORD_FILE", "MYSQL_USER_FILE", "MYSQL_DATABASE_FILE",
  ],
  MARIADB: [
    // MariaDB's entrypoint honours both the MARIADB_* and the legacy MYSQL_* names.
    "MARIADB_ALLOW_EMPTY_ROOT_PASSWORD", "MARIADB_RANDOM_ROOT_PASSWORD", "MARIADB_ROOT_HOST",
    "MARIADB_ROOT_PASSWORD_FILE", "MARIADB_PASSWORD_FILE", "MARIADB_USER_FILE", "MARIADB_DATABASE_FILE",
    "MYSQL_ALLOW_EMPTY_PASSWORD", "MYSQL_RANDOM_ROOT_PASSWORD", "MYSQL_ROOT_HOST",
    "MYSQL_ROOT_PASSWORD_FILE", "MYSQL_PASSWORD_FILE", "MYSQL_USER_FILE", "MYSQL_DATABASE_FILE",
  ],
  MONGO: ["MONGO_INITDB_ROOT_USERNAME_FILE", "MONGO_INITDB_ROOT_PASSWORD_FILE"],
  CLICKHOUSE: ["CLICKHOUSE_SKIP_USER_SETUP", "CLICKHOUSE_USER_FILE", "CLICKHOUSE_PASSWORD_FILE", "CLICKHOUSE_PASSWORD_SHA256_HEX"],
  REDIS: [],
  KEYDB: [],
  DRAGONFLY: [],
  LIBSQL: [],
};

/**
 * Env var names a user may NOT set on a database: the engine's own credential vars (credentialEnv) plus the
 * image's auth-override vars. Enforced in DatabasesService.setEnv so a stored credential always protects the DB.
 */
export function reservedDbEnvKeys(engine: DbEngine): Set<string> {
  const creds = Object.keys(credentialEnv(engine, { username: "", password: "", database: "" }));
  return new Set([...creds, ...AUTH_OVERRIDE_ENV[engine]]);
}

/** Redis-family engines carry their password as a server arg; others return "". */
export function engineCommand(engine: DbEngine, creds: DbCredentials, opts: { configFile?: boolean; appendOnly?: boolean } = {}): string {
  // the append-only file is a command-line choice only without a config file (the file decides then)
  const aof = opts.appendOnly && !opts.configFile ? " --appendonly yes" : "";
  switch (engine) {
    case "REDIS":
      // The config file is the first argument (redis-server loads it, then applies the options that follow over it).
      return `redis-server ${opts.configFile ? `${REDIS_CONFIG_CONTAINER_PATH} ` : ""}--requirepass ${shq(creds.password)}${aof}`;
    case "KEYDB":
      return `keydb-server ${opts.configFile ? `${CONFIG_FILES.KEYDB!.containerPath} ` : ""}--requirepass ${shq(creds.password)}${aof}`;
    case "POSTGRES":
      // A custom postgresql.conf REPLACES the image's sample, which is the one that sets listen_addresses='*': without it the server
      // would listen on localhost only and no app could reach it. PGDATA (an env of the image) still names the data directory.
      return opts.configFile ? `-c config_file=${CONFIG_FILES.POSTGRES!.containerPath} -c ${shq("listen_addresses=*")}` : "";
    case "MONGO":
      // The image entrypoint reads the file itself (bindIp, auth) before it adds its own defaults.
      return opts.configFile ? `--config ${CONFIG_FILES.MONGO!.containerPath}` : "";
    case "DRAGONFLY":
      return `--requirepass ${shq(creds.password)}`; // image entrypoint is `dragonfly`
    default:
      return "";
  }
}

export interface ConnectionInfo {
  internalHost: string;
  port: number;
  username: string;
  password: string;
  database: string;
  uri: string;
}

/**
 * Build an engine-specific connection URI for a given host:port.
 * URL-encode credentials so an imported password containing `@ : / # %` etc. yields a valid
 * connection string (generated base64url creds are URL-safe, so this is a no-op for DBs created
 * by Tugra). IPv6 literals in `host` are bracketed; container names (the internal host) never
 * contain `:`, so that is a no-op for the internal URI.
 */
function buildUri(engine: DbEngine, host: string, port: number, creds: DbCredentials): string {
  const { scheme } = ENGINES[engine];
  const { username, password, database } = creds;
  const e = encodeURIComponent;
  const h = host.includes(":") ? `[${host}]` : host;
  const auth = username ? `${e(username)}:${e(password)}@` : `:${e(password)}@`;
  const redisFamily = engine === "REDIS" || engine === "KEYDB" || engine === "DRAGONFLY";
  if (engine === "LIBSQL") {
    // sqld speaks HTTP with no built-in auth in v1 — a plain host:port URL, no credentials.
    return `${scheme}://${h}:${port}`;
  }
  if (redisFamily) return `${scheme}://:${e(password)}@${h}:${port}`;
  if (engine === "MONGO") return `${scheme}://${auth}${h}:${port}`;
  return `${scheme}://${auth}${h}:${port}/${e(database)}`;
}

/** Connection details for apps on the same docker network (host = container name). */
export function connectionInfo(db: DbSpec): ConnectionInfo {
  const host = dbContainerName(db);
  const { username, password, database } = db.credentials;
  // The returned username/password/database fields stay RAW — only the `uri` is encoded.
  return { internalHost: host, port: db.port, username, password, database, uri: buildUri(db.engine, host, db.port, db.credentials) };
}

/**
 * Connection URI for reaching this DB from OUTSIDE Tugra's network — valid only when a public host
 * port is mapped (`hostPort`) and the server's public address is known. host = server public IP,
 * port = the mapped host port.
 */
export function publicConnectionUri(db: DbSpec, publicHost: string, hostPort: number): string {
  return buildUri(db.engine, publicHost, hostPort, db.credentials);
}

/** Shell that sets PGANON to the name of the volume mounted at the PostgreSQL parent directory of container `c` (empty when there is none). */
function pgAnonLookup(c: string): string {
  return `docker inspect -f '{{range .Mounts}}{{if eq .Destination "${PG_PARENT_MOUNT}"}}{{with index . "Name"}}{{.}}{{end}}{{end}}{{end}}' ${c} 2>/dev/null`;
}

/**
 * Recreate the container of a "legacy-anon" PostgreSQL 18+ database. Its cluster lives in the anonymous volume Docker created for the image's
 * VOLUME, and that volume is referenced by nothing but the container: removing the container first and failing to start the new one would leave it
 * dangling, and the next start would initialise an empty cluster beside it. So the old container is stopped and renamed aside, the new one is
 * started with the same anonymous volume, the old one is removed only once the new one is up, and a failed start puts the old container back.
 * An interrupted earlier recreate (the old container still named `<name>_prev`) is picked up first.
 */
function legacyAnonRecreate(name: string, runArgs: string): string[] {
  const prev = `${name}_prev`;
  return [
    `if ! docker inspect ${name} >/dev/null 2>&1 && docker inspect ${prev} >/dev/null 2>&1; then docker rename ${prev} ${name}; fi`,
    `docker rm -f ${prev} 2>/dev/null || true`,
    `PGANON=$(${pgAnonLookup(name)} || true)`,
    `if docker inspect ${name} >/dev/null 2>&1; then (docker stop -t 60 ${name} >/dev/null 2>&1 || docker kill ${name} >/dev/null 2>&1 || true); docker rename ${name} ${prev}; fi`,
    `${runArgs} || { RC=$?; docker rm -f ${name} 2>/dev/null || true; if docker inspect ${prev} >/dev/null 2>&1; then docker rename ${prev} ${name} && docker start ${name} >/dev/null 2>&1 || true; fi; exit $RC; }`,
    `docker rm -f ${prev} 2>/dev/null || true`,
  ];
}

export function buildDatabaseRunScript(db: DbSpec): string {
  const name = dbContainerName(db);
  const vol = dbVolumeName(db);
  const legacyAnon = db.engine === "POSTGRES" && db.pgLayout === "legacy-anon";
  const copyIsOwn = isForeignPrivate(db.image, db.foreignImageRepos) ? containerHasImage(name, db.image) : null;
  // User env FIRST, then credential env: later `-e` flags win in docker, so the managed credentials always
  // override a user var of the same name (defence-in-depth alongside the reserved-key reject in the service).
  const toEnvFlags = (env: Record<string, string>) =>
    Object.entries(env).map(([k, v]) => `-e ${shq(`${k}=${v}`)}`).join(" ");
  // What the source's container ran with (an in-place takeover): its command, env, user, health check and read-only mounts. The managed login still wins
  // (env set last, the redis family's password swapped in), Tugra's own command, config file and TLS wrapper do not apply: the recorded command is the command.
  const redisFamily = db.engine === "REDIS" || db.engine === "KEYDB" || db.engine === "DRAGONFLY";
  const spec = db.runSpec ? withManagedPassword(db.runSpec, redisFamily, db.credentials.password) : null;
  const userEnvFlags = db.env ? toEnvFlags(db.env) : "";
  const credEnvFlags = toEnvFlags(credentialEnv(db.engine, db.credentials));
  const portFlag = db.hostPort ? `-p ${db.hostPort}:${db.port}` : "";
  // Extra persistent volumes (name + path both charset-validated upstream: no ':' in path, derived volume
  // name, so the `-v name:path` grammar can't be broken).
  const extraVolFlags = (db.volumes ?? [])
    .map((v) => `-v ${dbExtraVolumeName(db, v.name)}:${v.path}`)
    .join(" ");
  // PITR (Postgres only): mount the host WAL spool and append the archive_mode args to the engine command.
  // When off, walFlag is "" (filtered) and command is unchanged → the script is byte-identical to today.
  const pitr = db.engine === "POSTGRES" && !!db.pitr;
  const walFlag = pitr ? `-v ${walHostDir(db.id)}:${WAL_CONTAINER_DIR}` : "";
  // PITR REPLAY (Postgres only): mount the staged-WAL dir read-only and append the recovery args. Mutually
  // exclusive with archiving (a recovering copy never archives). Absent → "" / unchanged → byte-identical.
  const recovery = db.engine === "POSTGRES" && db.recovery ? db.recovery : null;
  const recFlag = recovery ? `-v ${walRestoreHostDir(db.id)}:${WAL_RESTORE_CONTAINER_DIR}:ro` : "";
  const configFile = !spec && supportsConfigFile(db.engine) && !!db.configFile;
  const configDef = CONFIG_FILES[db.engine];
  const configFlag = configFile && configDef ? `-v ${dbConfigHostDir(db.id)}/${configDef.hostFile}:${configDef.containerPath}:ro` : "";
  const baseCommand = engineCommand(db.engine, db.credentials, { configFile, appendOnly: !!db.appendOnly });
  // PITR (MySQL / MariaDB): the binary log goes into the data volume, so nothing is mounted; only server arguments are added.
  const binlog = (db.engine === "MYSQL" || db.engine === "MARIADB") && !!db.pitr;
  const serverArgs = recovery
    ? [baseCommand, pgRecoveryArgs(recovery.targetTime)].filter(Boolean).join(" ")
    : pitr
      ? [baseCommand, pgArchiveArgs()].filter(Boolean).join(" ")
      : binlog
        ? binlogServerArgs()
        : baseCommand;
  // TLS (Postgres only): run the wrapper (`sh -c <wrapper> sh <server args>`); the stock entrypoint then starts the server with
  // the same args after ssl=on. Off → the command is exactly what it was.
  const ssl = !spec && db.engine === "POSTGRES" && !!db.ssl;
  const sslFlag = ssl ? `-v ${sslHostDir(db.id)}:${SSL_CONTAINER_SRC}:ro` : "";
  // PITR (MongoDB): a one-node replica set, started through a wrapper that installs its key file. Off → the command is what it was.
  const replSet = db.engine === "MONGO" && !!db.pitr && !spec;
  const replKeyFlag = replSet ? `-v ${mongoKeyHostDir(db.id)}:${MONGO_KEY_CONTAINER_SRC}:ro` : "";
  const extraCmd = recovery ? pgRecoveryArgs(recovery.targetTime) : pitr ? pgArchiveArgs() : binlog ? binlogServerArgs() : undefined;
  const specRun = spec ? runSpecArgs(spec, { extraCmd }) : null;
  const wrapper = ssl ? pgSslWrapper() : replSet ? mongoReplWrapper() : null;
  const command = specRun ? specRun.command.join(" ") : wrapper ? ["sh -c", shq(wrapper), "sh", serverArgs].filter(Boolean).join(" ") : serverArgs;

  // Optional resource limits + container health check (mirrors app deploys).
  const limitArgs: string[] = [];
  if (db.memoryMb) limitArgs.push(`--memory ${db.memoryMb}m`);
  if (db.cpus) limitArgs.push(`--cpus ${db.cpus}`);
  // a recorded spec carries the source's own check (or the image's): Tugra's check would replace it, so it is not added
  if (db.healthCmd && !spec) {
    limitArgs.push(
      `--health-cmd ${shq(db.healthCmd)}`,
      "--health-interval=30s",
      "--health-timeout=5s",
      "--health-retries=3",
      "--health-start-period=10s",
    );
  }

  // The names the source answered to (a Coolify resource uuid, say) stay valid for this container: published as aliases, each validated and quoted.
  const aliasFlags = (db.networkAliases ?? []).filter((a) => isDbNetworkAlias(a) || isFormerDbContainerName(a)).map((a) => `--network-alias ${shq(a)}`).join(" ");

  const runArgs = [
    "docker run -d",
    `--name ${name}`,
    "--restart unless-stopped",
    // Cap json-file logs so a chatty DB can't fill the host disk (~30MB/container); matches LOG_ROTATION_ARGS
    // in deploy-script.ts (kept inline here to keep this builder dependency-free).
    // A recorded spec with its own log driver (Coolify's fluentd log drain) runs with that one, and only its options.
    spec?.host?.log ? "" : "--log-driver json-file --log-opt max-size=10m --log-opt max-file=3",
    `--network ${DB_NET}`,
    // a database is never routed by the proxy, whatever labels a custom image carries
    "--label traefik.enable=false",
    aliasFlags,
    `-v ${vol}:${dataMountFor(db.engine, db.pgLayout)}`,
    legacyAnon ? `\${PGANON:+-v \${PGANON}:${PG_PARENT_MOUNT}}` : "",
    extraVolFlags,
    walFlag,
    recFlag,
    sslFlag,
    replKeyFlag,
    configFlag,
    limitArgs.join(" "),
    // the imported env first, then what the source's container ran with (its live env wins), then the managed login
    userEnvFlags,
    specRun ? specRun.flags.join(" ") : "",
    // no raw sockets in a database container (a forged address or an ARP reply on tugra-net); a source container that was run with the capability keeps it
    spec?.host?.capAdd?.some((c) => /^(CAP_)?(NET_RAW|ALL)$/i.test(c)) || spec?.host?.privileged ? "" : "--cap-drop NET_RAW",
    credEnvFlags,
    portFlag,
    shq(db.image),
    command,
  ]
    .filter(Boolean)
    .join(" ");

  return [
    "set -e",
    `docker network create ${DB_NET} 2>/dev/null || true`,
    // PITR: create the host WAL spool before the mount so the first archive attempt never fails on a missing
    // dir; tightened to 0700 (it holds raw WAL). postgres in the container runs as uid 999 and can't write
    // into a root-owned bind, so after the container is up we chown the mount to its runtime uid. Both lines
    // are emitted only when pitr is on, so the off-path script is byte-identical to today.
    ...(pitr ? [`mkdir -p ${walHostDir(db.id)} && chmod 700 ${walHostDir(db.id)}`] : []),
    ...(ssl ? [sslPrepareScript(db.id)] : []),
    ...(replSet ? [mongoKeyPrepareScript(db.id)] : []),
    ...(configFile ? [dbConfigPrepareScript(db.id, db.configFile!, db.engine)] : []),
    // an image pinned by digest is the same bytes wherever it comes from: when the box has it, nothing is asked of the registry (a rate limit or an
    // outage can then never fail a start, which matters most inside an in-place switch's downtime window). A tag is pulled as before, and a
    // registry that no longer serves it (or is down) does not stop a start of the image already on the server. A Tugra-owned local tag (the exact
    // image a takeover kept) is never pulled: it must be on the server.
    ...(/@sha256:[0-9a-f]{64}$/.test(db.image)
      ? [`if ! ${copyIsOwn ?? `docker image inspect ${shq(db.image)} >/dev/null 2>&1`}; then`, ...pullOrLocalSteps(db.image, { copyIsOwn }).map((l) => `  ${l}`), "fi"]
      : pullOrLocalSteps(db.image, { copyIsOwn })),
    ...(legacyAnon ? legacyAnonRecreate(name, runArgs) : [`docker rm -f ${name} 2>/dev/null || true`, runArgs]),
    ...(pitr ? [`docker exec -u root ${name} chown postgres:postgres ${WAL_CONTAINER_DIR}`] : []),
    `docker ps --filter name=${name} --format '{{.Status}}'`,
  ].join("\n");
}

/** Stop the container. `graceSec` (opt-in) gives Postgres a longer shutdown grace (`docker stop -t N`) so a PITR
 *  enable/disable recreate flushes + archives cleanly instead of being SIGKILLed by the run script's `docker rm -f`
 *  into crash recovery; the default output is byte-identical to before. */
export function buildDbStopScript(db: { id: string }, opts: { graceSec?: number; strict?: boolean } = {}): string {
  const t = opts.graceSec && opts.graceSec > 0 ? ` -t ${Math.floor(opts.graceSec)}` : "";
  // strict: surface docker stop's real exit code (no `|| true`) — the PITR disable must KNOW the archiving
  // container is down before it trusts a "spool drained" reading. Default stays byte-identical.
  if (opts.strict) return `docker stop${t} ${dbContainerName(db)} 2>&1`;
  return `docker stop${t} ${dbContainerName(db)} 2>/dev/null || true`;
}

export type DbResetResult = "done" | "linked" | "shared" | "unsure" | "failed";
const RESET = "TUGRA_DB_RESET";

/**
 * Erase a database's data: its container and its data volume, nothing else (extra volumes, backups and the custom config stay). Every check runs
 * before anything is removed: a volume that is an alias of another one (a database taken over in place) would come back with the same data, and
 * a volume another container or volume uses is not this database's alone. `done` is printed only once the volume is proven gone.
 */
export function buildDbResetScript(db: { id: string }): string {
  const name = dbContainerName(db);
  const vol = dbVolumeName(db);
  const say = (r: DbResetResult) => `{ echo "${RESET} ${r}"; exit 0; }`;
  return [
    `A=$(docker volume ls -q) || ${say("unsure")}`,
    `if printf '%s\n' "$A" | grep -Fxq -- ${vol}; then`,
    `  D=$(docker volume inspect -f '{{index .Options "device"}}' ${vol}) || ${say("unsure")}`,
    `  case "$D" in ""|"<no value>") ;; *) ${say("linked")};; esac`,
    // another volume can be an alias of this one's folder
    `  M=$(docker volume inspect -f '{{.Mountpoint}}' ${vol}) || ${say("unsure")}`,
    `  P=$(docker volume inspect -f '{{index .Options "device"}}' $A) || ${say("unsure")}`,
    `  M=\${M%/_data}; case "$M" in /*) if printf '%s\\n' "$P" | { while IFS= read -r p; do case "$p" in "$M"|"$M"/*) exit 0;; esac; done; exit 1; }; then ${say("shared")}; fi;; esac`,
    `  U=$(docker ps -a --filter volume=${vol} --format '{{.Names}}') || ${say("unsure")}`,
    `  printf '%s\n' "$U" | grep -v '^$' | grep -Fxvq -- ${name} && ${say("shared")}`,
    `fi`,
    `docker rm -f ${name} >/dev/null 2>&1`,
    `docker volume rm ${vol} >/dev/null 2>&1`,
    `A=$(docker volume ls -q) || ${say("failed")}`,
    `if printf '%s\n' "$A" | grep -Fxq -- ${vol}; then echo "${RESET} failed"; else echo "${RESET} done"; fi`,
  ].join("\n");
}

export function parseDbReset(output: string): DbResetResult {
  const m = new RegExp(`^${RESET} (done|linked|shared|unsure|failed)\\r?$`, "m").exec(output);
  return m ? (m[1] as DbResetResult) : "failed";
}

/** Destroy: remove the container AND its volumes (the data is intentionally dropped). */
export function buildDbRemoveScript(
  db: { id: string; volumes?: DbVolume[] | null },
  opts: { keepVolume?: boolean; walSpool?: boolean; walRestore?: boolean; ssl?: boolean; legacyAnon?: boolean; configFile?: boolean; replKey?: boolean } = {},
): string {
  const lines: string[] = [];
  // legacyAnon: the cluster of a PG >= 18 database created before the parent mount lives in an anonymous volume that only the container
  // references (`docker rm -f` leaves it behind, so the full data copy would outlive the delete). Read its name BEFORE the container goes
  // and drop it with the data volume. Only a Docker-generated name (64 hex characters) is ever removed, never a volume somebody named.
  if (opts.legacyAnon) lines.push(`PGANON=$(${pgAnonLookup(dbContainerName(db))} || true)`);
  lines.push(`docker rm -f ${dbContainerName(db)} 2>/dev/null || true`);
  // keepVolume: leave the data volume on the host (recreate the DB over it later, or copy it off). Default
  // removes it — a deleted database frees its disk, as before. Extra named volumes are dropped the same way
  // so a deleted database never orphans them.
  if (!opts.keepVolume) {
    if (opts.legacyAnon) lines.push(`case "$PGANON" in *[!0-9a-f]*|"") ;; *) [ "\${#PGANON}" -eq 64 ] && docker volume rm "$PGANON" 2>/dev/null || true ;; esac`);
    lines.push(`docker volume rm ${dbVolumeName(db)} 2>/dev/null || true`);
    for (const v of db.volumes ?? []) lines.push(`docker volume rm ${dbExtraVolumeName(db, v.name)} 2>/dev/null || true`);
  }
  // walSpool: this DB had PITR on, so its host WAL spool must be reclaimed too (idempotent; the dir holds raw
  // WAL, not the data dir). Only emitted when the caller opts in — every current caller omits it, so the
  // script stays byte-identical until the PITR enable path (next slice) starts passing it on destroy.
  if (opts.walSpool && !opts.keepVolume) lines.push(`rm -rf ${walHostDir(db.id)} 2>/dev/null || true`);
  // walRestore: a PITR replay target's staged-WAL dir (only ever exists for such a target). Opt-in, so every
  // other remove script stays byte-identical.
  if (opts.walRestore) lines.push(`rm -rf ${walRestoreHostDir(db.id)} 2>/dev/null || true`);
  // ssl: this DB served TLS, so its self-signed pair on the host goes with it (opt-in, like the WAL dirs).
  if (opts.ssl && !opts.keepVolume) lines.push(`rm -rf ${sslHostDir(db.id)} 2>/dev/null || true`);
  // replKey: the key file of the replica set a MongoDB database had with point-in-time recovery on (opt-in).
  if (opts.replKey && !opts.keepVolume) lines.push(`rm -rf ${mongoKeyHostDir(db.id)} 2>/dev/null || true`);
  // configFile: the host copy of its custom config goes with it (opt-in; it is rewritten at every provision, so keeping the volume loses nothing).
  if (opts.configFile) lines.push(`rm -rf ${dbConfigHostDir(db.id)} 2>/dev/null || true`);
  return lines.join("\n");
}
