import { BadGatewayException, ForbiddenException, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { MASK } from "../applications/log-mask";
import { pack, unpack } from "./chunk-file";
import { ObserveService, hashToken } from "./observe.service";
import { S3Error, s3Object } from "./s3-object";

const NOW = Date.UTC(2026, 11, 26, 20, 0, 0);
const DAY = 86_400_000;
const TOKEN = "t".repeat(43);

interface Chunk {
  id: string;
  appId: string;
  signal: string;
  destinationId: string;
  key: string;
  fromAt: Date;
  toAt: Date;
  items: number;
  bytes: number;
}
type Settings = { appId: string; enabled: boolean; destinationId: string; tokenHash: string; tokenEnc: string; retentionDays: number; maxMb: number; lastAt: Date | null; error: string | null };

/** A database and a bucket of their own. A second one in the same test takes the place of the first, whose calls are forgotten. */
function setup(over: Partial<Settings> | null = {}) {
  const app = { id: "app1", name: "shop", teamId: "team1", environmentId: null };
  let settings: Settings | null = over && { appId: "app1", enabled: true, destinationId: "d1", tokenHash: hashToken(TOKEN), tokenEnc: `enc:${TOKEN}`, retentionDays: 7, maxMb: 500, lastAt: null, error: null, ...over };
  const chunks = new Map<string, Chunk>();
  const dests = new Set(["d1"]);
  const files = new Map<string, Buffer>();
  const prisma = {
    application: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (where.id === app.id ? app : null)) },
    appObserve: {
      findUnique: jest.fn(async ({ where }: { where: { appId?: string; tokenHash?: string } }) => (settings && (where.appId === settings.appId || where.tokenHash === settings.tokenHash) ? { ...settings, app } : null)),
      findMany: jest.fn(async () => (settings ? [settings] : [])),
      create: jest.fn(async ({ data }: { data: Settings }) => (settings = { ...data, lastAt: null, error: null })),
      update: jest.fn(async ({ data }: { data: Partial<Settings> }) => (settings = { ...settings!, ...data })),
      updateMany: jest.fn(async ({ data }: { data: Partial<Settings> }) => {
        if (settings) settings = { ...settings, ...data };
        return { count: settings ? 1 : 0 };
      }),
    },
    observeChunk: {
      upsert: jest.fn(async ({ create, update }: { create: Chunk; update: Partial<Chunk> }) => void chunks.set(create.id, { ...(chunks.get(create.id) ?? create), ...(chunks.has(create.id) ? update : {}) })),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => chunks.get(where.id) ?? null),
      deleteMany: jest.fn(async ({ where }: { where: { id: string } }) => void chunks.delete(where.id)),
      aggregate: jest.fn(async ({ where }: { where: { destinationId?: { notIn: string[] } } }) => ({ _sum: { bytes: [...chunks.values()].filter((c) => !where.destinationId?.notIn.includes(c.destinationId)).reduce((n, c) => n + c.bytes, 0) }, _min: { fromAt: null } })),
      groupBy: jest.fn(async () => [...new Set([...chunks.values()].map((c) => c.appId))].map((appId) => ({ appId }))),
      findMany: jest.fn(async ({ where, orderBy }: { where: { appId: string; signal?: string; destinationId?: { notIn: string[] }; id?: { notIn: string[] }; toAt?: { gte: Date }; fromAt?: { lte: Date } }; orderBy: { toAt: "asc" | "desc" } }) =>
        [...chunks.values()]
          .filter((c) => c.appId === where.appId && (!where.signal || c.signal === where.signal) && !where.id?.notIn.includes(c.id) && !where.destinationId?.notIn.includes(c.destinationId) && (!where.toAt || c.toAt >= where.toAt.gte) && (!where.fromAt || c.fromAt <= where.fromAt.lte))
          .sort((a, b) => (a.toAt.getTime() - b.toAt.getTime()) * (orderBy.toAt === "asc" ? 1 : -1)),
      ),
    },
    appRunSecrets: { findUnique: jest.fn(async () => ({ valuesEnc: `enc:${JSON.stringify([{ value: "hunter2hunter2", at: "" }])}` })) },
    backupDestination: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) =>
        dests.has(where.id) ? { id: where.id, name: "Main", type: "S3", teamId: "team1", s3Bucket: "bkt", s3Region: "", s3Endpoint: "https://s3.example.com", s3AccessKey: "enc:ak", s3SecretKey: "enc:sk", s3Prefix: "", encryptionEnabled: false, encryptionKey: null } : null,
      ),
    },
  };
  const access = { requirePermission: jest.fn(async () => undefined), requireResourceAccess: jest.fn(async () => undefined), requireWrite: jest.fn(async () => undefined), requireAccess: jest.fn(async () => undefined) };
  const audit = { log: jest.fn(async () => undefined) };
  const crypto = { encrypt: (s: string) => `enc:${s}`, decrypt: (s: string) => s.replace(/^enc:/, "") };
  const put = jest.spyOn(s3Object, "put").mockReset().mockImplementation(async (_s3, key, body) => void files.set(key, body));
  const get = jest.spyOn(s3Object, "get").mockReset().mockImplementation(async (_s3, key) => {
    const f = files.get(key);
    if (!f) throw new S3Error(404, "NoSuchKey");
    return f;
  });
  const remove = jest.spyOn(s3Object, "remove").mockReset().mockImplementation(async (_s3, key) => void files.delete(key));
  const make = () => new ObserveService(prisma as never, access as never, audit as never, crypto as never);
  const svc = make();
  /** `second`: another hub process on the same database. */
  return { svc, second: make, prisma, access, audit, chunks, dests, files, put, get, remove, settings: () => settings, set: (s: Settings | null) => (settings = s), sender: { appId: "app1", name: "shop" } };
}

