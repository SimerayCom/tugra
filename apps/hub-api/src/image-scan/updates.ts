import type { LibraryKind } from "./libraries";
import { comparatorOf, isMalware, type Finding } from "./osv";

/** A library finding: which of the image's package managers installed it, and where. */
export interface LibraryFinding extends Finding {
  kind: LibraryKind;
  root: string;
  tool: boolean;
}

/** One library to move to a newer version, and what that closes. */
export interface LibraryUpdate {
  kind: LibraryKind;
  pkg: string;
  from: string;
  to: string;
  /** Issues this one step closes, and how many of them are critical or high. */
  fixes: number;
  critical: number;
  high: number;
  /** The first number that is not zero changes: by both ecosystems' custom the step where something may break. */
  major: boolean;
  root: string;
  tool: boolean;
}

/** A version on several maintained lines is left after a few steps; a list that never ends is not followed. */
const MAX_STEPS = 20;

const raise = (u: LibraryUpdate, version: string): void => {
  if ((comparatorOf(u.kind)(version, u.to) ?? 0) > 0) u.to = version;
};

const lead = (v: string): string => {
  const n = v.replace(/^v/, "").split(/[.+-]/).slice(0, 3);
  const i = n.findIndex((x) => x !== "0");
  return n.slice(0, i < 0 ? n.length : i + 1).join(".");
};

/**
 * What to update, the most serious first: for each library version, the version in which all of its fixed issues are fixed. `openAt`: the issues
 * another version of the library has; a step that would land on one of those with a fix goes on to that fix.
 */
export function updatesOf(findings: readonly LibraryFinding[], openAt: (kind: LibraryKind, pkg: string, version: string) => readonly Finding[] = () => []): LibraryUpdate[] {
  const out = new Map<string, LibraryUpdate>();
  for (const f of findings) {
    if (f.fixed === null || isMalware(f.id)) continue;
    const key = `${f.kind} ${f.pkg} ${f.version}`;
    let u = out.get(key);
    if (!u) out.set(key, (u = { kind: f.kind, pkg: f.pkg, from: f.version, to: f.fixed, fixes: 0, critical: 0, high: 0, major: false, root: f.root, tool: f.tool }));
    raise(u, f.fixed);
    u.fixes++;
    if (f.severity === "critical" || f.severity === "high") u[f.severity]++;
  }
  for (const u of out.values()) {
    for (let step = 0; step < MAX_STEPS; step++) {
      const before = u.to;
      for (const f of openAt(u.kind, u.pkg, before)) if (f.fixed !== null && !isMalware(f.id)) raise(u, f.fixed);
      if (u.to === before) break;
    }
    u.major = lead(u.from) !== lead(u.to);
  }
  return [...out.values()].sort((a, b) => Number(a.tool) - Number(b.tool) || b.critical - a.critical || b.high - a.high || b.fixes - a.fixes || a.pkg.localeCompare(b.pkg) || a.from.localeCompare(b.from));
}
