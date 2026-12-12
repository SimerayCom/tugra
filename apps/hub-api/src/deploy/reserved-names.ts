/**
 * The names a tenant can never take. Every Tugra-managed container, network and helper is named `tugra-<infra>` (the ingress proxy
 * `tugra-proxy`, `tugra-agent`, `tugra-patch`, `tugra-cfd`, `tugra-netdev`, the panel routers) or `tugra_<id>` (managed apps and
 * databases), and they all live on networks a tenant's container can join. Docker answers DNS for the container name, the service name,
 * the hostname and every network alias, so a tenant that takes one of these names would be answered in place of (or next to) the real
 * container, and anything that trusts the name (a trusted-proxy host, a panel route, another tenant's connection string) would trust the
 * impostor.
 *
 * ONE list for every path that lets a tenant name something: the compose service name, hostname, container_name, network aliases and
 * links; the `docker run` options --hostname, --network-alias, --link, --name and the alias of --network; the app's and database's own
 * alias settings; the import and template paths (they end in the same compose and options gates). Pure leaf: no imports.
 */

/** The reserved prefixes, matched case-insensitively (DNS names are). */
export const RESERVED_NAME_PREFIXES: readonly string[] = ["tugra-", "tugra_"];

/** What a refusal says about the name (never a resolved variable value: callers pass the field, not the text). */
export const RESERVED_NAME_WHY = "the tugra- / tugra_ prefix is reserved for Tugra-managed containers";

/**
 * Is this a reserved name? Tolerates what Docker's DNS tolerates: case, surrounding space and a trailing dot (`TUGRA-proxy.`), and a
 * dotted name whose first label is reserved (`tugra-proxy.example.com`). A non-string is no name.
 */
export function isReservedName(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const n = raw.trim().toLowerCase().replace(/\.+$/, "");
  return n !== "" && RESERVED_NAME_PREFIXES.some((p) => n.startsWith(p));
}

/** A compose `links` entry is `service` or `service:alias`: both halves are names. */
export function linkNames(entry: unknown): string[] {
  return typeof entry === "string" ? entry.split(":") : [];
}
