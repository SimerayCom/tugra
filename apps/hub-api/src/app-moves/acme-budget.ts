/**
 * Let's Encrypt's rate limits, as the budget a move's certificate follow-up has to stay inside. Source (checked Dec 2026):
 * https://letsencrypt.org/docs/rate-limits/
 *
 * - Failed Validations: 5 failures per account, per hostname, per hour.
 * - New Certificates per Registered Domain: 50 per week.
 * - New Certificates per Exact Set of Identifiers: 5 per week.
 * - New Orders: 300 per account per 3 hours.
 *
 * Each constant below is the published limit; the `*_MAX` numbers are what Tugra allows itself (one under the limit, or a margin where the
 * limit is large), because the proxy also orders on its own and the account may be shared. Every ask of the proxy is written to the database
 * (an AcmeReservation) BEFORE it is made, so workers, restarts and later moves all count the same asks; an ask that came from a deploy is
 * counted too. A proxy reload reconsiders every route without a certificate on the server, so one ask is booked for every such hostname.
 */
export const LE_FAILED_VALIDATIONS_PER_HOSTNAME_HOUR = 5;
export const LE_CERTS_PER_REGISTERED_DOMAIN_WEEK = 50;
export const LE_CERTS_PER_IDENTIFIER_SET_WEEK = 5;
export const LE_ORDERS_PER_ACCOUNT_3H = 300;

export const FAILED_PER_HOSTNAME_HOUR_MAX = LE_FAILED_VALIDATIONS_PER_HOSTNAME_HOUR - 1;
export const PER_REGISTERED_DOMAIN_WEEK_MAX = 45;
export const PER_IDENTIFIER_SET_WEEK_MAX = LE_CERTS_PER_IDENTIFIER_SET_WEEK - 1;
export const ORDERS_3H_MAX = 250;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type ReservationOutcome = "reserved" | "issued" | "failed" | "unknown";
export interface Reservation {
  hostname: string;
  registeredDomain: string;
  outcome: ReservationOutcome;
  reservedAt: Date;
  retryAfter: Date | null;
}

/** Second-level public suffixes common enough to matter; without a public-suffix list a name is grouped by its last two (or three) labels, which only makes the budget stricter. */
const TWO_LEVEL = new Set(["co.uk", "org.uk", "ac.uk", "com.tr", "org.tr", "net.tr", "com.au", "net.au", "org.au", "co.nz", "co.za", "co.jp", "com.br", "com.mx", "com.cn", "co.in", "com.sg", "com.hk"]);
export function registeredDomainOf(host: string): string {
  const l = host.toLowerCase().split(".").filter(Boolean);
  if (l.length <= 2) return l.join(".");
  const two = l.slice(-2).join(".");
  return TWO_LEVEL.has(two) ? l.slice(-3).join(".") : two;
}

export type BudgetWhy = "backoff" | "retry_after" | "hourly" | "registered_domain" | "identifier_set" | "orders";
export type BudgetVerdict = { ok: true } | { ok: false; until: Date; why: BudgetWhy; hostname?: string };

