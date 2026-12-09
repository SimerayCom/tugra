/**
 * The in-place takeover as pure logic (Coolify hub takeover, lane F): how a Coolify container becomes a Tugra item, how a test result is
 * judged against what Coolify served, the state machine of the takeover and of each domain's certificate, and the gate that stands
 * between "tested" and "take the ports". No database, no agent, no clock: the service feeds these what it read and acts on what they say.
 * Names, ids, counts and codes only; no environment value and no key ever enters this file.
 */
import { iconKeyForImages } from "@tugra/shared";
import { certDone } from "@tugra/shared";
import type { TakeoverAnswer, TakeoverBuildMode, TakeoverCertState, TakeoverCheckReason, TakeoverDomainCheck, TakeoverIssueCode, TakeoverItemView, TakeoverStatus } from "@tugra/shared";
import { appVolumeName } from "../deploy/deploy-script";
import { dbExtraVolumeName, dbVolumeName } from "../databases/database-script";
import type { ComposeNetworkRow } from "../deploy/deploy-script";
import type { CtrDetail, DbFingerprint, InPlaceRestartPolicy, ProbeResult, RecordedCtr } from "./inplace-scripts";
import { memberViews, type ServiceMemberRecord } from "./inplace-service";

// ───────────────────────────── the item ─────────────────────────────

