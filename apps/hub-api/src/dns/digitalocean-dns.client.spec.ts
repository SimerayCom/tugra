import { DigitalOceanDnsClient, DigitalOceanDnsError } from "./digitalocean-dns.client";

const TOKEN = "SECRET_TOKEN_should_never_leak";
const BASE = "https://api.digitalocean.com/v2";

type Answer = { status: number; body?: unknown };
/** Answers by "METHOD path"; anything else is a 404, as at DigitalOcean. */
function serve(routes: Record<string, Answer | ((body: unknown) => Answer)>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const fn = jest.fn(async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    expect(init.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const path = url.slice(BASE.length);
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ method: init.method, path, body });
    const route = routes[`${init.method} ${path}`] ?? { status: 404, body: { id: "not_found", message: "The resource you were accessing could not be found." } };
    const a = typeof route === "function" ? route(body) : route;
    return { ok: a.status < 400, status: a.status, json: async () => a.body ?? {} } as Response;
  });
  (global as unknown as { fetch: unknown }).fetch = fn;
  return { fn, calls };
}
const domain = (name: string): Answer => ({ status: 200, body: { domain: { name, ttl: 1800, zone_file: "" } } });
const records = (domain_records: unknown[], next?: string): Answer => ({ status: 200, body: { domain_records, links: next ? { pages: { next } } : {}, meta: { total: domain_records.length } } });

