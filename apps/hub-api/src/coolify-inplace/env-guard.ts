/**
 * The environment guard of the in-place takeover as pure logic: which variables of an imported app may differ from the same variable of the app's own
 * Coolify container, and which may not. One project's values must never reach another app, so a value is judged by what it NAMES:
 *  - it names a Tugra resource of THIS takeover (a database, a service, an app: `tugra_db_<id>`, a service alias): the one allowed difference (the env
 *    remap put it there),
 *  - it names a host of another resource (a Coolify uuid that no item of this takeover owns, another Tugra resource): foreign, never kept,
 *  - it equals the value another app's Coolify container holds under the same name: foreign.
 * Only NAMES leave this file.
 */
import { uuidHostsOf } from "../importer/env-rewrite";

/** What belongs to this takeover: the Tugra host names (and aliases) of its resources and Coolify's uuid of each item. */
export interface OwnScope {
  hosts: readonly string[];
  uuids: readonly string[];
}

/** A Tugra container name of some resource (an app's `tugra_<id>`, a database's `tugra_db_<id>`), whoever's it is. */
const TUGRA_HOST_RE = /^tugra_(?:db_)?[a-z0-9]{16,}$/;
const TOKEN_SPLIT = /[^A-Za-z0-9_.-]+/;

const tokens = (value: string): string[] => value.split(TOKEN_SPLIT).filter((t) => t.length > 0);

/** Does the value name one of these hosts as a whole name (a URL's host, `host:port`, a `host=` pair, the bare value)? */
export function namesHost(value: string, hosts: readonly string[]): boolean {
  const want = new Set(hosts.filter((h) => h.length > 0).map((h) => h.toLowerCase()));
  return want.size > 0 && tokens(value).some((t) => want.has(t.toLowerCase()));
}

const ownsUuid = (host: string, uuids: readonly string[]): boolean => uuids.some((u) => u.length > 0 && (host === u || host.endsWith(`-${u}`)));

/**
 * Hosts a value names that belong to no resource of this takeover: a Coolify uuid host (another project's database, a resource that is not part of
 * the move) and a Tugra container name of another resource. Never kept, never carried over: the caller blocks. Returns the hosts; callers name KEYS only.
 */
export function foreignHostsIn(key: string, value: string, scope: OwnScope): string[] {
  const out = new Set(uuidHostsOf(key, value).filter((h) => !ownsUuid(h, scope.uuids)));
  const own = new Set(scope.hosts.map((h) => h.toLowerCase()));
  for (const t of tokens(value)) if (TUGRA_HOST_RE.test(t) && !own.has(t.toLowerCase())) out.add(t);
  return [...out];
}
