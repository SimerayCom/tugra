import type { MoveDomainCert } from "@tugra/shared";
import type { Observed } from "../dns/dns-lookup.service";
import { unwrapHostScript } from "../common/host-exec";
import { memoryAcmeStore } from "./acme-reservations";
import { buildServedCertScript, dnsReadiness, parseServedCert, runCertRound, servedCertVerdict, type CertDeps, type CertHost } from "./move-domain-cert";
import { afterAsk, freshCert, MAX_CERT_ATTEMPTS } from "./move-domain-plan";
import type { AcmeStore } from "./acme-budget";

const T0 = new Date("2026-12-12T10:00:00Z");
const TO = { v4: ["5.6.7.8"], v6: [] as string[] };
const ok = (...addresses: string[]): Observed => ({ ok: true, addresses });
const LEOK = (h: string) => `TUGRA_CERT2|${h}|served|0ABC|1|1|0|C = US, O = Let's Encrypt, CN = R11`;
const DEFAULT = (h: string) => `TUGRA_CERT2|${h}|served|5F2E|0|1|18|CN = TRAEFIK DEFAULT CERT`;

const answers = (a: Record<string, Observed>, auth: Observed & { ns: string[] }) => ({ public: a, authoritative: auth });
const pubAll = (o: Observed) => ({ "1.1.1.1": o, "8.8.8.8": o, "9.9.9.9": o });

