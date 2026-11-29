/**
 * What a scoped run is bound to, pure. A campaign run moves the items of its own source servers, yet the importer's plan hash covers the
 * whole fleet: a deploy on another server, a new app elsewhere or the owner's consent running out changed it and stopped every queued run.
 * A scoped run therefore also keeps a fingerprint of each item it moves (and the scope it was resolved from). When the fleet hash moved but
 * none of the run's own items did, the run is re-bound to the live plan (the items elsewhere stay left out); when one of its own items was
 * added, removed or changed, the owner sees which and accepts the new plan for that server. Names and hashes only, never a value.
 *
 * The risks the owner's consent for secret values decides (whether the variable values or a basic-auth password could be read) are left
 * out of the fingerprint: a renewed session starts without that consent, and the item itself is the same. PREFLIGHT still judges those
 * risks on the live plan, so nothing they guard is weakened. The same holds for a compose item that could not be read without the consent
 * (its compose text is the plan's body): such an item is marked, and a mark on either side (frozen with the consent and live without it, or
 * the other way round) leaves its fingerprints uncompared, while its being added or removed still shows.
 */
import { createHash } from "node:crypto";
import { applyScope, resolveScope, type ScopeFailure } from "./run-scope";
import type { RunScope } from "./dto";
import type { ImportMappingDoc } from "../../importer/import-mapping";
import type { ServiceChoice } from "../../importer/dto";

/** The plan slice the fingerprints need (the importer's plan response satisfies it). */
export interface BindingPlan {
  items: ReadonlyArray<{ itemRef: string; kind: string; name: string; proposed?: unknown; risks?: ReadonlyArray<{ level: string; code: string }>; dependsOn?: readonly string[] }>;
  preflight?: { projects?: ReadonlyArray<{ ref: string; itemRefs: readonly string[] }>; hosts?: ReadonlyArray<{ ref: string }> };
}

export interface ScopeBinding {
  v: 1;
  scope: RunScope;
  /** itemRef -> fingerprint, kind and name (the name says on the page what was removed). */
  items: Record<string, { h: string; kind: string; name: string; /** The item's compose text could not be read when this was frozen (no consent): its fingerprint says nothing. */ u?: true }>;
}

export interface ScopeDrift {
  added: string[];
  removed: string[];
  changed: string[];
  /** The scope no longer resolves against the plan (its source server or project is gone). */
  unresolvable?: ScopeFailure;
}

/** Risk codes that the owner's consent (or the read access of a renewed session) decides, not the item. */
const CONSENT_RISKS = new Set(["app.env.consentRequired", "app.env.tokenReadOnly", "app.env.unresolved", "app.env.key.invalid", "app.env.preview", "app.basicAuth.unreadable", "app.basicAuth.carried"]);

/** Risk codes that say the item's compose text was not readable (the consent decides), so its plan body is a stand-in. */
const UNREAD_WITHOUT_CONSENT = new Set(["service.compose.unavailable", "app.compose.missing"]);

const sha = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 24);

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, canonical(x)]));
  return v;
}

const unreadWithoutConsent = (it: BindingPlan["items"][number]): boolean => (it.risks ?? []).some((r) => UNREAD_WITHOUT_CONSENT.has(r.code));

/** One item's fingerprint: what it is and what it carries, without the consent-decided risks. */
export function itemFingerprint(it: BindingPlan["items"][number]): string {
  const risks = (it.risks ?? []).filter((r) => !CONSENT_RISKS.has(r.code)).map((r) => `${r.level}:${r.code}`).sort();
  return sha(canonical({ kind: it.kind, name: it.name, proposed: it.proposed ?? null, risks, dependsOn: [...(it.dependsOn ?? [])].sort() }));
}

/** The binding of a scope resolved against a plan: every item it keeps, fingerprinted. */
export function bindingOf(plan: BindingPlan, scope: RunScope, inScope: ReadonlySet<string>): ScopeBinding {
  const items: ScopeBinding["items"] = {};
  for (const it of plan.items) if (inScope.has(it.itemRef)) items[it.itemRef] = { h: itemFingerprint(it), kind: it.kind, name: it.name, ...(unreadWithoutConsent(it) ? { u: true as const } : {}) };
  return { v: 1, scope, items };
}

/** A stored binding, or null when the column is empty or not one (a run from before it, or a whole-fleet run). */
export function bindingFrom(v: unknown): ScopeBinding | null {
  if (!v || typeof v !== "object") return null;
  const b = v as Partial<ScopeBinding>;
  if (b.v !== 1 || !b.scope || typeof b.scope !== "object" || !b.items || typeof b.items !== "object") return null;
  return b as ScopeBinding;
}

const CAP = 20;

/** How the run's own items differ between the binding and a live plan. Empty lists = the run would move exactly the same. */
export function scopeDrift(binding: ScopeBinding, plan: BindingPlan): { drift: ScopeDrift; inScope: Set<string> | null } {
  const r = resolveScope(plan, binding.scope);
  if ("fail" in r) {
    const removed = Object.values(binding.items).filter((i) => i.kind !== "volume").map((i) => i.name);
    return { drift: { added: [], removed: removed.slice(0, CAP), changed: [], unresolvable: r.fail }, inScope: null };
  }
  const live = new Map(plan.items.filter((i) => r.inScope.has(i.itemRef)).map((i) => [i.itemRef, i] as const));
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [ref, it] of live) {
    const was = binding.items[ref];
    if (!was) added.push(it.name);
    else if (!was.u && !unreadWithoutConsent(it) && was.h !== itemFingerprint(it)) changed.push(it.name);
  }
  for (const [ref, was] of Object.entries(binding.items)) if (!live.has(ref)) removed.push(was.name);
  const clip = (xs: string[]) => [...new Set(xs)].sort().slice(0, CAP);
  return { drift: { added: clip(added), removed: clip(removed), changed: clip(changed) }, inScope: r.inScope };
}

export const driftEmpty = (d: ScopeDrift): boolean => !d.unresolvable && d.added.length === 0 && d.removed.length === 0 && d.changed.length === 0;

/**
 * The run's frozen exclusions re-based on a live plan: every item outside the scope (an app made elsewhere since) is left out, a row
 * for an item that no longer exists is dropped (it would be an orphan of the mapping), and the owner's own rows and acks stay.
 */
export function rebasedExclusions(
  plan: BindingPlan,
  inScope: ReadonlySet<string>,
  base: { mapping?: ImportMappingDoc; serviceChoices?: Record<string, ServiceChoice> },
): { mapping: ImportMappingDoc; serviceChoices: Record<string, ServiceChoice> | undefined } {
  const refs = new Set(plan.items.map((i) => i.itemRef));
  const mapping = base.mapping ? { ...base.mapping, items: Object.fromEntries(Object.entries(base.mapping.items).filter(([ref]) => refs.has(ref))) } : undefined;
  const choices = base.serviceChoices ? Object.fromEntries(Object.entries(base.serviceChoices).filter(([ref]) => refs.has(ref))) : undefined;
  return applyScope(plan, inScope, { ...(mapping ? { mapping } : {}), ...(choices && Object.keys(choices).length ? { serviceChoices: choices } : {}) });
}
