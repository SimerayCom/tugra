import type { PrismaService } from "../prisma/prisma.service";
import { registeredDomainOf, type AcmeStore, type Reservation, type ReservationOutcome } from "./acme-budget";

/** The durable Let's Encrypt budget: one row per ask, written before the proxy is reloaded (see acme-budget.ts for the limits). */
export function prismaAcmeStore(prisma: Pick<PrismaService, "acmeReservation">): AcmeStore {
  return {
    async history(hostnames, now) {
      const hosts = [...new Set(hostnames.map((h) => h.toLowerCase()))];
      const domains = [...new Set(hosts.map(registeredDomainOf))];
      // a week back covers every limit; the account-wide 3 hour order count is read separately
      const since = new Date(now.getTime() - 7 * 24 * 3_600_000);
      const rows = await prisma.acmeReservation.findMany({
        where: { reservedAt: { gt: since }, OR: [{ hostname: { in: hosts } }, { registeredDomain: { in: domains } }] },
        select: { hostname: true, registeredDomain: true, outcome: true, reservedAt: true, retryAfter: true },
      });
      const orders = await prisma.acmeReservation.findMany({
        where: { reservedAt: { gt: new Date(now.getTime() - 3 * 3_600_000) } },
        select: { hostname: true, registeredDomain: true, outcome: true, reservedAt: true, retryAfter: true },
      });
      const seen = new Set<string>();
      return [...rows, ...orders]
        .map((r) => ({ hostname: r.hostname, registeredDomain: r.registeredDomain, outcome: r.outcome as ReservationOutcome, reservedAt: r.reservedAt, retryAfter: r.retryAfter }) satisfies Reservation)
        .filter((r) => {
          const k = `${r.hostname}|${r.reservedAt.getTime()}`;
          return seen.has(k) ? false : (seen.add(k), true);
        });
    },
    async reserve(rows, now) {
      const ids: string[] = [];
      for (const r of rows) {
        const row = await prisma.acmeReservation.create({
          data: { serverId: r.serverId, hostname: r.hostname.toLowerCase(), registeredDomain: registeredDomainOf(r.hostname), kind: r.kind, moveId: r.moveId ?? null, reservedAt: now },
          select: { id: true },
        });
        ids.push(row.id);
      }
      return ids;
    },
    async settle(id, outcome, retryAfter, now) {
      await prisma.acmeReservation.update({ where: { id }, data: { outcome, retryAfter, settledAt: now } });
    },
  };
}

/** An in-memory store for tests and for callers that run without a database. */
export function memoryAcmeStore(): AcmeStore & { rows: Array<Reservation & { id: string; serverId: string; kind: string }> } {
  const rows: Array<Reservation & { id: string; serverId: string; kind: string }> = [];
  let n = 0;
  return {
    rows,
    history: async () => rows.map((r) => ({ ...r })),
    reserve: async (list, now) =>
      list.map((r) => {
        const id = `res${++n}`;
        rows.push({ id, serverId: r.serverId, kind: r.kind, hostname: r.hostname.toLowerCase(), registeredDomain: registeredDomainOf(r.hostname), outcome: "reserved", reservedAt: now, retryAfter: null });
        return id;
      }),
    settle: async (id, outcome, retryAfter) => {
      const r = rows.find((x) => x.id === id);
      if (r) Object.assign(r, { outcome, retryAfter });
    },
  };
}