const hex = (n: number, length: number) => n.toString(16).padStart(length, "0");
const spans = (n: number, at = NOW, name = "GET /") =>
  Buffer.from(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: Array.from({ length: n }, (_, i) => ({ traceId: hex(at + i + 1, 32), spanId: hex(i + 1, 16), name, startTimeUnixNano: `${at}000000`, endTimeUnixNano: `${at + 5}000000` })) }] }] }));
const logs = (texts: string[], at = NOW) => Buffer.from(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: texts.map((m) => ({ timeUnixNano: `${at}000000`, severityNumber: 9, body: { stringValue: m } })) }] }] }));
const WINDOW = { from: NOW - DAY / 2, to: NOW + 1000 };

/** Waits for the writes that were started without waiting for them. */
const settle = async (svc: ObserveService) => {
  const { waiting } = svc as unknown as { waiting: Map<string, { busy: Promise<void> | null }> };
  await Promise.all([...waiting.values()].map((w) => w.busy));
};

afterEach(() => jest.restoreAllMocks());

describe("ObserveService: who may send", () => {
  it("knows the app by its token", async () => {
    expect(await setup().svc.admit(TOKEN, NOW)).toEqual({ appId: "app1", name: "shop" });
  });

  it("refuses an unknown token, one of the wrong form without asking the database, and an app that is turned off", async () => {
    const d = setup();
    await expect(d.svc.admit("x".repeat(43), NOW)).rejects.toThrow(UnauthorizedException);
    d.prisma.appObserve.findUnique.mockClear();
    await expect(d.svc.admit("", NOW)).rejects.toThrow(UnauthorizedException);
    expect(d.prisma.appObserve.findUnique).not.toHaveBeenCalled();
    await expect(setup({ enabled: false }).svc.admit(TOKEN, NOW)).rejects.toThrow(ForbiddenException);
  });

  it("forgets the old token at once when a new one is made", async () => {
    const d = setup();
    await d.svc.admit(TOKEN, NOW);
    await d.svc.rotateToken("u1", "app1");
    await expect(d.svc.admit(TOKEN, NOW + 1)).rejects.toThrow(UnauthorizedException);
  });

  it("a second hub process refuses the old token as soon as the first has made a new one, and an app that is turned off", async () => {
    const d = setup();
    const other = d.second();
    await other.admit(TOKEN, NOW);
    await d.svc.rotateToken("u1", "app1");
    await expect(other.admit(TOKEN, NOW + 1)).rejects.toThrow(UnauthorizedException);
    const fresh = d.settings()!.tokenEnc.replace(/^enc:/, "");
    expect(await other.admit(fresh, NOW + 1)).toEqual({ appId: "app1", name: "shop" });
    await d.svc.update("u1", "app1", { enabled: false, retentionDays: 7, maxMb: 500 });
    await expect(other.admit(fresh, NOW + 2)).rejects.toThrow(ForbiddenException);
  });

  it("lets nobody in from memory while the database does not answer", async () => {
    const d = setup();
    await d.svc.admit(TOKEN, NOW);
    d.prisma.appObserve.findUnique.mockRejectedValueOnce(new Error("connection lost"));
    await expect(d.svc.admit(TOKEN, NOW + 1)).rejects.toMatchObject({ status: 503 });
    await expect(d.svc.admit(TOKEN, NOW + 2)).resolves.toMatchObject({ appId: "app1" }); // not remembered as unknown
  });

  it("asks once about a token nobody has, for a while", async () => {
    const d = setup();
    const ask = (at: number) => expect(d.svc.admit("x".repeat(43), at)).rejects.toThrow(UnauthorizedException);
    await ask(NOW);
    await ask(NOW + 1_000);
    expect(d.prisma.appObserve.findUnique).toHaveBeenCalledTimes(1);
    await ask(NOW + 31_000);
    expect(d.prisma.appObserve.findUnique).toHaveBeenCalledTimes(2);
  });
});

