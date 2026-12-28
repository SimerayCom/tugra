import type { Incoming } from "../errors/ledger";
import { AppErrors } from "./app-errors.service";
import type { Found } from "./otlp-errors";

const NOW = Date.UTC(2026, 11, 28, 12, 0, 0);
const found = (key: string, more: Partial<Found> = {}): Found => ({ key, at: NOW, kind: "error", service: "api", type: "TypeError", message: "x", stack: "", release: "", commit: "", context: {}, attributes: { size: 3, owner: "ann" }, person: "", trace: null, ...more });
const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => found(`k${from + i}`));

interface Row {
  id: string;
  appId: string;
  enabled: boolean;
  allowedKeys: string[];
  personKeyEnc: string;
}
function setup(row: Partial<Row> | null = {}) {
  let source: Row | null = row && { id: "s1", appId: "a1", enabled: true, allowedKeys: [], personKeyEnc: "enc:pk", ...row };
  const prisma = {
    observeSource: {
      findUnique: jest.fn(async () => source),
      create: jest.fn(async ({ data }: { data: Omit<Row, "id" | "enabled" | "allowedKeys"> }) => (source = { id: "s1", enabled: true, allowedKeys: [], ...data })),
    },
  };
  const crypto = { encrypt: (s: string) => `enc:${s}`, decrypt: (s: string) => s.replace(/^enc:/, "") };
  const counted: Incoming[] = [];
  const store = {
    record: jest.fn(async (_id: string, incoming: Incoming[]) => {
      counted.push(...incoming);
      return { opened: [], returned: [], dropped: 0 };
    }),
    leftOut: jest.fn(async (_id: string, _n: number) => undefined),
  };
  return { svc: new AppErrors(prisma as never, crypto as never, store as never), prisma, store, counted };
}