describe("DigitalOceanDnsClient", () => {
  const client = new DigitalOceanDnsClient();
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it("verifyToken: a token that may read the domains is valid, a refused one is not, anything else is a failure", async () => {
    serve({ "GET /domains?per_page=1": { status: 200, body: { domains: [] } } });
    await expect(client.verifyToken(TOKEN)).resolves.toEqual({ valid: true });
    for (const status of [401, 403]) {
      serve({ "GET /domains?per_page=1": { status, body: { message: "Unable to authenticate you" } } });
      await expect(client.verifyToken(TOKEN)).resolves.toEqual({ valid: false });
    }
    serve({ "GET /domains?per_page=1": { status: 500, body: {} } });
    await expect(client.verifyToken(TOKEN)).rejects.toMatchObject({ status: 500 });
  });

  it("findZoneForHostname takes the most specific domain of the account", async () => {
    const both = { "GET /domains/shop.example.com": domain("shop.example.com"), "GET /domains/example.com": domain("example.com") };
    serve(both);
    await expect(client.findZoneForHostname(TOKEN, "www.shop.example.com")).resolves.toEqual({ zoneId: "shop.example.com", zoneName: "shop.example.com" });
    const { calls } = serve(both);
    await expect(client.findZoneForHostname(TOKEN, "Api.Example.com.")).resolves.toEqual({ zoneId: "example.com", zoneName: "example.com" });
    expect(calls.map((c) => c.path)).toEqual(["/domains/api.example.com", "/domains/example.com"]); // never "com" alone
  });

  it("findZoneForHostname: no domain is a 404, a refusal or a limit is passed on as what it is", async () => {
    serve({});
    await expect(client.findZoneForHostname(TOKEN, "app.example.com")).rejects.toMatchObject({ status: 404 });
    serve({ "GET /domains/app.example.com": { status: 429, body: { message: "API Rate limit exceeded." } } });
    await expect(client.findZoneForHostname(TOKEN, "app.example.com")).rejects.toMatchObject({ status: 429 });
  });

  it("getZoneInfo answers with the nameservers every DigitalOcean domain is served from", async () => {
    serve({ "GET /domains/example.com": domain("example.com") });
    await expect(client.getZoneInfo(TOKEN, "example.com")).resolves.toEqual({
      name: "example.com",
      status: "active",
      nameServers: ["ns1.digitalocean.com", "ns2.digitalocean.com", "ns3.digitalocean.com"],
    });
    serve({});
    await expect(client.getZoneInfo(TOKEN, "example.com")).rejects.toMatchObject({ status: 404 });
  });

  it("listDnsRecords gives whole names and values, and follows every page", async () => {
    const { calls } = serve({
      "GET /domains/example.com/records?per_page=200&page=1": records(
        [
          { id: 1, type: "A", name: "@", data: "203.0.113.7", ttl: 300 },
          { id: 2, type: "CNAME", name: "www", data: "@", ttl: 1800 },
          { id: 3, type: "CNAME", name: "shop", data: "stores.example.net", ttl: 1800 },
        ],
        `${BASE}/domains/example.com/records?page=2`,
      ),
      "GET /domains/example.com/records?per_page=200&page=2": records([
        { id: 4, type: "MX", name: "@", data: "mail.example.net.", priority: 10, ttl: 1800 },
        { id: 5, type: "CAA", name: "@", data: "letsencrypt.org.", flags: 0, tag: "issue", ttl: 1800 },
        { id: 6, type: "A", name: "*.apps", data: "203.0.113.8", ttl: 1800 },
      ]),
    });
    await expect(client.listDnsRecords(TOKEN, "example.com")).resolves.toEqual([
      { id: "1", type: "A", name: "example.com", content: "203.0.113.7", proxied: false, ttl: 300 },
      { id: "2", type: "CNAME", name: "www.example.com", content: "example.com", proxied: false, ttl: 1800 },
      { id: "3", type: "CNAME", name: "shop.example.com", content: "stores.example.net", proxied: false, ttl: 1800 },
      { id: "4", type: "MX", name: "example.com", content: "mail.example.net", proxied: false, ttl: 1800, priority: 10 },
      { id: "5", type: "CAA", name: "example.com", content: '0 issue "letsencrypt.org"', proxied: false, ttl: 1800 },
      { id: "6", type: "A", name: "*.apps.example.com", content: "203.0.113.8", proxied: false, ttl: 1800 },
    ]);
    expect(calls).toHaveLength(2);
  });

  it("listDnsRecords picks one name itself, whatever the filter returned; another domain's name has none", async () => {
    const all = [
      { id: 1, type: "A", name: "@", data: "203.0.113.7", ttl: 300 },
      { id: 2, type: "A", name: "app", data: "203.0.113.8", ttl: 300 },
    ];
    serve({ "GET /domains/example.com/records?per_page=200&page=1": records(all), "GET /domains/example.com/records?per_page=200&type=A&name=app.example.com&page=1": records(all) });
    expect((await client.listDnsRecords(TOKEN, "example.com", { name: "example.com" })).map((r) => r.id)).toEqual(["1"]);
    expect((await client.listDnsRecords(TOKEN, "example.com", { name: "app.example.com", type: "A" })).map((r) => r.id)).toEqual(["2"]);
    const { fn } = serve({});
    await expect(client.listDnsRecords(TOKEN, "example.com", { name: "app.notexample.com" })).resolves.toEqual([]);
    expect(fn).not.toHaveBeenCalled();
  });

  it("listDnsRecords refuses to answer with a part of a zone that never ends", async () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => records([], "more").body }) as Response);
    await expect(client.listDnsRecords(TOKEN, "example.com")).rejects.toBeInstanceOf(DigitalOceanDnsError);
  });

  it("createDnsRecord writes the name relative to the domain, a target with its closing dot and a TTL DigitalOcean takes", async () => {
    const { calls } = serve({ "POST /domains/example.com/records": () => ({ status: 201, body: { domain_record: { id: 77 } } }) });
    await expect(client.createDnsRecord(TOKEN, "example.com", { type: "A", name: "example.com", content: "203.0.113.7", ttl: 1, proxied: false })).resolves.toEqual({ recordId: "77" });
    await client.createDnsRecord(TOKEN, "example.com", { type: "CNAME", name: "www.example.com", content: "example.com" });
    await client.createDnsRecord(TOKEN, "example.com", { type: "AAAA", name: "a.b.example.com", content: "2001:db8::1", ttl: 10 });
    expect(calls.map((c) => c.body)).toEqual([
      { type: "A", name: "@", data: "203.0.113.7", ttl: 1800 },
      { type: "CNAME", name: "www", data: "example.com.", ttl: 1800 },
      { type: "AAAA", name: "a.b", data: "2001:db8::1", ttl: 30 },
    ]);
  });

  it("refuses what DigitalOcean cannot do before anything is sent: a proxied record, a name outside the domain", async () => {
    const { fn } = serve({});
    await expect(client.createDnsRecord(TOKEN, "example.com", { type: "A", name: "example.com", content: "203.0.113.7", proxied: true })).rejects.toMatchObject({ status: 400 });
    await expect(client.createDnsRecord(TOKEN, "example.com", { type: "A", name: "example.net", content: "203.0.113.7" })).rejects.toMatchObject({ status: 400 });
    await expect(client.patchDnsRecord(TOKEN, "example.com", "1", { proxied: true })).rejects.toMatchObject({ status: 400 });
    expect(fn).not.toHaveBeenCalled();
  });

  it("patchDnsRecord sends the record's type with only the fields that change", async () => {
    const rec = { id: 9, type: "CNAME", name: "www", data: "old.example.net", ttl: 1800 };
    const { calls } = serve({
      "GET /domains/example.com/records/9": { status: 200, body: { domain_record: rec } },
      "PATCH /domains/example.com/records/9": (body) => ({ status: 200, body: { domain_record: { ...rec, ...(body as object) } } }),
    });
    await expect(client.patchDnsRecord(TOKEN, "example.com", "9", { ttl: 60, proxied: false })).resolves.toMatchObject({ id: "9", content: "old.example.net", ttl: 60 });
    await expect(client.patchDnsRecord(TOKEN, "example.com", "9", { content: "new.example.net" })).resolves.toMatchObject({ content: "new.example.net" });
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.body)).toEqual([{ type: "CNAME", ttl: 60 }, { type: "CNAME", data: "new.example.net." }]);
  });

  it("upsertDnsRecord changes the record it is given and creates one where there is none", async () => {
    serve({
      "GET /domains/example.com/records/9": { status: 200, body: { domain_record: { id: 9, type: "A", name: "app", data: "203.0.113.1", ttl: 300 } } },
      "PATCH /domains/example.com/records/9": { status: 200, body: { domain_record: { id: 9, type: "A", name: "app", data: "203.0.113.7", ttl: 300 } } },
      "GET /domains/example.com/records?per_page=200&type=A&name=new.example.com&page=1": records([]),
      "POST /domains/example.com/records": { status: 201, body: { domain_record: { id: 10 } } },
    });
    await expect(client.upsertDnsRecord(TOKEN, "example.com", { type: "A", name: "app.example.com", content: "203.0.113.7", existingRecordId: "9" })).resolves.toEqual({ recordId: "9", action: "updated" });
    await expect(client.upsertDnsRecord(TOKEN, "example.com", { type: "A", name: "new.example.com", content: "203.0.113.7" })).resolves.toEqual({ recordId: "10", action: "created" });
  });

  it("deleteDnsRecord: a record already gone is done, a refusal is not", async () => {
    serve({ "DELETE /domains/example.com/records/9": { status: 204 } });
    await expect(client.deleteDnsRecord(TOKEN, "example.com", "9")).resolves.toBeUndefined();
    serve({});
    await expect(client.deleteDnsRecord(TOKEN, "example.com", "9")).resolves.toBeUndefined();
    serve({ "DELETE /domains/example.com/records/9": { status: 403, body: { message: "no" } } });
    await expect(client.deleteDnsRecord(TOKEN, "example.com", "9")).rejects.toMatchObject({ status: 403 });
  });

  it("never puts the token in a message", async () => {
    (global as unknown as { fetch: unknown }).fetch = jest.fn().mockRejectedValue(new Error(`ECONNRESET ${TOKEN}`));
    const down = await client.getZoneInfo(TOKEN, "example.com").catch((e: Error) => e);
    expect(down).toMatchObject({ status: 0 });
    expect((down as Error).message).not.toContain(TOKEN);
    serve({ "GET /domains/example.com": { status: 422, body: { message: `bad token ${TOKEN}` } } });
    const refused = await client.getZoneInfo(TOKEN, "example.com").catch((e: Error) => e);
    expect((refused as Error).message).toBe("digitalocean: bad token ***");
  });
});