describe("ObserveService: keeping data", () => {
  it("hands over the errors in it with secrets hidden, and takes the data also when nobody wants them", async () => {
    const d = setup();
    const take = jest.fn();
    const svc = new ObserveService(d.prisma as never, d.access as never, d.audit as never, { encrypt: (x: string) => x, decrypt: (x: string) => x.replace(/^enc:/, "") } as never, { take } as never);
    const record = { timeUnixNano: `${NOW}000000`, severityNumber: 17, body: { stringValue: "failed" }, attributes: [{ key: "exception.type", value: { stringValue: "Error" } }, { key: "exception.message", value: { stringValue: "no login with hunter2hunter2" } }] };
    const body = Buffer.from(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [record] }] }] }));
    await svc.ingest(d.sender, "logs", true, body, NOW);
    expect(take).toHaveBeenCalledWith("app1", expect.objectContaining({ found: [expect.objectContaining({ type: "Error", message: `no login with ${MASK}`, service: "shop" })], left: 0 }), NOW);
    await d.svc.ingest(d.sender, "logs", true, body, NOW);
    expect((await d.svc.logs("u1", "app1", WINDOW, {})).lines).toHaveLength(1);
  });

  it("shows new data at once and writes it, with secrets hidden, when it is old enough", async () => {
    const d = setup();
    await d.svc.ingest(d.sender, "logs", true, logs(["login with hunter2hunter2"]), NOW);
    expect(d.put).not.toHaveBeenCalled();
    expect((await d.svc.logs("u1", "app1", WINDOW, {})).lines.map((l) => l.message)).toEqual([`login with ${MASK}`]);
    await d.svc.tick(NOW + 5 * 60_000);
    await settle(d.svc);
    const [chunk] = [...d.chunks.values()];
    expect(chunk).toMatchObject({ appId: "app1", signal: "logs", items: 1, destinationId: "d1" });
    expect(chunk!.key).toMatch(/^tugra-observe\/app1\/logs\/2026-12-26\/\d+-[0-9a-f-]{36}\.jsonl\.gz$/);
    expect((await unpack(d.files.get(chunk!.key)!, null)).join()).not.toContain("hunter2");
    // from the file now, and only once
    expect((await d.svc.logs("u1", "app1", WINDOW, {})).lines).toHaveLength(1);
    expect(d.settings()!.lastAt).toEqual(new Date(NOW));
  });

  it("keeps the data when the store fails, says so, and writes the same file on the next try", async () => {
    const d = setup();
    await d.svc.ingest(d.sender, "traces", true, spans(2), NOW);
    d.put.mockRejectedValueOnce(new S3Error(503, "SlowDown"));
    await d.svc.tick(NOW + 5 * 60_000);
    await settle(d.svc);
    expect(d.chunks.size).toBe(0);
    expect(d.settings()!.error).toBe("the object store answered 503 (SlowDown)");
    expect((await d.svc.traces("u1", "app1", WINDOW, {})).count).toBe(2);
    await d.svc.tick(NOW + 6 * 60_000);
    await settle(d.svc);
    expect(d.chunks.size).toBe(1);
    expect(d.put.mock.calls[0]![1]).toBe(d.put.mock.calls[1]![1]);
    expect(d.settings()!.error).toBeNull();
  });

  it("keeps what waits while the settings of the app are missing, not valid or cannot be read, and gives it up only when the app is gone", async () => {
    const d = setup();
    const good = d.settings()!;
    const next = async (minutes: number) => {
      await d.svc.tick(NOW + minutes * 60_000);
      await settle(d.svc);
      return (await d.svc.traces("u1", "app1", WINDOW, {})).count;
    };
    await d.svc.ingest(d.sender, "traces", true, spans(2), NOW);
    d.set(null);
    expect(await next(5)).toBe(2);
    expect((await d.svc.view("u1", "app1")).onHold).toBe("no_settings"); // nothing is stored yet, but something waits
    d.set({ ...good, retentionDays: 0 });
    expect(await next(6)).toBe(2);
    expect(d.settings()!.error).toMatch(/not valid/);
    d.set({ ...good, enabled: false, maxMb: -1 });
    expect(await next(6)).toBe(2);
    d.set(good);
    d.prisma.appObserve.findUnique.mockRejectedValueOnce(new Error("connection lost"));
    expect(await next(7)).toBe(2);
    expect(d.put).not.toHaveBeenCalled();
    expect(await next(8)).toBe(2);
    expect(d.chunks.size).toBe(1); // the settings are back: written once

    const gone = setup();
    await gone.svc.ingest(gone.sender, "traces", true, spans(1), NOW);
    gone.set(null);
    gone.prisma.application.findUnique.mockResolvedValue(null);
    await gone.svc.tick(NOW + 5 * 60_000);
    await settle(gone.svc);
    expect(gone.put).not.toHaveBeenCalled();
    expect((gone.svc as unknown as { waiting: Map<string, { sending: unknown; lines: string[] }> }).waiting.get("app1 traces")).toMatchObject({ sending: null, lines: [] });
  });

  it("does not read a file whose records it already took from memory", async () => {
    const d = setup();
    await d.svc.ingest(d.sender, "traces", true, spans(3), NOW);
    const files = d.prisma.observeChunk.findMany.getMockImplementation()!;
    d.prisma.observeChunk.findMany.mockImplementationOnce(async (q) => {
      await d.svc.tick(NOW + 5 * 60_000); // written between the two reads
      await settle(d.svc);
      return files(q);
    });
    const got = await d.svc.traces("u1", "app1", WINDOW, {});
    expect(d.chunks.size).toBe(1);
    expect(got.traces.map((t) => t.spans)).toEqual([1, 1, 1]);
  });

  it("asks the sender to try again when too much waits, and refuses more than an app may send in a minute", async () => {
    const d = setup();
    d.put.mockRejectedValue(new S3Error(503, ""));
    const big = logs(Array.from({ length: 400 }, () => "x ".repeat(4000)));
    await d.svc.ingest(d.sender, "logs", true, big, NOW);
    await d.svc.ingest(d.sender, "traces", true, spans(1), NOW).catch(() => undefined);
    await expect(d.svc.ingest(d.sender, "logs", true, big, NOW)).rejects.toMatchObject({ status: 503 });
    let status = 0;
    for (let i = 0; i < 20 && status !== 429; i++) await d.svc.ingest(d.sender, "logs", true, big, NOW).catch((e: { status: number }) => (status = e.status));
    expect(status).toBe(429);
    await settle(d.svc); // a write still under way would take the answer the next test gives its store
  });

  it("goes to the new destination when the settings change while the old one fails", async () => {
    const d = setup();
    d.dests.add("d2");
    await d.svc.ingest(d.sender, "traces", true, spans(1), NOW);
    d.put.mockRejectedValueOnce(new S3Error(403, "AccessDenied"));
    await d.svc.tick(NOW + 5 * 60_000);
    await settle(d.svc);
    await d.svc.update("u1", "app1", { enabled: true, destinationId: "d2", retentionDays: 7, maxMb: 500 });
    await d.svc.tick(NOW + 6 * 60_000);
    await settle(d.svc);
    expect([...d.chunks.values()].map((c) => c.destinationId)).toEqual(["d2"]);
  });

  describe("a write that was cut off, or that the store does not take", () => {
    const at = (minute: number) => NOW + minute * 60_000;
    const timeout = () => Object.assign(new Error("no answer"), { name: "TimeoutError" });
    /** One batch whose first write is `first`; then the app is set to another destination. */
    async function moved(first: (d: ReturnType<typeof setup>) => void) {
      const d = setup();
      d.dests.add("d2");
      await d.svc.ingest(d.sender, "traces", true, spans(1), NOW);
      first(d);
      await d.svc.tick(at(5));
      await settle(d.svc);
      await d.svc.update("u1", "app1", { enabled: true, destinationId: "d2", retentionDays: 7, maxMb: 500 });
      return d;
    }
    const next = async (d: ReturnType<typeof setup>, minute: number) => {
      await d.svc.tick(at(minute));
      await settle(d.svc);
    };
    const puts = (d: ReturnType<typeof setup>) => d.put.mock.calls.filter((c) => c[1].includes("/traces/")).length;
    const shown = (d: ReturnType<typeof setup>) => [...d.chunks.values()].filter((c) => c.items > 0).map((c) => c.destinationId);
    const putThenLost = (d: ReturnType<typeof setup>) =>
      void d.put.mockImplementationOnce(async (_s3, key, body) => {
        d.files.set(key, body);
        throw timeout();
      });

    it("stored, but the database did not take the entry: the file in the first store is entered, not written again", async () => {
      const d = await moved((x) => x.prisma.observeChunk.upsert.mockRejectedValueOnce(new Error("connection lost")));
      await next(d, 6);
      expect(shown(d)).toEqual(["d1"]);
      expect(puts(d)).toBe(1);
      expect([...d.files.keys()]).toEqual([...d.chunks.values()].map((c) => c.key));
    });

    it("stored and entered, only the answer was lost: nothing is done again", async () => {
      const d = await moved((x) =>
        x.prisma.observeChunk.upsert.mockImplementationOnce(async ({ create }) => {
          x.chunks.set(create.id, create);
          throw new Error("connection lost");
        }),
      );
      await next(d, 6);
      expect(shown(d)).toEqual(["d1"]);
      expect(puts(d)).toBe(1);
      expect((await d.svc.traces("u1", "app1", WINDOW, {})).count).toBe(1);
    });

    it("no answer from the store: the former one is asked, and the data goes to the new one only when it is not there", async () => {
      const there = await moved(putThenLost);
      await next(there, 6);
      expect(shown(there)).toEqual(["d1"]);
      const absent = await moved((x) => x.put.mockRejectedValueOnce(timeout()));
      await next(absent, 6);
      expect(shown(absent)).toEqual(["d2"]);
      expect(absent.files.size).toBe(1);
    });

    it("the former store cannot say: the data waits, then goes to the new one, and the first file is deleted later", async () => {
      jest.spyOn(Math, "random").mockReturnValue(0.5);
      const d = await moved(putThenLost);
      d.get.mockRejectedValue(new S3Error(503, "SlowDown"));
      await next(d, 6);
      expect(d.chunks.size).toBe(0);
      expect((await d.svc.view("u1", "app1")).retry).toMatchObject({ why: "old_destination" });
      for (let m = 7; m <= 37; m++) await next(d, m);
      expect(shown(d)).toEqual(["d2"]);
      await d.svc.sweep(at(60));
      expect([...d.chunks.values()].map((c) => c.destinationId)).toEqual(["d2"]);
      expect([...d.files.keys()]).toEqual([...d.chunks.values()].map((c) => c.key)); // nothing is left that nobody knows of
    });

    it("a store that has trouble is tried later and later, and then as usual again", async () => {
      jest.spyOn(Math, "random").mockReturnValue(0.5);
      const d = setup();
      await d.svc.ingest(d.sender, "traces", true, spans(1), NOW);
      d.put.mockRejectedValue(new S3Error(503, "SlowDown"));
      const tried: number[] = [];
      for (let m = 5; m <= 30; m++) {
        const before = puts(d);
        await next(d, m);
        if (puts(d) > before) tried.push(m);
      }
      expect(tried).toEqual([5, 6, 8, 11, 17, 29]);
      expect((await d.svc.view("u1", "app1")).retry).toMatchObject({ why: "unavailable" });
      d.put.mockImplementation(async (_s3, key, body) => void d.files.set(key, body));
      await next(d, 60);
      expect(shown(d)).toEqual(["d1"]);
      expect((await d.svc.view("u1", "app1")).retry).toBeNull();
    });

    it("a store that says no is not asked every minute, but at once when its destination was changed", async () => {
      const d = setup();
      await d.svc.ingest(d.sender, "traces", true, spans(1), NOW);
      d.put.mockRejectedValueOnce(new S3Error(403, "AccessDenied"));
      for (let m = 5; m <= 20; m++) await next(d, m);
      expect(puts(d)).toBe(1);
      expect((await d.svc.view("u1", "app1")).retry).toMatchObject({ why: "refused" });
      const row = await d.prisma.backupDestination.findUnique({ where: { id: "d1" } });
      d.prisma.backupDestination.findUnique.mockResolvedValue({ ...row!, s3SecretKey: "enc:new" });
      await next(d, 21);
      expect(shown(d)).toEqual(["d1"]);
    });

    it("what is given up is not forgotten in the store it may have reached", async () => {
      const d = setup();
      await d.svc.ingest(d.sender, "traces", true, spans(1), NOW);
      putThenLost(d);
      await next(d, 5);
      expect(d.files.size).toBe(1);
      d.put.mockRejectedValue(new S3Error(403, "AccessDenied"));
      await d.svc.update("u1", "app1", { enabled: false, retentionDays: 7, maxMb: 500 });
      await settle(d.svc);
      await new Promise((r) => setTimeout(r, 0));
      expect(shown(d)).toEqual([]);
      await d.svc.sweep(at(20));
      expect(d.files.size).toBe(0);
      expect(d.chunks.size).toBe(0);
    });
  });

  it("does not let apps whose store fails take the room of the others", async () => {
    const d = setup();
    const big = logs(Array.from({ length: 900 }, () => "x ".repeat(4000)));
    const row = await d.prisma.appObserve.findUnique({ where: { appId: "app1" } });
    d.prisma.appObserve.findUnique.mockResolvedValue(row); // every app here collects
    d.put.mockRejectedValue(new S3Error(403, "AccessDenied"));
    for (let i = 0; i < 12; i++) {
      await d.svc.ingest({ appId: `bad${i}`, name: "bad" }, "logs", true, big, NOW);
      await settle(d.svc);
    }
    await expect(d.svc.ingest(d.sender, "logs", true, logs(["still taken"]), NOW)).resolves.toBeUndefined();
  }, 30_000); // packs 12 files of 7 MB

  it("drops what cannot be stored once the app is turned off", async () => {
    const d = setup();
    await d.svc.ingest(d.sender, "traces", true, spans(1), NOW);
    d.put.mockRejectedValue(new S3Error(403, "AccessDenied"));
    await d.svc.update("u1", "app1", { enabled: false, retentionDays: 7, maxMb: 500 });
    await settle(d.svc);
    expect((await d.svc.traces("u1", "app1", WINDOW, {})).count).toBe(0);
  });

  it("refuses an app before its body is read once files that unpack to too much used up its minute", () => {
    const { svc } = setup();
    for (let i = 0; i < 4; i++) {
      expect(() => svc.allow("app1", NOW)).not.toThrow();
      svc.spend("app1", 8 * 1024 * 1024, NOW);
    }
    expect(() => svc.allow("app1", NOW)).toThrow(/per minute/);
    expect(() => svc.allow("app2", NOW)).not.toThrow();
    expect(() => svc.allow("app1", NOW + 60_000)).not.toThrow();
  });

  it("answers 400 to what is not OTLP", async () => {
    const d = setup();
    await expect(d.svc.ingest(d.sender, "logs", true, Buffer.from("{"), NOW)).rejects.toMatchObject({ status: 400 });
    await expect(d.svc.ingest(d.sender, "logs", false, Buffer.from([10, 200]), NOW)).rejects.toMatchObject({ status: 400 });
  });

  it("answers 413 to a request with too many points or too much text, and keeps none of it", async () => {
    const d = setup();
    const metric = (n: number, name: string) => Buffer.from(JSON.stringify({ resourceMetrics: [{ scopeMetrics: [{ metrics: [{ name, gauge: { dataPoints: Array.from({ length: n }, () => ({ asInt: "1" })) } }] }] }] }));
    await expect(d.svc.ingest(d.sender, "metrics", true, metric(150_001, "m"), NOW)).rejects.toMatchObject({ status: 413 });
    const big = metric(50_000, "n".repeat(256));
    const made = jest.spyOn(JSON, "stringify");
    await expect(d.svc.ingest(d.sender, "metrics", true, big, NOW)).rejects.toMatchObject({ status: 413 });
    const lines = made.mock.calls.filter(([r]) => (r as { y?: string } | null)?.y).length; // the kept records, not what tells the points apart
    made.mockRestore();
    expect(lines).toBeLessThan(45_000); // it stopped at the limit
    expect((await d.svc.metrics("u1", "app1", WINDOW)).names).toEqual([]);
    await expect(d.svc.ingest(d.sender, "metrics", true, metric(100, "m"), NOW)).resolves.toBeUndefined();
  });

  it("takes a body apart only once it knows what to hide", async () => {
    const d = setup();
    let answer: () => void = () => undefined;
    d.prisma.appRunSecrets.findUnique.mockImplementationOnce(() => new Promise((r) => (answer = () => r({ valuesEnc: "enc:[]" }))));
    const parse = jest.spyOn(JSON, "parse");
    const done = d.svc.ingest(d.sender, "traces", true, spans(1), NOW);
    await new Promise((r) => setImmediate(r));
    expect(parse).not.toHaveBeenCalled();
    answer();
    await done;
    expect(parse).toHaveBeenCalled();
    parse.mockRestore();
  });

  it("writes what waits when the hub stops", async () => {
    const d = setup();
    await d.svc.ingest(d.sender, "traces", true, spans(1), NOW);
    await d.svc.onModuleDestroy();
    expect(d.chunks.size).toBe(1);
  });
});

