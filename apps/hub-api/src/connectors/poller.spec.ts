import { Logger } from "@nestjs/common";
import { ConnectorError, type Connector, type ExternalGroup } from "../errors/connector";
import type { RawSample, Sample } from "../errors/core/sample";
import { ALL_CALLS, ConnectorPoller, GROUP_CALLS } from "./poller";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const KEY = "the-private-key";

interface Row {
  id: string;
  kind: string;
  externalApp: string;
  keyEnc: string;
  personKeyEnc: string;
  allowedKeys: string[];
  nextAt: Date;
  syncedTo: Date | null;
  failures: number;
  leaseBy: string | null;
  [k: string]: unknown;
}
const page = (n: number): ExternalGroup[] => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, kind: "crash", title: "x", detail: "", state: "open", link: null, firstAt: NOW, lastAt: NOW, firstRelease: null, lastRelease: null, days: [], sample: null }));
const raw = (more: Partial<RawSample> = {}): RawSample => ({ at: NOW, thrown: [{ type: "E", message: "", frames: [] }], ...more });

/** One source, a service that answers with `pages` and `examples`, and a store that remembers. */
function setup(o: { pages?: { groups: ExternalGroup[]; more: boolean }[]; error?: Error; sampleError?: Error; used?: number; examples?: Record<string, RawSample | null>; wanted?: string[]; row?: Partial<Row>; dropped?: number } = {}) {
  let row: Row | null = { id: "s1", kind: "fake", externalApp: "app", keyEnc: `enc:${KEY}`, personKeyEnc: "enc:pk", allowedKeys: [], nextAt: new Date(NOW - 1), syncedTo: null, failures: 0, leaseBy: null, ...o.row };
  let due = true;
  const prisma = {
    $queryRaw: jest.fn(async (_sql: TemplateStringsArray, _minutes: number, me: string) => {
      if (!due || !row) return [];
      due = false;
      row.leaseBy = me;
      return [{ id: row.id }];
    }),
    observeSource: {
      findUnique: jest.fn(async () => row && { ...row }),
      updateMany: jest.fn(async ({ where, data }: { where: { leaseBy: string; nextAt?: Date; keyEnc?: string }; data: Partial<Row> }) => {
        if (!row || row.leaseBy !== where.leaseBy || (where.nextAt && where.nextAt.getTime() !== row.nextAt.getTime()) || (where.keyEnc && where.keyEnc !== row.keyEnc)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
  };
  const filled: { ref: string; sample: Sample | null }[] = [];
  const store = {
    takeOver: jest.fn(async () => ({ opened: [], returned: [], dropped: o.dropped ?? 0 })),
    wanted: jest.fn(async () => (o.wanted ?? []).map((ref, i) => ({ groupId: `g${i}`, ref }))),
    fill: jest.fn(async (_id: string, found: typeof filled) => void filled.push(...found)),
  };
  const opened: number[] = [];
  const windows: [number, number][] = [];
  const connector: Connector = {
    kind: "fake",
    historyDays: 90,
    account: (a) => a,
    open: (account, maxCalls) => {
      expect(account).toEqual({ app: "app", key: KEY });
      opened.push(maxCalls);
      return {
        calls: opened.length === 1 ? (o.used ?? 2) : 2,
        async *groups(from, to) {
          windows.push([from, to]);
          yield* o.pages ?? [{ groups: page(2), more: false }];
          if (o.error) throw o.error;
        },
        samples: async () => {
          if (o.sampleError) throw o.sampleError;
          return new Map(Object.entries(o.examples ?? {}));
        },
      };
    },
  };
  const host = {
    decrypt: (s: string) => {
      if (!s.startsWith("enc:")) throw new Error("no key opens it");
      return s.slice(4);
    },
  };
  const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  const poller = new ConnectorPoller(prisma as never, store as never, host as never, [connector]);
  return { poller, prisma, store, filled, opened, windows, warn, row: () => row!, change: (d: Partial<Row>) => Object.assign(row!, d), remove: () => (row = null) };
}
afterEach(() => jest.restoreAllMocks());

beforeEach(() => jest.spyOn(Date, "now").mockReturnValue(NOW));

describe("ConnectorPoller", () => {
  it("reads what is due, page by page, and says until when it read", async () => {
    const d = setup({ pages: [{ groups: page(3), more: false }, { groups: page(1), more: false }], row: { failures: 3, failure: "network" } });
    await d.poller.tick();
    expect(d.store.takeOver.mock.calls).toHaveLength(2);
    expect(d.windows).toEqual([[Date.parse("2026-11-28T00:00:00Z"), NOW]]);
    expect(d.row()).toMatchObject({ failure: null, failures: 0, dropped: 0, syncedTo: new Date(NOW), leaseBy: null, leaseUntil: null });
    const wait = d.row().nextAt.getTime() - NOW;
    expect([wait >= 15 * 60_000, wait <= 16.5 * 60_000]).toEqual([true, true]);
  });

  it("keeps the pages it has when a later one fails, and does not call the read complete", async () => {
    const d = setup({ error: new ConnectorError("quota", "wait", 2 * 3_600_000), row: { failures: 1 } });
    await d.poller.tick();
    expect(d.store.takeOver).toHaveBeenCalledTimes(1);
    expect(d.row()).toMatchObject({ failure: "quota", failures: 2, syncedTo: null, leaseBy: null });
    expect(d.row().nextAt.getTime()).toBeGreaterThanOrEqual(NOW + 2 * 3_600_000);
  });

  it("tells an error of its own from one of the service, and logs none of its text", async () => {
    const d = setup({ error: new Error(`value ${KEY}`), row: { failure: null } });
    await d.poller.tick();
    expect(d.row()).toMatchObject({ failure: null, failures: 1, syncedTo: null, leaseBy: null });
    expect(d.row().nextAt.getTime()).toBeGreaterThan(NOW);
    expect(JSON.stringify(d.warn.mock.calls)).not.toContain(KEY);
  });

  it("says when the key can no longer be read", async () => {
    const d = setup({ row: { keyEnc: "broken" } });
    await d.poller.tick();
    expect(d.row()).toMatchObject({ failure: "config" });
  });

  it("counts what there was no room for, and that there was more than it could read", async () => {
    const d = setup({ dropped: 4, pages: [{ groups: page(2), more: false }, { groups: [], more: true }] });
    await d.poller.tick();
    expect(d.row().dropped).toBe(9);
  });

  it("asks for examples with the requests that are left, and hides who had the error", async () => {
    const d = setup({ used: 5, wanted: ["r1", "r2"], examples: { r1: raw({ person: "ann", keys: { cart: "3", mail: "x" } }), r2: null }, row: { allowedKeys: ["cart"] } });
    await d.poller.tick();
    expect(d.opened).toEqual([GROUP_CALLS, ALL_CALLS - 5]);
    // the second one is gone at the service
    expect(d.filled).toEqual([{ groupId: "g0", ref: "r1", sample: expect.objectContaining({ keys: { cart: "3" }, person: expect.any(String) }) }, { groupId: "g1", ref: "r2", sample: null }]);
    expect(JSON.stringify(d.filled)).not.toContain('"ann"');
  });

  it("does not take an example for gone that could not be read", async () => {
    const d = setup({ used: GROUP_CALLS, wanted: ["r1", "r2"], examples: { r1: raw() } });
    await d.poller.tick();
    expect(d.filled.map((f) => f.ref)).toEqual(["r1"]);
  });

  it("calls a read complete that got no examples, unless the service asked to be left alone", async () => {
    const away = setup({ wanted: ["r1"], sampleError: new ConnectorError("network", "x") });
    await away.poller.tick();
    expect([away.row().failure, away.row().syncedTo, away.filled]).toEqual([null, new Date(NOW), []]);
    const asked = setup({ wanted: ["r1"], sampleError: new ConnectorError("quota", "x") });
    await asked.poller.tick();
    expect(asked.row().failure).toBe("quota");
  });

  it("reads again at once when somebody gave a new key meanwhile, whatever the old one brought", async () => {
    const d = setup({ error: new ConnectorError("auth", "x") });
    const soon = new Date(NOW + 5);
    d.store.takeOver.mockImplementation(async () => {
      d.change({ nextAt: soon, failure: null, failures: 0 });
      return { opened: [], returned: [], dropped: 0 };
    });
    await d.poller.tick();
    expect(d.row()).toMatchObject({ nextAt: soon, failure: null, failures: 0, leaseBy: null });
  });

  it("leaves a service alone that asked for it, also when somebody asked for another read meanwhile, but tries a new key", async () => {
    for (const [change, failure] of [[{}, "quota"], [{ keyEnc: "enc:new" }, undefined]] as const) {
      const d = setup({ error: new ConnectorError("quota", "x", 3_600_000) });
      d.store.takeOver.mockImplementation(async () => {
        d.change({ nextAt: new Date(NOW + 5), ...change });
        return { opened: [], returned: [], dropped: 0 };
      });
      await d.poller.tick();
      expect([d.row().failure, d.row().nextAt.getTime() >= NOW + 3_600_000, d.row().leaseBy]).toEqual([failure, failure === "quota", null]);
    }
  });

  it("writes nothing about a source that another hub reads by now, or that was deleted", async () => {
    const d = setup();
    d.store.takeOver.mockImplementation(async () => {
      d.change({ leaseBy: "other" });
      return { opened: [], returned: [], dropped: 0 };
    });
    await d.poller.tick();
    expect(d.row()).toMatchObject({ leaseBy: "other", syncedTo: null });
    const gone = setup();
    gone.prisma.observeSource.findUnique.mockResolvedValue(null);
    await gone.poller.tick();
    expect(gone.store.takeOver).not.toHaveBeenCalled();
  });

  it("goes on with others while one is slow, three at once", async () => {
    const d = setup();
    let end = () => undefined as void;
    d.store.takeOver.mockImplementationOnce(() => new Promise((done) => (end = () => done({ opened: [], returned: [], dropped: 0 }))));
    const first = d.poller.tick();
    await new Promise((r) => setImmediate(r));
    expect(d.prisma.$queryRaw).toHaveBeenCalledTimes(3);
    const second = d.poller.tick();
    // the slow one still works; the two that had nothing to do look again
    expect(d.prisma.$queryRaw).toHaveBeenCalledTimes(5);
    end();
    await Promise.all([first, second]);
    expect(d.row().syncedTo).toEqual(new Date(NOW));
  });

  it("survives a database that is away", async () => {
    const d = setup();
    d.prisma.$queryRaw.mockRejectedValue(new Error("away"));
    await expect(d.poller.tick()).resolves.toBeUndefined();
  });

  it("gives back what it holds when the hub stops", async () => {
    const d = setup();
    d.store.takeOver.mockImplementation(async () => {
      await d.poller.onModuleDestroy();
      return { opened: [], returned: [], dropped: 0 };
    });
    await d.poller.tick();
    expect(d.row()).toMatchObject({ leaseBy: null, syncedTo: null });

    // it had just asked for a source
    const late = setup();
    const claim = late.prisma.$queryRaw.getMockImplementation()!;
    late.prisma.$queryRaw.mockImplementationOnce(async (...args) => {
      await late.poller.onModuleDestroy();
      return claim(...args);
    });
    await late.poller.tick();
    expect([late.row().leaseBy, late.store.takeOver.mock.calls.length]).toEqual([null, 0]);
  });
});
