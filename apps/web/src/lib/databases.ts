import { statusLabel } from "./status";
import type { DbEngine, DbStatus } from "./types";
import { fromZonedInputValue, toZonedInputValue } from "./time-zone";

/** Transitional states: the resource is on its way to RUNNING (or has never been provisioned). */
export function isDbTransitional(s: DbStatus | string): boolean {
  return s === "NEW" || s === "PROVISIONING" || s === "STARTING";
}

export function dbColor(s: DbStatus | string): string {
  if (s === "RUNNING") return "var(--c-g)";
  if (s === "FAILED") return "var(--c-r)";
  if (s === "STOPPED") return "var(--c-am)";
  if (s === "NEW") return "var(--c-tx3)"; // never started: nothing is under way
  if (isDbTransitional(s)) return "var(--c-run)"; // callers add a pulse while transitional
  return "var(--c-tx3)";
}

/** NEW is a database that was created, cloned or imported and never started: "New" would read as if it had just come up. */
export function dbStatusLabel(t: (key: string) => string, s: DbStatus | string): string {
  return s === "NEW" ? t("databases.notStarted") : statusLabel(t, s);
}

const LABELS: Record<DbEngine, string> = {
  POSTGRES: "PostgreSQL",
  MYSQL: "MySQL",
  REDIS: "Redis",
  MONGO: "MongoDB",
  MARIADB: "MariaDB",
  KEYDB: "KeyDB",
  DRAGONFLY: "Dragonfly",
  CLICKHOUSE: "ClickHouse",
  LIBSQL: "libSQL",
};

export function engineLabel(engine: DbEngine): string {
  return LABELS[engine];
}

const PORTS: Record<DbEngine, number> = {
  POSTGRES: 5432,
  MYSQL: 3306,
  REDIS: 6379,
  MONGO: 27017,
  MARIADB: 3306,
  KEYDB: 6379,
  DRAGONFLY: 6379,
  CLICKHOUSE: 9000,
  LIBSQL: 8080,
};

export function defaultPort(engine: DbEngine): number {
  return PORTS[engine];
}

/** Curated image versions per engine (first = default). User can still pick "custom". */
const VERSIONS: Record<DbEngine, string[]> = {
  POSTGRES: ["17", "16", "15", "14"],
  MYSQL: ["9", "8.4", "8.0"],
  MARIADB: ["11", "10.11"],
  MONGO: ["8", "7", "6"],
  REDIS: ["7.4", "7.2", "7.0"],
  KEYDB: ["latest"],
  DRAGONFLY: ["latest"],
  CLICKHOUSE: ["24", "latest"],
  LIBSQL: ["latest"],
};

export function engineVersions(engine: DbEngine): string[] {
  return VERSIONS[engine];
}

/** Mirrors the hub's supportsBackup — every engine now has a dump/restore pipeline
 *  (incl. Dragonfly `SAVE RDB`/`DFLY LOAD` and ClickHouse `BACKUP … TO File`/`RESTORE`). */
export function engineSupportsBackup(engine: DbEngine): boolean {
  // libSQL has no dump/restore pipeline (its SQLite file is captured by volume backups) — mirror the hub.
  return engine !== "LIBSQL";
}

/** PITR switch state derived from the two row fields (mirrors the hub's state machine: no stamp = still arming). */
export function pitrState(db: { pitrEnabled: boolean; pitrEnabledAt: string | null }): "OFF" | "ARMING" | "ACTIVE" {
  if (!db.pitrEnabled) return "OFF";
  return db.pitrEnabledAt ? "ACTIVE" : "ARMING";
}

/** MySQL and MariaDB recover from the binary log, Postgres from its WAL: the texts differ. */
export function pitrUsesBinlog(engine: DbEngine): boolean {
  return engine === "MYSQL" || engine === "MARIADB";
}

/** Which wording the recovery texts take: none for Postgres (WAL), else the binary log or the oplog. */
export function pitrTextSuffix(engine: DbEngine): "" | "Binlog" | "Oplog" {
  return engine === "MONGO" ? "Oplog" : pitrUsesBinlog(engine) ? "Binlog" : "";
}

/** Only a Postgres, MySQL, MariaDB or MongoDB database that supports backups can have PITR at all. */
export function pitrAvailable(db: { engine: DbEngine; backupSupported: boolean }): boolean {
  return (db.engine === "POSTGRES" || db.engine === "MONGO" || pitrUsesBinlog(db.engine)) && db.backupSupported;
}

/** A Date as the `YYYY-MM-DDTHH:mm:ss` string a `<input type="datetime-local" step="1">` holds, on the panel's time zone's clock. */
export function toDatetimeLocal(d: Date, zone?: string): string {
  return toZonedInputValue(d, zone, { seconds: true });
}

/** The input's string (wall time in the panel's time zone) back to a Date (null when empty/invalid). */
export function fromDatetimeLocal(s: string, zone?: string): Date | null {
  if (!s) return null;
  const d = fromZonedInputValue(s, zone);
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

/** How far before the window's upper bound the picker defaults to: the very end is the moment most likely to have
 *  no committed change after it (the hub then fails the restore), so start a little earlier. */
export const PITR_DEFAULT_MARGIN_MS = 60_000;

/** Picker bounds + a sensible default from the recoverable window. The picker has second precision, so `min` is
 *  rounded UP to the next whole second (a floored min would offer an instant just before the real earliest, which
 *  the hub rejects) while `max` is floored (always inside). Null when the window is empty/inverted — the caller
 *  disables the picker and shows the window's reason. */
export function pitrPickerBounds(w: { earliest: string | null; latest: string | null }): { min: string; max: string; initial: string } | null {
  if (!w.earliest || !w.latest) return null;
  const earliest = new Date(w.earliest);
  const latest = new Date(w.latest);
  if (Number.isNaN(earliest.getTime()) || Number.isNaN(latest.getTime()) || latest < earliest) return null;
  const minDate = new Date(Math.ceil(earliest.getTime() / 1000) * 1000);
  const maxDate = new Date(Math.floor(latest.getTime() / 1000) * 1000);
  if (maxDate < minDate) return null; // a sub-second window has no whole-second instant inside it
  const initialDate = new Date(Math.max(minDate.getTime(), maxDate.getTime() - PITR_DEFAULT_MARGIN_MS));
  return { min: toDatetimeLocal(minDate), max: toDatetimeLocal(maxDate), initial: toDatetimeLocal(initialDate) };
}

/** Where each engine reads its custom config file inside the container (mirrors the hub), with the hint key shown under the field. */
export const DB_CONFIG_FILES: Record<string, { path: string; hint: "Postgres" | "Mysql" | "Mongo" | "Redis" }> = {
  POSTGRES: { path: "/etc/postgresql/postgresql.conf", hint: "Postgres" },
  MYSQL: { path: "/etc/mysql/conf.d/tugra-custom.cnf", hint: "Mysql" },
  MARIADB: { path: "/etc/mysql/conf.d/tugra-custom.cnf", hint: "Mysql" },
  MONGO: { path: "/etc/mongo/mongod.conf", hint: "Mongo" },
  REDIS: { path: "/usr/local/etc/redis/redis.conf", hint: "Redis" },
  KEYDB: { path: "/etc/keydb/keydb.conf", hint: "Redis" },
};

/** The hub's cap on a config file (bytes). */
export const DB_CONFIG_MAX_BYTES = 64 * 1024;
