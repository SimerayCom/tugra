import type { DbEngine } from "../databases/database-script";

/**
 * DB<->App linking policy (pure, no I/O — unit-tested in isolation).
 *
 * v1 is INTERNAL-only: a link injects the database's node-local (tugra-net) connection URI into the
 * app's runtime env. That bridge only resolves for an app with no custom --network that the platform can
 * join to it, co-located on the SAME server as the database: a classic app (joined at `docker run`) or a
 * compose app Tugra manages (its containers are joined after `up`, see deploy/compose-db-network.ts: the
 * tenant compose never names the network). Every other topology (swarm/cluster, an adopted Coolify stack,
 * a custom network, or a different server) is refused at link time with a reason — never a silently dead link.
 * Public / cross-server linking is a later, explicit opt-in (it would send credentials in clear text).
 */

export type LinkRouteReason = "swarm-app" | "compose-adopted" | "custom-network" | "cross-server";

export interface LinkRoute {
  route: "internal" | null;
  reason?: LinkRouteReason;
}

export interface LinkRouteApp {
  clusterId: string | null;
  source: string; // "IMAGE" | "GIT" | "COMPOSE"
  serverId: string;
  /** Whether the app's docker options declare a custom --network (computed by the caller via hasNetworkOpt). */
  hasCustomNetwork: boolean;
  /** A compose app adopted in place from a Coolify stack: its files and networks stay as Coolify wrote them until it is taken over. */
  composeAdopted?: boolean;
}

/** Decide whether an app can receive this database's internal URI, and why not when it can't. */
export function linkRoute(app: LinkRouteApp, db: { serverId: string }): LinkRoute {
  if (app.clusterId) return { route: null, reason: "swarm-app" };
  if (app.source === "COMPOSE" && app.composeAdopted) return { route: null, reason: "compose-adopted" };
  if (app.hasCustomNetwork) return { route: null, reason: "custom-network" };
  if (app.serverId !== db.serverId) return { route: null, reason: "cross-server" };
  return { route: "internal" };
}

/** Human-facing explanation for an ineligible link (used in API errors + the web picker). */
export function linkRouteReasonText(reason: LinkRouteReason): string {
  switch (reason) {
    case "swarm-app":
      return "a swarm/cluster app deploys on the overlay and can't reach a node-local database by name";
    case "compose-adopted":
      return "this stack is still adopted from Coolify (its files and networks stay as they are) — take it over first, then link the database";
    case "custom-network":
      return "remove the --network flag from this app's docker options before linking a database";
    case "cross-server":
      return "the database is on a different server — same-server linking only in this version";
  }
}

const DEFAULT_ENV_VAR: Record<DbEngine, string> = {
  POSTGRES: "DATABASE_URL",
  MYSQL: "DATABASE_URL",
  MARIADB: "DATABASE_URL",
  REDIS: "REDIS_URL",
  KEYDB: "REDIS_URL",
  DRAGONFLY: "REDIS_URL",
  MONGO: "MONGO_URL",
  CLICKHOUSE: "CLICKHOUSE_URL",
  LIBSQL: "DATABASE_URL",
};

/** The conventional env var name an engine's connection URI is injected under, unless overridden. */
export function defaultEnvVar(engine: DbEngine): string {
  return DEFAULT_ENV_VAR[engine] ?? "DATABASE_URL";
}

/** An env-var-safe prefix derived from a database name (UPPER_SNAKE, never leading with a digit). */
export function envSlug(name: string): string {
  const s = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!s) return "DB";
  return /^[0-9]/.test(s) ? `DB_${s}` : s;
}

/** The fallback env var for a second link whose engine default is already taken: `<SLUG>_<DEFAULT>`. */
export function derivedEnvVar(name: string, engine: DbEngine): string {
  return `${envSlug(name)}_${defaultEnvVar(engine)}`;
}

const REDIS_FAMILY: ReadonlySet<DbEngine> = new Set<DbEngine>(["REDIS", "KEYDB", "DRAGONFLY"]);
/** The highest logical database number a link accepts: what the column holds (a server's `databases` setting is 16 by default and may be raised far past that). */
export const MAX_REDIS_DB_INDEX = 2_147_483_647;

/** Whether the engine's connection string can name a logical database (`redis://host:port/3`). */
export const supportsDbIndex = (engine: string): boolean => REDIS_FAMILY.has(engine as DbEngine);

/**
 * The connection URI with the logical database an app uses (`/3`). The URI a database builds has no path; a link that remembers the
 * number puts it back, so rewriting the string for another server (a project move) never sends the app to database 0.
 */
export function withRedisDbIndex(engine: string, uri: string, dbIndex: number | null | undefined): string {
  if (!supportsDbIndex(engine) || !dbIndex || dbIndex < 1) return uri;
  return `${uri.replace(/\/\d*$/, "")}/${dbIndex}`;
}

const REDIS_URI = /^rediss?:\/\/[^/?#]*(?:\/([^?#]*))?(?:\?([^#]*))?(?:#.*)?$/i;
type NamedDb = { kind: "none" } | { kind: "raw"; raw: string } | { kind: "undetermined" };
/** What a connection string says about its database: the path (`/3`), the `?db=3` parameter (when the path is empty), neither, or something that cannot be read. */
function namedDb(value: string): NamedDb {
  const m = REDIS_URI.exec(value.trim());
  if (!m) return { kind: "undetermined" }; // not a Redis address: nothing can be said about its database
  const path = m[1] ?? "";
  const param = (m[2] ?? "").split("&").find((p) => p.startsWith("db="))?.slice(3) ?? "";
  if (path !== "" && param !== "" && path !== param) return { kind: "undetermined" }; // the path and the query disagree
  const raw = path !== "" ? path : param;
  return raw === "" ? { kind: "none" } : { kind: "raw", raw };
}

/** The logical database a connection string names: `redis://:pw@host:6379/3` or `...?db=3`; null for none (database 0) or a value that is not a number a link can keep. */
export function redisDbIndexOf(value: string): number | null {
  const n = namedDb(value);
  if (n.kind !== "raw" || !/^\d{1,10}$/.test(n.raw)) return null;
  const idx = Number(n.raw);
  return idx >= 1 && idx <= MAX_REDIS_DB_INDEX ? idx : null;
}

/**
 * The database a string names cannot be determined or kept (a path that is not a number, a number past what the column holds, a path and a query
 * that disagree, a value that is not a Redis address): adopting it would lose where the app's data is, so the variable is left alone.
 */
export function redisDbIndexUnkeepable(value: string): boolean {
  const n = namedDb(value);
  if (n.kind === "undetermined") return true;
  if (n.kind === "none") return false;
  return !/^\d{1,10}$/.test(n.raw) || Number(n.raw) > MAX_REDIS_DB_INDEX;
}
