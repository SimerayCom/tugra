import { parse } from "yaml";
import { parseExtraPorts } from "../applications/extra-ports";
import type { PrismaService } from "../prisma/prisma.service";
import { publishedRange, resolveWith } from "./sources/portainer-compose";

/** One host port (or range) a stack publishes. */
export interface PublishedPort {
  service: string;
  hostPort: number;
  hostPortEnd?: number;
  protocol: "tcp" | "udp";
}

/** A published port the target server already gives to something else. `usedBy` is a name the caller may see, else absent. */
export type PreviewPort = PublishedPort & { inUse?: true; usedBy?: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The host ports a compose text publishes. A text that does not parse publishes none (the gate judges it elsewhere). */
export function publishedPortsOf(compose: string, env: Record<string, string> = {}): PublishedPort[] {
  let doc: unknown;
  try {
    doc = parse(compose);
  } catch {
    return [];
  }
  const services = isObj(doc) && isObj(doc.services) ? doc.services : {};
  const resolve = resolveWith((n) => (Object.hasOwn(env, n) ? env[n] : undefined));
  const out: PublishedPort[] = [];
  for (const [service, def] of Object.entries(services)) {
    for (const entry of isObj(def) && Array.isArray(def.ports) ? def.ports : []) {
      const range = publishedRange(entry, resolve);
      if (!range) continue;
      const udp = typeof entry === "string" ? /\/udp$/i.test(resolve(entry).trim()) : isObj(entry) && entry.protocol === "udp";
      out.push({ service, hostPort: range[0], ...(range[1] > range[0] ? { hostPortEnd: range[1] } : {}), protocol: udp ? "udp" : "tcp" });
    }
  }
  return out;
}

const overlaps = (a: PublishedPort, b: Omit<PublishedPort, "service">): boolean =>
  a.protocol === b.protocol && a.hostPort <= (b.hostPortEnd ?? b.hostPort) && b.hostPort <= (a.hostPortEnd ?? a.hostPort);

type Used = Omit<PublishedPort, "service"> & { name: string };

/**
 * The host ports the apps and databases Tugra keeps on these servers use, by server. Only servers of the teams the caller may import into are looked at.
 * It knows Tugra's own records: a container started by hand on the server is not in them.
 */
export async function portsInUse(prisma: Pick<PrismaService, "application" | "database" | "server">, serverIds: readonly string[], importTeamIds: readonly string[]): Promise<Map<string, Used[]>> {
  const out = new Map<string, Used[]>();
  if (serverIds.length === 0) return out;
  const servers = await prisma.server.findMany({ where: { id: { in: [...serverIds] }, teamId: { in: [...importTeamIds] } }, select: { id: true } });
  const ids = servers.map((s) => s.id);
  if (ids.length === 0) return out;
  const [apps, databases] = await Promise.all([
    prisma.application.findMany({ where: { serverId: { in: ids } }, select: { serverId: true, name: true, hostPort: true, extraPorts: true, portMappings: true, composeFile: true } }),
    prisma.database.findMany({ where: { serverId: { in: ids }, hostPort: { not: null } }, select: { serverId: true, name: true, hostPort: true } }),
  ]);
  const add = (serverId: string | null, u: Used): void => {
    if (serverId) out.set(serverId, [...(out.get(serverId) ?? []), u]);
  };
  for (const a of apps) {
    if (a.hostPort) add(a.serverId, { hostPort: a.hostPort, protocol: "tcp", name: a.name });
    for (const p of parseExtraPorts(a.extraPorts)) add(a.serverId, { hostPort: p.hostPort, ...(p.hostPortEnd ? { hostPortEnd: p.hostPortEnd } : {}), protocol: p.protocol, name: a.name });
    for (const m of Array.isArray(a.portMappings) ? a.portMappings : []) if (isObj(m) && typeof m.hostPort === "number") add(a.serverId, { hostPort: m.hostPort, protocol: "tcp", name: a.name });
    // a port written with a variable is not judged here: the app's values are sealed and are not opened for a preview
    if (a.composeFile) for (const { service: _service, ...p } of publishedPortsOf(a.composeFile)) add(a.serverId, { ...p, name: a.name });
  }
  for (const d of databases) add(d.serverId, { hostPort: d.hostPort!, protocol: "tcp", name: d.name });
  return out;
}

/** The ports of one stack, with the ones that are taken: by something already on its server, or by another stack that goes there too. */
export function markPorts(ports: PublishedPort[], used: readonly Used[]): PreviewPort[] {
  return ports.map((p) => {
    const by = used.find((u) => overlaps(p, u));
    return by ? { ...p, inUse: true as const, usedBy: by.name } : p;
  });
}
