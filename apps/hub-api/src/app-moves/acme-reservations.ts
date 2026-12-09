import type { PrismaService } from "../prisma/prisma.service";
import { budgetVerdict, registeredDomainOf, type AcmeStore, type BookRow, type Reservation, type ReservationOutcome } from "./acme-budget";

type Row = { id: string; hostname: string; registeredDomain: string; outcome: string; reservedAt: Date; retryAfter: Date | null };
const toReservation = (r: Row): Reservation => ({ hostname: r.hostname, registeredDomain: r.registeredDomain, outcome: r.outcome as ReservationOutcome, reservedAt: r.reservedAt, retryAfter: r.retryAfter });

/** One lock for the whole budget: the check and the booking happen inside it, so no two workers or moves can spend the same last ask. */
const BUDGET_LOCK = 7310294;

async function historyOf(prisma: Pick<PrismaService, "acmeReservation">, hostnames: string[], now: Date): Promise<Reservation[]> {
  const hosts = [...new Set(hostnames.map((h) => h.toLowerCase()))];
  const domains = [...new Set(hosts.map(registeredDomainOf))];
  // a week back covers every limit; the account-wide 3 hour order count is read separately
  const since = new Date(now.getTime() - 7 * 24 * 3_600_000);
  const sel = { id: true, hostname: true, registeredDomain: true, outcome: true, reservedAt: true, retryAfter: true } as const;
  const rows = await prisma.acmeReservation.findMany({ where: { reservedAt: { gt: since }, OR: [{ hostname: { in: hosts } }, { registeredDomain: { in: domains } }] }, select: sel });
  const orders = await prisma.acmeReservation.findMany({ where: { reservedAt: { gt: new Date(now.getTime() - 3 * 3_600_000) } }, select: sel });
  const seen = new Set<string>();
  return [...rows, ...orders].filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true))).map(toReservation);
}

/** The durable Let's Encrypt budget: one row per ask, booked (after the check, in one locked transaction) before the proxy is reloaded; see acme-budget.ts for the limits. */
export function prismaAcmeStore(prisma: Pick<PrismaService, "acmeReservation" | "$transaction">): AcmeStore {
  const create = (db: Pick<PrismaService, "acmeReservation">, rows: BookRow[], now: Date) =>
    Promise.all(rows.map((r) => db.acmeReservation.create({ data: { serverId: r.serverId, hostname: r.hostname.toLowerCase(), registeredDomain: registeredDomainOf(r.hostname), kind: r.kind, moveId: r.moveId ?? null, reservedAt: now }, select: { id: true } }).then((x) => x.id)));
  return {
    history: (hostnames, now) => historyOf(prisma, hostnames, now),
    reserve: (rows, now) => create(prisma, rows, now),
    async book(rows, now) {
      return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BUDGET_LOCK})`;
        const verdict = budgetVerdict(await historyOf(tx as never, rows.map((r) => r.hostname), now), rows.map((r) => r.hostname), now);
        if (!verdict.ok) return { ok: false as const, verdict };
        return { ok: true as const, ids: await create(tx as never, rows, now) };
      });
    },
    async settle(id, outcome, retryAfter, now) {
      await prisma.acmeReservation.update({ where: { id }, data: { outcome, retryAfter, settledAt: now } });
    },
    async reconcile(hostname, outcome, opts, now) {
      const open = await prisma.acmeReservation.findMany({ where: { hostname: hostname.toLowerCase(), outcome: { in: ["reserved", "unknown"] } }, orderBy: { reservedAt: "desc" }, select: { id: true, reservedAt: true } });
      const list = outcome === "issued" ? open : open.filter((r) => !opts.before || r.reservedAt <= opts.before);
      for (const [i, r] of list.entries()) {
        const out = outcome === "issued" && i === 0 ? "issued" : "failed";
        await prisma.acmeReservation.update({ where: { id: r.id }, data: { outcome: out, retryAfter: out === "failed" ? opts.retryAfter ?? null : null, settledAt: now } });
      }
    },
  };
}

/** An in-memory store for tests and for callers that run without a database. Every method is synchronous inside, so check and booking cannot interleave. */
export function memoryAcmeStore(): AcmeStore & { rows: Array<Reservation & { id: string; serverId: string; kind: string }> } {
  const rows: Array<Reservation & { id: string; serverId: string; kind: string }> = [];
  let n = 0;
  const add = (list: BookRow[], now: Date) =>
    list.map((r) => {
      const id = `res${++n}`;
      rows.push({ id, serverId: r.serverId, kind: r.kind, hostname: r.hostname.toLowerCase(), registeredDomain: registeredDomainOf(r.hostname), outcome: "reserved", reservedAt: now, retryAfter: null });
      return id;
    });
  return {
    rows,
    history: async () => rows.map((r) => ({ ...r })),
    reserve: async (list, now) => add(list, now),
    book: async (list, now) => {
      const verdict = budgetVerdict(rows.map((r) => ({ ...r })), list.map((r) => r.hostname), now);
      return verdict.ok ? { ok: true as const, ids: add(list, now) } : { ok: false as const, verdict };
    },
    settle: async (id, outcome, retryAfter) => {
      const r = rows.find((x) => x.id === id);
      if (r) Object.assign(r, { outcome, retryAfter });
    },
    reconcile: async (hostname, outcome, opts) => {
      const open = rows.filter((r) => r.hostname === hostname.toLowerCase() && (r.outcome === "reserved" || r.outcome === "unknown")).sort((a, b) => b.reservedAt.getTime() - a.reservedAt.getTime());
      const list = outcome === "issued" ? open : open.filter((r) => !opts.before || r.reservedAt <= opts.before);
      list.forEach((r, i) => Object.assign(r, outcome === "issued" && i === 0 ? { outcome: "issued", retryAfter: null } : { outcome: "failed", retryAfter: opts.retryAfter ?? null }));
    },
  };
}