describe("dnsReadiness (item 6: explicit evidence for both families)", () => {
  const lookup = (a: ReturnType<typeof answers>, g: ReturnType<typeof answers>) => ({ observe: async (_h: string, t: "A" | "AAAA") => (t === "A" ? a : g), resolveCaa: async () => [] });
  const good = answers(pubAll(ok("5.6.7.8")), { ...ok("5.6.7.8"), ns: ["ns1"] });
  const noV6 = answers(pubAll(ok()), { ...ok(), ns: ["ns1"] });

  it("ready only when every public resolver AND the zone's own servers answer the new address, and no AAAA points elsewhere", async () => {
    expect(await dnsReadiness(lookup(good, noV6), "a.example.com", TO, { proxied: false, providerOk: false })).toMatchObject({ ready: true, unknown: false });
  });

  it("a missing authoritative A answer is NOT accepted (unknown), a timeout is not 'absent'", async () => {
    const noAuth = answers(pubAll(ok("5.6.7.8")), { ok: false, ns: [] });
    expect(await dnsReadiness(lookup(noAuth, noV6), "a.example.com", TO, { proxied: false, providerOk: false })).toMatchObject({ ready: false, unknown: true });
    const oneTimeout = answers({ ...pubAll(ok("5.6.7.8")), "9.9.9.9": { ok: false } }, { ...ok("5.6.7.8"), ns: ["ns1"] });
    expect(await dnsReadiness(lookup(oneTimeout, noV6), "a.example.com", TO, { proxied: false, providerOk: false })).toMatchObject({ ready: false, unknown: true });
  });

  it("the authoritative AAAA is checked explicitly: a timeout there is unknown, an old AAAA fails readiness", async () => {
    const v6Timeout = answers(pubAll(ok()), { ok: false, ns: [] });
    expect(await dnsReadiness(lookup(good, v6Timeout), "a.example.com", TO, { proxied: false, providerOk: false })).toMatchObject({ ready: false, unknown: true });
    const oldV6 = answers(pubAll(ok("2001:db8::1")), { ...ok("2001:db8::1"), ns: ["ns1"] });
    expect(await dnsReadiness(lookup(good, oldV6), "a.example.com", TO, { proxied: false, providerOk: false })).toMatchObject({ ready: false, unknown: false });
  });

  it("a server with IPv6 only: ready when every answer is its AAAA and no A is left", async () => {
    const TO6 = { v4: [] as string[], v6: ["2a01:4f8::7"] };
    const none = answers(pubAll(ok()), { ...ok(), ns: ["ns1"] });
    const v6 = answers(pubAll(ok("2a01:4f8::7")), { ...ok("2a01:4f8::7"), ns: ["ns1"] });
    const opts = { proxied: false, providerOk: false };
    expect(await dnsReadiness(lookup(none, v6), "a.example.com", TO6, opts)).toMatchObject({ ready: true, unknown: false });
    expect((await dnsReadiness(lookup(good, v6), "a.example.com", TO6, opts)).ready).toBe(false); // an A record that leads elsewhere
    expect((await dnsReadiness(lookup(none, none), "a.example.com", TO6, opts)).ready).toBe(false);
    expect((await dnsReadiness(lookup(none, none), "a.example.com", { v4: [], v6: [] }, opts)).ready).toBe(false);
  });

  it("one resolver still on the old address is not ready", async () => {
    const stale = answers({ ...pubAll(ok("5.6.7.8")), "8.8.8.8": ok("1.2.3.4") }, { ...ok("5.6.7.8"), ns: ["n"] });
    expect((await dnsReadiness(lookup(stale, noV6), "a.example.com", TO, { proxied: false, providerOk: false })).ready).toBe(false);
  });

  it("r2: a proxied record also needs PUBLIC evidence: edge addresses on every resolver; a proxy that is off, stale or unanswered is not ready", async () => {
    const edge = answers(pubAll(ok("104.16.1.1")), { ...ok("104.16.1.1"), ns: ["n"] });
    expect(await dnsReadiness(lookup(edge, noV6), "a.example.com", TO, { proxied: true, providerOk: true })).toMatchObject({ ready: true, proxied: true });
    const direct = answers(pubAll(ok("1.2.3.4")), { ...ok("1.2.3.4"), ns: ["n"] });
    expect(await dnsReadiness(lookup(direct, noV6), "a.example.com", TO, { proxied: true, providerOk: true })).toMatchObject({ ready: false, unknown: false });
    const oneDown = answers({ ...pubAll(ok("104.16.1.1")), "9.9.9.9": { ok: false } }, { ...ok("104.16.1.1"), ns: ["n"] });
    expect(await dnsReadiness(lookup(oneDown, noV6), "a.example.com", TO, { proxied: true, providerOk: true })).toMatchObject({ ready: false, unknown: true });
    const noAnswer = answers(pubAll(ok()), { ...ok(), ns: ["n"] });
    expect((await dnsReadiness(lookup(noAnswer, noV6), "a.example.com", TO, { proxied: true, providerOk: true })).ready).toBe(false);
  });

  it("a proxied record is ready only when the PROVIDER's record, read back, holds the new address; public edge answers say nothing", async () => {
    const edge = answers(pubAll(ok("104.16.1.1")), { ...ok("104.16.1.1"), ns: ["n"] });
    expect(await dnsReadiness(lookup(edge, noV6), "a.example.com", TO, { proxied: true, providerOk: true })).toMatchObject({ ready: true, proxied: true });
    expect(await dnsReadiness(lookup(edge, noV6), "a.example.com", TO, { proxied: true, providerOk: false })).toMatchObject({ ready: false, unknown: true });
  });

  it("edge answers with no provider evidence are an unverifiable proxy, never ready", async () => {
    const edge = answers(pubAll(ok("104.16.1.1")), { ...ok("104.16.1.1"), ns: ["n"] });
    expect(await dnsReadiness(lookup(edge, noV6), "a.example.com", TO, { proxied: null, providerOk: false })).toMatchObject({ ready: false, proxied: true, unknown: true });
  });

  it("a lookup that throws is unknown", async () => {
    const boom = { observe: async () => Promise.reject(new Error("x")), resolveCaa: async () => [] };
    expect(await dnsReadiness(boom, "a.example.com", TO, { proxied: false, providerOk: false })).toMatchObject({ ready: false, unknown: true });
  });
});

