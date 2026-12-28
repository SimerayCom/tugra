import { FeedDownloadError, withFeedFile } from "./feed-download";
import { FEED_REFRESH_MS, VulnFeedService, unjudged } from "./feed.service";
import * as osv from "./osv";

jest.mock("./feed-download", () => ({ ...jest.requireActual("./feed-download"), withFeedFile: jest.fn() }));
const file = withFeedFile as jest.MockedFunction<typeof withFeedFile>;

const record = (n: number) =>
  Buffer.from(JSON.stringify({ id: `DEBIAN-CVE-2025-${1000 + n}`, affected: [{ package: { name: "openssl", ecosystem: "Debian:12" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "2" }] }] }] }));

function world(records: number) {
  const feeds = new Map<string, any>();
  const harmful = new Map<string, Uint8Array>();
  let advisories: any[] = [{ ecosystem: "Debian:12", name: "old", advisories: [] }];
  const db: any = {
    vulnFeed: {
      findUnique: async ({ where }: any) => feeds.get(where.id) ?? null,
      upsert: async ({ where, create, update }: any) => void feeds.set(where.id, feeds.has(where.id) ? { ...feeds.get(where.id), ...update } : { ecosystems: [], etag: null, fetchedAt: null, error: null, ...create }),
      update: async ({ where, data }: any) => void feeds.set(where.id, { ...feeds.get(where.id), ...data }),
    },
    vulnHarmfulNames: {
      findUnique: async ({ where }: any) => (harmful.has(where.feed) ? { feed: where.feed, names: harmful.get(where.feed) } : null),
      upsert: async ({ where, update }: any) => void harmful.set(where.feed, update.names),
    },
    vulnAdvisory: { findMany: async ({ where }: any) => advisories.filter((a) => a.ecosystem === where.ecosystem && where.name.in.includes(a.name)), deleteMany: async () => void (advisories = []), createMany: async ({ data }: any) => void advisories.push(...data) },
    $transaction: async (fn: any) => fn(db),
  };
  jest.spyOn(osv, "zipEntries").mockImplementation(async function* () {
    for (let i = 0; i < records; i++) yield { name: `${i}.json`, data: record(i) };
  });
  file.mockImplementation(async (_url, _etag, use) => ({ etag: '"v1"', result: await use({ size: 0, read: async () => Buffer.alloc(0) }) }));
  return { svc: new VulnFeedService(db), feeds, kept: () => advisories };
}