describe("ObserveService: cleaning up", () => {
  const chunk = (id: string, daysAgo: number, bytes = 10, appId = "app1"): Chunk => ({ id, appId, signal: "logs", destinationId: "d1", key: `k/${id}`, fromAt: new Date(NOW - daysAgo * DAY), toAt: new Date(NOW - daysAgo * DAY), items: 1, bytes });
  const fill = (d: ReturnType<typeof setup>, ...list: Chunk[]) =>
    list.forEach((c) => {
      d.chunks.set(c.id, c);
      d.files.set(c.key, Buffer.from("x"));
    });

  it("deletes what is older than the app keeps it, and the oldest of what is too much", async () => {
    const d = setup({ retentionDays: 7, maxMb: 50 });
    const MB = 1024 * 1024;
    fill(d, chunk("expired", 8), chunk("oldest", 3, 30 * MB), chunk("middle", 2, 30 * MB), chunk("new", 1, 10 * MB));
    await d.svc.sweep(NOW);
    expect([...d.chunks.keys()]).toEqual(["middle", "new"]);
    expect([...d.files.keys()]).toEqual(["k/middle", "k/new"]);
  });

  it("deletes everything of an app that is gone", async () => {
    const d = setup();
    fill(d, chunk("mine", 1), chunk("orphan", 0, 10, "gone"));
    await d.svc.sweep(NOW);
    expect([...d.files.keys()]).toEqual(["k/mine"]);
  });

  it("deletes nothing of an app that is there while its settings are missing, and says so", async () => {
    const d = setup(null);
    fill(d, chunk("old", 400), chunk("new", 1), chunk("orphan", 0, 10, "gone"));
    await d.svc.sweep(NOW);
    expect([...d.files.keys()]).toEqual(["k/old", "k/new"]); // the app that is gone is still cleaned up
    expect([...d.chunks.keys()]).toEqual(["old", "new"]);
    expect(await d.svc.view("u1", "app1")).toMatchObject({ configured: false, storedBytes: 20, onHold: "no_settings" });
    // saved again, on purpose: its limits apply from then on
    await d.svc.update("u1", "app1", { enabled: true, destinationId: "d1", retentionDays: 7, maxMb: 500 });
    await d.svc.sweep(NOW);
    expect([...d.chunks.keys()]).toEqual(["new"]);
    expect((await d.svc.view("u1", "app1")).onHold).toBeNull();
  });

  it("deletes nothing by days or a size that cannot be right", async () => {
    for (const bad of [{ retentionDays: 0 }, { retentionDays: -7 }, { retentionDays: Number.NaN }, { retentionDays: 91 }, { maxMb: 0 }, { maxMb: -1 }]) {
      const d = setup(bad);
      fill(d, chunk("old", 400), chunk("new", 1));
      await d.svc.sweep(NOW);
      expect(d.remove).not.toHaveBeenCalled();
      expect(d.chunks.size).toBe(2);
      expect((await d.svc.view("u1", "app1")).onHold).toBe("bad_limits");
    }
  });

  it("deletes nothing of an app the database cannot tell about, and goes on with the others", async () => {
    const d = setup(null);
    fill(d, chunk("mine", 400), chunk("orphan", 0, 10, "gone"), chunk("orphan2", 0, 10, "gone2"));
    const ask = d.prisma.application.findUnique.getMockImplementation()!;
    d.prisma.application.findUnique.mockImplementation(async (q) => {
      if (q.where.id === "gone") throw new Error("connection lost");
      return ask(q);
    });
    await d.svc.sweep(NOW);
    expect([...d.chunks.keys()]).toEqual(["mine", "orphan"]);
    // the settings cannot be asked for either
    const e = setup();
    fill(e, chunk("old", 400));
    e.prisma.appObserve.findUnique.mockRejectedValue(new Error("connection lost"));
    await e.svc.sweep(NOW);
    expect(e.remove).not.toHaveBeenCalled();
    expect(e.chunks.size).toBe(1);
  });

  it("goes on in the other destinations when one is out of reach", async () => {
    const d = setup();
    d.dests.add("d2");
    fill(d, chunk("stuck", 30), { ...chunk("old", 20), destinationId: "d2" }, { ...chunk("new", 1), destinationId: "d2" });
    d.remove.mockRejectedValueOnce(new S3Error(403, "AccessDenied"));
    await d.svc.sweep(NOW);
    expect([...d.chunks.keys()]).toEqual(["stuck", "new"]);
  });

  it("keeps the row while the object cannot be deleted, and drops it when its destination is gone", async () => {
    const d = setup();
    fill(d, chunk("old", 30));
    d.remove.mockRejectedValueOnce(new S3Error(500, ""));
    await d.svc.sweep(NOW);
    expect(d.chunks.size).toBe(1);
    d.dests.clear();
    await d.svc.sweep(NOW);
    expect(d.chunks.size).toBe(0);
  });
});