/** What the takeover keeps per app, beyond the view: the container recorded before anything is touched, and the Tugra side it maps to. */
export interface TakeoverItem extends Omit<TakeoverItemView, "members"> {
  appId: string;
  /** Coolify's uuid of the app (the container-name prefix). */
  uuid: string;
  /** The app's custom container name prefix at Coolify (`<prefix>-<deploy timestamp>`), when it has one. */
  containerPrefix?: string;
  /** Git commit Coolify built (hex), when the app is git-based; carried onto the adopted deployment. */
  commitSha: string | null;
  /** Names of variables of Coolify's container whose value in the Tugra app differs only because the env remap rewrote a database host there (the one allowed difference). */
  envKept?: string[];
  /** The container Coolify runs for it, recorded with its identity; null when none runs (nothing to take over). */
  container: { id: string; name: string; image: string; restart: InPlaceRestartPolicy; imageId: string; repoDigests?: string[]; imageVersion?: string } | null;
  /** Mounts Coolify's container had that the Tugra app must see: its volume aliases and the bind mounts. */
  volumes: Array<{ from: string; to: string }>;
  binds: number;
  /** The host folders of those bind mounts (what no other container may hold while Tugra's copy runs on them). Absent on an item planned before. */
  bindPaths?: string[];
  /** Databases only: the public port proxy Coolify runs for it (`<uuid>-proxy`), recorded before the switch stops it; given back started. */
  dbProxy?: RecordedCtr & { restart: InPlaceRestartPolicy; running: boolean };
  /** Databases only: the host port Tugra's container publishes (Coolify's public port, carried). */
  hostPort?: number | null;
  /** Apps tested next to Coolify's copy: Coolify's copy was stopped (restart policy `no`) once Tugra's proxy took the ports, so nothing runs twice; given back started. */
  coolifyStopped?: boolean;
  /** The Coolify volumes kept in use by a Tugra pin (see inplace-guard). */
  pins?: string[];
  /** The local images (by id) kept in use by a Tugra image pin (see inplace-guard). */
  imagePins?: string[];
  /** The Tugra-owned local tags given to the exact images Coolify's containers run (see inplace-guard); removed at the give-back. */
  localTags?: Array<{ id: string; tag: string }>;
  /** The container shares writable data (a volume or a bind) with Tugra's copy, so the two cannot run together: it is switched, not tested alongside. */
  exclusive: boolean;
  /**
   * The app talks to a database that is taken over in place (or Tugra could not read its environment to tell). That database is not there for
   * Tugra's copy until the switch, so the copy cannot be tested alongside: it is started after the databases and checked after the switch.
   */
  afterSwitch?: boolean;
  /**
   * Services only: every container of the Coolify service mapped to the compose service of the Tugra app, in start order (dependencies first).
   * `container` stays null for a service: its containers are the members.
   */
  members?: ServiceMemberRecord[];
  /** Services only: the compose project Tugra runs the service under (its containers' project label). */
  project?: string;
  /** Services only: the network attachments the Tugra compose app had before the takeover added Coolify's (null = none), kept to put back. Absent until the takeover changed them. */
  networksBefore?: ComposeNetworkRow[] | null;
  /** Services only: the attachments the takeover applies at the switch (the app's own plus Coolify's networks under their aliases). */
  networksWanted?: ComposeNetworkRow[];
  /** Services only: the per-service domains the takeover gives the compose app (its own plus the hosts Coolify's proxy routes to the containers). */
  routesWanted?: Array<{ service: string; hostname: string; port: number }>;
  /** Services only: the per-service domains the compose app had before the takeover changed them, kept to put back. Absent until changed. */
  routesBefore?: Array<{ service: string; hostname: string; port: number }>;
  /**
   * Apps only: the extra networks the app had before the takeover put it on the network(s) of a service it talks to (Coolify's shared network is not
   * carried, so the app would not reach the service's containers). Recorded BEFORE the change; absent until the takeover changed them; put back at the give-back.
   */
  networksPrior?: string[];
  /**
   * Apps only: the app was not on the database network and the takeover put it there, because it reaches a database taken over in place by a name
   * that only resolves on that network. Recorded BEFORE the change; absent until the takeover changed it; taken back at the give-back.
   */
  dbNetworkPrior?: false;
  /** Databases only: the engine, and what Coolify's container showed before anything changed (the yardstick of the check after the switch). */
  engine?: string;
  dbBefore?: DbFingerprint | null;
  /** The synthetic deployment that carries the adopted image, and its tag. Set once the image was adopted. */
  adoptDeploymentId: string | null;
  adoptTag: string | null;
  /** The build with Tugra's own deployment, when the owner chose `rebuild-verify`. */
  rebuildDeploymentId: string | null;
  /** planned -> prepared (image/volumes ready, Tugra copy started when it can run alongside) -> switched (Tugra serves it) -> given-back. */
  state: "planned" | "prepared" | "switched" | "given-back" | "skipped";
  /** Why the app is not part of the takeover or needs the owner (stable codes). */
  issues: TakeoverIssueCode[];
  /** What Coolify's proxy answered for each domain before the switch (the yardstick of every later check). */
  baseline: Record<string, ProbeResult>;
  /** When each host of `baseline` was last read (ISO): a test that has to go on over several calls reuses what it read recently instead of reading it all again. */
  baselineAt?: Record<string, string>;
  /** Serial of the fallback certificate per domain, once it was installed (hex), and when it started to be served. */
  fallbackSerial: Record<string, string | null>;
  fallbackAt: Record<string, string>;
  /** When the domain FIRST started to be served with Coolify's certificate. Unlike `fallbackAt` it is not reset when a failed attempt puts the fallback back. */
  fallbackSince?: Record<string, string>;
  /** Failed attempts to get a new certificate, per domain. */
  certAttempts: Record<string, number>;
  /** When Coolify's certificate (the fallback) ends, per domain (ISO), as the box read it at install. Absent = not read: it is replaced at once. */
  fallbackNotAfter?: Record<string, string>;
  /** When an attempt at a new certificate started (the proxy asked Let's Encrypt), per domain: the order budget counts these. */
  certOrders?: Record<string, string[]>;
  /** When Tugra's copy of the app was started next to Coolify's (the clock of the readiness deadline). Plain apps only. */
  startedAt?: string;
  /** When its container was first seen running and healthy on two polls in a row; the test through the dark proxy is not judged before this (plus a short settle). */
  readyAt?: string;
}

export type TakeoverIssue = TakeoverIssueCode;

/**
 * How the container's writable data lines up with the Tugra app's own volumes. A Coolify named volume mounted at a path becomes an alias
 * of the Tugra volume the app declares for that path (`appVolumeName`): no copy, the same data. A bind mount must be declared on the Tugra
 * app too (same host path and container path), because Tugra runs the container with its own mount list. A writable mount with no
 * counterpart is an issue and the app stays out of the takeover: starting it without its data would be worse than not starting it.
 */
