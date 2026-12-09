import { budgetVerdict, FAILED_PER_HOSTNAME_HOUR_MAX, LE_CERTS_PER_REGISTERED_DOMAIN_WEEK, LE_FAILED_VALIDATIONS_PER_HOSTNAME_HOUR, ORDERS_3H_MAX, parseRetryAfter, PER_REGISTERED_DOMAIN_WEEK_MAX, registeredDomainOf, type Reservation } from "./acme-budget";
import { memoryAcmeStore, prismaAcmeStore } from "./acme-reservations";

const NOW = new Date("2026-12-12T10:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const res = (hostname: string, minAgo: number, outcome: Reservation["outcome"] = "failed", over: Partial<Reservation> = {}): Reservation => ({ hostname, registeredDomain: registeredDomainOf(hostname), outcome, reservedAt: ago(minAgo), retryAfter: null, ...over });

describe("the limits are Let's Encrypt's, with a margin", () => {
  it("published limits and what Tugra allows itself", () => {
    expect(LE_FAILED_VALIDATIONS_PER_HOSTNAME_HOUR).toBe(5);
    expect(FAILED_PER_HOSTNAME_HOUR_MAX).toBe(4);
    expect(LE_CERTS_PER_REGISTERED_DOMAIN_WEEK).toBe(50);
    expect(PER_REGISTERED_DOMAIN_WEEK_MAX).toBeLessThan(LE_CERTS_PER_REGISTERED_DOMAIN_WEEK);
  });
  it("registered domain: last two labels, three for a known second-level suffix", () => {
    expect(registeredDomainOf("a.b.example.com")).toBe("example.com");
    expect(registeredDomainOf("shop.example.co.uk")).toBe("example.co.uk");
    expect(registeredDomainOf("example.com")).toBe("example.com");
  });
});

describe("budgetVerdict", () => {
  it("nothing booked: go", () => {
    expect(budgetVerdict([], ["a.example.com"], NOW)).toEqual({ ok: true });
  });

  it("4 asks for one hostname in the hour block the 5th until the oldest leaves the hour (per identifier per hour)", () => {
    const h = [res("a.example.com", 50), res("a.example.com", 40), res("a.example.com", 30), res("a.example.com", 20)];
    const v = budgetVerdict(h, ["a.example.com"], NOW);
    expect(v).toMatchObject({ ok: false, why: "hourly", hostname: "a.example.com" });
    expect(v.ok === false && v.until.toISOString()).toBe(ago(-10).toISOString()); // the 50 minute old ask leaves the hour in 10 minutes
    expect(budgetVerdict([...h.slice(1)], ["a.example.com"], NOW).ok).toBe(true);
  });

  it("an ask that SUCCEEDED does not count against the failed-validation hour", () => {
    const h = [res("a.example.com", 50, "issued"), res("a.example.com", 40, "issued"), res("a.example.com", 30, "issued")];
    expect(budgetVerdict(h, ["a.example.com"], NOW).ok).toBe(true);
  });

  it("an unsettled ask counts (a reload whose result is not read yet is not free)", () => {
    const h = ["reserved", "unknown", "failed", "failed"].map((o, i) => res("a.example.com", 10 + i, o as Reservation["outcome"]));
    expect(budgetVerdict(h, ["a.example.com"], NOW)).toMatchObject({ ok: false, why: "hourly" });
  });

  it("the whole server's names are judged together: one name out of budget holds the reload for all", () => {
    const h = [res("b.example.com", 5), res("b.example.com", 6), res("b.example.com", 7), res("b.example.com", 8)];
    expect(budgetVerdict(h, ["a.example.com", "b.example.com"], NOW)).toMatchObject({ ok: false, why: "hourly", hostname: "b.example.com" });
  });

  it("Retry-After from the ACME error holds the name until then, and the longest wait decides", () => {
    const until = new Date(NOW.getTime() + 90 * 60_000);
    const v = budgetVerdict([res("a.example.com", 5, "failed", { retryAfter: until })], ["a.example.com", "c.example.org"], NOW);
    expect(v).toMatchObject({ ok: false, why: "retry_after", hostname: "a.example.com" });
    expect(v.ok === false && v.until).toEqual(until);
    expect(budgetVerdict([res("a.example.com", 200, "failed", { retryAfter: new Date(NOW.getTime() - 60_000) })], ["a.example.com"], NOW).ok).toBe(true);
  });

  it("issuance per registered domain per week: names of one domain share the budget", () => {
    const week = Array.from({ length: PER_REGISTERED_DOMAIN_WEEK_MAX }, (_, i) => res(`n${i}.example.com`, 60 * 24 + i, "issued"));
    expect(budgetVerdict(week, ["new.example.com"], NOW)).toMatchObject({ ok: false, why: "registered_domain" });
    expect(budgetVerdict(week, ["new.other.org"], NOW).ok).toBe(true);
    // failed asks do not issue certificates
    expect(budgetVerdict(week.map((r) => ({ ...r, outcome: "failed" as const })), ["new.example.com"], NOW).ok).toBe(true);
  });

  it("duplicate certificates for one exact identifier per week", () => {
    const h = [1, 2, 3, 4].map((d) => res("a.example.com", d * 60 * 24, "issued"));
    expect(budgetVerdict(h, ["a.example.com"], NOW)).toMatchObject({ ok: false, why: "identifier_set" });
  });

  it("new orders per account in 3 hours", () => {
    const many = Array.from({ length: ORDERS_3H_MAX }, (_, i) => res(`n${i}.host${i}.org`, 100, "issued"));
    expect(budgetVerdict(many, ["a.example.com"], NOW)).toMatchObject({ ok: false, why: "orders" });
  });
});

describe("parseRetryAfter reads the ACME error the proxy logged", () => {
  const log = [
    `time="x" level=error msg="Unable to obtain ACME certificate for domains" domains="a.example.com" error="acme: error: 429 :: POST :: urn:ietf:params:acme:error:rateLimited :: too many failed authorizations (5) for \\"a.example.com\\" in the last 1h0m0s, retry after 2026-12-12 11:30:00 UTC: see https://letsencrypt.org/docs/rate-limits/"`,
    `domains="b.example.com" error="retry after 2026-12-12 12:00:00 UTC"`,
  ].join("\n");
  it("takes the time for the hostname it names", () => {
    expect(parseRetryAfter(log, "a.example.com")?.toISOString()).toBe("2026-12-12T11:30:00.000Z");
    expect(parseRetryAfter(log, "b.example.com")?.toISOString()).toBe("2026-12-12T12:00:00.000Z");
    expect(parseRetryAfter(log, "c.example.com")).toBeNull();
    expect(parseRetryAfter("", "a.example.com")).toBeNull();
  });
});

describe("the stores", () => {
  it("memory: reserve, settle, history", async () => {
    const s = memoryAcmeStore();
    const [id] = await s.reserve([{ serverId: "s", hostname: "A.example.com", kind: "nudge" }], NOW);
    expect((await s.history([], NOW))[0]).toMatchObject({ hostname: "a.example.com", outcome: "reserved" });
    await s.settle(id, "failed", null, NOW);
    expect((await s.history([], NOW))[0].outcome).toBe("failed");
  });

  it("prisma: the ask is written (before the reload) with its registered domain, and read back with the 3-hour account window", async () => {
    const rows: Array<Record<string, unknown>> = [];
    const prisma = {
      acmeReservation: {
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => (rows.push({ id: `r${rows.length}`, outcome: "reserved", retryAfter: null, ...data }), { id: `r${rows.length - 1}` })),
        update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => void Object.assign(rows.find((r) => r.id === where.id)!, data)),
        findMany: jest.fn(async () => rows),
      },
    };
    const s = prismaAcmeStore(prisma as never);
    const ids = await s.reserve([{ serverId: "s1", hostname: "shop.example.co.uk", kind: "deploy", moveId: "m1" }], NOW);
    expect(prisma.acmeReservation.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ hostname: "shop.example.co.uk", registeredDomain: "example.co.uk", kind: "deploy", moveId: "m1" }) }));
    await s.settle(ids[0], "issued", null, NOW);
    expect((await s.history(["shop.example.co.uk"], NOW))[0]).toMatchObject({ outcome: "issued", registeredDomain: "example.co.uk" });
  });
});
