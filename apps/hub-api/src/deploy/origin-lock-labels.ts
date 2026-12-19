import { X509Certificate } from "node:crypto";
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
export function aopTlsLabels(router: string, app: { id: string; ipAllowlist?: readonly string[] | null; cloudflareAop?: boolean | null; cloudflareAopCa?: string | null }): string[] {
  if (!app.cloudflareAop || !hasCloudflareLock(app.ipAllowlist)) return [];
  // the app's own certificate (in its own file) when it has one, Cloudflare's shared one otherwise
  const option = app.cloudflareAopCa ? originLockAppAopOption(app.id) : CLOUDFLARE_AOP_TLS_OPTION;
  return [`traefik.http.routers.${router}.tls.options=${option}@file`];
}
/** File name prefix of the per-app files; the reconcile removes any of them that no setting asks for and no container names any more. */
export const ORIGIN_LOCK_APP_FILE_PREFIX = "tugra-origin-";
export const originLockAppFile = (appId: string): string => `${ORIGIN_LOCK_APP_FILE_PREFIX}${appId}.yml`;
export const originLockAppMiddleware = (appId: string): string => `${ORIGIN_LOCK_APP_FILE_PREFIX}${appId}-ip`;
/** The TLS option, in the app's own file, of an app that trusts its own origin-pull certificate instead of Cloudflare's shared one. */
export const originLockAppAopOption = (appId: string): string => `${ORIGIN_LOCK_APP_FILE_PREFIX}${appId}-aop`;

/** The most certificates an app's own origin-pull bundle may hold. */
export const AOP_CA_MAX_CERTS = 5;

/**
 * The owner's own origin-pull certificate(s), as pasted (the certificate uploaded to Cloudflare for the zone, or the CA that signed it): every
 * PEM certificate block is parsed and written again from the parsed certificate, so the stored text is only base64 lines between the markers
 * (it goes into the proxy's YAML). Anything that is not a certificate (a private key above all) refuses the whole text: null.
 */
export function normalizeAopCa(text: string): string | null {
  if (/PRIVATE KEY/.test(text)) return null;
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0 || blocks.length > AOP_CA_MAX_CERTS) return null;
  try {
    return blocks.map((b) => new X509Certificate(b).toString().trim()).join("\n");
  } catch {
    return null;
  }
}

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

/** A Traefik TLS option that requires a client certificate signed by one of `pem`'s certificates (inline, a YAML block scalar). */
function clientAuthYaml(name: string, pem: string): string[] {
  return [
    `    ${name}:`,
    "      clientAuth:",
    "        clientAuthType: RequireAndVerifyClientCert",
    "        caFiles:",
    "          - |",
    ...pem.trim().split("\n").map((l) => `            ${l}`),
  ];
}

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
export function originLockFiles(apps: ReadonlyArray<{ id: string; ipAllowlist: readonly string[] | null | undefined; cloudflareAop?: boolean | null; cloudflareAopCa?: string | null }>, ranges: readonly string[] = CLOUDFLARE_IP_RANGES): OriginLockFiles {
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
    ...clientAuthYaml(CLOUDFLARE_AOP_TLS_OPTION, CLOUDFLARE_ORIGIN_PULL_CA),
    "",
  ].join("\n");
  const out: OriginLockFiles["apps"] = [];
  for (const a of [...apps].sort((x, y) => x.id.localeCompare(y.id))) {
    if (!hasCloudflareLock(a.ipAllowlist)) continue;
    const own = operatorRanges(a.ipAllowlist);
    // the owner's own origin-pull certificate, parsed again here: a stored text that no longer parses defines no option (fail-closed)
    const ca = a.cloudflareAop && a.cloudflareAopCa ? normalizeAopCa(a.cloudflareAopCa) : null;
    if (!own.length && !ca) continue;
    // A per-app file always defines BOTH of its names, whatever the app's current settings need: a running container keeps naming what it
    // was deployed with until its next deploy, and a file that lost one of them (operator addresses removed, the own certificate cleared)
    // would drop that container's router at once. The allowlist is Cloudflare's ranges plus the operator's own (none: Cloudflare's only), the
    // TLS option the owner's certificate (none: Cloudflare's shared one), so each name always means what the current settings mean.
    out.push({
      name: originLockAppFile(a.id),
      body: [
        head,
        "http:",
        "  middlewares:",
        ...allowListYaml(originLockAppMiddleware(a.id), [...new Set([...ranges, ...own])]),
        "tls:",
        "  options:",
        ...clientAuthYaml(originLockAppAopOption(a.id), ca ?? CLOUDFLARE_ORIGIN_PULL_CA),
        "",
      ].join("\n"),
    });
  }
  return { shared, apps: out };
}
