import { ContaboDnsClient } from "./contabo-dns.client";

const CRED = JSON.stringify({ clientId: "INT-1", clientSecret: "cl-secret", apiUser: "ops@example.com", apiPassword: "pw" });
const BASE = "https://api.contabo.com/v1";

type Answer = { status: number; body?: unknown };
/** Signs in, and answers by "METHOD path"; anything else is a 404. */
function serve(routes: Record<string, Answer>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  global.fetch = jest.fn(async (url: string, init: { method: string; body?: string }) => {
    if (url.startsWith("https://auth.contabo.com/")) return new Response(JSON.stringify({ access_token: "at-1", expires_in: 300 }), { status: 200 });
    const path = url.slice(BASE.length);
    calls.push({ method: init.method, path, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const a = routes[`${init.method} ${path}`] ?? { status: 404, body: { message: "not found" } };
    return new Response(a.status === 204 ? null : JSON.stringify(a.body ?? {}), { status: a.status });
  }) as never;
  return calls;
}
const zones = (name: string) => `GET /dns/zones?page=1&size=100&zoneName=${name}`;
const found = (...names: string[]): Answer => ({ status: 200, body: { data: names.map((zoneName) => ({ zoneName })), _pagination: { totalPages: 1 } } });
const RECORDS = "GET /dns/zones/example.com/records?page=1&size=100";
const list = (...rows: object[]): Answer => ({ status: 200, body: { data: rows, _pagination: { totalPages: 1 } } });

describe("ContaboDnsClient", () => {
  const original = global.fetch;
  let client: ContaboDnsClient;
  beforeEach(() => (client = new ContaboDnsClient()));
  afterEach(() => {
    global.fetch = original;
  });

  it("a login is valid when it may read the zones; a refusal is not a failure of Contabo", async () => {
    serve({ "GET /dns/zones?page=1&size=1": found() });
    await expect(client.verifyToken(CRED)).resolves.toEqual({ valid: true });
    serve({ "GET /dns/zones?page=1&size=1": { status: 403 } });
    await expect(client.verifyToken(CRED)).resolves.toEqual({ valid: false });
    serve({ "GET /dns/zones?page=1&size=1": { status: 500 } });
    await expect(client.verifyToken(CRED)).rejects.toMatchObject({ status: 500 });
  });

  it("finds the most specific zone, and only one of exactly that name", async () => {
    serve({ [zones("www.shop.example.com")]: found(), [zones("shop.example.com")]: found("my-shop.example.com"), [zones("example.com")]: found("example.com", "other-example.com") });
    await expect(client.findZoneForHostname(CRED, "*.www.shop.example.com.")).resolves.toEqual({ zoneId: "example.com", zoneName: "example.com" });
    serve({ [zones("example.org")]: found() });
    await expect(client.findZoneForHostname(CRED, "example.org")).rejects.toMatchObject({ status: 404 });
    serve({ [zones("example.org")]: { status: 503 } });
    await expect(client.findZoneForHostname(CRED, "example.org")).rejects.toMatchObject({ status: 503 }); // down is not "no such zone"
  });

  it("names its own nameservers for a zone, so that only a delegated one is written to", async () => {
    serve({ [zones("example.com")]: found("example.com") });
    await expect(client.getZoneInfo(CRED, "example.com")).resolves.toEqual({ name: "example.com", status: "active", nameServers: ["ns1.contabo.net", "ns2.contabo.net", "ns3.contabo.net"] });
  });

  it("reads records under whole names, whichever way Contabo gives them", async () => {
    serve({
      [RECORDS]: list(
        { recordId: 1, type: "A", name: "example.com", data: "203.0.113.1", ttl: 300 },
        { recordId: 2, type: "A", name: "www", data: "203.0.113.2", ttl: 300 },
        { recordId: 3, type: "CNAME", name: "blog.example.com", data: "example.com.", ttl: 300 },
        { recordId: 4, type: "MX", name: "", data: "mail.example.com.", ttl: 300, prio: 10 },
        { recordId: 5, type: "A" },
      ),
    });
    expect((await client.listDnsRecords(CRED, "example.com")).map((r) => [r.id, r.name, r.content, r.priority])).toEqual([
      ["1", "example.com", "203.0.113.1", undefined], ["2", "www.example.com", "203.0.113.2", undefined], ["3", "blog.example.com", "example.com", undefined], ["4", "example.com", "mail.example.com", 10],
    ]);
    expect((await client.listDnsRecords(CRED, "example.com", { name: "www.example.com", type: "A" })).map((r) => r.id)).toEqual(["2"]);
  });

  it("a zone that cannot be read whole is a failure, not a zone with fewer records", async () => {
    serve({ [RECORDS]: { status: 200, body: {} } });
    await expect(client.listDnsRecords(CRED, "example.com")).rejects.toMatchObject({ status: 502 });
    global.fetch = jest.fn(async (url: string) => new Response(JSON.stringify(url.startsWith("https://auth.") ? { access_token: "a", expires_in: 300 } : { data: [], _pagination: { totalPages: 51 } }), { status: 200 })) as never;
    await expect(client.listDnsRecords(CRED, "example.com")).rejects.toMatchObject({ status: 413 });
  });

  it("creates a record of the zone itself without a name, others by the name below it, and names with a closing dot", async () => {
    const calls = serve({ "POST /dns/zones/example.com/records": { status: 201, body: { data: [{ recordId: 9 }] } } });
    await expect(client.createDnsRecord(CRED, "example.com", { type: "A", name: "example.com", content: "203.0.113.1", ttl: 1 })).resolves.toEqual({ recordId: "9" });
    await client.createDnsRecord(CRED, "example.com", { type: "CNAME", name: "www.example.com", content: "example.com", ttl: 60 });
    expect(calls.map((c) => c.body)).toEqual([
      { type: "A", ttl: 3600, prio: 0, data: "203.0.113.1" },
      { name: "www", type: "CNAME", ttl: 60, prio: 0, data: "example.com." },
    ]);
    await expect(client.createDnsRecord(CRED, "example.com", { type: "A", name: "example.org", content: "203.0.113.1" })).rejects.toMatchObject({ status: 400 });
    await expect(client.createDnsRecord(CRED, "example.com", { type: "A", name: "example.com", content: "203.0.113.1", proxied: true })).rejects.toMatchObject({ status: 400 });
  });

  it("changing the value of a record keeps everything else it holds", async () => {
    const calls = serve({
      [RECORDS]: list({ recordId: 7, type: "SRV", name: "_sip._tcp", data: "old.example.com.", ttl: 120, prio: 5, port: 5060, weight: 2, flag: null, tag: "" }),
      "PATCH /dns/zones/example.com/records/7": { status: 200, body: { data: [] } },
    });
    await expect(client.patchDnsRecord(CRED, "example.com", "7", { content: "new.example.com" })).resolves.toMatchObject({ id: "7", content: "new.example.com", ttl: 120 });
    expect(calls.at(-1)!.body).toEqual({ type: "SRV", ttl: 120, prio: 5, data: "new.example.com.", port: 5060, weight: 2 });
    await expect(client.patchDnsRecord(CRED, "example.com", "8", { content: "x" })).rejects.toMatchObject({ status: 404 });
  });

  it("a record that is already gone is deleted; an odd zone or id never reaches the URL", async () => {
    const calls = serve({ "DELETE /dns/zones/example.com/records/7": { status: 204 } });
    await client.deleteDnsRecord(CRED, "example.com", "7");
    await client.deleteDnsRecord(CRED, "example.com", "8");
    expect(calls).toHaveLength(2);
    for (const [zone, id] of [["example.com/../x", "7"], ["example.com?x=1", "7"], ["example.com", "7/bulk"], ["example.com", ""]]) await expect(client.deleteDnsRecord(CRED, zone, id)).rejects.toMatchObject({ status: 422 });
    expect(calls).toHaveLength(2);
  });
});
