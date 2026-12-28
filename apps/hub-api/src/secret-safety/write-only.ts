/**
 * Write-only variables: a value that deploys use and nobody gets back. PURE (no Prisma, no Nest). The stored value stays where every deploy
 * path reads it; what changes is what leaves the hub: the variable is named, its value is not.
 */
import { ENV_KEY_DENY } from "../common/env-key";
import { MASK, maskLogText, maskableValues, urlPasswords } from "../applications/log-mask";

export type Env = Record<string, string>;

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** The variables of `env` a caller may see, and the names of those it may not. */
export function visibleEnv(env: Env, writeOnly: Iterable<string>): { env: Env; writeOnly: string[] } {
  const hidden = new Set(writeOnly);
  const out: Env = {};
  const names: string[] = [];
  for (const k of Object.keys(env)) {
    if (hidden.has(k)) names.push(k);
    else out[k] = env[k];
  }
  return { env: out, writeOnly: names.sort() };
}

export interface EnvWrite {
  /** The full set of the variables the caller can see, as always. */
  env: Env;
  /** Which of the variables in `env` become write-only. Omitted: a variable that was write-only stays so. */
  writeOnly?: readonly string[];
  /** Write-only variables to delete. Leaving one out of `env` does not delete it: a client that never saw it leaves it out too. */
  remove?: readonly string[];
}

export interface EnvWriteResult {
  /** Everything to store. */
  env: Env;
  writeOnly: string[];
  /** Write-only variables that were not sent and keep their stored value. */
  kept: string[];
}

/** A request that names a variable it cannot mean. The message names variables, never values. */
export class EnvWriteError extends Error {}

/**
 * What a full write from outside means for the variables the caller could not see. An older client sends every variable it got back and drops
 * nothing knowingly, so a write-only variable missing from `env` keeps its value; only `remove` deletes it. A write-only variable becomes
 * readable only together with a new value, sent in `env` without its name in `writeOnly`: its stored value never comes back.
 */
export function mergeEnvWrite(stored: { env: Env; writeOnly: readonly string[] }, w: EnvWrite): EnvWriteResult {
  const hidden = new Set(stored.writeOnly.filter((k) => own(stored.env, k)));
  const remove = new Set(w.remove ?? []);
  for (const k of remove) if (own(w.env, k)) throw new EnvWriteError(`variable ${k} is both set and removed`);
  const kept = [...hidden].filter((k) => !own(w.env, k) && !remove.has(k)).sort();
  for (const k of w.writeOnly ?? []) {
    if (!own(w.env, k) && !hidden.has(k)) throw new EnvWriteError(`variable ${k} is marked write-only but is not in the environment`);
  }
  const env: Env = {};
  // the stored order first, so that a write that changes nothing stores the same text
  for (const k of Object.keys(stored.env)) if (own(w.env, k) || kept.includes(k)) env[k] = own(w.env, k) ? w.env[k] : stored.env[k];
  for (const k of Object.keys(w.env)) if (!own(env, k)) env[k] = w.env[k];
  const marked = w.writeOnly ? new Set(w.writeOnly) : hidden;
  const writeOnly = [...new Set([...kept, ...Object.keys(w.env).filter((k) => marked.has(k))])].sort();
  return { env, writeOnly, kept };
}

/** Names of the variables whose value is new or different in `after`, and of those that are gone. */
export function changedValues(before: Env, after: Env): { changed: string[]; gone: string[] } {
  return {
    changed: Object.keys(after).filter((k) => !ENV_KEY_DENY.has(k) && (!own(before, k) || before[k] !== after[k])),
    gone: Object.keys(before).filter((k) => !own(after, k)),
  };
}

/**
 * What to hide in logs from a caller who may read secrets: the write-only values only. Null when there is nothing to hide, so an app without
 * such a variable has its logs exactly as before. A value under four characters cannot be told from ordinary text and is not hidden.
 */
export function writeOnlyMask(values: Iterable<string>): string[] | null {
  const list = [...values];
  const hide = maskableValues([], [...list, ...urlPasswords(list)]);
  return hide.length ? hide : null;
}

/** The mark the agent relay puts on a line it cut (log-stream.service.ts). A value cut there cannot be recognised. */
const CUT_MARK = " ...[line truncated";

/** One relayed line with the values hidden. The end of a cut line goes too, as far as a value could reach into it. */
export function maskLine(line: string, hide: readonly string[]): string {
  const cut = line.lastIndexOf(CUT_MARK);
  if (cut < 0) return maskLogText(line, hide);
  const longest = hide.reduce((n, v) => Math.max(n, v.length), 0);
  const head = maskLogText(line.slice(0, cut), hide);
  return `${head.slice(0, Math.max(0, head.length - longest))}${MASK}${line.slice(cut)}`;
}

/** A relayed line of a live log for a caller who filtered for `search`: null when the text is only in a hidden value. */
export function maskedMatch(line: string, hide: readonly string[], search: string): string | null {
  const text = maskLine(line, hide);
  return search && !text.toLowerCase().includes(search.toLowerCase()) ? null : text;
}
