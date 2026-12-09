/**
 * The images an app move carried for a COMPOSE app, as data (pure). A carried image sits on the target under a ref the move owns
 * (`exact`: `localhost/tugra-exact/app-<id>:<12 hex>`); `original` is the ref the compose file declared for that service when it was
 * carried. The record is DURABLE (Application.composeCarry, written when the move completes): every later deploy of the app on that
 * server runs the service from `exact`, for as long as the service still declares `original`.
 */
import { isLocalExactRef } from "../importer/exact-image";

export interface ComposeCarryRef {
  exact: string;
  original: string;
  /** Set on a move's own record only: THIS move put the tag on the target (so only this move may remove it on a rollback). Never kept on the app. */
  created?: true;
}
/** service name -> its carried image. Read with {@link carryOf} / Object.hasOwn only: a service may be called `constructor`. */
export type ComposeCarry = Record<string, ComposeCarryRef>;

const SERVICE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const REF_RE = /^[a-z0-9][A-Za-z0-9._/:-]{0,254}$/;

export function carryOf(carry: ComposeCarry | undefined | null, service: string): ComposeCarryRef | null {
  return carry && Object.hasOwn(carry, service) ? carry[service] : null;
}

/** A stored `service -> {exact, original}` map; every entry that is not exactly that (or whose exact ref is not a Tugra-owned local tag) is dropped. */
export function parseCarryServices(raw: unknown): ComposeCarry {
  const out: ComposeCarry = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [service, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!SERVICE_RE.test(service) || !v || typeof v !== "object") continue;
    const { exact, original, created } = v as { exact?: unknown; original?: unknown; created?: unknown };
    if (typeof exact === "string" && isLocalExactRef(exact) && typeof original === "string" && REF_RE.test(original)) out[service] = { exact, original, ...(created === true ? { created: true as const } : {}) };
  }
  return out;
}

/** The app's durable record (`{serverId, services}`): what applies on `serverId` only (an app moved elsewhere, or back, has no carry there). */
export function parseAppCarry(raw: unknown, serverId: string | null | undefined): ComposeCarry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !serverId) return {};
  const r = raw as { serverId?: unknown; services?: unknown };
  return r.serverId === serverId ? parseCarryServices(r.services) : {};
}

/** The same carry without the move-only `created` flag (what the app keeps). */
export function withoutCreated(carry: ComposeCarry): ComposeCarry {
  return Object.fromEntries(Object.entries(carry).map(([k, v]) => [k, { exact: v.exact, original: v.original }]));
}

/** Same services, same refs. */
export function sameCarry(a: ComposeCarry, b: ComposeCarry): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && b[k].exact === a[k].exact && b[k].original === a[k].original);
}