describe("VulnFeedService", () => {
  afterEach(() => jest.restoreAllMocks());
  beforeEach(() => file.mockReset());

  it("keeps the wanted releases' advisories and asks again only after a day", async () => {
    const w = world(1200);
    const t0 = new Date("2026-12-24T00:00:00Z");
    expect(await w.svc.refresh("Debian", ["Debian:12"], t0)).toBe(true);
    expect(w.kept()).toHaveLength(1);
    expect(w.kept()[0].advisories).toHaveLength(1200);
    expect(await w.svc.refresh("Debian", ["Debian:12"], new Date(t0.getTime() + 1000))).toBe(false);
    expect(file).toHaveBeenCalledTimes(1);
    file.mockResolvedValueOnce(null); // not changed
    expect(await w.svc.refresh("Debian", ["Debian:12"], new Date(t0.getTime() + FEED_REFRESH_MS + 1))).toBe(true); // confirmed as the current one: what was matched with it is as of now
    expect(file).toHaveBeenLastCalledWith(expect.any(String), '"v1"', expect.any(Function));
  });

  it("downloads the whole file again for a release seen for the first time", async () => {
    const w = world(1200);
    await w.svc.refresh("Debian", ["Debian:12"]);
    await w.svc.refresh("Debian", ["Debian:12", "Debian:13"]);
    expect(file).toHaveBeenLastCalledWith(expect.any(String), null, expect.any(Function));
  });

  it("keeps harmful packages only of the names in use", async () => {
    const w = world(1200);
    const npm = (id: string, name: string) => Buffer.from(JSON.stringify({ id, affected: [{ package: { name, ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }] }] }));
    jest.spyOn(osv, "zipEntries").mockImplementation(async function* () {
      for (let i = 0; i < 1000; i++) yield { name: `MAL-2025-${i}.json`, data: npm(`MAL-2025-${i}`, `spam-${i}`) };
      yield { name: "GHSA-aaaa-bbbb-cccc.json", data: npm("GHSA-aaaa-bbbb-cccc", "lodash") };
    });
    expect(await w.svc.refresh("npm", ["npm"], new Date(), new Set(["spam-7"]))).toBe(true);
    expect(w.kept().map((r) => r.name).sort()).toEqual(["lodash", "spam-7"]);
  });

  it("fetches the file again at once for a new package that has a harmful-package record, and only for such a one", async () => {
    const w = world(1200);
    const npm = (id: string, name: string) => Buffer.from(JSON.stringify({ id, affected: [{ package: { name, ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }] }] }));
    jest.spyOn(osv, "zipEntries").mockImplementation(async function* () {
      for (let i = 0; i < 1000; i++) yield { name: `MAL-2025-${i}.json`, data: npm(`MAL-2025-${i}`, `spam-${i}`) };
      yield { name: "GHSA-aaaa-bbbb-cccc.json", data: npm("GHSA-aaaa-bbbb-cccc", "lodash") };
    });
    const t0 = new Date("2026-12-24T00:00:00Z");
    const later = new Date(t0.getTime() + 60_000);
    await w.svc.refresh("npm", ["npm"], t0, new Set(["lodash"]));
    expect(await w.svc.harmfulNames("npm")).toHaveProperty("size", 1000);
    expect(await w.svc.refresh("npm", ["npm"], later, new Set(["lodash", "left-pad"]))).toBe(false);
    expect(file).toHaveBeenCalledTimes(1);
    expect(await w.svc.refresh("npm", ["npm"], later, new Set(["lodash", "spam-7"]))).toBe(true);
    expect(file).toHaveBeenCalledTimes(2);
    expect(file).toHaveBeenLastCalledWith(expect.any(String), null, expect.any(Function)); // the whole file, also when it did not change
    expect(w.kept().map((r) => r.name).sort()).toEqual(["lodash", "spam-7"]);
    expect(await w.svc.refresh("npm", ["npm"], later, new Set(["lodash", "spam-7"]))).toBe(false); // its record is here now
    expect(file).toHaveBeenCalledTimes(2);
  });

  it("a package is not judged while its harmful-package record is missing, or while the names are not known", () => {
    const kept = (id: string) => new Map([["spam", [{ id, severity: "critical", score: null, estimated: false, ranges: [] } as osv.Advisory]]]);
    const names = new Set(["spam"]);
    expect(unjudged(["spam"], names, new Map())).toBe(true);
    expect(unjudged(["spam"], names, kept("GHSA-aaaa-bbbb-cccc"))).toBe(true);
    expect(unjudged(["spam"], names, kept("MAL-2025-7"))).toBe(false);
    expect(unjudged(["lodash"], names, new Map())).toBe(false);
    expect(unjudged(["lodash"], null, new Map())).toBe(true);
  });

  it("keeps the old advisories when a file is broken, too short or cannot be fetched, and says why", async () => {
    const short = world(3);
    expect(await short.svc.refresh("Debian", ["Debian:12"])).toBe(false);
    expect(short.kept()).toEqual([{ ecosystem: "Debian:12", name: "old", advisories: [] }]);
    expect(short.feeds.get("Debian").error).toBe("damaged");
    const down = world(1200);
    file.mockRejectedValue(new FeedDownloadError("no-space"));
    expect(await down.svc.refresh("Debian", ["Debian:12"])).toBe(false);
    expect(down.feeds.get("Debian").error).toBe("no-space");
    await down.svc.refresh("Debian", ["Debian:12"]);
    expect(file).toHaveBeenCalledTimes(1 + 1); // one per world: a failure waits before the next try
  });
});

it("one user of a feed at a time, also after one that failed", async () => {
  const svc = new VulnFeedService({} as never);
  const order: string[] = [];
  let release = () => {};
  const first = svc.alone("Debian", async () => {
    await new Promise<void>((r) => (release = r));
    order.push("first");
    throw new Error("no");
  });
  const second = svc.alone("Debian", async () => order.push("second"));
  await svc.alone("npm", async () => order.push("other feed"));
  release();
  await expect(first).rejects.toThrow("no");
  await second;
  expect(order).toEqual(["other feed", "first", "second"]);
});
