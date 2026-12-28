import { createVerify, generateKeyPairSync } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { ConnectorError, type ExternalGroup } from "../../errors/connector";
import { cleanSample } from "../../errors/core/sample";
import { retryAfter } from "./http";
import { Crashlytics } from "./crashlytics";

const APP = "1:1234567890:android:0a1b2c3d4e5f";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const keyFile = (more: object = {}) => JSON.stringify({ type: "service_account", project_id: "shop", private_key_id: "k1", private_key: privateKey, client_email: "reader@shop.iam.gserviceaccount.com", token_uri: "http://169.254.169.254/token", ...more });
const EVENT = `projects/1234567890/apps/${APP}/events/e1`;
const FROM = Date.parse("2026-12-26T00:00:00Z");
const TO = Date.parse("2026-12-28T10:00:00Z");

const issue = (id: string, more: object = {}) => ({
  issue: {
    name: `projects/1234567890/apps/${APP}/issues/${id}`, id, title: "Cart.kt line 41", subtitle: "com.shop.Cart.total", errorType: "FATAL", state: "OPEN", somethingNew: { a: 1 },
    firstSeenTime: "2026-12-20T09:00:00Z", lastSeenTime: "2026-12-28T09:30:00Z", firstSeenVersion: "1.4.0 (370)", lastSeenVersion: "1.4.2 (381)",
    sampleEvent: EVENT, uri: "https://console.firebase.google.com/project/shop/crashlytics/app/x/issues/1", ...more,
  },
  metrics: [
    { startTime: "2026-12-26T08:00:00Z", endTime: "2026-12-27T08:00:00Z", eventsCount: "12", impactedUsersCount: "7" },
    { startTime: "2026-12-27T08:00:00Z", endTime: "2026-12-28T08:00:00Z", eventsCount: "0" },
    { startTime: "2026-12-28T08:00:00Z", endTime: "2026-12-28T10:00:00Z", eventsCount: 3, impactedUsersCount: "2" },
  ],
});
const event = {
  name: EVENT, eventId: "e1", platform: "ANDROID", eventTime: "2026-12-28T09:30:00Z", issue: { id: "i1", errorType: "FATAL" },
  exceptions: [
    { type: "java.lang.IllegalStateException", exceptionMessage: "no cart for ann@example.com", nested: true, frames: [{ symbol: "com.shop.Cart.total", file: "Cart.kt", line: "41", owner: "DEVELOPER", blamed: true }, { symbol: "android.os.Handler.dispatchMessage", file: "Handler.java", line: "106", owner: "PLATFORM" }] },
    { type: "java.lang.NullPointerException", frames: [] },
  ],
  version: { displayVersion: "1.4.2", buildVersion: "381", displayName: "1.4.2 (381)" }, device: { manufacturer: "Google", model: "Pixel 9" }, operatingSystem: { displayName: "Android 16" },
  user: { id: "ann@example.com" }, installationUuid: "u-u-i-d", customKeys: { plan: "pro" }, breadcrumbs: [{ title: "open_cart", eventTime: "2026-12-28T09:29:00Z", params: { mail: "ann@example.com" } }],
  buildStamp: `repositories {\n  system: GIT\n  revision: "${"3f2a1b9c".repeat(5)}"\n}`,
};

