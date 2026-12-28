import type { PqAnswer } from "../applications/ssl-probe";
import type { HttpProbe, SniProbe } from "../cutover/net-probe";
import { diagnoseDomain, DIAGNOSIS_STEPS, type DiagnosisContext, type DiagnosisProbes, type DomainDiagnosis } from "./domain-diagnosis";

const IP = "203.0.113.10";
const EDGE = "104.16.0.1";
const HOST = "app.example.com";

const http = (over: Partial<HttpProbe> = {}): HttpProbe => ({ status: 200, traefik404: false, location: null, ...over });
const tls = (over: Partial<SniProbe> = {}): SniProbe => ({ ok: true, issuer: "R11", subjectCN: HOST, sans: [HOST], validTo: "2027-03-01T00:00:00.000Z", daysRemaining: 60, ...over });
const NONE: SniProbe = { ok: false, issuer: null, subjectCN: null, sans: [], validTo: null, daysRemaining: null };
const DEFAULT_CERT = tls({ ok: false, reason: "default-cert", issuer: "TRAEFIK DEFAULT CERT", subjectCN: "TRAEFIK DEFAULT CERT", sans: [] });

type Net = { dns?: { v4: string[]; v6: string[] } | null; http?: Record<string, HttpProbe>; tls?: Record<string, SniProbe>; pq?: PqAnswer };
const probes = (n: Net): DiagnosisProbes => ({
  resolve: async () => (n.dns === undefined ? { v4: [IP], v6: [] } : n.dns),
  reachable: (ip) => !ip.startsWith("192.168."),
  httpAt: async (ip, _host, o) => n.http?.[`${ip}:${o.tls ? 443 : 80}`] ?? (o.tls ? http() : http({ status: 301, location: `https://${HOST}/` })),
  sslAt: async (ip) => n.tls?.[ip] ?? tls(),
  pqAt: async () => n.pq ?? "yes",
});
const ctx = (over: Partial<DiagnosisContext> = {}): DiagnosisContext => ({
  hostname: HOST, https: true, path: "/", expected: { v4: [IP], v6: [] }, running: true, tunnel: false, cloudflareOnly: false, lockable: true, ownServer: false, httpChallenge: true, hasDnsToken: true, provider: null, now: new Date("2026-12-26T20:00:00Z"), ...over,
});
const run = (n: Net = {}, c: Partial<DiagnosisContext> = {}) => diagnoseDomain(probes(n), ctx(c));
const step = (d: DomainDiagnosis, key: string) => d.steps.find((s) => s.key === key)!;
/** Stops at `key`: it is the first failure, everything before it passed or could not be checked, and everything after it waits. */
const stopsAt = (d: DomainDiagnosis, key: string, code: string) => {
  expect(d.steps.map((s) => s.key)).toEqual([...DIAGNOSIS_STEPS]);
  expect([d.result, d.failedStep, step(d, key).code]).toEqual(["failed", key, code]);
  const at = d.steps.findIndex((s) => s.key === key);
  expect(d.steps.slice(0, at).some((s) => s.status === "failed" || s.status === "waiting")).toBe(false);
  expect(d.steps.slice(at + 1).every((s) => s.status === "waiting" && s.code === "waiting")).toBe(true);
};

describe("a healthy domain", () => {
  it("passes all eight steps and shows the certificate", async () => {
    const d = await run();
    expect(d.steps.map((s) => s.status)).toEqual(Array(8).fill("ok"));
    expect(d).toMatchObject({ result: "ok", failedStep: null, special: null, records: [], certificate: { issuer: "R11", names: [HOST] } });
  });
  it("served over http only: the certificate steps are skipped, not green", async () => {
    const d = await run({ http: { [`${IP}:80`]: http() } }, { https: false });
    expect([step(d, "port443").status, step(d, "certificate").status, d.result]).toEqual(["skipped", "skipped", "ok"]);
  });
});

