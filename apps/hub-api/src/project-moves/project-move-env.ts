import { createHash } from "node:crypto";

/**
 * An app's environment as a project move remembers it: how many variables and a hash of their sorted NAMES. No name and no value is stored,
 * so the plan row stays free of anything the owner keeps secret, yet a lost, added or renamed variable still shows after the move.
 */
export interface EnvPrint {
  count: number;
  hash: string;
}

export function envFingerprint(names: readonly string[]): EnvPrint {
  const distinct = [...new Set(names)].sort();
  return { count: distinct.length, hash: createHash("sha256").update(distinct.join("\n")).digest("hex") };
}

export const sameEnv = (a: EnvPrint, b: EnvPrint): boolean => a.count === b.count && a.hash === b.hash;