export function mapMounts(
  detail: Pick<CtrDetail, "mounts">,
  app: { id: string; volumes: ReadonlyArray<{ name: string; path: string }>; hostMounts: ReadonlyArray<{ hostPath: string; containerPath: string; readOnly?: boolean }> },
): { volumes: Array<{ from: string; to: string }>; binds: number; bindPaths: string[]; exclusive: boolean; issues: TakeoverIssue[] } {
  const volumes: Array<{ from: string; to: string }> = [];
  const issues: TakeoverIssue[] = [];
  const bindPaths: string[] = [];
  let binds = 0;
  let exclusive = false;
  for (const m of detail.mounts) {
    if (m.type === "tmpfs" || m.type === "other") continue;
    if (m.type === "volume") {
      const v = app.volumes.find((x) => x.path === m.destination);
      if (!v) {
        if (m.rw) issues.push("volume_unmapped");
        continue;
      }
      volumes.push({ from: m.source, to: appVolumeName(app, v.name) });
      if (m.rw) exclusive = true;
    } else {
      // the same folder at the same path, and writable exactly when Coolify's is: a read-only Tugra mount of a folder Coolify writes would only
      // show at the switch (the runtime differs), after Coolify's container was stopped
      const h = app.hostMounts.find((x) => x.hostPath === m.source && x.containerPath === m.destination && (x.readOnly ?? true) === !m.rw);
      if (!h) {
        if (m.rw) issues.push("bind_unmapped");
        continue;
      }
      binds += 1;
      bindPaths.push(m.source);
      if (m.rw) exclusive = true;
    }
  }
  return { volumes, binds, bindPaths, exclusive, issues: [...new Set(issues)] };
}

/**
 * The host folders (and files) Coolify's container for an app mounts that the Tugra app does not mount the same way yet. In place the box is the
 * same machine, so the folder is the app's own data where it already is: the Tugra app takes the same host path at the same container path,
 * writable exactly when Coolify's is, and the empty named volume the import declared at that path is dropped. A path the app's own setting
 * refuses (the docker socket, a protected system path, a relative or odd path) is not carried: the bind stays unmapped and the app is left out.
 * Pure: the caller writes the result and reads the app again.
 */
export function bindsToCarry(
  detail: Pick<CtrDetail, "mounts">,
  app: { volumes: ReadonlyArray<{ name: string; path: string }>; hostMounts: ReadonlyArray<{ hostPath: string; containerPath: string; readOnly?: boolean }> },
  accepts: (m: { hostPath: string; containerPath: string; readOnly: boolean }) => boolean,
): { hostMounts: Array<{ hostPath: string; containerPath: string; readOnly: boolean }>; dropVolumePaths: string[] } | null {
  const binds = detail.mounts.filter((m) => m.type === "bind");
  const kept = app.hostMounts
    .filter((x) => !binds.some((m) => m.destination === x.containerPath))
    .map((x) => ({ hostPath: x.hostPath, containerPath: x.containerPath, readOnly: x.readOnly ?? true }));
  const wanted: Array<{ hostPath: string; containerPath: string; readOnly: boolean }> = [];
  for (const m of binds) {
    const want = { hostPath: m.source, containerPath: m.destination, readOnly: !m.rw };
    const had = app.hostMounts.find((x) => x.containerPath === m.destination);
    if (had && had.hostPath === want.hostPath && (had.readOnly ?? true) === want.readOnly) {
      wanted.push(want);
      continue;
    }
    if (!accepts(want)) {
      if (had) wanted.push({ hostPath: had.hostPath, containerPath: had.containerPath, readOnly: had.readOnly ?? true });
      continue;
    }
    wanted.push(want);
  }
  const next = [...kept, ...wanted];
  const same = next.length === app.hostMounts.length && next.every((n) => app.hostMounts.some((x) => x.hostPath === n.hostPath && x.containerPath === n.containerPath && (x.readOnly ?? true) === n.readOnly));
  const dropVolumePaths = app.volumes.filter((v) => wanted.some((w) => w.containerPath === v.path)).map((v) => v.path);
  if (same && dropVolumePaths.length === 0) return null;
  return { hostMounts: next, dropVolumePaths };
}

/**
 * How a Coolify database container's data lines up with the Tugra database's own volumes: the volume at the engine's data directory becomes an
 * alias of the Tugra database's data volume, an extra volume mounted at a path the Tugra database declares becomes an alias of that extra
 * volume. No copy: the same files. A bind mount (a TLS certificate, a file storage) is carried by the recorded run spec at the same host path. A
 * writable VOLUME with no counterpart (or the data directory as a bind mount, or not mounted at all) is an issue and the database stays out of the takeover: starting it without its data would be worse than not starting it.
 */