describe("each step, broken on purpose, is where the walk stops", () => {
  it("1: no DNS record, with the record to create", async () => {
    const d = await run({ dns: { v4: [], v6: [] } });
    stopsAt(d, "record", "no_record");
    expect(d.records).toEqual([{ type: "A", name: HOST, content: IP }]);
  });
  it("2: the record points somewhere else", async () => {
    const d = await run({ dns: { v4: ["198.51.100.7"], v6: [] } });
    stopsAt(d, "target", "elsewhere");
    expect(step(d, "target")).toMatchObject({ expected: [IP], found: ["198.51.100.7"] });
  });
  it("2: an IPv6 record left on another server is found even when the IPv4 one is right", async () => {
    stopsAt(await run({ dns: { v4: [IP], v6: ["2a01:4f8::9"] } }), "target", "ipv6_elsewhere");
  });
  it("3: the proxy in front never stops the walk; next to a failure it becomes a warning", async () => {
    const edge = { dns: { v4: [EDGE], v6: [] } };
    expect(step(await run(edge, { cloudflareOnly: true }), "proxy")).toMatchObject({ status: "info", code: "cloudflare" });
    const d = await run({ ...edge, http: { [`${EDGE}:80`]: http({ status: 522 }) } });
    expect(step(d, "proxy").status).toBe("warning");
  });
  it("3: a proxied name whose app is not locked to Cloudflare says so, and stays information", async () => {
    const edge = { dns: { v4: [EDGE], v6: [] } };
    expect(step(await run(edge), "proxy")).toMatchObject({ status: "info", code: "cloudflare_unlocked" });
    expect(step(await run(edge, { lockable: false }), "proxy").code).toBe("cloudflare"); // no advice that would be refused
    expect(step(await run(edge, { tunnel: true }), "proxy").code).toBe("cloudflare");
    expect(step(await run(), "proxy").code).toBe("no_proxy");
  });
  it("4: port 80 is closed", async () => {
    stopsAt(await run({ http: { [`${IP}:80`]: http({ status: null, reason: "timeout" }) } }), "port80", "closed");
  });
  it("4: a closed port 80 only warns when the certificate does not need it", async () => {
    const d = await run({ http: { [`${IP}:80`]: http({ status: null, reason: "timeout" }) } }, { httpChallenge: false });
    expect([step(d, "port80").status, step(d, "certificate").status, d.result]).toEqual(["warning", "ok", "partial"]);
  });
  it("5: port 443 is closed", async () => {
    stopsAt(await run({ tls: { [IP]: { ...NONE, reason: "connect" } } }), "port443", "closed");
  });
  it("6: the server has no route for the name", async () => {
    stopsAt(await run({ http: { [`${IP}:443`]: http({ status: 404, traefik404: true }) } }), "route", "no_route");
    stopsAt(await run({ http: { [`${IP}:443`]: http({ status: 404, traefik404: true }) } }, { running: false }), "route", "app_not_running");
  });
  it("6: the app takes requests from Cloudflare only, and the name does not go through it", async () => {
    stopsAt(await run({ http: { [`${IP}:443`]: http({ status: 403 }) } }, { cloudflareOnly: true }), "route", "locked_to_cloudflare");
  });
  it("6: Cloudflare has lost the server's tunnel", async () => {
    stopsAt(await run({ dns: { v4: [EDGE], v6: [] }, http: { [`${EDGE}:443`]: http({ status: 530 }) } }, { tunnel: true }), "route", "tunnel_down");
  });
  it("6: under a path prefix the route is named with it, and a redirect to the prefix itself is the loop", async () => {
    const d = await run({ http: { [`${IP}:443`]: http({ status: 404, traefik404: true }) } }, { path: "/api" });
    stopsAt(d, "route", "no_route");
    expect(step(d, "route").expected).toEqual([`${HOST}/api`]);
    stopsAt(await run({ http: { [`${IP}:443`]: http({ status: 301, location: "/api" }) } }, { path: "/api" }), "app", "redirect_loop");
    expect((await run({ http: { [`${IP}:443`]: http({ status: 301, location: "/api/" }) } }, { path: "/api" })).result).toBe("ok");
  });
  it("7: the app does not answer", async () => {
    stopsAt(await run({ http: { [`${IP}:443`]: http({ status: 502 }) } }), "app", "app_down");
  });
  it("7: a redirect to itself never ends", async () => {
    stopsAt(await run({ http: { [`${IP}:443`]: http({ status: 301, location: `https://${HOST}/` }) } }), "app", "redirect_loop");
  });
  it("7: a page the app itself answers with an error is reached, so it warns and the walk goes on", async () => {
    const d = await run({ http: { [`${IP}:443`]: http({ status: 500 }) } });
    expect([step(d, "app").status, step(d, "certificate").status, d.result]).toEqual(["warning", "ok", "partial"]);
  });
  it.each<[string, SniProbe]>([
    ["not_issued", DEFAULT_CERT],
    ["wrong_host", tls({ ok: false, reason: "wrong-host", sans: ["other.example.com"] })],
    ["expired", tls({ ok: false, reason: "expired", daysRemaining: -3 })],
    ["untrusted", tls({ ok: false, reason: "untrusted", issuer: "Corp CA" })],
  ])("8: %s", async (code, cert) => {
    stopsAt(await run({ tls: { [IP]: cert } }), "certificate", code);
  });
  it("8: about to expire is a warning", async () => {
    expect(step(await run({ tls: { [IP]: tls({ daysRemaining: 5 }) } }), "certificate")).toMatchObject({ status: "warning", code: "expiring" });
  });
});

