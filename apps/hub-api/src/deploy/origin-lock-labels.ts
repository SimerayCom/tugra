import { CLOUDFLARE_ORIGIN_PULL_CA } from "./cloudflare-origin-pull-ca";
import { CLOUDFLARE_ALLOWLIST_ENTRY, CLOUDFLARE_IP_RANGES, ORIGIN_LOCK_REMOVED_HEADERS, expandIpAllowlist, hasCloudflareLock } from "@tugra/shared";

/**
 * The Cloudflare lock's middlewares live in the proxy's file provider (/dynamic, watched), not in an app's labels: Cloudflare's
 * ranges are then rewritten in one file per server when they change and the proxy picks them up at once, with no app restarted and
 * no label to re-render. A router whose file middleware is missing is not served at all (fail-closed).
 * - ORIGIN_LOCK_SHARED_FILE: `tugra-cloudflare-ip` (an ipAllowList of the edge ranges) and `tugra-cloudflare-headers` (the removal of
 *   the client-address headers Cloudflare passes through), shared by every locked app on the server.
 * - originLockAppFile(appId): only for a locked app that also admits the operator's own addresses: an allowlist is ONE list (two
 *   chained allowlists would admit only addresses in both), so that app gets its own `tugra-origin-<id>-ip` over both.
 */
export const ORIGIN_LOCK_SHARED_FILE = "tugra-cloudflare.yml";
export const CLOUDFLARE_IP_MIDDLEWARE = "tugra-cloudflare-ip";
export const CLOUDFLARE_HEADERS_MIDDLEWARE = "tugra-cloudflare-headers";
/**
 * Authenticated Origin Pulls: the TLS option (in the shared file) that requires a client certificate signed by Cloudflare's origin-pull CA.
 * A router of a locked app that asks for it names this option: a TLS connection that does not come from Cloudflare (with "Authenticated
 * Origin Pulls" on for the zone) is refused before any HTTP is read, a stronger check than the address allowlist alone.
 */
export const CLOUDFLARE_AOP_TLS_OPTION = "tugra-cloudflare-aop";

/** The router label that applies it, or none: only for an app with the Cloudflare lock that asks for it. */
export function aopTlsLabels(router: string, ipAllowlist: readonly string[] | null | undefined, cloudflareAop: boolean | null | undefined): string[] {
  return cloudflareAop && hasCloudflareLock(ipAllowlist) ? [`traefik.http.routers.${router}.tls.options=${CLOUDFLARE_AOP_TLS_OPTION}@file`] : [];
}
/** File name prefix of the per-app files; the reconcile removes any of them that no setting asks for and no container names any more. */
export const ORIGIN_LOCK_APP_FILE_PREFIX = "tugra-origin-";
export const originLockAppFile = (appId: string): string => `${ORIGIN_LOCK_APP_FILE_PREFIX}${appId}.yml`;
export const originLockAppMiddleware = (appId: string): string => `${ORIGIN_LOCK_APP_FILE_PREFIX}${appId}-ip`;

/** The operator's own entries of a locked allowlist (addresses and CIDRs), once each, in their stored order. */
function operatorRanges(entries: readonly string[] | null | undefined): string[] {
  return [...new Set((entries ?? []).filter((e) => !!e && e !== CLOUDFLARE_ALLOWLIST_ENTRY))];
}

/**
 * The Traefik labels of an app's IP gate, in the order the router's middleware chain must run them.
 *
 * - Without the Cloudflare entry: `<r>-ip`, an ipallowlist over the allowlist's addresses and CIDRs, exactly the single label it
 *   always was. No ipStrategy is set, so Traefik judges the address of the hop that connected to it, never a forwarded header.
 * - With it: no gate label at all; the chain names the file middlewares (see ORIGIN_LOCK_SHARED_FILE): the shared Cloudflare
 *   allowlist, or the app's own one when it also admits operator addresses, then the header removal.
 *
 * An empty allowlist emits nothing (byte-identical labels for every app without one).
 */
