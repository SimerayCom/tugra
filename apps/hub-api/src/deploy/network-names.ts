/**
 * Reserved Docker network names + the shared per-server app bridge. Pure (no imports) so the DTO, the
 * service and deploy-script can all use it without an import cycle.
 */
import { isReservedName } from "./reserved-names";
export const APPS_NETWORK = "tugra-apps";

/**
 * The network of one project on one server. Docker takes a container's way out through the network that sorts first by name: "tugra-scope-"
 * sorts after every shared network (tugra-apps, tugra-net, tugra-proxy), so joining it leaves that as it was. The prefix is reserved
 * (see reserved-names.ts), so no tenant can name the network of another project.
 */
export const PROJECT_NETWORK_PREFIX = "tugra-scope-";
export function projectNetworkName(projectId: string): string {
  if (!/^[a-z0-9]{1,40}$/.test(projectId)) throw new Error("invalid project id");
  return `${PROJECT_NETWORK_PREFIX}${projectId}`;
}

// Docker built-ins + every Tugra-managed network except tugra-apps. Literal copies; network-names.spec guards drift.
export const RESERVED_NETWORK_NAMES: ReadonlySet<string> = new Set([
  "bridge",
  "host",
  "none",
  "default",
  "ingress",
  "docker_gwbridge",
  "tugra-proxy",
  "tugra-net",
  "tugra-swarm",
  "tugra-panel",
]);

export function isUserNetworkNameAllowed(n: string): boolean {
  if (n === APPS_NETWORK) return true;
  return !RESERVED_NETWORK_NAMES.has(n) && !isReservedName(n);
}
