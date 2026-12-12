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
 *
 * The gates judge a tenant's name with {@link tenantNameProblem}: the name must first fit the plain-name grammar (below), then its
 * canonical form must not be reserved. {@link isReservedName} stays the prefix test for callers that already hold a validated name.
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

/**
 * THE NAME GRAMMAR. Every name a tenant hands Docker (a hostname, a network alias, a container, service or network name, either half of
 * a link, a domain or search name, an extra-hosts host) must be a PLAIN name: ASCII letters, digits, `_`, `.` and `-`, starting with a
 * letter, a digit or `_`, at most 255 characters. Anything else is refused, whatever it would have spelt (fail closed).
 *
 * Why an allowlist and not only the reserved-prefix test: Docker reads these values in Go and the gate reads them in JavaScript, and
 * outside ASCII the two do not agree. Go's `strings.ToLower` maps U+0130 (`İ`) to `i` where JavaScript makes it `i̇` (two code points);
 * Go's `strings.TrimSpace` removes U+0085 (NEL) where JavaScript's `trim()` keeps it (and JavaScript removes U+FEFF, Go does not). A
 * gate that re-implements Docker's parser on top of JavaScript's Unicode rules is therefore always one code point away from naming a
 * reserved name only Docker sees (`--network name=n,alİas=tugra-proxy`). Inside this grammar every lowercase, trim and case-insensitive
 * comparison is byte for byte the same in both languages, so the reserved test on the canonical form below is exact. Every real
 * Docker name already fits it (container names: `[a-zA-Z0-9][a-zA-Z0-9_.-]`; DNS names: letters, digits, hyphen, dot).
 */
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/;

/** A YAML scalar the compose model may hold where a name goes (compose-go reads a number or a boolean as its text). */
function nameText(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return null;
}

/** Is this a plain name (see the grammar above)? */
export function isPlainName(raw: unknown): boolean {
  const s = nameText(raw);
  return s !== null && PLAIN_NAME.test(s);
}

/** The one canonical form names are compared in: lowercase (DNS is case-insensitive), without trailing dots. Only for plain names. */
export function canonicalName(plain: string): string {
  return plain.toLowerCase().replace(/\.+$/, "");
}

/**
 * What is wrong with a name a tenant asks Docker to answer to, or null when it may have it: "not-plain" (outside the grammar) or
 * "reserved" (its canonical form is a Tugra name). The reserved test runs on the canonical form of a plain name only, so no spelling
 * outside ASCII can reach it.
 */
export function tenantNameProblem(raw: unknown): "not-plain" | "reserved" | null {
  const s = nameText(raw);
  if (s === null || !PLAIN_NAME.test(s)) return "not-plain";
  const c = canonicalName(s);
  return RESERVED_NAME_PREFIXES.some((p) => c.startsWith(p)) ? "reserved" : null;
}

/** Why a name is refused, in words (shared by the options and compose gates). */
export const PLAIN_NAME_WHY = "a name must be plain ASCII: letters, digits, '.', '_' and '-' (no spaces, accents or control characters)";

/** A refused value as it may be shown in an error: printable ASCII as is, every other code point as <U+XXXX>, at most 64 characters. */
export function showName(raw: unknown): string {
  const s = nameText(raw) ?? typeof raw;
  const shown = [...s].map((c) => (/^[\x20-\x7e]$/.test(c) ? c : `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`)).join("");
  return shown.length > 64 ? `${shown.slice(0, 64)}...` : shown;
}