describe("AppErrors", () => {
  it("makes the source of an app with its first error, and counts into it", async () => {
    const d = setup(null);
    d.svc.take("a1", { found: [found("k1")], left: 0 }, NOW);
    expect(d.store.record).not.toHaveBeenCalled();
    await d.svc.flush();
    expect(d.prisma.observeSource.create).toHaveBeenCalledWith({ data: { kind: "app", appId: "a1", name: "", personKeyEnc: expect.stringMatching(/^enc:.{40,}/) } });
    expect(d.counted).toMatchObject([{ key: "k1", scope: "api", sample: { thrown: [{ type: "TypeError" }], keys: {} } }]);
    await d.svc.flush();
    expect(d.store.record).toHaveBeenCalledTimes(1);
  });

  it("does nothing for data without errors", async () => {
    const d = setup(null);
    d.svc.take("a1", { found: [], left: 0 }, NOW);
    await d.svc.flush();
    expect(d.prisma.observeSource.findUnique).not.toHaveBeenCalled();
  });

  it("keeps the attributes that were allowed for the app", async () => {
    const d = setup({ allowedKeys: ["size"] });
    d.svc.take("a1", { found: [found("k1")], left: 0 }, NOW);
    await d.svc.flush();
    expect(d.counted[0]!.sample.keys).toEqual({ size: "3" });
  });

  it("counts nothing for an app whose source is turned off, or that is gone", async () => {
    const off = setup({ enabled: false });
    const gone = setup(null);
    gone.prisma.observeSource.create.mockRejectedValue({ code: "P2003" });
    for (const d of [off, gone]) {
      d.svc.take("a1", { found: [found("k1")], left: 2 }, NOW);
      await d.svc.flush();
      await d.svc.flush();
      expect([d.store.record.mock.calls.length, d.store.leftOut.mock.calls.length, d.prisma.observeSource.findUnique.mock.calls.length]).toEqual([0, 0, 1]);
    }
  });

  it("uses the source that another request made at the same moment", async () => {
    const d = setup(null);
    d.prisma.observeSource.create.mockRejectedValue({ code: "P2002" });
    d.prisma.observeSource.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "s9", appId: "a1", enabled: true, allowedKeys: [], personKeyEnc: "enc:pk" });
    d.svc.take("a1", { found: [found("k1")], left: 0 }, NOW);
    await d.svc.flush();
    expect(d.store.record).toHaveBeenCalledWith("s9", expect.anything());
  });

  it("tries again what could not be written, and keeps what came in meanwhile", async () => {
    const d = setup();
    d.store.record.mockRejectedValueOnce(new Error("database is away"));
    d.svc.take("a1", { found: many(2), left: 0 }, NOW);
    await d.svc.flush();
    d.svc.take("a1", { found: many(1, 2), left: 0 }, NOW);
    await d.svc.flush();
    expect(d.counted.map((c) => c.key)).toEqual(["k0", "k1", "k2"]);
  });

  it("keeps what comes in while it writes", async () => {
    const d = setup();
    d.store.record.mockImplementationOnce(async (_id, incoming) => {
      d.svc.take("a1", { found: many(2, 10), left: 0 }, NOW);
      d.counted.push(...incoming);
      return { opened: [], returned: [], dropped: 0 };
    });
    d.svc.take("a1", { found: many(1), left: 0 }, NOW);
    await d.svc.flush();
    expect(d.counted.map((c) => c.key)).toEqual(["k0", "k10", "k11"]);
  });

  it("gives up what it cannot write after five minutes, notes it, and goes on with the rest", async () => {
    const d = setup();
    d.store.record.mockRejectedValue(new Error("no"));
    d.svc.take("a1", { found: many(201), left: 0 }, NOW);
    for (let i = 0; i < 59; i++) await d.svc.flush();
    expect(d.store.leftOut).not.toHaveBeenCalled();
    await d.svc.flush();
    d.store.record.mockImplementation(async (_id, incoming) => {
      d.counted.push(...incoming);
      return { opened: [], returned: [], dropped: 0 };
    });
    await d.svc.flush();
    expect([d.counted.map((c) => c.key), d.store.leftOut.mock.calls]).toEqual([["k200"], [["s1", 200]]]);
  });

  it("does not let one app that fails hold up another", async () => {
    const d = setup();
    d.store.record.mockRejectedValueOnce(new Error("no"));
    d.svc.take("a1", { found: many(1), left: 0 }, NOW);
    d.svc.take("a2", { found: many(1, 1), left: 0 }, NOW);
    await d.svc.flush();
    expect(d.counted.map((c) => c.key)).toEqual(["k1"]);
  });

  it("holds only so many, and notes how many were left out", async () => {
    const d = setup();
    d.svc.take("a1", { found: many(600), left: 5 }, NOW);
    await d.svc.flush();
    expect([d.counted.length, d.store.leftOut.mock.calls]).toEqual([500, [["s1", 105]]]);
    // 3,000 a minute
    for (let i = 1; i < 8; i++) {
      d.svc.take("a1", { found: many(500, i * 1_000), left: 0 }, NOW);
      await d.svc.flush();
    }
    expect(d.counted).toHaveLength(3_000);
    d.svc.take("a1", { found: many(1, 90_000), left: 0 }, NOW + 60_000);
    await d.svc.flush();
    expect(d.counted).toHaveLength(3_001);
  });

  it("holds only so much, and an error once", async () => {
    const d = setup();
    const large = many(10).map((f) => ({ ...f, attributes: { body: "x".repeat(1024 * 1024) } }));
    d.svc.take("a1", { found: large, left: 0 }, NOW);
    d.svc.take("a1", { found: [large[0]!], left: 0 }, NOW);
    await d.svc.flush();
    expect([d.counted.length, d.store.leftOut.mock.calls]).toEqual([3, [["s1", 7]]]);
    d.svc.take("a1", { found: many(1, 50), left: 0 }, NOW); // there is room again
    await d.svc.flush();
    expect(d.counted).toHaveLength(4);
  });

  it("writes what waits when the hub stops", async () => {
    const d = setup();
    d.svc.take("a1", { found: many(1), left: 0 }, NOW);
    await d.svc.onModuleDestroy();
    expect(d.counted).toHaveLength(1);
  });
});
