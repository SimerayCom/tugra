import { parseComposeYaml } from "./compose-yaml";

/** One port a compose service publishes on every address of the host (what the panel warns about). */
export interface ComposeOpenPort {
  service: string;
  /** The host side as written: "8080", "8080-8081", "${PORT}", or "" for a port Docker picks (a container port alone). */
  published: string;
  /** The container side as written: "80", "80-81", "53/udp". */
  target: string;
}

/** At most this many are reported (a runaway file must not bloat the app view). */
export const MAX_COMPOSE_OPEN_PORTS = 50;

/** A host address that keeps a published port on the server itself. */
const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|\[::1\]|localhost)$/i;

/**
 * The ports a compose file publishes on every address of the server: what the panel warns about, because such a port is reached directly,
 * not through the proxy (IP allowlist, Cloudflare lock, auth do not apply), and Docker opens it even when the host firewall blocks it.
 * A port published on a loopback address (`127.0.0.1:8080:80`, long syntax `host_ip: 127.0.0.1`) is not listed; one published on another
 * specific address is (it is still reachable from outside on that address). `expose:` never publishes anything. Best effort and read-only:
 * a file that does not parse, or a value written with variables Tugra cannot judge, is reported as written or skipped, never refused here
 * (the compose policy decides what may run).
 */
export function composeOpenPorts(composeFile: string | null | undefined): ComposeOpenPort[] {
  if (!composeFile) return [];
  let doc: unknown;
  try {
    doc = parseComposeYaml(composeFile);
  } catch {
    return [];
  }
  const services = (doc as { services?: unknown } | null)?.services;
  if (!services || typeof services !== "object" || Array.isArray(services)) return [];
  const out: ComposeOpenPort[] = [];
  for (const [service, def] of Object.entries(services as Record<string, unknown>)) {
    const ports = (def as { ports?: unknown } | null)?.ports;
    if (!Array.isArray(ports)) continue;
    for (const p of ports) {
      const open = typeof p === "string" || typeof p === "number" ? shortForm(String(p)) : p && typeof p === "object" ? longForm(p as Record<string, unknown>) : null;
      if (open && out.length < MAX_COMPOSE_OPEN_PORTS) out.push({ service, ...open });
    }
  }
  return out;
}

/** `[HOST_IP:][HOST:]CONTAINER[/PROTO]`; an IPv6 host address is bracketed. Null when published on a loopback address. */
function shortForm(raw: string): { published: string; target: string } | null {
  const s = raw.trim();
  if (!s) return null;
  let rest = s;
  let hostIp: string | null = null;
  const v6 = /^\[([^\]]+)\]:(.*)$/.exec(rest);
  if (v6) {
    hostIp = v6[1];
    rest = v6[2];
  }
  const parts = rest.split(":");
  if (!hostIp && parts.length >= 3) hostIp = parts.shift()!;
  if (hostIp !== null && LOOPBACK.test(hostIp.trim())) return null;
  const target = parts.pop() ?? "";
  const published = parts.length ? parts.join(":") : "";
  return target ? { published, target } : null;
}

/** `{ target, published, host_ip, protocol }`. Null when published on a loopback address. */
function longForm(p: Record<string, unknown>): { published: string; target: string } | null {
  if (p.target === undefined || p.target === null) return null;
  const hostIp = typeof p.host_ip === "string" ? p.host_ip.trim() : "";
  if (hostIp && LOOPBACK.test(hostIp)) return null;
  const proto = typeof p.protocol === "string" && p.protocol && p.protocol.toLowerCase() !== "tcp" ? `/${p.protocol.toLowerCase()}` : "";
  return { published: p.published === undefined || p.published === null ? "" : String(p.published), target: `${String(p.target)}${proto}` };
}