describe("ObserveService: reading", () => {
  it("hides service names, units and secret numbers in the file, in the error found in it, and in files from before", async () => {
    const d = setup();
    const take = jest.fn();
    const svc = new ObserveService(d.prisma as never, d.access as never, d.audit as never, { encrypt: (x: string) => x, decrypt: (x: string) => x.replace(/^enc:/, "") } as never, { take } as never);
    const resource = { attributes: [{ key: "service.name", value: { stringValue: "api jane.doe@example.com" } }] };
    const attributes = [{ key: "user.password", value: { intValue: "12345678" } }, { key: "order.items", value: { intValue: "3" } }, { key: "exception.type", value: { stringValue: "Error" } }];
    const json = (o: object) => Buffer.from(JSON.stringify(o));
    await svc.ingest(d.sender, "logs", true, json({ resourceLogs: [{ resource, scopeLogs: [{ logRecords: [{ timeUnixNano: `${NOW}000000`, severityNumber: 17, body: { stringValue: "failed" }, attributes }] }] }] }), NOW);
    await svc.ingest(d.sender, "metrics", true, json({ resourceMetrics: [{ resource, scopeMetrics: [{ metrics: [{ name: "m", unit: "jane.doe@example.com", gauge: { dataPoints: [{ timeUnixNano: `${NOW}000000`, asInt: "5" }] } }] }] }] }), NOW);
    expect(take).toHaveBeenCalledWith("app1", expect.objectContaining({ found: [expect.objectContaining({ service: "api [email]", attributes: expect.objectContaining({ "user.password": MASK, "order.items": 3 }) as unknown })] }), NOW);
    await svc.tick(NOW + 5 * 60_000);
    await settle(svc);
    expect(d.files.size).toBe(2);
    for (const f of d.files.values()) expect((await unpack(f, null)).join()).not.toMatch(/jane|12345678/);

    // the same files as an older version wrote them
    for (const [key, file] of d.files) {
      const lines = (await unpack(file, null)).map((l) => {
        const r = JSON.parse(l) as { s: string; u?: string; a?: Record<string, unknown> };
        return JSON.stringify({ ...r, s: "api jane.doe@example.com", ...(r.u ? { u: "jane.doe@example.com" } : {}), ...(r.a ? { a: { ...r.a, "user.password": 12345678 } } : {}) });
      });
      d.files.set(key, await pack(lines, null));
    }
    const { lines } = await svc.logs("u1", "app1", WINDOW, {});
    expect(lines).toMatchObject([{ service: "api [email]", attributes: { "user.password": MASK, "order.items": 3 } }]);
    expect((await svc.logs("u1", "app1", WINDOW, { q: "12345678" })).lines).toEqual([]); // nor can it be guessed by searching
    const metrics = await svc.metrics("u1", "app1", WINDOW, "m");
    expect(metrics.names).toEqual([{ name: "m", unit: "[email]", kind: "gauge" }]);
    expect(metrics.metric!.series.map((x) => x.service)).toEqual(["api [email]"]);
  });

  it("asks for the permission the app's logs need, before anything is read", async () => {
    const d = setup();
    d.access.requirePermission.mockRejectedValue(new ForbiddenException());
    const calls = [d.svc.view("u", "app1"), d.svc.env("u", "app1"), d.svc.rotateToken("u", "app1"), d.svc.traces("u", "app1", WINDOW, {}), d.svc.trace("u", "app1", "a".repeat(32), NOW), d.svc.logs("u", "app1", WINDOW, {}), d.svc.metrics("u", "app1", WINDOW), d.svc.update("u", "app1", { enabled: true, destinationId: "d1", retentionDays: 7, maxMb: 500 })];
    for (const c of await Promise.allSettled(calls)) expect(c).toMatchObject({ status: "rejected", reason: expect.any(ForbiddenException) as unknown });
    expect(d.access.requirePermission).toHaveBeenCalledWith("u", "team1", "apps:config");
    expect(d.prisma.observeChunk.findMany).not.toHaveBeenCalled();
    expect(d.prisma.appObserve.findUnique).not.toHaveBeenCalled();
  });

  it("opens one trace, and says so when it is gone", async () => {
    const d = setup();
    await d.svc.ingest(d.sender, "traces", true, spans(2), NOW);
    const id = hex(NOW + 1, 32);
    expect((await d.svc.trace("u1", "app1", id, NOW)).spans).toEqual([{ id: hex(1, 16), parent: null, name: "GET /", service: "shop", kind: 0, at: NOW, ms: 5, error: false, message: "", attributes: {}, events: [] }]);
    await expect(d.svc.trace("u1", "app1", "f".repeat(32), NOW)).rejects.toThrow(NotFoundException);
    await expect(d.svc.trace("u1", "app1", id, NaN)).rejects.toMatchObject({ status: 400 });
  });

  it("filters log lines by text and level, newest first, and stops reading once it has enough", async () => {
    const d = setup();
    for (let i = 0; i < 12; i++) {
      await d.svc.ingest(d.sender, "logs", true, logs(Array.from({ length: 200 }, (_, n) => `line ${i}-${n}`), NOW - i * 60_000), NOW);
      await d.svc.tick(NOW + 5 * 60_000);
      await settle(d.svc);
    }
    expect(d.chunks.size).toBe(12);
    const got = await d.svc.logs("u1", "app1", WINDOW, {});
    expect(got.lines).toHaveLength(200);
    expect(got.lines[0]!.message).toBe("line 0-0");
    expect(got.partial).toBe(false);
    expect(d.get.mock.calls.length).toBeLessThan(12);
    expect((await d.svc.logs("u1", "app1", WINDOW, { q: "LINE 11-199" })).lines).toHaveLength(1);
    expect((await d.svc.logs("u1", "app1", WINDOW, { levels: ["error"] })).lines).toEqual([]);
  });

  it("goes on without a file that was removed from the bucket, and says the answer is not whole", async () => {
    const d = setup();
    await d.svc.ingest(d.sender, "traces", true, spans(1), NOW);
    await d.svc.tick(NOW + 5 * 60_000);
    await settle(d.svc);
    d.files.clear();
    expect(await d.svc.traces("u1", "app1", WINDOW, {})).toMatchObject({ count: 0, partial: true });
  });
});