describe("the four special cases", () => {
  const edge = { v4: [EDGE], v6: [] };
  const zone = (sslMode: string, addresses = [IP]) => ({ addresses, proxied: true, sslMode });
  it("Cloudflare in front: visitors reach Cloudflare, and without an account the server behind it is unknown, not fine", async () => {
    const d = await run({ dns: edge });
    expect([d.special, step(d, "target").status, step(d, "target").code, d.result]).toEqual(["cloudflare_proxy", "unknown", "behind_proxy", "partial"]);
  });
  it("Cloudflare in front and pointing at another server", async () => {
    stopsAt(await run({ dns: edge }, { provider: zone("full", ["198.51.100.7"]) }), "target", "proxied_elsewhere");
  });
  it("Cloudflare cannot connect to the server", async () => {
    const d = await run({ dns: edge, http: { [`${EDGE}:443`]: http({ status: 522 }) } });
    stopsAt(d, "port443", "proxy_cannot_connect");
    expect(d.special).toBe("cloudflare_proxy");
  });
  it("the proxy checks the server, and the server has no certificate it accepts", async () => {
    const d = await run({ dns: edge, http: { [`${EDGE}:443`]: http({ status: 526 }) }, tls: { [IP]: DEFAULT_CERT } }, { provider: zone("strict") });
    stopsAt(d, "certificate", "origin_certificate_needed");
    expect(d.special).toBe("origin_certificate");
  });
  it("Full (strict) refuses the certificate the server has: issuer, date and names are shown", async () => {
    const own = tls({ ok: false, reason: "wrong-host", issuer: "R10", sans: ["old.example.com"] });
    const d = await run({ dns: edge, http: { [`${EDGE}:443`]: http({ status: 526 }) }, tls: { [IP]: own } }, { provider: zone("strict") });
    stopsAt(d, "certificate", "full_strict_mismatch");
    expect(d).toMatchObject({ special: "full_strict", sslMode: "strict", certificate: { issuer: "R10", names: ["old.example.com"] } });
  });
  it("Full (strict) with a Cloudflare origin certificate is fine, although no browser would trust that one", async () => {
    const own = tls({ ok: false, reason: "untrusted", issuer: "CloudFlare Origin Certificate" });
    expect((await run({ dns: edge, tls: { [IP]: own } }, { provider: zone("strict") })).result).toBe("ok");
  });
  it("no DNS account: the record to copy comes with the answer", async () => {
    const d = await run({ dns: { v4: [], v6: [] } }, { hasDnsToken: false, expected: { v4: [IP], v6: ["2a01:4f8::1"] } });
    stopsAt(d, "record", "no_record");
    expect([d.special, d.records.map((r) => r.type)]).toEqual(["no_dns_token", ["A", "AAAA"]]);
  });
});

describe("what could not be checked is unknown, never fine", () => {
  it("a resolver that fails is not a missing record", async () => {
    const d = await run({ dns: null });
    expect([step(d, "record").status, step(d, "target").status, d.result, d.failedStep]).toEqual(["unknown", "waiting", "partial", null]);
  });
  it("the hub's own server not answering itself says nothing about visitors", async () => {
    const d = await run({ http: { [`${IP}:80`]: http({ status: null, reason: "timeout" }) }, tls: { [IP]: { ...NONE, reason: "timeout" } } }, { ownServer: true });
    expect([step(d, "port80").code, step(d, "port443").code, step(d, "route").status, step(d, "certificate").status, d.result]).toEqual(["own_server", "own_server", "unknown", "unknown", "partial"]);
  });
  it("a private address is never connected to: everything behind it is unknown", async () => {
    const never = { ...probes({ dns: { v4: ["192.168.1.20"], v6: [] } }), httpAt: jest.fn(), sslAt: jest.fn(), pqAt: jest.fn() };
    const d = await diagnoseDomain(never, ctx({ expected: { v4: [], v6: [] } }));
    expect([step(d, "target").code, step(d, "port80").code, step(d, "port443").code, step(d, "certificate").status, d.result, d.failedStep]).toEqual(["server_address_unknown", "private_address", "private_address", "unknown", "partial", null]);
    expect(never.httpAt).not.toHaveBeenCalled();
    expect(never.sslAt).not.toHaveBeenCalled();
    expect(never.pqAt).not.toHaveBeenCalled();
  });
  it("a tunnel has no ports to open", async () => {
    const d = await run({ dns: { v4: [EDGE], v6: [] } }, { tunnel: true });
    expect([step(d, "target").code, step(d, "port80").status, step(d, "port443").status, d.result]).toEqual(["tunnel", "skipped", "skipped", "ok"]);
  });
});

describe("post-quantum key exchange", () => {
  it("reports what the address a visitor connects to answered", async () => {
    expect((await run({ pq: "yes" })).pq).toEqual({ answer: "yes", edge: false });
    expect((await run({ pq: "no" })).pq).toEqual({ answer: "no", edge: false });
  });
  it("says so when the answer is Cloudflare's edge and not the server", async () => {
    expect((await run({ dns: { v4: [EDGE], v6: [] } })).pq).toEqual({ answer: "yes", edge: true });
  });
  it("is unknown, never no, when port 443 cannot be reached", async () => {
    expect((await run({ tls: { [IP]: { ...NONE, reason: "timeout" } }, pq: "no" })).pq).toEqual({ answer: "unknown", edge: false });
  });
  it("is not asked for a domain served over http only", async () => {
    expect((await run({ http: { [`${IP}:80`]: http() } }, { https: false })).pq).toBeNull();
  });
});
