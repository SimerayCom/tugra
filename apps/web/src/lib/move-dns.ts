import type { MoveDnsRecord, ProjectMoveDnsStep } from "@tugra/shared";
import { formatUnit } from "./format";

/** A step the owner still has to act on: the records to type, or a name that has to go back. */
export function stepNeedsAction(s: ProjectMoveDnsStep): boolean {
  if (s.outcome === undefined) return !s.repointed; // a report written before names were followed
  return s.outcome === "manual" || s.outcome === "failed" || s.outcome === "points_at_target" || s.outcome === "review";
}

/** One record as a line to read or paste: type, name, old value to new value ("remove" when it has to go). */
export function recordLine(r: MoveDnsRecord, removeLabel: string): string {
  return `${r.type} ${r.name} ${r.oldValue ?? "-"} -> ${r.newValue ?? removeLabel}`;
}

/** Every record of the steps that need action, one per line: what the copy button puts on the clipboard. */
export function copyText(steps: ProjectMoveDnsStep[], removeLabel: string): string {
  return steps
    // a name left for review has nothing to copy: only verified records of the app's own are ever instructions
    .filter((s) => stepNeedsAction(s) && s.outcome !== "review")
    .flatMap((s) => (s.records ?? []).map((r) => recordLine(r, removeLabel)))
    .join("\n");
}

/** A TTL for a person: 1 is Cloudflare's automatic. */
export const ttlLabel = (ttl: number | null, auto: string): string | null => (ttl === null ? null : ttl <= 1 ? auto : formatUnit(ttl, "second"));
