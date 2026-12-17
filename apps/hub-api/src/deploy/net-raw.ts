import { parseComposeYaml } from "./compose-yaml";

/**
 * NET_RAW: the Linux capability that lets a container open raw sockets: forge the source address of a packet and send ARP replies. Docker
 * grants it by default, and every tenant container of a server sits on a network it shares with other tenants' containers and with the
 * ingress proxy (tugra-proxy, tugra-net, tugra-apps). A tenant that keeps it can answer as the proxy or as another tenant's app at the
 * address level (a forged source IP; an ARP reply that sends a neighbour's traffic to the attacker), whatever names it is allowed to take.
 * Measured on a real bridge: with the default capabilities both work, with `--cap-drop NET_RAW` both fail with "Operation not permitted".
 *
 * So Tugra drops it from every container that runs tenant code: a classic app and its hooks, a compose service (and its hook runs), a
 * swarm service, a managed database. Ordinary traffic (TCP, UDP, DNS, HTTP, and `ping`, which Docker lets run through unprivileged ICMP
 * sockets) does not need it.
 *
 * It comes back only by the INSTANCE OWNER's explicit, recorded opt-in for the app (`allowPrivilegedDockerOptions`, owner only, audited:
 * the same switch that allows host binds and privileged docker options). A tenant can never write `cap_add: NET_RAW` / `--cap-add NET_RAW`
 * itself (it is no longer in the allowlist, see compose-safety.ts) and a hub-verified catalog template can name it only in its own
 * reviewed exceptions. A container that explicitly adds it (or ALL) is left alone: Docker refuses a capability that is both added and dropped.
 *
 * Tugra's own infrastructure containers are not tenant code and are decided separately: the helpers run `--cap-drop ALL`; the proxy, agent and
 * updater are unchanged.
 */
export const NET_RAW = "NET_RAW";

/** The one flag every tenant `docker run` / `docker service create` carries. */
export const DROP_NET_RAW_FLAG = `--cap-drop ${NET_RAW}`;

/** The instance owner's opt-in for this app: raw sockets stay as Docker's default gives them. */
export const keepsNetRaw = (app: { allowPrivilegedDockerOptions?: boolean | null }): boolean => app.allowPrivilegedDockerOptions === true;

/** `--cap-drop NET_RAW` for a classic container ("" for an app whose owner opted in, so the line stays as it was). */
export function netRawFlags(app: { allowPrivilegedDockerOptions?: boolean | null }): string {
  return keepsNetRaw(app) ? "" : DROP_NET_RAW_FLAG;
}

const capName = (c: unknown): string => String(c).trim().toUpperCase().replace(/^CAP_/, "");

/** Does this service state a capability that cannot be dropped as well (NET_RAW or ALL added, or privileged)? */
function addsNetRaw(def: Record<string, unknown>): boolean {
  if (def.privileged === true || String(def.privileged).toLowerCase() === "true") return true;
  const add = Array.isArray(def.cap_add) ? def.cap_add : [];
  return add.some((c) => {
    const n = capName(c);
    return n === NET_RAW || n === "ALL";
  });
}

/** A compose service key Tugra will write into the override as a YAML mapping key (anything else never reaches the override text). */
const SERVICE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The services of `composeYaml` Tugra stamps with `cap_drop: [NET_RAW]`, in file order: every service, except those that add NET_RAW / ALL
 * or run privileged (and none at all for an app whose owner opted in). [] when the file is empty or unparseable (never throws). Pass the
 * RENDERED stack for a git-compose app (anchors and interpolation already resolved).
 */
export function composeNetRawDropServices(composeYaml: string | null | undefined, app: { allowPrivilegedDockerOptions?: boolean | null }): string[] {
  if (!composeYaml || keepsNetRaw(app)) return [];
  let doc: unknown;
  try {
    doc = parseComposeYaml(composeYaml);
  } catch {
    return [];
  }
  const services = doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as { services?: unknown }).services : null;
  if (!services || typeof services !== "object" || Array.isArray(services)) return [];
  const out: string[] = [];
  for (const [name, def] of Object.entries(services as Record<string, unknown>)) {
    if (!SERVICE_KEY.test(name)) continue;
    if (def && typeof def === "object" && !Array.isArray(def) && addsNetRaw(def as Record<string, unknown>)) continue;
    out.push(name);
  }
  return out;
}
