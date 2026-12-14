/** One extra published port as the API takes it (DTO-validated: whole 1..65535 ports, tcp/udp). */
export interface ExtraPortInput {
  hostPort: number;
  containerPort: number;
  protocol: "tcp" | "udp";
  /** "loopback": published on 127.0.0.1 only. Absent or "public": every interface (what a published port always did). */
  bind?: "public" | "loopback";
}

/** An extra port as stored, read back and rendered: `bind` is present only when the port is loopback-bound. */
export interface ExtraPort {
  hostPort: number;
  containerPort: number;
  protocol: "tcp" | "udp";
  bind?: "loopback";
}

/** The JSON stored for a set of extra ports. A public port is stored exactly as before this option existed (no `bind`
 *  key), so a save that changes nothing leaves the column, and the run line it renders, byte-identical. */
export function storedExtraPorts(ports: readonly ExtraPortInput[]): ExtraPort[] {
  return ports.map((p) => ({ hostPort: p.hostPort, containerPort: p.containerPort, protocol: p.protocol, ...(p.bind === "loopback" ? { bind: "loopback" as const } : {}) }));
}

/** Safely read the stored extraPorts JSON into a typed list (JSON columns are untyped). Drops malformed entries; an
 *  unknown protocol reads as tcp; any `bind` other than "loopback" reads as public (the fail-safe is the old behaviour,
 *  never a port that silently stops answering). Returns [] when there are none. */
export function parseExtraPorts(raw: unknown): ExtraPort[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is { hostPort: number; containerPort: number; protocol?: unknown; bind?: unknown } =>
      !!p && typeof p === "object" && typeof (p as { hostPort?: unknown }).hostPort === "number" && typeof (p as { containerPort?: unknown }).containerPort === "number",
    )
    .map((p) => ({
      hostPort: p.hostPort,
      containerPort: p.containerPort,
      protocol: p.protocol === "udp" ? ("udp" as const) : ("tcp" as const),
      ...(p.bind === "loopback" ? { bind: "loopback" as const } : {}),
    }));
}

/** The `docker run -p` value of an extra port: `[127.0.0.1:]host:container[/udp]`. Inputs are DTO-validated integers. */
export function extraPortPublish(p: ExtraPort): string {
  return `${p.bind === "loopback" ? "127.0.0.1:" : ""}${p.hostPort}:${p.containerPort}${p.protocol === "udp" ? "/udp" : ""}`;
}
