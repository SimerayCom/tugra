/**
 * The fixed proxy network. `tugra-proxy` used to be created with no subnet, so Docker picked one and the proxy got whatever address came
 * first: an app could not tell the proxy from any other container on the network, and nobody could pin an address on it. A network created
 * now (a new server, or a server that never had a domained app) gets a fixed subnet, a fixed gateway and a dynamic range in its upper half;
 * the proxy is attached at PROXY_FIXED_IP, outside that range, so no container is ever handed the proxy's address by Docker, and a tenant
 * may not ask for one (assertNoProxyNetworkAddress for docker-run options, compose-safety for `ipv4_address` on a Tugra network).
 *
 * An existing network is NEVER touched by a deploy: re-creating it detaches every routed app at once, so it is a planned step the operator
 * starts (POST /servers/:id/proxy/network/migrate → buildProxyNetworkMigrateScript). Until then the server keeps working exactly as before.
 * The subnet is a fixed private /21 picked to stay clear of Docker's default pools, common cloud VPC ranges and Tailscale (100.64/10); when
 * it is already taken on a box, the network is created the old way and the box is told apart by the label (no fixed address there).
 */
import { PROXY_NETWORK } from "./deploy-script";

export const PROXY_NET_SUBNET = "10.231.0.0/21";
export const PROXY_NET_GATEWAY = "10.231.0.1";
/** Docker hands out dynamic addresses from here only (about as many as a Linux bridge has ports); the proxy's fixed address lies outside it. */
export const PROXY_NET_IP_RANGE = "10.231.4.0/22";
export const PROXY_FIXED_IP = "10.231.0.2";
/** Marks a network created on the fixed subnet by Tugra (the version lets a later layout be told apart). */
export const PROXY_NET_LABEL_KEY = "io.tugra.proxy-net";
export const PROXY_NET_LABEL_VALUE = "fixed-v1";

const FIXED_CREATE = `docker network create --subnet ${PROXY_NET_SUBNET} --gateway ${PROXY_NET_GATEWAY} --ip-range ${PROXY_NET_IP_RANGE} --label ${PROXY_NET_LABEL_KEY}=${PROXY_NET_LABEL_VALUE}`;

/** Shell: the label value of the proxy network ("" when absent or unlabelled). */
const LABEL_OF = (net: string) => `docker network inspect -f '{{index .Labels "${PROXY_NET_LABEL_KEY}"}}' ${net} 2>/dev/null`;

/**
 * Shell lines that make sure `tugra-proxy` exists: created on the fixed subnet when it is missing, the old way when that subnet is taken,
 * and left exactly as it is when it exists. Safe to run concurrently (a lost race finds the network there).
 */
export function proxyNetworkEnsureLines(): string[] {
  return [
    `if ! docker network inspect ${PROXY_NETWORK} >/dev/null 2>&1; then`,
    `  ${FIXED_CREATE} ${PROXY_NETWORK} >/dev/null 2>&1 || docker network create ${PROXY_NETWORK} >/dev/null 2>&1 || true`,
    "fi",
  ];
}

/**
 * Shell lines that set TUGRA_PROXY_IP_ARG to `--ip <fixed>` when `tugra-proxy` is the fixed network, else to nothing (an old network
 * has no user subnet, where Docker refuses `--ip`). Used on the proxy's `docker run` line.
 */
export function proxyIpArgLines(): string[] {
  return [`TUGRA_PROXY_IP_ARG=""`, `if [ "$(${LABEL_OF(PROXY_NETWORK)})" = "${PROXY_NET_LABEL_VALUE}" ]; then TUGRA_PROXY_IP_ARG="--ip ${PROXY_FIXED_IP}"; fi`];
}

/** Markers the migrate script prints (the hub reads them). */
export const PROXYNET_MARK = "TUGRA_PROXYNET=";