export function mapDbMounts(
  detail: Pick<CtrDetail, "mounts">,
  db: { id: string; dataMount: string; volumes: ReadonlyArray<{ name: string; path: string }> },
): { volumes: Array<{ from: string; to: string }>; issues: TakeoverIssue[] } {
  const volumes: Array<{ from: string; to: string }> = [];
  const issues: TakeoverIssue[] = [];
  let data = false;
  for (const m of detail.mounts) {
    if (m.type === "tmpfs" || m.type === "other") continue;
    if (m.destination === db.dataMount) {
      if (m.type !== "volume" || !m.rw) issues.push("db_volume_unmapped");
      else {
        volumes.push({ from: m.source, to: dbVolumeName(db) });
        data = true;
      }
      continue;
    }
    if (m.type === "volume") {
      const v = db.volumes.find((x) => x.path === m.destination);
      if (v) volumes.push({ from: m.source, to: dbExtraVolumeName(db, v.name) });
      else if (m.rw) issues.push("db_volume_unmapped");
    }
    // a bind that is not the data directory (Coolify's TLS certificate and key, a file storage, a config file) is carried by the run spec: the
    // same host path, writable or read-only as it was (only one container ever runs on it, Coolify's is stopped first)
  }
  if (!data) issues.push("db_volume_unmapped");
  return { volumes, issues: [...new Set(issues)] };
}

export { sameImageRef } from "../databases/db-run-spec";

/** Tugra's versioned tag for the adopted image: `tugra_<appId>:<deploymentId>` (the tag the rollback path runs). */
export const adoptTagFor = (appId: string, deploymentId: string): string => `tugra_${appId}:${deploymentId}`;

// ───────────────────────────── judging a test ─────────────────────────────

export type CheckReason = TakeoverCheckReason;
export interface CheckVerdict {
  ok: boolean;
  reason: CheckReason;
}

/** What one side answered, as the screen shows it (never a body, never a query string). */
export const answerOf = (p: ProbeResult | undefined): TakeoverAnswer | null => (p ? { status: p.status, bytes: p.size ?? null, location: p.location ?? null } : null);

/** The verdict of a domain that did not pass, with what each side answered. */
export const checkOf = (reason: CheckReason, coolify: ProbeResult | undefined, tugra: ProbeResult | undefined): TakeoverDomainCheck => ({ reason, coolify: answerOf(coolify), tugra: answerOf(tugra) });

/**
 * Is the answer through Tugra the answer Coolify gave? The status must be the same one, and not a server error. The content hash must
 * be the same too, unless Coolify's own page changed between two requests (a timestamp, a nonce): then only the status can be compared
 * (`status_only`). When the host could not hash, only the status is compared as well. An app that was already failing at Coolify passes
 * when it fails the same way (`preexisting`): the takeover does not make it worse, and it does not hide that it was broken.
 */
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const isRedirect = (status: number | null): boolean => status !== null && REDIRECT_CODES.has(status);

/**
 * Do the two fetches of a read of one side agree on the status? A pair of two different statuses (one fetch answered, the other timed out or was
 * an error page) is not a reading of the page: it cannot stand as a yardstick, and the unequal bodies it holds do not show that the page varies.
 * A read that carries no second status (an older hub, a single fetch) has nothing to disagree.
 */
export const pairOk = (p: ProbeResult | undefined): boolean => !p || p.status2 === undefined || p.status2 === p.status;

export function judgeProbe(baseline: ProbeResult | undefined, candidate: ProbeResult | undefined): CheckVerdict {
  if (!candidate) return { ok: false, reason: "no_answer" };
  if (candidate.status === null) return { ok: false, reason: "unreachable" };
  // a yardstick whose two fetches disagree cannot judge anything: neither a pass nor a difference
  if (!pairOk(baseline)) return { ok: false, reason: "no_answer" };
  const b = baseline;
  const baseBroken = !b || b.status === null || b.status >= 500;
  if (baseBroken) {
    if (b && b.status !== null && candidate.status === b.status) return { ok: true, reason: "preexisting" };
    return candidate.status >= 500 ? { ok: false, reason: "server_error" } : { ok: true, reason: "ok" };
  }
  if (candidate.status >= 500) return { ok: false, reason: "server_error" };
  if (candidate.status !== b.status) {
    // A redirect to the same place is the same answer whatever its code: Coolify's www/bare redirect is a 302, Tugra's a 301/308.
    if (isRedirect(b.status) && isRedirect(candidate.status) && !!b.location && b.location === candidate.location) return { ok: true, reason: "same_redirect" };
    return { ok: false, reason: "status_differs" };
  }
  const stable = b.hash !== null && b.hash === b.hash2;
  if (!stable || candidate.hash === null) return { ok: true, reason: "status_only" };
  return candidate.hash === b.hash ? { ok: true, reason: "ok" } : { ok: false, reason: "content_differs" };
}