/** May the proxy be asked for all of `hostnames` (one reload) now? The first hostname that is out of budget decides, with the time it frees up. */
export function budgetVerdict(history: Reservation[], hostnames: string[], now: Date): BudgetVerdict {
  const t = now.getTime();
  const after = (list: Reservation[], ms: number) => list.filter((r) => t - r.reservedAt.getTime() < ms).sort((a, b) => a.reservedAt.getTime() - b.reservedAt.getTime());
  const worst = (cands: BudgetVerdict[]): BudgetVerdict => {
    const blocked = cands.filter((c): c is Extract<BudgetVerdict, { ok: false }> => !c.ok);
    return blocked.length ? blocked.sort((a, b) => b.until.getTime() - a.until.getTime())[0] : { ok: true };
  };
  const out: BudgetVerdict[] = [];
  // orders across the account in 3 hours: one more ask books one per hostname
  const recent = after(history, 3 * HOUR);
  if (recent.length + hostnames.length > ORDERS_3H_MAX) out.push({ ok: false, why: "orders", until: new Date(recent[0].reservedAt.getTime() + 3 * HOUR) });
  const registered = new Map<string, number>();
  for (const h of new Set(hostnames)) {
    const mine = history.filter((r) => r.hostname === h);
    const ra = mine.map((r) => r.retryAfter).filter((d): d is Date => !!d && d.getTime() > t).sort((a, b) => b.getTime() - a.getTime())[0];
    if (ra) out.push({ ok: false, why: "retry_after", until: ra, hostname: h });
    const failed = after(mine.filter((r) => r.outcome !== "issued"), HOUR);
    if (failed.length >= FAILED_PER_HOSTNAME_HOUR_MAX) out.push({ ok: false, why: "hourly", until: new Date(failed[failed.length - FAILED_PER_HOSTNAME_HOUR_MAX].reservedAt.getTime() + HOUR), hostname: h });
    // an ask whose result is not read yet may have issued: it counts toward the week's duplicate limit like an issued one
    const issued = after(mine.filter((r) => r.outcome !== "failed"), 7 * DAY);
    if (issued.length >= PER_IDENTIFIER_SET_WEEK_MAX) out.push({ ok: false, why: "identifier_set", until: new Date(issued[0].reservedAt.getTime() + 7 * DAY), hostname: h });
    const rd = registeredDomainOf(h);
    registered.set(rd, (registered.get(rd) ?? 0) + 1);
  }
  for (const [rd, n] of registered) {
    const week = after(history.filter((r) => r.registeredDomain === rd && r.outcome !== "failed"), 7 * DAY);
    if (week.length + n > PER_REGISTERED_DOMAIN_WEEK_MAX) out.push({ ok: false, why: "registered_domain", until: new Date(week[0].reservedAt.getTime() + 7 * DAY) });
  }
  return worst(out);
}

/**
 * The proxy's own log line for a rate limit names when to come back: `... retry after 2026-12-12 11:00:00 UTC ...`. Returns that time for
 * the hostname when a line mentions both, else null.
 */
export function parseRetryAfter(log: string, host: string): Date | null {
  let best: Date | null = null;
  for (const line of log.split(/\r?\n/)) {
    if (!line.includes(host)) continue;
    const m = /retry after (\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/i.exec(line);
    if (!m) continue;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
    if (!Number.isNaN(d.getTime()) && (!best || d > best)) best = d;
  }
  return best;
}

export interface BookRow {
  serverId: string;
  hostname: string;
  kind: "nudge" | "deploy";
  moveId?: string;
}

/** The store the cert round talks to; the real one is Prisma (acme-reservations.ts), tests use memory. */
export interface AcmeStore {
  history(hostnames: string[], now: Date): Promise<Reservation[]>;
  /** Written as a fact (an order the deploy itself triggered). Returns ids to settle. */
  reserve(rows: BookRow[], now: Date): Promise<string[]>;
  /**
   * Check the budget for these names and book one ask each, as ONE atomic step: two workers cannot both see room for the last ask. When
   * the budget has no room nothing is booked and the verdict says when it frees up.
   */
  book(rows: BookRow[], now: Date): Promise<{ ok: true; ids: string[] } | { ok: false; verdict: Extract<BudgetVerdict, { ok: false }> }>;
  settle(id: string, outcome: Exclude<ReservationOutcome, "reserved">, retryAfter: Date | null, now: Date): Promise<void>;
  /**
   * Reconcile asks whose result was not read when they were made: `issued` turns the newest unsettled ask of the name into an issuance (the
   * older ones failed); `failed` closes the unsettled asks made before `before`, with the Retry-After the proxy logged, when there is one.
   */
  reconcile(hostname: string, outcome: "issued" | "failed", opts: { before?: Date; retryAfter?: Date | null }, now: Date): Promise<void>;
}
