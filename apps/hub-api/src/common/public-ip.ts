import { isIP, type LookupFunction } from "node:net";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { currentEdition } from "./edition";

/** What a customer is told when a target is refused. It never names the address a host resolved to. */
export const NOT_PUBLIC = "blocked-address: the target is not a public address";

/** Asked by a hosted hub about names customers typed: its own resolver also answers for the services next to it. */
export const PUBLIC_RESOLVERS = ["1.1.1.1", "8.8.8.8", "9.9.9.9"];

/**
 * A hosted hub serves customers who do not own the network it runs in, so requests they cause may only go to public
 * addresses. On a self-hosted hub the private network is the operator's own and stays reachable.
 */
export function isHostedHub(): boolean {
  return currentEdition() === "cloud";
}

/** Expand any IPv6 text form (incl. an embedded dotted IPv4) to 16 bytes, or null if unparseable. */
export function ipv6ToBytes(addr: string): number[] | null {
  let a = addr.toLowerCase().replace(/^\[|\]$/g, "");
  const zone = a.indexOf("%");
  if (zone >= 0) a = a.slice(0, zone); // strip scope id
  // Convert a trailing dotted IPv4 (::ffff:127.0.0.1) into two hextets.
  const v4 = a.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const o = [Number(v4[2]), Number(v4[3]), Number(v4[4]), Number(v4[5])];
    if (o.some((n) => n > 255)) return null;
    a = `${v4[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  if ((a.match(/::/g) ?? []).length > 1) return null;
  const hasDouble = a.includes("::");
  const [head, tail] = hasDouble ? a.split("::") : [a, ""];
  const headParts = head ? head.split(":") : [];
  const tailParts = hasDouble && tail ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (hasDouble ? missing < 0 : headParts.length !== 8) return null;
  const groups = hasDouble ? [...headParts, ...Array(Math.max(missing, 0)).fill("0"), ...tailParts] : headParts;
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    bytes.push((n >> 8) & 0xff, n & 0xff);
  }
  return bytes;
}

/**
 * True only for a routable public address. Stricter than the import guard (which allows a private network on
 * purpose): here loopback, private (RFC 1918), shared/CGNAT, link-local, multicast and reserved ranges are all
 * refused, for IPv4 and IPv6, and any IPv4 embedded in an IPv6 form is unwrapped and checked as IPv4.
 */
export function isPublicIp(ip: string): boolean {
  const host = ip.replace(/^\[|\]$/g, "");
  const kind = isIP(host);
  if (kind === 4) return publicV4(host.split(".").map(Number));
  if (kind === 6) {
    const b = ipv6ToBytes(host);
    if (!b) return false;
    const zeros = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
    if (zeros(0, 16)) return false; // ::
    if (zeros(0, 15) && b[15] === 1) return false; // ::1
    if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return publicV4(b.slice(12)); // v4-mapped
    if (zeros(0, 12)) return publicV4(b.slice(12)); // v4-compatible
    if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12)) return publicV4(b.slice(12)); // NAT64
    if (b[0] === 0x20 && b[1] === 0x02) return publicV4(b.slice(2, 6)); // 6to4 2002::/16
    if ((b[0] & 0xfe) === 0xfc) return false; // fc00::/7 unique local
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return false; // fe80::/10 link-local
    if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return false; // fec0::/10 site-local (deprecated)
    if (b[0] === 0xff) return false; // multicast
    if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return false; // documentation
    return (b[0] & 0xe0) === 0x20; // only global unicast 2000::/3 is routable today
  }
  return false;
}

function publicV4(o: number[]): boolean {
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = o;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 169 && b === 254) return false; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // protocol assignments, documentation
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  if (a === 168 && b === 63 && c === 129 && o[3] === 16) return false; // Azure's platform address, reachable only from inside
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** Resolve, refuse the whole name if ANY answer is not public, and pin the connection to a validated address. */
export function publicLookup(hostname: string, options: unknown, callback: LookupCb): void {
  dnsLookup(hostname, { all: true, verbatim: true }, (err, resolved) => {
    if (err) return callback(err, "", 0);
    const list = resolved as LookupAddress[];
    if (!list.length) return callback(new Error("no DNS records"), "", 0);
    if (list.some((a) => !isPublicIp(a.address))) return callback(new Error(NOT_PUBLIC), "", 0);
    if (options && typeof options === "object" && (options as { all?: boolean }).all) {
      return (callback as unknown as (e: null, r: LookupAddress[]) => void)(null, list);
    }
    callback(null, list[0].address, list[0].family);
  });
}

/**
 * Connection options for a host a customer typed. Self-hosted: none. Hosted: a literal that is not public throws (Node
 * never calls `lookup` for one) and a name is resolved, checked and pinned by {@link publicLookup}.
 */
export function customerTarget(host: string): { lookup?: LookupFunction } {
  if (!isHostedHub()) return {};
  const bare = host.replace(/^\[|\]$/g, "");
  if (!bare || (isIP(bare) !== 0 && !isPublicIp(bare))) throw new Error(NOT_PUBLIC);
  return { lookup: publicLookup as LookupFunction };
}

/** The address to use for a host a customer typed, for tools that take no `lookup`: unchanged on a self-hosted hub. */
export async function customerAddress(host: string): Promise<string> {
  const { lookup } = customerTarget(host);
  if (!lookup || isIP(host) !== 0) return host;
  return new Promise((resolve, reject) => lookup(host, {}, (err, address) => (err ? reject(err) : resolve(address as string))));
}