describe("ObserveService: a destination that was replaced", () => {
  it.each(["deleted", "out of reach"])("shows what is in the new one while the old one is %s", async (how) => {
    const d = setup();
    await d.svc.ingest(d.sender, "logs", true, logs(["in the old one"], NOW - 1000), NOW);
    await d.svc.tick(NOW + 5 * 60_000);
    await settle(d.svc);
    d.dests.add("d2");
    await d.svc.update("u1", "app1", { enabled: true, destinationId: "d2", retentionDays: 7, maxMb: 500 });
    await d.svc.ingest(d.sender, "logs", true, logs(["in the new one"]), NOW);
    await d.svc.tick(NOW + 5 * 60_000);
    await settle(d.svc);
    const old = [...d.chunks.values()].find((c) => c.destinationId === "d1")!.key;
    if (how === "deleted") d.dests.delete("d1");
    else {
      const get = d.get.getMockImplementation()!;
      d.get.mockImplementation(async (s3, key, max) => {
        if (key === old) throw new S3Error(403, "AccessDenied");
        return get(s3, key, max);
      });
    }
    const got = await d.svc.logs("u1", "app1", WINDOW, {});
    expect(got.lines.map((l) => l.message)).toEqual(["in the new one"]);
    expect(got.partial).toBe(true);
  });

  it("does not pass off a store in use that fails as an empty one", async () => {
    const d = setup();
    await d.svc.ingest(d.sender, "logs", true, logs(["x"]), NOW);
    await d.svc.tick(NOW + 5 * 60_000);
    await settle(d.svc);
    d.get.mockRejectedValue(new S3Error(403, "AccessDenied"));
    await expect(d.svc.logs("u1", "app1", WINDOW, {})).rejects.toThrow(BadGatewayException);
  });
});

