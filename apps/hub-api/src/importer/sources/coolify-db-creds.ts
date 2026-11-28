/**
 * The login a Coolify database was created with, from what its API row (and, for the Redis family, its environment rows) say. Pure: both
 * Coolify sources (the REST API with a `read:sensitive` token, the agent read with the owner's consent) feed it the same two reads, so the
 * login comes out of one function whichever way it was read.
 *
 * Why: a move keeps the data, and the data only knows this login. Tugra's own database record must start with it (and the apps keep the
 * credentials they have). The values here live in memory only and go to the encrypted credential store of the database: never to a message,
 * a log, an audit row or a task result.
 */
import type { FetchedDbCredentials } from "../import-source";
import type { TugraDbEngine } from "../foreign-fleet";
import type { CoolifyDatabase, CoolifyEnv } from "./coolify-map";

const nz = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const envValue = (e: CoolifyEnv): string | undefined => nz(e.real_value) ?? nz(e.value);
/** The value of the first env row with this key (preview twins skipped). */
function envOf(envs: readonly CoolifyEnv[] | undefined, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const row = (envs ?? []).find((e) => e && e.key === k && e.is_preview !== true && envValue(e) !== undefined);
    if (row) return envValue(row);
  }
  return undefined;
}

/** Whether this engine keeps its password in the database's environment rows (a standalone Redis) and so needs them read too. */
export const dbLoginNeedsEnvs = (engine: TugraDbEngine | "UNKNOWN"): boolean => engine === "REDIS" || engine === "KEYDB" || engine === "DRAGONFLY";

/**
 * `undefined` when the engine has no login to carry or the password is not there (a plain token, no consent, not readable): the caller
 * then refuses the database, it never mints another one.
 */
export function coolifyDbLogin(db: CoolifyDatabase, engine: TugraDbEngine | "UNKNOWN", envs?: readonly CoolifyEnv[]): FetchedDbCredentials | undefined {
  switch (engine) {
    case "POSTGRES": {
      const password = nz(db.postgres_password);
      return password ? { user: nz(db.postgres_user), password, database: nz(db.postgres_db) } : undefined;
    }
    case "MYSQL": {
      const password = nz(db.mysql_password);
      const root = nz(db.mysql_root_password);
      if (!password && !root) return undefined;
      return { user: nz(db.mysql_user), password: password ?? root, database: nz(db.mysql_database), ...(root && root !== (password ?? root) ? { rootPassword: root } : {}) };
    }
    case "MARIADB": {
      const password = nz(db.mariadb_password);
      const root = nz(db.mariadb_root_password);
      if (!password && !root) return undefined;
      return { user: nz(db.mariadb_user), password: password ?? root, database: nz(db.mariadb_database), ...(root && root !== (password ?? root) ? { rootPassword: root } : {}) };
    }
    case "MONGO": {
      const password = nz(db.mongo_initdb_root_password);
      return password ? { user: nz(db.mongo_initdb_root_username), password, database: nz(db.mongo_initdb_database) } : undefined;
    }
    case "CLICKHOUSE": {
      const password = nz(db.clickhouse_admin_password);
      return password ? { user: nz(db.clickhouse_admin_user), password, database: nz(db.clickhouse_db) } : undefined;
    }
    case "KEYDB": {
      const password = nz(db.keydb_password) ?? envOf(envs, "KEYDB_PASSWORD", "REDIS_PASSWORD");
      return password ? { password } : undefined;
    }
    case "DRAGONFLY": {
      const password = nz(db.dragonfly_password) ?? envOf(envs, "DRAGONFLY_PASSWORD", "DFLY_requirepass", "REDIS_PASSWORD");
      return password ? { password } : undefined;
    }
    case "REDIS": {
      const password = nz(db.redis_password) ?? envOf(envs, "REDIS_PASSWORD");
      return password ? { password } : undefined;
    }
    default:
      return undefined;
  }
}