describe("the served certificate is checked for host, validity and chain, not only the issuer (item 6)", () => {
  const out = (h: string, hostOk: number, fresh: number, vr: string, issuer = "C = US, O = Let's Encrypt, CN = R11") => `TUGRA_CERT2|${h}|served|0ABC|${hostOk}|${fresh}|${vr}|${issuer}`;

  it("a good Let's Encrypt certificate for the name is issued", () => {
    expect(servedCertVerdict(parseServedCert(out("a.example.com", 1, 1, "0"), "a.example.com")!)).toEqual({ ok: true });
  });
  it("a Let's Encrypt certificate for ANOTHER host is not accepted", () => {
    expect(servedCertVerdict(parseServedCert(out("a.example.com", 0, 1, "62"), "a.example.com")!)).toEqual({ ok: false, why: "wrong_host" });
  });
  it("an expired Let's Encrypt certificate is not accepted", () => {
    expect(servedCertVerdict(parseServedCert(out("a.example.com", 1, 0, "10"), "a.example.com")!)).toEqual({ ok: false, why: "expired" });
  });
  it("a chain that fails to verify (anything but 'issuer unknown to this store') is not accepted; a missing trust store is carried by the other checks", () => {
    expect(servedCertVerdict(parseServedCert(out("a.example.com", 1, 1, "19"), "a.example.com")!)).toEqual({ ok: false, why: "chain" });
    expect(servedCertVerdict(parseServedCert(out("a.example.com", 1, 1, "20"), "a.example.com")!).ok).toBe(true);
  });
  it("Traefik's own default certificate is not Let's Encrypt", () => {
    expect(servedCertVerdict(parseServedCert(DEFAULT("a.example.com"), "a.example.com")!)).toMatchObject({ ok: false });
  });
  it("nothing served, no openssl and garbage are not certificates", () => {
    expect(parseServedCert("TUGRA_CERT2|a.example.com|none", "a.example.com")).toEqual({ state: "none" });
    expect(parseServedCert("TUGRA_CERT2|a.example.com|noopenssl", "a.example.com")).toEqual({ state: "noopenssl" });
    expect(parseServedCert("garbage", "a.example.com")).toBeNull();
    expect(parseServedCert("TUGRA_CERT2|other.example.com|served|0ABC|1|1|0|x", "a.example.com")).toBeNull();
  });
  it("the script asks openssl for the handshake's own verdict, the name check and the validity window, and refuses a bad host", () => {
    const s = buildServedCertScript("a.example.com");
    expect(s).toContain("-verify_hostname");
    expect(s).toContain("-checkhost");
    expect(s).toContain("-checkend 0");
    expect(() => buildServedCertScript("a.example.com'; rm -rf /")).toThrow();
  });
});

// ── the round: the ask is booked first, held back by anything on the server, settled by what came of it ──

function world(o: { dnsOk?: (host: string) => boolean; served?: (host: string, asked: boolean) => string; log?: string; now?: () => Date; serverHosts?: string[] } = {}) {
  const events: string[] = [];
  const store = memoryAcmeStore();
  let asked = false;
  let now = T0;
  const rawBook = store.book.bind(store);
  store.book = async (rows, n) => {
    events.push(`reserve:${rows.map((r) => r.hostname).join(",")}`);
    return rawBook(rows, n);
  };
  const deps: CertDeps = {
    lookup: {
      observe: async (h, type) => {
        const a = type === "AAAA" ? [] : [(o.dnsOk?.(h) ?? true) ? "5.6.7.8" : "1.2.3.4"];
        return answers(pubAll(ok(...a)), { ...ok(...a), ns: ["n"] });
      },
      resolveCaa: async () => [],
    },
    transport: async () => ({ status: 404, contentType: null, location: null, body: Buffer.alloc(0), truncated: false }),
    sendAgent: async (_s, raw) => {
      if (raw.includes("TUGRA_ACME_NUDGED")) {
        events.push("nudge");
        asked = true;
        return "TUGRA_ACME_NUDGED";
      }
      if (raw.includes("TUGRA_ACME_LOG")) return o.log ?? "TUGRA_ACME_LOG\n";
      const host = /H='([^']+)'/.exec(unwrapHostScript(raw))?.[1] ?? "";
      return (o.served ?? ((h: string, a: boolean) => (a ? LEOK(h) : DEFAULT(h))))(host, asked);
    },
    store,
    serverHosts: async () => o.serverHosts ?? [],
    now: () => o.now?.() ?? now,
    sleep: async () => undefined,
  };
  return { deps, events, store, setNow: (d: Date) => (now = d) };
}
const host = (h: string, prior?: MoveDomainCert, over: Partial<CertHost> = {}): CertHost => ({ host: h, proxied: false, customCert: false, dnsChallenge: false, prior, ...over });