describe("ObserveService: settings", () => {
  const input = { enabled: true, destinationId: "d1", retentionDays: 7, maxMb: 500 };

  it("tries the destination from the hub before it is turned on, and leaves nothing behind", async () => {
    const d = setup(null);
    expect(await d.svc.update("u1", "app1", input)).toMatchObject({ enabled: true, destinationId: "d1", destinationName: "Main" });
    expect(d.put).toHaveBeenCalledTimes(1);
    expect(d.files.size).toBe(0);
    expect(JSON.stringify(d.audit.log.mock.calls)).not.toContain(d.settings()!.tokenEnc.slice(4));
  });

  it("stays off when the hub cannot use the destination", async () => {
    const d = setup(null);
    d.put.mockRejectedValue(new S3Error(403, "AccessDenied"));
    await expect(d.svc.update("u1", "app1", input)).rejects.toThrow(BadGatewayException);
    expect(d.settings()).toBeNull();
  });

  it("can be turned off after its destination was deleted, but not on without one", async () => {
    const d = setup();
    d.dests.clear();
    expect(await d.svc.update("u1", "app1", { enabled: false, retentionDays: 7, maxMb: 500 })).toMatchObject({ enabled: false, destinationId: null });
    await expect(setup(null).svc.update("u1", "app1", { enabled: true, retentionDays: 7, maxMb: 500 })).rejects.toMatchObject({ status: 400 });
  });

  it("can be turned off while the store is out of reach, and keeps its token", async () => {
    const d = setup();
    d.put.mockRejectedValue(new Error("down"));
    expect((await d.svc.update("u1", "app1", { ...input, enabled: false })).enabled).toBe(false);
    expect(d.settings()!.tokenHash).toBe(hashToken(TOKEN));
  });
});