/**
 * The operator-started move of an existing server onto the fixed proxy network. Every container on `tugra-proxy` is detached and attached
 * again with its aliases, the proxy first and at its fixed address; routed apps do not answer for the few seconds in between (a planned
 * step, never run by a deploy). It checks before touching anything: already fixed → nothing to do; not a local bridge (a swarm overlay) →
 * refused; the fixed subnet taken on this box → refused, nothing changed. If the fixed network cannot be created after the old one was
 * removed (should not happen after the check), the old layout is restored and every container attached again.
 * Prints `TUGRA_PROXYNET=<already|not-bridge|subnet-unavailable|done|restored>`; exit 0 for already/done.
 */
export function buildProxyNetworkMigrateScript(proxyContainer: string): string {
  const N = PROXY_NETWORK;
  return [
    "set -u",
    `cur=$(${LABEL_OF(N)})`,
    `if [ "$cur" = "${PROXY_NET_LABEL_VALUE}" ]; then echo "${PROXYNET_MARK}already"; exit 0; fi`,
    `drv=$(docker network inspect -f '{{.Driver}}' ${N} 2>/dev/null || echo missing)`,
    `if [ "$drv" != "bridge" ] && [ "$drv" != "missing" ]; then echo "${PROXYNET_MARK}not-bridge"; exit 3; fi`,
    // probe the fixed subnet on a scratch network first: a clash with another network is found before anything is detached
    `docker network rm ${N}-next >/dev/null 2>&1 || true`,
    `if ! ${FIXED_CREATE} ${N}-next >/dev/null 2>&1; then echo "${PROXYNET_MARK}subnet-unavailable"; exit 3; fi`,
    `docker network rm ${N}-next >/dev/null 2>&1`,
    `members=""`,
    `if [ "$drv" = "bridge" ]; then`,
    `  members=$(docker network inspect -f '{{range $id, $c := .Containers}}{{$c.Name}} {{end}}' ${N})`,
    `  state=$(mktemp)`,
    // one line per container: name, then its aliases on the network
    `  for c in $members; do echo "$c $(docker inspect -f '{{with index .NetworkSettings.Networks "${N}"}}{{range .Aliases}}{{.}} {{end}}{{end}}' "$c" 2>/dev/null)" >> "$state"; done`,
    `  for c in $members; do docker network disconnect -f ${N} "$c" >/dev/null 2>&1 || true; done`,
    `  docker network rm ${N} >/dev/null`,
    `fi`,
    `attach() { # $1 = extra args for the proxy`,
    `  [ -n "\${state:-}" ] || return 0`,
    `  while read -r c aliases; do`,
    `    [ "$c" = "${proxyContainer}" ] || continue`,
    `    docker network connect $1 ${N} "$c" >/dev/null 2>&1 || docker network connect ${N} "$c" >/dev/null 2>&1 || true`,
    `  done < "$state"`,
    `  while read -r c aliases; do`,
    `    [ "$c" = "${proxyContainer}" ] && continue`,
    `    args=""; for a in $aliases; do args="$args --alias $a"; done`,
    `    docker network connect $args ${N} "$c" >/dev/null 2>&1 || docker network connect ${N} "$c" >/dev/null 2>&1 || true`,
    `  done < "$state"`,
    `}`,
    `if ${FIXED_CREATE} ${N} >/dev/null; then`,
    `  attach "--ip ${PROXY_FIXED_IP}"`,
    `  echo "${PROXYNET_MARK}done"; exit 0`,
    `fi`,
    `docker network create ${N} >/dev/null 2>&1 || true`,
    `attach ""`,
    `echo "${PROXYNET_MARK}restored"; exit 4`,
  ].join("\n");
}

/**
 * A docker-run option string asks for a fixed address (`--ip`, `--ip6`, `--link-local-ip`). On a domained app that address would be on the
 * proxy network (its first network), where a tenant could take the proxy's address while the proxy restarts: refused there.
 */
export function asksFixedAddress(tokens: readonly string[]): string | null {
  for (const t of tokens) {
    const m = /^(--ip6?|--link-local-ip)(=|$)/.exec(t);
    if (m) return m[1];
  }
  return null;
}