describe("runCertRound: item 5", () => {
  it("the ask is written to the database BEFORE the proxy is reloaded, for every open name on the server", async () => {
    const w = world();
    await runCertRound(w.deps, "s2", TO, [host("a.example.com"), host("b.other.org")], { force: true, settleMs: 1 });
    expect(w.events.indexOf("reserve:a.example.com,b.other.org")).toBe(0);
    expect(w.events.indexOf("nudge")).toBeGreaterThan(0);
    expect(w.store.rows.map((r) => [r.hostname, r.kind])).toEqual([["a.example.com", "nudge"], ["b.other.org", "nudge"]]);
  });

  it("the outcome of each ask is settled: issued where a certificate appeared, failed where not", async () => {
    const w = world({ served: (h, asked) => (asked && h === "a.example.com" ? LEOK(h) : DEFAULT(h)) });
    await runCertRound(w.deps, "s2", TO, [host("a.example.com"), host("b.other.org")], { force: true, settleMs: 1 });
    expect(Object.fromEntries(w.store.rows.map((r) => [r.hostname, r.outcome]))).toEqual({ "a.example.com": "issued", "b.other.org": "failed" });
  });

  it("a reload takes EVERY open name with it: a name waiting for DNS is booked too, so it burns budget instead of hiding", async () => {
    const w = world({ dnsOk: (h) => h !== "late.example.com", served: (h, asked) => (asked && h === "a.example.com" ? LEOK(h) : DEFAULT(h)) });
    const r = await runCertRound(w.deps, "s2", TO, [host("a.example.com"), host("late.example.com")], { force: true, settleMs: 1 });
    expect(w.store.rows.map((x) => x.hostname).sort()).toEqual(["a.example.com", "late.example.com"]);
    // only the name that really could validate has its own attempt counted
    expect(r.get("late.example.com")).toMatchObject({ state: "waiting_dns", attempts: 0 });
    expect(r.get("a.example.com")!.attempts).toBe(1);
  });

  it("two moves sharing one proxy: a name of a second app in its backoff holds the reload back for the first", async () => {
    const w = world({ served: (h) => DEFAULT(h) });
    const inBackoff = afterAsk(freshCert("pending", T0), T0); // a second app's name, asked a moment ago
    const r = await runCertRound(w.deps, "s2", TO, [host("fresh.example.com"), host("other-app.example.net", inBackoff)], { settleMs: 1 });
    expect(w.events).not.toContain("nudge");
    expect(w.store.rows).toHaveLength(0);
    expect(r.get("fresh.example.com")).toMatchObject({ reason: "budget", nextAttemptAt: inBackoff.nextAttemptAt });
  });

  it("a name that is out of its hour holds the reload back for every name on the server", async () => {
    const w = world({ served: (h) => DEFAULT(h) });
    for (let i = 0; i < 4; i++) await w.store.reserve([{ serverId: "s2", hostname: "other-app.example.net", kind: "nudge" }], new Date(T0.getTime() - (10 + i) * 60_000));
    const waiting: MoveDomainCert = { ...freshCert("waiting_dns", T0), reason: "dns_not_propagated" };
    const r = await runCertRound(w.deps, "s2", TO, [host("fresh.example.com"), host("other-app.example.net", waiting, { proxied: false })], { settleMs: 1, force: true });
    expect(w.events).not.toContain("nudge");
    expect(r.get("fresh.example.com")).toMatchObject({ reason: "budget" });
    expect(new Date(r.get("fresh.example.com")!.nextAttemptAt!).getTime()).toBeGreaterThan(T0.getTime());
  });

  it("restarts and overlapping workers see the same budget: asks stored by an earlier round are counted", async () => {
    const w = world({ served: (h) => DEFAULT(h) });
    for (let i = 0; i < 4; i++) await w.store.reserve([{ serverId: "s2", hostname: "a.example.com", kind: "nudge" }], new Date(T0.getTime() - (5 + i) * 60_000));
    const r = await runCertRound(w.deps, "s2", TO, [host("a.example.com")], { force: true, settleMs: 1 });
    expect(w.events).not.toContain("nudge");
    expect(r.get("a.example.com")!.reason).toBe("budget");
  });

  it("deploy-triggered orders count: a name whose route just ordered on its own has used part of its hour", async () => {
    const w = world({ served: (h) => DEFAULT(h) });
    for (let i = 0; i < 4; i++) await w.store.reserve([{ serverId: "s2", hostname: "a.example.com", kind: "deploy" }], new Date(T0.getTime() - (5 + i) * 60_000));
    await runCertRound(w.deps, "s2", TO, [host("a.example.com")], { force: true, settleMs: 1 });
    expect(w.events).not.toContain("nudge");
  });

  it("Retry-After in the proxy's log is stored with the failed ask and holds the name until then", async () => {
    const w = world({ served: (h) => DEFAULT(h), log: 'error="too many failed authorizations (5) for \\"a.example.com\\" in the last 1h0m0s, retry after 2026-12-12 12:30:00 UTC"' });
    await runCertRound(w.deps, "s2", TO, [host("a.example.com")], { force: true, settleMs: 1 });
    expect(w.store.rows[0]).toMatchObject({ outcome: "failed", retryAfter: new Date("2026-12-12T12:30:00Z") });
    const again = await runCertRound(w.deps, "s2", TO, [host("a.example.com", afterAsk(freshCert("pending", T0), new Date(T0.getTime() - 3 * 60_000)))], { force: true, settleMs: 1 });
    expect(again.get("a.example.com")).toMatchObject({ reason: "budget", nextAttemptAt: "2026-12-12T12:30:00.000Z" });
  });

  it("an agent that cannot be reached settles the booked ask as unknown and schedules a retry", async () => {
    const w = world();
    w.deps.sendAgent = async (_s, raw) => (raw.includes("TUGRA_ACME_NUDGED") ? null : DEFAULT(/H='([^']+)'/.exec(unwrapHostScript(raw))?.[1] ?? ""));
    const r = await runCertRound(w.deps, "s2", TO, [host("a.example.com")], { force: true });
    expect(w.store.rows[0].outcome).toBe("unknown");
    expect(r.get("a.example.com")).toMatchObject({ reason: "agent_unreachable" });
  });

  it("the last allowed ask is not judged at once: the name stays pending for the settle time, then it is failed with a reason", async () => {
    const w = world({ served: (h) => DEFAULT(h) });
    let c = freshCert("pending", T0);
    for (let i = 0; i < MAX_CERT_ATTEMPTS - 1; i++) c = afterAsk(c, new Date(T0.getTime() - (MAX_CERT_ATTEMPTS - i) * 6 * 3_600_000));
    const asked = await runCertRound(w.deps, "s2", TO, [host("a.example.com", { ...c, nextAttemptAt: null })], { force: true, settleMs: 1 });
    expect(asked.get("a.example.com")).toMatchObject({ state: "pending", attempts: MAX_CERT_ATTEMPTS });
    w.setNow(new Date(T0.getTime() + 6 * 60_000));
    const judged = await runCertRound(w.deps, "s2", TO, [host("a.example.com", asked.get("a.example.com"))], { settleMs: 1 });
    expect(judged.get("a.example.com")).toMatchObject({ state: "failed", nextAttemptAt: null });
  });

  it("item 9: the final look records `expired` for a name still without a certificate, asks nothing, and waits for a last nudge to settle first", async () => {
    const w = world({ served: (h) => DEFAULT(h) });
    const lastAsked = afterAsk(freshCert("pending", T0), new Date(T0.getTime() - 60_000));
    const early = await runCertRound(w.deps, "s2", TO, [host("a.example.com", lastAsked)], { final: true });
    expect(early.get("a.example.com")!.state).toBe("pending"); // one minute after the last ask: not yet
    expect(early.get("a.example.com")!.nextAttemptAt).toBe(new Date(T0.getTime() - 60_000 + 5 * 60_000).toISOString());
    const old = afterAsk(freshCert("pending", T0), new Date(T0.getTime() - 30 * 60_000));
    const late = await runCertRound(w.deps, "s2", TO, [host("a.example.com", old), host("ok.example.com", freshCert("pending", T0), { })], { final: true });
    expect(late.get("a.example.com")).toMatchObject({ state: "expired", nextAttemptAt: null });
    expect(w.events).not.toContain("nudge");
    expect(w.store.rows).toHaveLength(0);
  });

  it("the final look still records a certificate that arrived in the end", async () => {
    const w = world({ served: (h) => LEOK(h) });
    const r = await runCertRound(w.deps, "s2", TO, [host("a.example.com", afterAsk(freshCert("pending", T0), new Date(T0.getTime() - 30 * 60_000)))], { final: true });
    expect(r.get("a.example.com")!.state).toBe("issued");
  });
});