// ───────────────────────────── state machines ─────────────────────────────

const TRANSITIONS: Readonly<Record<TakeoverStatus, readonly TakeoverStatus[]>> = {
  PLANNED: ["TESTING", "GIVING_BACK", "FAILED"],
  TESTING: ["TESTING", "SWAPPING", "GIVING_BACK", "FAILED"],
  SWAPPING: ["SWAPPED", "GIVING_BACK", "FAILED"],
  SWAPPED: ["SWAPPED", "VERIFIED", "GIVING_BACK", "FAILED"],
  VERIFIED: ["VERIFIED", "SWAPPED", "GIVING_BACK"],
  GIVING_BACK: ["GIVEN_BACK", "FAILED"],
  GIVEN_BACK: [],
  FAILED: ["GIVING_BACK", "TESTING"],
};
export const canTakeoverTransition = (from: TakeoverStatus, to: TakeoverStatus): boolean => from === to || TRANSITIONS[from].includes(to);

/**
 * From where the owner may give the server back to Coolify: anything not yet given back. GIVING_BACK is included: a give-back that the hub
 * restarted in the middle of (or that died on an error) is pressed again. A give-back that is really running holds the takeover's in-process
 * lock, so a second press during it is refused as busy and never runs twice.
 */
export const canGiveBack = (s: TakeoverStatus): boolean => s !== "GIVEN_BACK";
/** Tugra's proxy may own the box's ports from here on, so only the give-back undoes it. */
export const portsMayBeTugras = (s: TakeoverStatus): boolean => s === "SWAPPING" || s === "SWAPPED" || s === "VERIFIED" || s === "GIVING_BACK" || s === "FAILED";

const CERT_TRANSITIONS: Readonly<Record<TakeoverCertState, readonly TakeoverCertState[]>> = {
  pending: ["fallback", "issued", "failed", "kept"],
  fallback: ["issued", "failed", "kept"],
  issued: [],
  // a failed attempt put the fallback back, so the domain is served again and a later attempt may start from here
  failed: ["fallback", "issued", "failed", "kept"],
  // Coolify's valid certificate is served; inside the renewal window it is replaced like a fallback
  kept: ["issued", "failed", "fallback"],
};
export const canCertTransition = (from: TakeoverCertState, to: TakeoverCertState): boolean => from === to || CERT_TRANSITIONS[from].includes(to);

/** How long Coolify's certificate may be the one served per domain before the hub works on replacing it, when its end date is not known. */
export const FALLBACK_MAX_MS = 10 * 60_000;
/**
 * Coolify's certificate is kept (served as it is, nothing taken away) while it is valid for longer than this; inside it Tugra renews it, as Let's
 * Encrypt's own clients do. A move never replaces a valid certificate: replacing one means the proxy serves its default certificate until the
 * new one is issued, which every HTTPS client sees as an error.
 */
export const RENEW_WINDOW_MS = 30 * 24 * 3_600_000;
/** A certificate still not renewed this close to its end is the owner's to see (fallback_overdue). */
export const RENEW_OVERDUE_MS = 7 * 24 * 3_600_000;

/** When Coolify's certificate for the domain ends (ms), when the box read it. */
const endOf = (i: Pick<TakeoverItem, "fallbackNotAfter">, host: string): number | null => {
  const v = i.fallbackNotAfter?.[host];
  const t = v ? new Date(v).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
};

/** May Coolify's certificate for this domain stay the one served (it ends after the renewal window)? */
export const keepable = (i: Pick<TakeoverItem, "fallbackNotAfter">, host: string, now: Date): boolean => {
  const end = endOf(i, host);
  return end !== null && end - now.getTime() > RENEW_WINDOW_MS;
};

/** A domain that needs a new certificate now: not issued, and not a kept certificate that is still outside its renewal window. */
export const certDue = (i: Pick<TakeoverItem, "fallbackNotAfter">, d: { host: string; cert: TakeoverCertState }, now: Date): boolean => d.cert !== "issued" && !(d.cert === "kept" && keepable(i, d.host, now));

/**
 * Domains of switched apps whose certificate is late: Coolify's ends within {@link RENEW_OVERDUE_MS} and no new one stands, or (its end date not
 * read) it has been served past {@link FALLBACK_MAX_MS}. Hosts only.
 */
