import { buildProxySetupScript, PROXY_DNS_ENV_PATH, PROXY_NAME, type ProxySetupOpts } from "../deploy/deploy-script";

/** What the DNS-01 resolver keeps on a server: the provider credentials and its certificate store (classic and swarm ingress). */
export const PROXY_DNS_FILES = [PROXY_DNS_ENV_PATH, "/etc/tugra/letsencrypt/acme-dns.json", "/etc/tugra/letsencrypt-swarm/acme-dns.json"];

/** Printed by the probe / the cleanup when the server holds DNS-01 files or a proxy started with that resolver. */
export const DNS_FOUND_MARK = "TUGRA_DNS_FOUND";
/** Printed by the cleanup before it replaces a proxy that was running. */
export const PROXY_WAS_RUNNING_MARK = "TUGRA_PROXY_WAS_RUNNING";

/** Sets `found=1` when there is anything of the DNS-01 resolver on the server. */
function detectLines(): string[] {
  return [
    "found=0",
    `for p in ${PROXY_DNS_FILES.join(" ")}; do if [ -e "$p" ]; then found=1; fi; done`,
    `if docker inspect -f '{{json .Args}}' ${PROXY_NAME} 2>/dev/null | grep -q 'certificatesresolvers.le-dns'; then found=1; fi`,
  ];
}

/** Read-only: says whether there is anything to remove. */
export function buildDnsProbeScript(): string {
  return [...detectLines(), `if [ "$found" = 1 ]; then echo ${DNS_FOUND_MARK}; fi`].join("\n");
}

/**
 * Remove the DNS-01 credentials and certificate store, and bring a running proxy back without that resolver through the ordinary
 * proxy setup script. A no-op on a server that holds neither. The container goes first: its environment carries the credentials and
 * a running proxy would write the store again. A stopped proxy is removed and left for the next start to create.
 */
export function buildDnsCleanupScript(proxy: ProxySetupOpts): string {
  const setup = buildProxySetupScript({ ...proxy, dnsProvider: null, dnsCreds: null, panel: proxy.panel ? { ...proxy.panel, resolver: "le" } : proxy.panel, force: true });
  return [
    "set -e",
    // Without an answering daemon the proxy cannot be seen, so nothing may be reported as removed.
    `if command -v docker >/dev/null 2>&1; then docker info >/dev/null 2>&1 || { echo "docker is not answering" >&2; exit 1; }; fi`,
    ...detectLines(),
    `if [ "$found" = 0 ]; then exit 0; fi`,
    `echo ${DNS_FOUND_MARK}`,
    "state=absent",
    `if docker inspect ${PROXY_NAME} >/dev/null 2>&1; then state=$(docker inspect -f '{{.State.Status}}' ${PROXY_NAME}); docker rm -f ${PROXY_NAME} >/dev/null; fi`,
    `rm -f ${PROXY_DNS_FILES.join(" ")}`,
    `case "$state" in running|restarting)`,
    `echo ${PROXY_WAS_RUNNING_MARK}`,
    "(",
    setup,
    ")",
    ";;",
    "esac",
  ].join("\n");
}