describe("r2: the check and the booking are one atomic step, and the reload's whole set is booked", () => {
  it("two rounds racing for the last ask of a name: exactly one nudges", async () => {
    const w = world({ served: (h) => DEFAULT(h) });
    for (let i = 0; i < 3; i++) await w.store.reserve([{ serverId: "s2", hostname: "a.example.com", kind: "nudge" }], new Date(T0.getTime() - (10 + i) * 60_000));
    const slowHistory = w.store.history.bind(w.store);
    // a store whose history read takes time: a check-then-book that is not atomic would let both rounds pass the check
    (w.store as AcmeStore).history = async (h, n) => {
      const r = await slowHistory(h, n);
      await new Promise((x) => setImmediate(x));
      return r;
    };
    const run = () => runCertRound(w.deps, "s2", TO, [host("a.example.com")], { force: true });
    await Promise.all([run(), run()]);
    expect(w.events.filter((e) => e === "nudge")).toHaveLength(1);
  });

  it("a reload also reconsiders names the move does not follow: an untracked name of an app on the server without a valid certificate is booked, and its budget counts", async () => {
    const w = world({ served: (h, asked) => (h === "healthy.example.org" ? LEOK(h) : h === "other.example.net" ? DEFAULT(h) : asked ? LEOK(h) : DEFAULT(h)), serverHosts: ["a.example.com", "other.example.net", "healthy.example.org"] });
    await runCertRound(w.deps, "s2", TO, [host("a.example.com")], { force: true, settleMs: 1 });
    expect(w.store.rows.map((r) => r.hostname).sort()).toEqual(["a.example.com", "other.example.net"]);
    const blocked = world({ served: (h) => DEFAULT(h), serverHosts: ["a.example.com", "other.example.net"] });
    for (let i = 0; i < 4; i++) await blocked.store.reserve([{ serverId: "s2", hostname: "other.example.net", kind: "deploy" }], new Date(T0.getTime() - (5 + i) * 60_000));
    const r = await runCertRound(blocked.deps, "s2", TO, [host("a.example.com")], { force: true, settleMs: 1 });
    expect(blocked.events).not.toContain("nudge");
    expect(r.get("a.example.com")).toMatchObject({ reason: "budget" });
  });

  it("when the server's other names cannot be read, nothing is reloaded: the set it would order for is unknown", async () => {
    const w = world({ served: (h) => DEFAULT(h), serverHosts: ["a.example.com", "other.example.net"] });
    const inner = w.deps.sendAgent;
    w.deps.sendAgent = async (s, raw) => (unwrapHostScript(raw).includes("H='other.example.net'") ? null : inner(s, raw));
    const r = await runCertRound(w.deps, "s2", TO, [host("a.example.com")], { force: true });
    expect(w.events).not.toContain("nudge");
    expect(r.get("a.example.com")).toMatchObject({ reason: "agent_unreachable" });
  });
});

