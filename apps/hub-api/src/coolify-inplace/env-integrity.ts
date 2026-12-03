/**
 * The integrity check of an imported app's environment against its own Coolify container (see {@link classifyEnv}): by salted hash, with the exact
 * values read in memory where a hash cannot judge. Only NAMES and classes leave this file.
 */
import { ENV_NEVER, KEY_RE, envEntryHash, type AppRuntime } from "./app-runtime";
import { CARRY_ENV_NAMES } from "../deploy/run-carry";
import { foreignHostsIn, isTugraName, namesHost, namesSameResources, ownHostsIn, type OwnScope } from "./env-guard";
import type { EnvIntegrityClass, EnvIntegrityKey } from "@tugra/shared";

/** The keys of Coolify's container the app's record is judged on: its own variables, not the ones the run itself decides or the carry brings. */
const judged = (k: string, skip: ReadonlySet<string>): boolean => KEY_RE.test(k) && !ENV_NEVER.has(k) && !CARRY_ENV_NAMES.includes(k) && !skip.has(k);

const keyOf = (e: string): string => e.slice(0, e.indexOf("="));
const hashOf = (e: string): string => e.slice(e.indexOf("=") + 3);

/** The names of Coolify's variables whose value in the Tugra record differs by hash (a value the hash cannot judge, such as one with a quote, is listed too: the caller compares it exactly). */
export function hashDiffering(coolify: AppRuntime, tugraEnv: Readonly<Record<string, string>>, salt: string, skip: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (const e of coolify.spec.env) {
    const k = keyOf(e);
    if (!judged(k, skip) || !Object.prototype.hasOwnProperty.call(tugraEnv, k)) continue;
    if (envEntryHash(salt, k, tugraEnv[k]) !== hashOf(e)) out.push(k);
  }
  return out;
}

/** Does another app's Coolify container hold this very value under this name? By salted hash (one salt for every container of the read). */
function equalsOther(k: string, tv: string, salt: string, others: readonly AppRuntime[]): boolean {
  const want = `${k}=h:${envEntryHash(salt, k, tv)}`;
  return others.some((o) => o.spec.env.includes(want));
}

export interface ClassifyInput {
  coolify: AppRuntime;
  /** The app's Tugra record (name -> value), in memory only. */
  tugra: Readonly<Record<string, string>>;
  salt: string;
  /** The OTHER apps' Coolify containers on the same box, read with the same salt. */
  others: readonly AppRuntime[];
  scope: OwnScope;
  /** The exact value of Coolify's container for the names {@link hashDiffering} listed (read in memory; at least those with a quote and those naming an own host): a hash that only the quoting made differ is not a difference, and a host is judged against it. */
  exact: ReadonlyMap<string, string>;
  skip?: ReadonlySet<string>;
}

/**
 * Every variable of the app's Coolify container that differs from the Tugra record, with why, by name: `carried_missing` (the record lacks it),
 * `foreign` (names another resource's host, or equals another app's value), `expected` (names this takeover's own Tugra resource) or `other`. A
 * variable only the Tugra record has is listed only when another app's container holds that very value (a clone's leftover): `foreign`.
 */
export function classifyEnv(i: ClassifyInput): EnvIntegrityKey[] {
  const skip = i.skip ?? new Set<string>();
  const out: EnvIntegrityKey[] = [];
  const seen = new Set<string>();
  const add = (name: string, cls: EnvIntegrityClass): void => {
    out.push({ name, class: cls });
  };
  for (const e of i.coolify.spec.env) {
    const k = keyOf(e);
    if (!judged(k, skip)) continue;
    seen.add(k);
    if (!Object.prototype.hasOwnProperty.call(i.tugra, k)) {
      add(k, "carried_missing");
      continue;
    }
    const tv = i.tugra[k];
    if (envEntryHash(i.salt, k, tv) === hashOf(e)) continue;
    const cv = i.exact.get(k);
    if (cv !== undefined && cv === tv) continue;
    if (foreignHostsIn(k, tv, i.scope).length > 0 || equalsOther(k, tv, i.salt, i.others)) add(k, "foreign");
    else if (namesHost(tv, i.scope.hosts)) {
      // a host of this move's own: expected only when Coolify's own value for THIS app names the same resource; one it does not name is a neighbour's
      if (cv !== undefined && namesSameResources(cv, tv, i.scope)) add(k, "expected");
      else if (cv !== undefined && ownHostsIn(tv, i.scope.hosts).some(isTugraName)) add(k, "foreign");
      else add(k, "other");
    } else add(k, "other");
  }
  // a name only the record holds is a clone's leftover when another app's container holds that very value; one the image Coolify runs bakes with the
  // same value is the app's own (the spec leaves out what the container holds unchanged from its image: `HOST=0.0.0.0` built in, shared by every app)
  const baked = new Set(i.coolify.baked ?? []);
  for (const k of Object.keys(i.tugra)) {
    if (seen.has(k) || !judged(k, skip) || baked.has(`${k}=h:${envEntryHash(i.salt, k, i.tugra[k])}`)) continue;
    if (equalsOther(k, i.tugra[k], i.salt, i.others)) add(k, "foreign");
  }
  // an empty value is reported even when it matches Coolify's: the app runs with a blank secret or URL that nobody noticed (DeclareAll, 3 Dec 2026)
  const listed = new Set(out.map((o) => o.name));
  for (const [k, v] of Object.entries(i.tugra)) if (!listed.has(k) && judged(k, skip) && v.trim() === "") add(k, "empty");
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
