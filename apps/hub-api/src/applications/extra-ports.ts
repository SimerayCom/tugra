import { isIP } from "node:net";

/** The most host ports one range may publish. */
export const EXTRA_PORT_RANGE_MAX = 1000;

/** One extra published port as the API takes it (DTO-validated: whole 1..65535 ports, tcp/udp). */
export interface ExtraPortInput {
  hostPort: number;
  /** The last host port of a range (`hostPort`..`hostPortEnd`, the container ports following from `containerPort`); absent = one port. */
  hostPortEnd?: number;
  containerPort: number;
  protocol: "tcp" | "udp";
  /** "loopback": published on 127.0.0.1 only. Absent or "public": every interface (what a published port always did). */
  bind?: "public" | "loopback";
  /** Published on this one host address only (a private or VPN address, IPv4 or IPv6); never with "loopback". */
  hostIp?: string;
}

/** An extra port as stored, read back and rendered: `bind`, `hostIp` and `hostPortEnd` are present only when set. */
export interface ExtraPort {
  hostPort: number;
  hostPortEnd?: number;
  containerPort: number;
  protocol: "tcp" | "udp";
  bind?: "loopback";
  hostIp?: string;
}

/** A host address an extra port may be bound to: a literal IPv4/IPv6 address, never the unspecified one (that is "public"). */
export function isBindableHostIp(ip: string): boolean {
  // a zone id (`fe80::1%eth0`) is not one address of the server's that docker binds
  if (ip.includes("%")) return false;
  const v = isIP(ip);
  if (v === 4) return ip !== "0.0.0.0";
  if (v !== 6) return false;
  // IPv6: refused when every group is zero (`::`, `0:0::0`, ...), and the IPv4-mapped unspecified address (`::ffff:0.0.0.0`)
  if (/^::ffff:0\.0\.0\.0$/i.test(ip)) return false;
  return !ip.split(":").every((g) => g === "" || /^0+$/.test(g));
}

/** A valid range end for a start port and its container port, or false. */
export function isValidRangeEnd(hostPort: number, hostPortEnd: number, containerPort: number): boolean {
  return Number.isInteger(hostPortEnd) && hostPortEnd > hostPort && hostPortEnd <= 65535 && hostPortEnd - hostPort < EXTRA_PORT_RANGE_MAX && containerPort + (hostPortEnd - hostPort) <= 65535;
}

/** Every host port an extra port takes (one, or each of its range). */
export function extraPortHostPorts(p: { hostPort: number; hostPortEnd?: number; [k: string]: unknown }): number[] {
  const end = p.hostPortEnd ?? p.hostPort;
  return Array.from({ length: end - p.hostPort + 1 }, (_, i) => p.hostPort + i);
}

/** The JSON stored for a set of extra ports. A public port is stored exactly as before this option existed (no `bind`
 *  key), so a save that changes nothing leaves the column, and the run line it renders, byte-identical. */
export function storedExtraPorts(ports: readonly ExtraPortInput[]): ExtraPort[] {
  return ports.map((p) => ({
    hostPort: p.hostPort,
    ...(p.hostPortEnd !== undefined ? { hostPortEnd: p.hostPortEnd } : {}),
    containerPort: p.containerPort,
    protocol: p.protocol,
    ...(p.bind === "loopback" ? { bind: "loopback" as const } : {}),
    ...(p.hostIp !== undefined && p.bind !== "loopback" ? { hostIp: p.hostIp } : {}),
  }));
}

/** Safely read the stored extraPorts JSON into a typed list (JSON columns are untyped). Drops malformed entries; an
 *  unknown protocol reads as tcp; any `bind` other than "loopback" reads as public (the fail-safe is the old behaviour,
 *  never a port that silently stops answering). Returns [] when there are none. */
export function parseExtraPorts(raw: unknown): ExtraPort[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is { hostPort: number; containerPort: number; protocol?: unknown; bind?: unknown; hostIp?: unknown; hostPortEnd?: unknown } =>
      !!p && typeof p === "object" && typeof (p as { hostPort?: unknown }).hostPort === "number" && typeof (p as { containerPort?: unknown }).containerPort === "number",
    )
    .map((p) => ({
      hostPort: p.hostPort,
      // a range or an address that is not valid reads as the single public port it was before either existed
      ...(typeof p.hostPortEnd === "number" && isValidRangeEnd(p.hostPort, p.hostPortEnd, p.containerPort) ? { hostPortEnd: p.hostPortEnd } : {}),
      containerPort: p.containerPort,
      protocol: p.protocol === "udp" ? ("udp" as const) : ("tcp" as const),
      ...(p.bind === "loopback" ? { bind: "loopback" as const } : {}),
      ...(p.bind !== "loopback" && typeof p.hostIp === "string" && isBindableHostIp(p.hostIp) ? { hostIp: p.hostIp } : {}),
    }));
}

/** The `docker run -p` value of an extra port: `[address:]host[-end]:container[-end][/udp]` (an IPv6 address in brackets). Inputs are validated. */
export function extraPortPublish(p: ExtraPort): string {
  const addr = p.bind === "loopback" ? "127.0.0.1:" : p.hostIp ? (p.hostIp.includes(":") ? `[${p.hostIp}]:` : `${p.hostIp}:`) : "";
  const span = p.hostPortEnd !== undefined ? p.hostPortEnd - p.hostPort : 0;
  const host = span > 0 ? `${p.hostPort}-${p.hostPortEnd}` : `${p.hostPort}`;
  const ctr = span > 0 ? `${p.containerPort}-${p.containerPort + span}` : `${p.containerPort}`;
  return `${addr}${host}:${ctr}${p.protocol === "udp" ? "/udp" : ""}`;
}
