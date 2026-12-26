import type { PrismaService } from "../prisma/prisma.service";
import type { AffectedApps } from "./dto";
import type { NextDeployReport } from "./next-deploy";

/** The report with the servers' names, and without apps that are gone. */
export async function namedApps(prisma: Pick<PrismaService, "application" | "server">, r: NextDeployReport): Promise<AffectedApps> {
  const ids = [...r.stopping, ...r.unread].map((a) => a.appId);
  const rows = ids.length ? await prisma.application.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, serverId: true } }) : [];
  const servers = new Map(rows.length ? (await prisma.server.findMany({ where: { id: { in: [...new Set(rows.map((a) => a.serverId))] } }, select: { id: true, name: true } })).map((s) => [s.id, s.name]) : []);
  const by = new Map(rows.map((a) => [a.id, a]));
  const named = <T extends { appId: string }>(xs: T[]) =>
    xs.flatMap((x) => {
      const a = by.get(x.appId);
      return a ? [{ ...x, name: a.name, server: servers.get(a.serverId) ?? a.serverId }] : [];
    });
  return {
    total: r.total,
    more: r.more,
    stopping: named(r.stopping).map(({ appId, name, server, setting, reason, fix, already }) => ({ appId, name, server, setting, reason, fix, already })).sort((a, b) => Number(a.already) - Number(b.already) || a.name.localeCompare(b.name)),
    unread: named(r.unread).map(({ appId, name, server, why }) => ({ appId, name, server, why })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}
