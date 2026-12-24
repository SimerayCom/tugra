/**
 * The address ranges a compose file picks for its own networks (`networks.<name>.ipam.config[].subnet`). Docker gives the bridge the first
 * address and the server a route for the range, and only compares it with other Docker networks: a range that holds the server's gateway, its
 * private network or a public address takes that traffic away from the whole server. So a range must be private (checked with the policy),
 * and may not meet a route the server already has (checked on the server, right before the network is made).
 */
import { parseComposeYaml } from "./compose-yaml";

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

const num = (ip: string): number | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m || m.slice(1).some((p) => Number(p) > 255 || (p.length > 1 && p.startsWith("0")))) return null;
  return m.slice(1).reduce((n, p) => n * 256 + Number(p), 0);
};

/** First and last address of an IPv4 range, as numbers; null when the text is not one. */
export function ipv4Range(cidr: string): [number, number] | null {
  const m = /^([\d.]+)\/(\d{1,2})$/.exec(cidr);
  const ip = m ? num(m[1]) : null;
  if (!m || ip === null || Number(m[2]) > 32) return null;
  const size = 2 ** (32 - Number(m[2]));
  const first = Math.floor(ip / size) * size;
  return [first, first + size - 1];
}

const PRIVATE = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"].map((c) => ipv4Range(c)!);

/** Why a range is not accepted, or null. IPv6: unique local addresses only (fc00::/7). */
export function subnetProblem(cidr: unknown): string | null {
  if (typeof cidr !== "string") return "it is not an address range";
  const r = ipv4Range(cidr);
  if (r) return PRIVATE.some(([a, b]) => r[0] >= a && r[1] <= b) ? null : "only a private range is accepted: inside 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16";
  if (/^[0-9a-f:]+\/\d{1,3}$/i.test(cidr)) return /^f[cd][0-9a-f]{2}:/i.test(cidr) && Number(cidr.split("/")[1]) >= 7 ? null : "only a unique local IPv6 range (fc00::/7) is accepted";
  return "it is not an address range";
}

/** `[network key, range]` of every range the text asks for (external networks have none of their own). */
export function composeSubnets(text: string): [string, unknown][] {
  let doc: unknown;
  try {
    doc = parseComposeYaml(text);
  } catch {
    return []; // the policy refuses such a file
  }
  const nets = (doc as { networks?: unknown } | null)?.networks;
  if (!nets || typeof nets !== "object" || Array.isArray(nets)) return [];
  return Object.entries(nets as Record<string, unknown>).flatMap(([key, n]) => networkSubnets(n).map((s): [string, unknown] => [key, s]));
}

export function networkSubnets(network: unknown): unknown[] {
  const cfg = (network as { ipam?: { config?: unknown } } | null)?.ipam?.config;
  return (Array.isArray(cfg) ? cfg : cfg ? [cfg] : []).map((c) => (c as { subnet?: unknown } | null)?.subnet).filter((s) => s != null);
}

/**
 * Before `up`: stop when a range the stack asks for meets a route of the server (its own networks, or the address of its gateway). Docker's
 * own bridges are left out: Docker compares those itself. A network that is there with this very range is kept as it is. The routes are read
 * from the server's network namespace by a container of the agent's image that can do nothing else.
 */
export function subnetRouteSteps(project: string, text: string): string[] {
  const wanted = composeSubnets(text).flatMap(([key, s]) => {
    const r = typeof s === "string" ? ipv4Range(s) : null;
    return r ? [{ key, cidr: s as string, r }] : [];
  });
  if (wanted.length === 0) return [];
  return [
    "tugra_range_free() {",
    `  case " $(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' "$1" 2>/dev/null) " in *" $2 "*) return 0;; esac`,
    '  if [ -z "$TUGRA_ROUTES" ]; then',
    '    TUGRA_ROUTES=$(docker run --rm --pull never --network host --userns host --read-only --cap-drop ALL --security-opt no-new-privileges --entrypoint cat "$TUGRA_AGENT_IMAGE" /proc/net/route) && [ -n "$TUGRA_ROUTES" ] || { echo "TUGRA: could not read the routes of this server, so the address range $2 was not checked and the network was not made"; exit 1; }',
    "  fi",
    "  while read -r TUGRA_IF TUGRA_D TUGRA_G _ _ _ _ TUGRA_M _; do",
    '    case "$TUGRA_IF" in Iface|docker*|"*"|"") continue;; esac',
    '    [[ "$TUGRA_IF" =~ ^(br-[0-9a-f]{12}|veth.*)$ ]] && continue',
    // little-endian hex, as the kernel prints it
    // a default route, also one cut in halves (0.0.0.0/1 and 128.0.0.0/1, a VPN that takes all traffic), says only where the gateway is
    '    case "$TUGRA_M" in *FF) ;; *) TUGRA_D=$TUGRA_G; TUGRA_M=FFFFFFFF; [ "$TUGRA_G" != 00000000 ] || continue;; esac',
    "    TUGRA_D=$((16#${TUGRA_D:6:2}${TUGRA_D:4:2}${TUGRA_D:2:2}${TUGRA_D:0:2})); TUGRA_M=$((16#${TUGRA_M:6:2}${TUGRA_M:4:2}${TUGRA_M:2:2}${TUGRA_M:0:2}))",
    '    if [ "$TUGRA_D" -le "$4" ] && [ $((TUGRA_D + 4294967295 - TUGRA_M)) -ge "$3" ]; then echo "TUGRA: the address range $2 of the network $1 is already in use by this server (interface $TUGRA_IF): choose another one in the compose file, or leave ipam out"; exit 1; fi',
    '  done <<< "$TUGRA_ROUTES"',
    "}",
    'TUGRA_ROUTES=""',
    ...wanted.map((w) => `tugra_range_free ${shq(`${project}_${w.key}`)} ${shq(w.cidr)} ${w.r[0]} ${w.r[1]}`),
  ];
}