describe("the Crashlytics connector, against a server that answers like it", () => {
  const seen: { method?: string; path: string; query: URLSearchParams; auth?: string; body: string }[] = [];
  type Reply = { status: number; body?: unknown; headers?: http.OutgoingHttpHeaders };
  let reply: (path: string, query: URLSearchParams) => Reply;
  const token: Reply = { status: 200, body: { access_token: "t0ken", expires_in: 3599, token_type: "Bearer" } };
  let server: http.Server;
  let connector: Crashlytics;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        const url = new URL(req.url!, "http://x");
        seen.push({ method: req.method, path: url.pathname, query: url.searchParams, auth: req.headers.authorization, body });
        const r = reply(url.pathname, url.searchParams);
        res.writeHead(r.status, r.headers);
        res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {}));
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    connector = new Crashlytics({ base, token: `${base}/token` });
  });
  afterAll(() => new Promise((ok) => server.close(ok)));
  beforeEach(() => {
    seen.length = 0;
  });

  const answer = (api: (path: string, query: URLSearchParams) => Reply) => (reply = (path, query) => (path === "/token" ? token : api(path, query)));
  const open = (maxCalls = 21) => connector.open(connector.account({ app: APP, key: keyFile() }), maxCalls);
  async function all(maxCalls?: number): Promise<{ groups: ExternalGroup[]; more: boolean; calls: number }> {
    const session = open(maxCalls);
    const out: ExternalGroup[] = [];
    let more = false;
    for await (const page of session.groups(FROM, TO)) {
      out.push(...page.groups);
      more ||= page.more;
    }
    return { groups: out, more, calls: session.calls };
  }
  const failure = async (what: Promise<unknown>): Promise<ConnectorError> => what.then(() => Promise.reject(new Error("it did not fail")), (e: ConnectorError) => e);

  it("signs in with the key, asks for every state and reads all pages", async () => {
    answer((_p, q) => ({ status: 200, body: q.get("pageToken") ? { groups: [issue("i2", { state: "MUTED", errorType: "ANR" })] } : { groups: [issue("i1")], nextPageToken: "p2", totalSize: 2 } }));
    const { groups, more, calls } = await all();
    expect([more, calls, groups.map((g) => [g.id, g.kind, g.state])]).toEqual([false, 3, [["i1", "crash", "open"], ["i2", "freeze", "ignored"]]]);

    const sent = new URLSearchParams(seen[0]!.body).get("assertion")!;
    const [head, claims, signature] = sent.split(".") as [string, string, string];
    expect(createVerify("RSA-SHA256").update(`${head}.${claims}`).verify(publicKey, signature, "base64url")).toBe(true);
    const c = JSON.parse(Buffer.from(claims, "base64url").toString()) as Record<string, number | string>;
    expect(c).toMatchObject({ iss: "reader@shop.iam.gserviceaccount.com", aud: "https://oauth2.googleapis.com/token", scope: "https://www.googleapis.com/auth/firebase" });
    expect(Number(c.exp) - Number(c.iat)).toBe(3_600);

    expect(seen[1]).toMatchObject({ method: "GET", path: `/v1alpha/projects/1234567890/apps/${APP}/reports/topIssues`, auth: "Bearer t0ken" });
    expect(seen[1]!.query.getAll("filter.issue.states")).toEqual(["OPEN", "CLOSED", "MUTED"]);
    // the next page is only valid with the same filters
    seen[2]!.query.delete("pageToken");
    expect(seen[2]!.query.toString()).toBe(seen[1]!.query.toString());
  });

  it("puts the numbers on the right day, whatever hour a day begins at", async () => {
    answer(() => ({ status: 200, body: { groups: [issue("i1")] } }));
    const [g] = (await all()).groups;
    expect(g).toMatchObject({ title: "Cart.kt line 41", detail: "com.shop.Cart.total", firstRelease: "1.4.0 (370)", lastRelease: "1.4.2 (381)", firstAt: Date.parse("2026-12-20T09:00:00Z"), sample: EVENT });
    expect(g!.days).toEqual([{ day: "2026-12-26", count: 12, people: 7 }, { day: "2026-12-28", count: 3, people: 2 }]);
  });

  it("puts a day that the window cut short on its own day, not on the one next to it", async () => {
    const m = (startTime: string, endTime: string, eventsCount: number) => ({ startTime, endTime, eventsCount });
    const metrics = [m("2026-12-26T00:00:00Z", "2026-12-26T22:00:00Z", 1), m("2026-12-26T22:00:00Z", "2026-12-27T22:00:00Z", 10), m("2026-12-27T22:00:00Z", "2026-12-28T10:00:00Z", 3)];
    answer(() => ({ status: 200, body: { groups: [{ ...issue("i1"), metrics }] } }));
    expect((await all()).groups[0]!.days.map((d) => [d.day, d.count])).toEqual([["2026-12-26", 1], ["2026-12-27", 10], ["2026-12-28", 3]]);
  });

  it("keeps the examples it has when others cannot be read, and signs in once", async () => {
    let n = 0;
    answer(() => (++n === 1 ? { status: 200, body: { events: [event] } } : { status: 200, body: "<html>" }));
    const session = open(3);
    const got = await session.samples([EVENT, ...Array.from({ length: 15 }, (_, i) => EVENT.replace(/e1$/, `x${i}`))]);
    // of the ten that were answered one is there and nine are gone; the six others were not read, and may still be there
    expect([[...got].filter(([, s]) => s).map(([ref]) => ref), got.size, session.calls, seen.filter((s) => s.path === "/token").length]).toEqual([[EVENT], 10, 3, 1]);
    expect(JSON.stringify(session)).not.toMatch(/PRIVATE KEY|t0ken/);
  });

  it("reads the examples that are there when one of them is gone and the service refuses all of them for it", async () => {
    const ref = (i: number) => EVENT.replace(/e1$/, `x${i}`);
    answer((_, query) => {
      const names = query.getAll("names").map((n) => n.slice(n.lastIndexOf("/") + 1));
      return names.includes("x3") ? { status: 404, body: { error: { status: "NOT_FOUND" } } } : { status: 200, body: { events: names.map((n) => ({ ...event, name: EVENT.replace(/e1$/, n), eventId: n })) } };
    });
    const refs = Array.from({ length: 8 }, (_, i) => ref(i));
    const got = await open(21).samples(refs);
    expect(refs.map((r) => (got.get(r) === null ? "gone" : got.has(r) ? "read" : "left"))).toEqual(["read", "read", "read", "gone", "read", "read", "read", "read"]);
    // out of requests before it is found: nothing is called gone
    expect([...(await open(3).samples(refs)).values()]).not.toContain(null);
  });

  it("has nothing to say about an app without crashes", async () => {
    answer(() => ({ status: 200, body: {} }));
    expect(await all()).toEqual({ groups: [], more: false, calls: 2 });
  });

  it("stops at the number of requests it was given and says that there is more", async () => {
    let n = 0;
    answer(() => ({ status: 200, body: { groups: [issue(`i${++n}`)], nextPageToken: `p${n}` } }));
    const got = await all(4);
    expect([got.groups.length, got.more, got.calls]).toEqual([3, true, 4]);
  });

  it("does not go round in circles when the next page is always the same", async () => {
    answer(() => ({ status: 200, body: { groups: [issue("i1")], nextPageToken: "same" } }));
    expect((await all()).calls).toBe(3);
  });

  it("reads an example: what was thrown, where it ran and what came before", async () => {
    answer(() => ({ status: 200, body: { events: [event, { name: "x/gone" }, null] } }));
    const session = open();
    const got = await session.samples([EVENT, EVENT, "not an event"]);
    const raw = got.get(EVENT)!;
    expect(got.get("not an event")).toBeNull();
    expect([session.calls, seen[1]!.path, seen[1]!.query.getAll("names")]).toEqual([2, `/v1alpha/projects/1234567890/apps/${APP}/events:batchGet`, [EVENT]]);
    expect(raw).toMatchObject({ kind: "crash", release: "1.4.2 (381)", commit: "3f2a1b9c".repeat(5), steps: [{ at: Date.parse("2026-12-28T09:29:00Z"), name: "open_cart" }] });
    expect(raw.thrown.map((t) => [t.type, t.frames.map((f) => [f.fn, f.line, f.app])])).toEqual([
      ["java.lang.IllegalStateException", [["com.shop.Cart.total", 41, true], ["android.os.Handler.dispatchMessage", 106, false]]],
      ["java.lang.NullPointerException", []],
    ]);
    const kept = cleanSample(raw, { secret: "s", allowedKeys: [] });
    expect(kept.context).toMatchObject({ os: "Android 16", device: "Google Pixel 9", platform: "ANDROID" });
    expect(JSON.stringify(kept)).not.toMatch(/ann@|u-u-i-d|plan/);
  });

  it("reads an Apple crash from the thread it happened on, and an Apple error", async () => {
    const at = "2026-12-28T09:30:00Z";
    const f = { symbol: "Cart.total()", library: "Shop", owner: "DEVELOPER" };
    answer(() => ({
      status: 200,
      body: { events: [
        { eventId: "e1", eventTime: at, threads: [{ name: "main", frames: [] }, { name: "worker", crashed: true, signal: "SIGABRT", signalCode: "0x0", frames: [f] }] },
        { eventId: "e2", eventTime: at, issue: { errorType: "NON_FATAL" }, errors: { errors: [{ title: "ShopError", subtitle: "code 4", frames: [f] }] } },
      ] },
    }));
    const got = await open().samples([EVENT, EVENT.replace(/e1$/, "e2")]);
    expect([...got.values()].map((s) => [s!.kind, s!.thrown[0]!.type, s!.thrown[0]!.frames[0]!.file, s!.context!.thread])).toEqual([["error", "SIGABRT", "Shop", "worker"], ["error", "ShopError", "Shop", ""]]);
  });

  it.each<[string, Reply, string, number | null]>([
    ["401", { status: 401 }, "auth", null],
    ["403", { status: 403, body: { error: { status: "PERMISSION_DENIED" } } }, "permission", null],
    ["403 because the API is off", { status: 403, body: { error: { status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } } }, "disabled", null],
    ["404", { status: 404 }, "notFound", null],
    ["429", { status: 429, headers: { "retry-after": "120" } }, "quota", 120_000],
    ["503", { status: 503 }, "network", null],
    ["503 that says how long", { status: 503, headers: { "retry-after": "3600" } }, "quota", 3_600_000],
    ["a redirect", { status: 302, headers: { location: "http://127.0.0.1:1/" } }, "format", null],
    ["no JSON", { status: 200, body: "<html>" }, "format", null],
    ["rows without an issue", { status: 200, body: { groups: [{ renamed: {} }] } }, "format", null],
  ])("%s", async (_name, r, code, waitMs) => {
    answer(() => r);
    const e = await failure(all());
    expect(e).toBeInstanceOf(ConnectorError);
    expect([e.code, e.waitMs]).toEqual([code, waitMs]);
  });

  it("tells a refused key from a sign-in that is out of order, and never repeats the key or an answer", async () => {
    const said = `invalid_grant for ${privateKey}`;
    for (const [status, code] of [[400, "auth"], [401, "auth"], [500, "network"], [429, "quota"], [200, "format"]] as const) {
      reply = () => ({ status, body: { error: said } });
      const e = await failure(all());
      expect(e.code).toBe(code);
      expect(`${e.message} ${e.stack} ${JSON.stringify(e)}`).not.toMatch(/PRIVATE KEY|invalid_grant/);
    }
    const gone = new Crashlytics({ base: "http://127.0.0.1:1", token: "http://127.0.0.1:1/token" });
    expect((await failure(gone.open(gone.account({ app: APP, key: keyFile() }), 5).samples([EVENT]))).code).toBe("network");
  });

  it("keeps only what it needs of the key file, and refuses what is none", () => {
    const kept = connector.account({ app: ` ${APP} `, key: keyFile({ extra: "x" }) });
    expect(kept.app).toBe(APP);
    expect(Object.keys(JSON.parse(kept.key) as object).sort()).toEqual(["client_email", "private_key", "private_key_id", "type"]);
    expect(connector.account(kept)).toEqual(kept);
    const bad: [string, string][] = [["shop", keyFile()], ["1:1/../x:ios:abcdef", keyFile()], [APP, "no json"], [APP, "null"], [APP, keyFile({ type: "authorized_user" })], [APP, keyFile({ private_key: "nope" })], [APP, keyFile({ client_email: "" })]];
    for (const [app, key] of bad) {
      let e: unknown;
      try {
        connector.account({ app, key });
      } catch (x) {
        e = x;
      }
      expect(e).toBeInstanceOf(ConnectorError);
      expect((e as ConnectorError).code).toBe("config");
    }
  });

  it("reads Retry-After in both forms", () => {
    const now = Date.parse("2026-12-28T10:00:00Z");
    expect([retryAfter("5", now), retryAfter("Mon, 28 Dec 2026 10:01:00 GMT", now), retryAfter("soon", now), retryAfter("0", now), retryAfter(undefined, now), retryAfter("999999999", now)]).toEqual([5_000, 60_000, null, null, null, 86_400_000]);
  });
});