describe("r2: asks stay unknown until reconciled with the issuance outcome, and unresolved asks count toward the weekly limits", () => {
  it("a nudge without a settle time leaves the ask reserved (not failed); the next look that finds the certificate settles it as issued", async () => {
    const w = world({ served: (h, asked) => (asked ? LEOK(h) : DEFAULT(h)) });
    const first = await runCertRound(w.deps, "s2", TO, [host("a.example.com")], { force: true });
    expect(w.store.rows[0].outcome).toBe("reserved");
    expect(first.get("a.example.com")!.state).toBe("pending");
    w.setNow(new Date(T0.getTime() + 2 * 60_000));
    await runCertRound(w.deps, "s2", TO, [host("a.example.com", first.get("a.example.com"))], { force: true });
    expect(w.store.rows[0].outcome).toBe("issued");
  });

  it("a name still without a certificate five minutes after its ask closes the ask as failed, with the Retry-After the proxy logged", async () => {
    const w = world({ served: (h) => DEFAULT(h), log: 'error="retry after 2026-12-12 13:00:00 UTC" domains="a.example.com"' });
    const first = await runCertRound(w.deps, "s2", TO, [host("a.example.com")], { force: true });
    w.setNow(new Date(T0.getTime() + 6 * 60_000));
    await runCertRound(w.deps, "s2", TO, [host("a.example.com", first.get("a.example.com"))], { force: true });
    expect(w.store.rows[0]).toMatchObject({ outcome: "failed", retryAfter: new Date("2026-12-12T13:00:00Z") });
  });

  it("unresolved asks count toward the weekly limits (registered domain and duplicate certificates)", async () => {
    const w = world({ served: (h) => DEFAULT(h) });
    for (let i = 0; i < 45; i++) await w.store.reserve([{ serverId: "s2", hostname: `n${i}.example.com`, kind: "nudge" }], new Date(T0.getTime() - (3 + i) * 3_600_000 - 7_000_000));
    const r = await runCertRound(w.deps, "s2", TO, [host("fresh.example.com")], { force: true });
    expect(w.events).not.toContain("nudge");
    expect(r.get("fresh.example.com")).toMatchObject({ reason: "budget" });
  });
});