export function overdueFallbacks(items: readonly TakeoverItem[], now: Date): string[] {
  const out: string[] = [];
  for (const i of items) {
    if (i.state !== "switched") continue;
    for (const d of i.domains) {
      if (d.cert === "issued") continue;
      const end = endOf(i, d.host);
      if (end !== null) {
        if (end - now.getTime() < RENEW_OVERDUE_MS) out.push(d.host);
        continue;
      }
      if (d.cert === "kept") continue;
      const since = i.fallbackSince?.[d.host] ?? i.fallbackAt[d.host];
      if (since && now.getTime() - new Date(since).getTime() > FALLBACK_MAX_MS) out.push(d.host);
    }
  }
  return out;
}

/** Whether a verify pass still has anything to do on its own: a domain that needs a new certificate and has attempts left. */
export function certWorkLeft(items: readonly TakeoverItem[], now: Date = new Date()): boolean {
  return items.some((i) => i.state === "switched" && i.domains.some((d) => certDue(i, d, now) && (i.certAttempts[d.host] ?? 0) < CERT_MAX_ATTEMPTS));
}

/** Whether a switched domain has no new certificate and has used every attempt: it is left to the owner (a manual check or a CUTOVER retry gives it new attempts). */
export const certExhausted = (item: TakeoverItem, host: string, cert: string): boolean => item.state === "switched" && !certDone(cert as TakeoverCertState) && (item.certAttempts[host] ?? 0) >= CERT_MAX_ATTEMPTS;

