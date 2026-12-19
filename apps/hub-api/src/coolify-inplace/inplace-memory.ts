import { shq } from "../deploy/deploy-script";

/**
 * Before an in-place takeover starts Tugra's copy of an app NEXT TO Coolify's container (the side-by-side test), the box must have the memory for
 * both: the copy uses about what Coolify's container uses now. A copy that would leave less than the headroom free is not started beside it;
 * it is switched instead (started under Tugra once Coolify's container is stopped, and checked right after), like an app that cannot run twice.
 * A box whose memory cannot be read is judged as before (the copy is started).
 */
export const MEMORY_HEADROOM_MIN = 256 * 1024 * 1024;
/** The headroom is also at least this share of the box's memory. */
export const MEMORY_HEADROOM_SHARE = 0.05;

export interface MemoryRead {
  /** MemAvailable and MemTotal of the box, in bytes. */
  avail: number;
  total: number;
  /** What Coolify's container(s) use now, in bytes (summed); null when any of them cannot be read. */
  use: number | null;
}

/** Reads the box's free memory and the current memory use of each container (by id; a service has several). `meminfo` is only for tests. */
export function buildMemoryReadScript(containerIds: readonly string[], meminfo = "/proc/meminfo"): string {
  return [
    "set -u",
    `awk '/^MemAvailable:/{a=$2*1024} /^MemTotal:/{t=$2*1024} END{if(a>0&&t>0)printf "TUGRA_MEM %.0f %.0f\\n",a,t}' ${shq(meminfo)} 2>/dev/null`,
    // one `docker stats` for every container (each sample takes about a second: one call per container would not fit a large stack in
    // the read's time); a line per container: its short id and what it uses
    containerIds.length === 0
      ? ":"
      : `docker stats --no-stream --format '{{.ID}} {{.MemUsage}}' ${containerIds.map(shq).join(" ")} 2>/dev/null | while read -r i u _; do printf 'TUGRA_MEMUSE %s %s\\n' "$i" "$u"; done`,
    "",
  ].join("\n");
}

const UNIT: Record<string, number> = { b: 1, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12 };

/** A size as docker stats prints it ("312.5MiB", "1.2GiB", "0B"); null for anything else. */
export function parseDockerSize(s: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([KMGT]?i?B)\s*$/i.exec(s);
  if (!m) return null;
  const f = UNIT[m[2].toLowerCase()];
  return f === undefined ? null : Math.round(Number(m[1]) * f);
}

/** The read's output for the containers asked about (full ids): the use is their sum, or null when any of them did not answer. */
export function parseMemoryRead(out: string, containerIds: readonly string[]): MemoryRead | null {
  const mem = /^TUGRA_MEM (\d+) (\d+)$/m.exec(out);
  if (!mem) return null;
  const lines = [...out.matchAll(/^TUGRA_MEMUSE ([0-9a-f]{12,64}) (\S+)$/gm)].map((m) => ({ id: m[1], use: parseDockerSize(m[2]) }));
  const uses = containerIds.map((full) => lines.find((l) => full.startsWith(l.id) || l.id.startsWith(full))?.use ?? null);
  const use = uses.length > 0 && uses.every((u) => u !== null) ? (uses as number[]).reduce((a, b) => a + b, 0) : null;
  return { avail: Number(mem[1]), total: Number(mem[2]), use };
}

/** Does a copy that uses what Coolify's container uses now fit beside it? null = cannot tell (the box or the container could not be read). */
export function copyFits(m: MemoryRead | null): boolean | null {
  if (!m || m.use === null) return null;
  const headroom = Math.max(MEMORY_HEADROOM_MIN, Math.round(m.total * MEMORY_HEADROOM_SHARE));
  return m.avail - m.use >= headroom;
}