export function ipGateLabels(r: string, ipAllowlist: readonly string[] | null | undefined, appId: string): { labels: string[]; middlewares: string[] } {
  const { sourceRanges, cloudflare } = expandIpAllowlist(ipAllowlist);
  if (!sourceRanges.length) return { labels: [], middlewares: [] };
  if (!cloudflare) return { labels: [`traefik.http.middlewares.${r}-ip.ipallowlist.sourcerange=${sourceRanges.join(",")}`], middlewares: [`${r}-ip`] };
  const gate = operatorRanges(ipAllowlist).length ? originLockAppMiddleware(appId) : CLOUDFLARE_IP_MIDDLEWARE;
  return { labels: [], middlewares: [`${gate}@file`, `${CLOUDFLARE_HEADERS_MIDDLEWARE}@file`] };
}

/**
 * The rate limiter's source criterion. Traefik keys a rate limit on the connecting address by default; behind the
 * Cloudflare lock that address is always one of Cloudflare's, so the visitor is read from `CF-Connecting-IP`
 * instead (Cloudflare overwrites it, and the lock refuses any other hop). Without the lock nothing changes.
 */
export function rateLimitSourceLabels(r: string, ipAllowlist: readonly string[] | null | undefined): string[] {
  return hasCloudflareLock(ipAllowlist) ? [`traefik.http.middlewares.${r}-rl.ratelimit.sourcecriterion.requestheadername=CF-Connecting-IP`] : [];
}

/** A YAML scalar: JSON's double-quoted string is valid YAML and escapes anything an entry could carry. */
const q = (s: string): string => JSON.stringify(s);

function allowListYaml(name: string, ranges: readonly string[]): string[] {
  return [`    ${name}:`, "      ipAllowList:", "        sourceRange:", ...ranges.map((r) => `          - ${q(r)}`)];
}

/** The origin-lock files of one server: the shared file, and one file per locked app there that also admits operator addresses. */
export interface OriginLockFiles {
  shared: string;
  apps: Array<{ name: string; body: string }>;
  /** Per-app file names a server keeps although none of its own apps' settings ask for them (a locked app of another server, which may be
   *  moved back; an app whose deploy is under way): see originLockFilesFor. */
  keep?: string[];
}

/**
 * Renders the origin-lock files for the locked single-server apps of one server (`apps`: their ids and allowlists; an app without
 * the Cloudflare entry is ignored). The shared file is written on every server the reconcile reaches, locked apps or not, so a lock
 * switched on later finds it in place.
 */
export function originLockFiles(apps: ReadonlyArray<{ id: string; ipAllowlist: readonly string[] | null | undefined }>, ranges: readonly string[] = CLOUDFLARE_IP_RANGES): OriginLockFiles {
  const head = "# Written by Tugra (Cloudflare lock). Rewritten in place when Cloudflare's ranges change; do not edit.";
  const shared = [
    head,
    "http:",
    "  middlewares:",
    ...allowListYaml(CLOUDFLARE_IP_MIDDLEWARE, ranges),
    `    ${CLOUDFLARE_HEADERS_MIDDLEWARE}:`,
    "      headers:",
    "        customRequestHeaders:",
    // An empty value removes the header.
    ...ORIGIN_LOCK_REMOVED_HEADERS.map((h) => `          ${q(h)}: ""`),
    // Authenticated Origin Pulls (see CLOUDFLARE_AOP_TLS_OPTION): defined here for every server, used only by the routers that name it
    "tls:",
    "  options:",
    `    ${CLOUDFLARE_AOP_TLS_OPTION}:`,
    "      clientAuth:",
    "        clientAuthType: RequireAndVerifyClientCert",
    "        caFiles:",
    "          - |",
    ...CLOUDFLARE_ORIGIN_PULL_CA.trim().split("\n").map((l) => `            ${l}`),
    "",
  ].join("\n");
  const out: OriginLockFiles["apps"] = [];
  for (const a of [...apps].sort((x, y) => x.id.localeCompare(y.id))) {
    if (!hasCloudflareLock(a.ipAllowlist)) continue;
    const own = operatorRanges(a.ipAllowlist);
    if (!own.length) continue;
    out.push({
      name: originLockAppFile(a.id),
      body: [head, "http:", "  middlewares:", ...allowListYaml(originLockAppMiddleware(a.id), [...new Set([...ranges, ...own])]), ""].join("\n"),
    });
  }
  return { shared, apps: out };
}