/** Let's Encrypt counts new certificates per REGISTERED domain (50 a week). Second-level suffixes under which a name is registered one label deeper. */
const SECOND_LEVEL = new Set(["co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "com.tr", "net.tr", "org.tr", "gen.tr", "web.tr", "biz.tr", "info.tr", "av.tr", "com.au", "net.au", "org.au", "co.nz", "co.za", "co.jp", "ne.jp", "or.jp", "com.br", "com.mx", "co.in", "com.cn", "com.hk", "com.sg", "co.kr", "com.ar", "co.il", "com.pl", "com.ua", "co.id"]);
/** The registered domain of a host (`a.b.example.co.uk` -> `example.co.uk`): what Let's Encrypt's weekly limit is counted on. */
export function registeredDomain(host: string): string {
  const parts = host.toLowerCase().replace(/\.+$/, "").split(".");
  if (parts.length <= 2) return parts.join(".");
  const last2 = parts.slice(-2).join(".");
  return SECOND_LEVEL.has(last2) ? parts.slice(-3).join(".") : last2;
}

/** New-certificate orders the hub lets the proxy make per registered domain in 7 days, across every takeover (Let's Encrypt allows 50). */
export const ORDER_BUDGET = 40;
export const ORDER_WINDOW_MS = 7 * 24 * 3_600_000;
/** Orders started in the window, per registered domain, over the items given. */
export function ordersByDomain(items: readonly Pick<TakeoverItem, "certOrders">[], now: Date): Map<string, number> {
  const out = new Map<string, number>();
  for (const i of items) {
    for (const [host, at] of Object.entries(i.certOrders ?? {})) {
      const n = at.filter((t) => now.getTime() - new Date(t).getTime() < ORDER_WINDOW_MS).length;
      if (n > 0) out.set(registeredDomain(host), (out.get(registeredDomain(host)) ?? 0) + n);
    }
  }
  return out;
}

/** Attempts at a new certificate per domain before it is left to the owner. */
export const CERT_MAX_ATTEMPTS = 3;
/** Domains whose certificate is handled per verify call, so one request never holds the server for the whole fleet. */
export const CERT_BATCH = 5;

// ───────────────────────────── gates ─────────────────────────────

export type SwapGate = { ok: true } | { ok: false; code: "no_items" | "not_tested" | "test_failed" | "item_not_ready" | "route_ambiguous" | "no_baseline"; itemRef?: string; host?: string };

/**
 * A hostname that is routed at more than one path across the takeover's domains (or at a path in one app and at its root in another). The test
 * and the check after the switch look at one path per hostname, so a pass on one route would stand for the other. Until every route has its own
 * look, such a takeover is not taken over. Returns the first such host and the app of its second route.
 */
export function ambiguousRoute(items: readonly Pick<TakeoverItem, "state" | "itemRef" | "domains">[]): { host: string; itemRef: string } | null {
  const seen = new Map<string, string>();
  for (const i of items) {
    if (i.state === "skipped") continue;
    for (const d of i.domains) {
      const path = d.path ?? "/";
      const before = seen.get(d.host);
      if (before === undefined) seen.set(d.host, path);
      else if (before !== path) return { host: d.host, itemRef: i.itemRef };
    }
  }
  return null;
}

/**
 * May the ports be taken? Every app that takes part must be prepared. Every domain of an app that runs alongside must have PASSED the
 * temporary check. Apps that share data with Coolify's copy cannot run alongside, so their domains are checked right after the switch
 * instead (and "give back" is the answer to a failure there); they never block here for lack of a test, only for a prepared failure.
 */
/** How long what a test settled (a domain that passed, a yardstick that was read) is good for: a pass older than this does not authorize the switch. */
export const EVIDENCE_FRESH_MS = 10 * 60_000;

/** Is Coolify's answer for this host read and fit to compare with (both of its fetches agree)? A broken answer is a reading too. */
export const hasBaseline = (i: Pick<TakeoverItem, "baseline">, host: string): boolean => !!i.baseline[host] && pairOk(i.baseline[host]);

export function swapGate(items: readonly TakeoverItem[], latest: string | null = null, now?: Date): SwapGate {
  const active = items.filter((i) => i.state !== "skipped");
  if (active.length === 0) return { ok: false, code: "no_items" };
  const route = ambiguousRoute(items);
  if (route) return { ok: false, code: "route_ambiguous", itemRef: route.itemRef, host: route.host };
  // the latest test could not be made (a probe that cannot be read), or is not finished (it was interrupted): an earlier pass does not stand for it
  if (latest === "probe_unavailable" || latest === "test_open") {
    for (const i of active) {
      if (i.exclusive || i.afterSwitch) continue;
      const d = i.domains[0];
      if (d) return { ok: false, code: "not_tested", itemRef: i.itemRef, host: d.host };
    }
  }
  for (const i of active) {
    if (i.state !== "prepared") return { ok: false, code: "item_not_ready", itemRef: i.itemRef };
    // every routed domain, an app that starts at the switch included, needs Coolify's answer read before the switch: the check after it holds the copy to it
    if (now) for (const d of i.domains) if (!hasBaseline(i, d.host)) return { ok: false, code: "no_baseline", itemRef: i.itemRef, host: d.host };
    if (i.exclusive || i.afterSwitch) continue;
    for (const d of i.domains) {
      if (d.tempCheck === "failed") return { ok: false, code: "test_failed", itemRef: i.itemRef, host: d.host };
      if (d.tempCheck !== "ok") return { ok: false, code: "not_tested", itemRef: i.itemRef, host: d.host };
      // a pass is good for a while: one produced longer ago than that (the owner came back late) is tested again, whatever the flag says
      if (now && !(d.passedAt && now.getTime() - Date.parse(d.passedAt) < EVIDENCE_FRESH_MS)) return { ok: false, code: "not_tested", itemRef: i.itemRef, host: d.host };
    }
  }
  return { ok: true };
}

/** The path each routed-at-a-path domain is probed at (host -> path), for the items given. A host on two paths is probed at its first. */
export function pathsOf(items: readonly Pick<TakeoverItem, "domains">[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of items) for (const d of i.domains) if (d.path && out[d.host] === undefined) out[d.host] = d.path;
  return out;
}

/** Every domain of the apps that take part, with the app it belongs to. */
export function domainsOf(items: readonly TakeoverItem[]): Array<{ itemRef: string; host: string }> {
  return items.filter((i) => i.state !== "skipped").flatMap((i) => i.domains.map((d) => ({ itemRef: i.itemRef, host: d.host })));
}

/** Done when every domain passed its check after the swap and holds a new certificate. */
export function isVerified(items: readonly TakeoverItem[]): boolean {
  const active = items.filter((i) => i.state !== "skipped");
  const domainsDone = (i: TakeoverItem): boolean => i.domains.every((d) => d.finalCheck === "ok" && certDone(d.cert)) && (i.ready === undefined || i.ready === "ok");
  return active.length > 0 && active.every((i) => (i.kind === "database" ? i.verify?.state === "ok" : i.kind === "service" ? membersVerified(i) && domainsDone(i) : domainsDone(i)));
}

/** The containers an item of the takeover stands for on the Coolify side, in the order they are STARTED (a service: dependencies first; stop is the reverse). */
export function ctrsOf(i: Pick<TakeoverItem, "container" | "members" | "itemRef">): Array<RecordedCtr & { restart: InPlaceRestartPolicy; ports: string; itemRef: string }> {
  const one = (c: { id: string; name: string; image: string; restart: InPlaceRestartPolicy }) => ({ id: c.id, name: c.name, image: c.image, restart: c.restart, ports: "", itemRef: i.itemRef });
  if (i.members && i.members.length > 0) return i.members.map((m) => one(m.container));
  return i.container ? [one(i.container)] : [];
}

/**
 * The containers to STOP for an item, in stop order (a service: dependents first, so what writes goes quiet before what it writes to; the
 * reverse of the start order). `rest` and `db` split a service's members into the database-like ones (stopped last, after their yardstick was
 * read again) and the others; `all` is every one.
 */
export function stopCtrs(i: Pick<TakeoverItem, "container" | "members" | "itemRef">, part: "all" | "rest" | "db" = "all"): ReturnType<typeof ctrsOf> {
  const rev = [...ctrsOf(i)].reverse();
  if (part === "all" || !i.members || i.members.length === 0) return part === "db" ? [] : rev;
  const dbIds = new Set(i.members.filter((m) => m.engine).map((m) => m.container.id));
  return rev.filter((c) => (part === "db") === dbIds.has(c.id));
}

/** An app with no domain to probe (a queue worker, a cron runner, a bot): taken over like any other app, but never tested over HTTP, and judged after the switch by its container. */
export const isWorker = (i: Pick<TakeoverItem, "kind" | "domains">): boolean => (i.kind === undefined || i.kind === "app") && i.domains.length === 0;

/** Does the item have Coolify containers to switch (an app or database with its container, a service with its members)? */
export const hasCtrs = (i: Pick<TakeoverItem, "container" | "members">): boolean => !!i.container || (i.members?.length ?? 0) > 0;

/** A service is done when every member came up ready and every database-like member answered the same, besides its domains. */
export const membersVerified = (i: Pick<TakeoverItem, "members">): boolean => (i.members ?? []).length > 0 && (i.members ?? []).every((m) => m.ready === "ok" && (!m.engine || m.dbVerify?.state === "ok"));

/** What the screen is shown: no uuid, no container id, no tag, no baseline. */
export function toItemView(i: TakeoverItem): TakeoverItemView {
  const iconKey = iconKeyForImages([i.container?.image, ...(i.members ?? []).map((m) => m.container.image)]);
  return {
    itemRef: i.itemRef,
    name: i.name,
    ...(i.appId ? { appId: i.appId } : {}),
    ...(iconKey ? { iconKey } : {}),
    ...(i.kind === "database" ? { kind: i.kind, ...(i.verify ? { verify: i.verify } : {}), ...(i.login ? { login: i.login } : {}), ...(i.spec ? { spec: i.spec } : {}) } : {}),
    ...(i.kind === "service" ? { kind: i.kind, members: memberViews(i.members ?? []) } : {}),
    ...(i.kind !== "database" && i.spec ? { spec: i.spec } : {}), // a service names the credential variables it could not be matched on; its members carry their own read-back
    ...(i.envCarried?.length ? { envCarried: i.envCarried } : {}),
    ...(i.exactImage ? { exactImage: i.exactImage } : {}),
    buildMode: i.buildMode,
    ...(i.state === "skipped" ? { skipped: true } : {}),
    ...(i.exclusive ? { exclusive: true } : {}),
    ...(i.rebuildDeclined ? { rebuildDeclined: true } : {}),
    ...(i.afterSwitch ? { afterSwitch: true } : {}),
    ...(i.switchReason ? { switchReason: i.switchReason } : i.exclusive ? { switchReason: "shares_data" as const } : {}),
    ...(i.ready ? { ready: i.ready } : {}),
    ...(i.issues.length ? { issues: i.issues } : {}),
    domains: i.domains.map((d) => ({ host: d.host, ...(d.path ? { path: d.path } : {}), tempCheck: d.tempCheck, finalCheck: d.finalCheck, cert: d.cert, ...(d.check ? { check: d.check } : {}), ...(d.finalCheckInfo ? { finalCheckInfo: d.finalCheckInfo } : {}) })),
  };
}

export const isBuildMode = (v: unknown): v is TakeoverBuildMode => v === "reuse-image" || v === "rebuild-verify";

/** Hex commit sha accepted onto the adopted deployment (a bad value is dropped: it only ever shows as the deployed commit). */
export const cleanCommit = (v: string | null | undefined): string | null => (v && /^[0-9a-f]{7,64}$/.test(v) ? v : null);
