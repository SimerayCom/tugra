import { Prisma } from "@prisma/client";
import { checkers } from "./checkers";
import { MonitorRunnerService, RECOVERY_WAIT_MS } from "./runner.service";
import { PrismaService } from "../prisma/prisma.service";
import { NotificationsService } from "../notifications/notifications.service";
import { CryptoService } from "../crypto/crypto.service";

/** The runner commits the new state in an interactive transaction; the fakes run it against themselves. */
function withTx<T extends object>(prisma: T): T & { $transaction: (fn: (tx: unknown) => unknown) => unknown } {
  return Object.assign(prisma, { $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma) });
}

function make(monitor: Record<string, unknown>, latestMetric: Record<string, unknown> | null) {
  const fire = jest.fn().mockResolvedValue(undefined);
  const prisma = withTx({
    monitor: {
      findUnique: jest.fn().mockResolvedValue(monitor),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    metric: { findFirst: jest.fn().mockResolvedValue(latestMetric) },
    heartbeat: { create: jest.fn().mockResolvedValue({}) },
  }) as unknown as PrismaService;
  const notifications = { fireForMonitor: fire, fireForMonitorAccepted: fire } as unknown as NotificationsService;
  const crypto = { decrypt: (v: string) => v.replace(/^enc:/, "") } as unknown as CryptoService;
  return { svc: new MonitorRunnerService(prisma, notifications, crypto), fire };
}

const metricMonitor = (over: Record<string, unknown> = {}) => ({
  id: "m1",
  name: "disk-watch",
  type: "METRIC",
  target: "DISK",
  serverId: "s1",
  metric: "DISK",
  thresholdPct: 80,
  status: "UP",
  failCount: 0,
  downCount: 0,
  retries: 0,
  resendEvery: 0,
  recoveryChecks: 1, // single-check recovery here; the multi-check hysteresis has its own describe below
  recoverCount: 0,
  createdAt: new Date(), // recent by default → a null-row monitor is "no metrics yet" (first-run grace)
  ...over,
});

describe("MonitorRunnerService: the warning level of a disk monitor", () => {
  /** One stored row that the runner reads and writes, and what was sent. */
  function world(over: Record<string, unknown> = {}) {
    const row: Record<string, unknown> = { ...metricMonitor({ thresholdPct: 90, warnPct: 80, warnedAt: null, enabled: true }), channels: [{ channelId: "c1" }], ...over };
    // what a recovery reads to know where the outage alert went
    const deliveries: { alertKey: string; channelId: string; status: string; attempts: number }[] = [];
    const fire = jest.fn().mockImplementation(async (_id: string, _ctx: object, opts?: { only?: string[] }, track?: { alertKey?: string; onHanded?: (c: string) => Promise<void> }) => {
      for (const c of opts?.only ?? (row.channels as { channelId: string }[]).map((x) => x.channelId)) {
        await track?.onHanded?.(c);
        if (track?.alertKey) deliveries.push({ alertKey: track.alertKey, channelId: c, status: "SENT", attempts: 1 });
      }
      return [];
    });
    const sent = () => fire.mock.calls.map((c) => (c[1] as { status: string }).status);
    const matches = (where: Record<string, unknown>) => ["warnPct", "warnedAt"].every((k) => !(k in where) || where[k] === row[k]);
    const metric = { findFirst: jest.fn() };
    const prisma = withTx({
      monitor: {
        findUnique: jest.fn().mockImplementation(async () => ({ ...row })),
        update: jest.fn().mockImplementation(async ({ data }) => Object.assign(row, data)),
        updateMany: jest.fn().mockImplementation(async ({ where, data }) => (matches(where) ? (Object.assign(row, data), { count: 1 }) : { count: 0 })),
      },
      metric,
      heartbeat: { create: jest.fn().mockResolvedValue({}) },
      monitorChannel: { findMany: jest.fn(async () => row.channels) },
      notificationDelivery: { findMany: jest.fn(async ({ where }: { where: { alertKey: string } }) => deliveries.filter((d) => d.alertKey === where.alertKey)) },
    }) as unknown as PrismaService;
    const svc = new MonitorRunnerService(prisma, { fireForMonitor: fire, fireForMonitorAccepted: fire } as never, { decrypt: (v: string) => v } as never);
    const at = async (diskUsed: number, ageMs = 0) => {
      metric.findFirst.mockResolvedValue({ cpu: 10, memUsed: 1, memTotal: 10, diskUsed, diskTotal: 100, ts: new Date(Date.now() - ageMs) });
      return svc.runCheck("m1");
    };
    return { row, fire, sent, at };
  }

  it("warns once when usage reaches it, stays UP, and says once that usage is back under it", async () => {
    const w = world();
    expect((await w.at(79))?.status).toBe("UP");
    expect((await w.at(81))?.status).toBe("UP");
    await w.at(83);
    await w.at(79); // one point under the line is not "back to normal"
    await w.at(82);
    expect(w.sent()).toEqual(["WARNING"]);
    expect(w.fire.mock.calls[0][1]).toMatchObject({ warnPct: 80, thresholdPct: 90, usedPct: 81 });
    await w.at(70);
    await w.at(70);
    expect(w.sent()).toEqual(["WARNING", "UP"]);
    await w.at(85);
    expect(w.sent()).toEqual(["WARNING", "UP", "WARNING"]);
  });

  it("a jump over both levels sends the outage alert alone", async () => {
    const w = world();
    expect((await w.at(95))?.status).toBe("DOWN");
    expect(w.sent()).toEqual(["DOWN"]);
    await w.at(85); // recovered from the limit, still past the warning that the outage already covered
    expect(w.sent()).toEqual(["DOWN", "UP"]);
  });

  it("a warning that nobody took is sent again; one that some channel missed goes to that channel only", async () => {
    const w = world();
    w.fire.mockRejectedValueOnce(new Error("redis is away"));
    await w.at(85);
    expect(w.row.warnedAt).toBeNull();
    w.fire.mockResolvedValueOnce(["c2"]);
    await w.at(85);
    expect(w.fire).toHaveBeenCalledTimes(3);
    expect(w.fire.mock.calls[2][2]).toEqual({ only: ["c2"] });
    expect(w.row.warnedAt).not.toBeNull();
  });

  it("a warning or its end that no channel could be handed, twice, is not lost: the next check says it", async () => {
    const w = world();
    w.fire.mockResolvedValueOnce(["c1"]).mockResolvedValueOnce(["c1"]);
    await w.at(85);
    expect(w.row.warnedAt).toBeNull();
    await w.at(85);
    expect(w.row.warnedAt).not.toBeNull();
    w.fire.mockResolvedValueOnce(["c1"]).mockResolvedValueOnce(["c1"]);
    await w.at(70);
    expect(w.row.warnedAt).not.toBeNull();
    await w.at(70);
    expect(w.row.warnedAt).toBeNull();
    expect(w.sent()).toEqual(["WARNING", "WARNING", "WARNING", "UP", "UP", "UP"]);
  });

  it("with no channel to tell it waits: the first one that is added, however that is done, hears of a disk already past the level", async () => {
    const w = world({ channels: [] });
    await w.at(85);
    expect([w.sent(), w.row.warnedAt]).toEqual([[], null]);
    w.row.channels = [{ channelId: "c1" }];
    await w.at(85);
    await w.at(85);
    expect(w.sent()).toEqual(["WARNING"]);
  });

  it("an old sample, a monitor without the level and a paused one never warn", async () => {
    const old = world({ retries: 5 });
    await old.at(85, 10 * 60_000);
    const none = world({ warnPct: null });
    await none.at(85);
    const paused = world({ enabled: false });
    await paused.at(85);
    expect([old.sent(), none.sent(), paused.sent()]).toEqual([[], [], []]);
  });
});

describe("MonitorRunnerService — METRIC", () => {
  it("goes DOWN and notifies when disk usage exceeds the threshold", async () => {
    const { svc, fire } = make(metricMonitor(), {
      cpu: 10, memUsed: 1, memTotal: 10, diskUsed: 92, diskTotal: 100, ts: new Date(),
    });
    const out = await svc.runCheck("m1");
    expect(out?.status).toBe("DOWN");
    expect(out?.important).toBe(true);
    expect(fire).toHaveBeenCalled();
  });

  it("alarms on a load average against thresholdValue, and on temperature, when the sample carries them", async () => {
    const sample = { cpu: 10, memUsed: 1, memTotal: 10, diskUsed: 40, diskTotal: 100, netRx: 0, netTx: 0, load1: 1, load5: 5.5, load15: 2, temp: 50, ts: new Date() };
    const load = make(metricMonitor({ metric: "LOAD5", thresholdPct: null, thresholdValue: 4.5 }), sample);
    expect((await load.svc.runCheck("m1"))?.status).toBe("DOWN");
    const temp = make(metricMonitor({ metric: "TEMP", thresholdPct: null, thresholdValue: 60 }), sample);
    expect((await temp.svc.runCheck("m1"))?.status).toBe("UP");
  });

  it("stays UP when usage is below the threshold", async () => {
    const { svc, fire } = make(metricMonitor(), {
      cpu: 10, memUsed: 1, memTotal: 10, diskUsed: 40, diskTotal: 100, ts: new Date(),
    });
    const out = await svc.runCheck("m1");
    expect(out?.status).toBe("UP");
    expect(fire).not.toHaveBeenCalled();
  });

  it("an ESTABLISHED UP monitor with no fresh row goes down — not stuck UP (F03)", async () => {
    const { svc } = make(metricMonitor({ status: "UP", createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000) }), null);
    const out = await svc.runCheck("m1");
    expect(out?.status).not.toBe("UP"); // an old monitor can't stay UP on no data (silent agent / retention purge)
  });

  it("a JUST-CREATED PENDING monitor with no metrics stays UP — first-run grace (matches monitors.e2e)", async () => {
    // A fresh monitor defaults to PENDING and may not have a sample yet; the freshness gate must NOT alarm it.
    const { svc, fire } = make(metricMonitor({ status: "PENDING", createdAt: new Date() }), null);
    const out = await svc.runCheck("m1");
    expect(out?.status).toBe("UP");
    expect(fire).not.toHaveBeenCalled();
  });

  it("no metrics yet → UP (no false alarm)", async () => {
    const { svc } = make(metricMonitor(), null);
    const out = await svc.runCheck("m1");
    expect(out?.status).toBe("UP");
  });

  it("a STALE low sample does NOT recover a DOWN monitor to UP (F03)", async () => {
    const { svc, fire } = make(metricMonitor({ status: "DOWN" }), {
      cpu: 1, memUsed: 1, memTotal: 10, diskUsed: 10, diskTotal: 100, // well below the 80% threshold
      ts: new Date(Date.now() - 60 * 60 * 1000), // 1h old → far past maxAge (~90s)
    });
    const out = await svc.runCheck("m1");
    expect(out?.status).not.toBe("UP"); // the stale row must not flip DOWN→UP
    expect(fire).not.toHaveBeenCalled(); // and never a false "recovered" notification
  });

  it("a FRESH low sample DOES recover a DOWN monitor (regression guard — the gate must not block real recovery)", async () => {
    const { svc, fire } = make(metricMonitor({ status: "DOWN" }), {
      cpu: 1, memUsed: 1, memTotal: 10, diskUsed: 10, diskTotal: 100,
      ts: new Date(Date.now() - 5000), // 5s old → fresh
    });
    const out = await svc.runCheck("m1");
    expect(out?.status).toBe("UP");
    expect(out?.important).toBe(true);
    expect(fire).toHaveBeenCalled();
  });

  it("an ABSENT row does not recover an already-DOWN monitor (48h retention purge) (F03)", async () => {
    const { svc, fire } = make(metricMonitor({ status: "DOWN" }), null);
    const out = await svc.runCheck("m1");
    expect(out?.status).not.toBe("UP");
    expect(fire).not.toHaveBeenCalled();
  });

  it("a FUTURE-dated sample (agent clock skew) is treated as stale, not a recovery (F03)", async () => {
    const { svc, fire } = make(metricMonitor({ status: "DOWN" }), {
      cpu: 1, memUsed: 1, memTotal: 10, diskUsed: 10, diskTotal: 100,
      ts: new Date(Date.now() + 60 * 60 * 1000), // 1h in the future
    });
    const out = await svc.runCheck("m1");
    expect(out?.status).not.toBe("UP");
    expect(fire).not.toHaveBeenCalled();
  });
});

describe("MonitorRunnerService — HTTP options", () => {
  const httpMonitor = (over: Record<string, unknown> = {}) => ({
    id: "m2", name: "site", type: "HTTP", target: "http://127.0.0.1:1", status: "UP", failCount: 0, downCount: 0,
    retries: 0, resendEvery: 0, timeoutMs: 2000, maxRedirects: 10, acceptedStatus: [], upsideDown: false, httpOptionsEnc: null,
    createdAt: new Date(), ...over,
  });

  it("an upside-down monitor is UP when the target is unreachable", async () => {
    const { svc } = make(httpMonitor({ upsideDown: true, status: "PENDING" }), null);
    const out = await svc.runCheck("m2");
    expect(out?.status).toBe("UP");
    expect(out?.msg).toContain("(inverted)");
  });

  it("an unreachable ordinary monitor goes DOWN and carries no cause", async () => {
    const { svc, fire } = make(httpMonitor(), null);
    const out = await svc.runCheck("m2");
    expect(out?.status).toBe("DOWN");
    expect(out?.cause).toBeNull();
    expect(fire).toHaveBeenCalledWith("m2", expect.objectContaining({ status: "DOWN" }), undefined, expect.objectContaining({ alertKey: expect.any(String) }));
  });

  it("a paused monitor is neither checked nor alerted by the scheduler, but a manual check still runs", async () => {
    const { svc, fire } = make(httpMonitor({ enabled: false }), null);
    expect(await svc.runCheck("m2")).toBeNull();
    expect(fire).not.toHaveBeenCalled();
    const manual = await svc.runCheck("m2", { manual: true });
    expect(manual?.status).toBe("DOWN");
  });
});

describe("MonitorRunnerService - status page email updates", () => {
  const httpMonitor = (over: Record<string, unknown> = {}) => ({
    id: "m3", name: "site", type: "HTTP", target: "http://127.0.0.1:1", status: "UP", failCount: 0, downCount: 0,
    retries: 0, resendEvery: 1, timeoutMs: 2000, maxRedirects: 10, acceptedStatus: [], upsideDown: false, httpOptionsEnc: null,
    ...over,
  });
  function build(monitor: Record<string, unknown>) {
    const prisma = withTx({
      monitor: { findUnique: jest.fn().mockResolvedValue(monitor), update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      heartbeat: { create: jest.fn().mockResolvedValue({}) },
    }) as unknown as PrismaService;
    const fireAny = jest.fn().mockResolvedValue(undefined);
    const notifications = { fireForMonitor: fireAny, fireForMonitorAccepted: fireAny } as unknown as NotificationsService;
    const crypto = { decrypt: (v: string) => v } as unknown as CryptoService;
    const status = { notifyMonitor: jest.fn().mockResolvedValue(undefined) };
    return { svc: new MonitorRunnerService(prisma, notifications, crypto, status as never), status };
  }

  it("emails subscribers on the first DOWN, not on a resend of a long DOWN", async () => {
    const first = build(httpMonitor());
    expect((await first.svc.runCheck("m3"))?.status).toBe("DOWN");
    expect(first.status.notifyMonitor).toHaveBeenCalledWith("m3", "DOWN");
    const resend = build(httpMonitor({ status: "DOWN", failCount: 1, downCount: 1 }));
    expect((await resend.svc.runCheck("m3"))?.important).toBe(true);
    expect(resend.status.notifyMonitor).not.toHaveBeenCalled();
  });
});

describe("MonitorRunnerService — a temperature sensor that stops reporting", () => {
  const tempMonitor = (over: Record<string, unknown> = {}) =>
    metricMonitor({ metric: "TEMP", target: "TEMP", thresholdPct: null, thresholdValue: 85, recoveryChecks: 2, createdAt: new Date(Date.now() - 86_400_000), ...over });
  function world(monitor: Record<string, unknown>, history: Array<Record<string, unknown>>) {
    const row = { ...monitor };
    const fire = jest.fn().mockResolvedValue([]);
    const prisma = withTx({
      monitor: {
        findUnique: jest.fn(async () => ({ ...row })),
        updateMany: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      metric: {
        // the newest row first; a `temp: { not: null }` filter (the last valid reading) skips rows without it
        findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
          const wantsTemp = !!(where.temp as { not?: unknown } | undefined) && (where.temp as { not?: unknown }).not === null;
          return history.find((h) => !wantsTemp || h.temp != null) ?? null;
        }),
      },
      heartbeat: { create: jest.fn().mockResolvedValue({}) },
    }) as unknown as PrismaService;
    const svc = new MonitorRunnerService(prisma, { fireForMonitor: fire, fireForMonitorAccepted: fire } as unknown as NotificationsService, { decrypt: (v: string) => v } as unknown as CryptoService);
    return { svc, row, fire, history };
  }
  const sample = (temp: number | null, ageMs = 5_000) => ({ cpu: 1, memUsed: 1, memTotal: 10, diskUsed: 1, diskTotal: 10, netRx: 0, netTx: 0, temp, ts: new Date(Date.now() - ageMs) });

  it("I1: an open 90 °C alarm is NOT closed by new rows without a temperature; the gap is reported with the last value", async () => {
    const w = world(tempMonitor({ status: "DOWN", failCount: 1, downCount: 1 }), []);
    w.history.unshift(sample(90, 120_000));
    w.history.unshift(sample(null));
    const a = await w.svc.runCheck("m1");
    w.history.unshift(sample(null, 1_000));
    const b = await w.svc.runCheck("m1");
    expect([a?.status, b?.status]).toEqual(["DOWN", "DOWN"]);
    expect(b?.msg).toMatch(/^TEMP data lost: last 90°C at /);
    expect(w.fire.mock.calls.filter((c) => c[1].status === "UP")).toHaveLength(0);
  });

  it("a host that never had a temperature sensor stays quiet (not reported, no alarm)", async () => {
    const w = world(tempMonitor({ status: "UP" }), [sample(null)]);
    const out = await w.svc.runCheck("m1");
    expect(out).toMatchObject({ status: "UP", msg: expect.stringContaining("not reported") });
    expect(w.fire).not.toHaveBeenCalled();
  });

  it("a sensor that was fine and then stops reporting alarms through the normal retries", async () => {
    const w = world(tempMonitor({ status: "UP", retries: 1 }), [sample(null), sample(60, 300_000)]);
    const first = await w.svc.runCheck("m1"); // first failure: retry
    const second = await w.svc.runCheck("m1"); // second: DOWN, alerted
    expect([first?.status, second?.status]).toEqual(["PENDING", "DOWN"]);
    expect(w.fire).toHaveBeenCalledWith("m1", expect.objectContaining({ status: "DOWN", resultMsg: expect.stringMatching(/^TEMP data lost: last 60°C/) }), undefined, expect.objectContaining({ alertKey: expect.any(String) }));
  });
});

/** JSON with object keys sorted: how jsonb compares two values. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

describe("MonitorRunnerService — recovery hysteresis (persisted across checks)", () => {
  const GOOD = { cpu: 1, memUsed: 1, memTotal: 10, diskUsed: 10, diskTotal: 100 };
  const BAD = { cpu: 1, memUsed: 1, memTotal: 10, diskUsed: 95, diskTotal: 100 };

  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setImmediate(r));
    if (!cond()) throw new Error("condition never became true");
  };

  /**
   * A stateful fake: every `update` is written back, so the next `runCheck` reads what the last one stored. The monitor is linked to
   * c1..c3; a fire that resolves writes one delivery row per channel it handed the alert to (status `deliverAs`, stamped with the
   * alert's key) and reports each to `onHanded`, like the real notifications service; a fire that rejects writes nothing.
   */
  function stateful(initial: Record<string, unknown>, alerting?: unknown) {
    const row: Record<string, unknown> = { ...initial };
    // every read is a new sample from the agent: a strictly later timestamp (two reads in the same millisecond are still two samples)
    let clock = Date.now() - 1000;
    const tick = () => new Date(++clock);
    const links = ["c1", "c2", "c3"];
    const deliveries: Array<{ alertKey?: string; channelId: string; status: string; attempts: number }> = [];
    const opts = { deliverAs: "SENT" };
    let sample: Record<string, unknown> = GOOD;
    const fire = jest.fn().mockResolvedValue([]); // fireForMonitorAccepted: the channels that could not take the alert
    const notifyMonitor = jest.fn().mockResolvedValue(undefined);
    /** When set, every metric read waits for the test to release it (a probe that is "in flight"). */
    const inflight: Array<{ kind: "u" | "d" | Record<string, unknown>; release: () => void }> = [];
    let hold = false;
    const prisma = withTx({
      monitor: {
        findUnique: jest.fn().mockImplementation(async () => ({ ...row })),
        update: jest.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => Object.assign(row, data)),
        // Compare-and-set: only writes when the row still has the status and counters the caller read.
        updateMany: jest.fn().mockImplementation(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          const { id: _id, ...expected } = where;
          // Prisma where semantics the runner relies on: an undefined key filters nothing, `{ equals }` compares a list or a JSON value
          // (jsonb equality: key order does not matter), and a column the fixture leaves out holds its schema default (enabled = true,
          // lists = [], everything else null).
          const holds = (k: string, v: unknown) =>
            v === undefined ||
            (v !== null && typeof v === "object" && "equals" in (v as object)
              ? canon(row[k] ?? []) === canon((v as { equals: unknown }).equals)
              : (row[k] ?? (k === "enabled" ? true : null)) === v);
          if (Object.entries(expected).some(([k, v]) => !holds(k, v))) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      metric: {
        findFirst: jest.fn().mockImplementation(async () => {
          if (!hold) return { ...sample, ts: tick() };
          const kind = plan.shift() ?? "u";
          return new Promise((resolve) =>
            inflight.push({ kind, release: () => resolve({ ...(kind === "u" ? GOOD : kind === "d" ? BAD : kind), ts: tick() }) }),
          );
        }),
      },
      heartbeat: { create: jest.fn().mockResolvedValue({}) },
      monitorChannel: { findMany: jest.fn(async () => links.map((channelId) => ({ channelId }))) },
      notificationDelivery: {
        findMany: jest.fn(async ({ where }: { where: { alertKey: string } }) => deliveries.filter((d) => d.alertKey === where.alertKey)),
      },
    }) as unknown as PrismaService;
    const fireAccepted = async (
      id: string,
      ctx: Record<string, unknown>,
      to: { only?: string[]; except?: string[] } | undefined,
      track?: { alertKey?: string; onHanded?: (c: string) => Promise<void> },
    ) => {
      const failed = ((await fire(id, ctx, to, track)) as string[] | undefined) ?? [];
      for (const c of links.filter((c) => (!to?.only || to.only.includes(c)) && !to?.except?.includes(c) && !failed.includes(c))) {
        deliveries.push({ alertKey: track?.alertKey, channelId: c, status: opts.deliverAs, attempts: opts.deliverAs === "PENDING" ? 0 : 1 });
        await track?.onHanded?.(c);
      }
      return failed;
    };
    const plan: Array<"u" | "d" | Record<string, unknown>> = []; // result of each held probe (or its exact sample), in the order the checks were begun
    let begun = 0;
    const crypto = { decrypt: (v: string) => v } as unknown as CryptoService;
    const svc = new MonitorRunnerService(prisma, { fireForMonitor: fire, fireForMonitorAccepted: fireAccepted } as unknown as NotificationsService, crypto, { notifyMonitor } as never, alerting as never);
    return {
      row,
      fire,
      deliveries,
      opts,
      notifyMonitor,
      prisma: prisma as unknown as { monitor: { updateMany: unknown }; heartbeat: { create: unknown } },
      svc,
      /** Starts a check whose probe stays in flight until `release()`; resolves when the check has finished. */
      /** How many probes are being held right now (a check whose metric read is in flight). */
      inFlight: () => inflight.length,
      /** Stop holding probes: every later metric read answers at once with `next`. */
      unhold(next: Record<string, unknown>) {
        hold = false;
        sample = next;
      },
      begin(kind: "u" | "d" | Record<string, unknown>, opts: { manual?: boolean } = {}) {
        hold = true;
        plan.push(kind);
        const index = begun++;
        const done = svc.runCheck("m1", opts);
        return {
          done,
          async release() {
            await until(() => inflight.length > index);
            inflight[index].release();
            return done;
          },
        };
      },
      async feed(seq: string) {
        const out: string[] = [];
        for (const c of seq) {
          sample = c === "u" ? GOOD : BAD;
          out.push((await svc.runCheck("m1"))!.status);
        }
        return out;
      },
    };
  }

  const monitor = (over: Record<string, unknown> = {}) => ({
    id: "m1", name: "disk-watch", type: "METRIC", target: "DISK", serverId: "s1", metric: "DISK", thresholdPct: 80,
    status: "UP", failCount: 0, downCount: 0, recoverCount: 0, retries: 0, resendEvery: 0, recoveryChecks: 2,
    createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000), ...over,
  });

  it("a flapping target (down, one good, down) sends exactly one DOWN and no recovered", async () => {
    const t = stateful(monitor());
    expect(await t.feed("dud")).toEqual(["DOWN", "DOWN", "DOWN"]);
    expect(t.fire).toHaveBeenCalledTimes(1);
    expect(t.fire).toHaveBeenCalledWith("m1", expect.objectContaining({ status: "DOWN" }), undefined, expect.objectContaining({ alertKey: expect.any(String) }));
    expect(t.notifyMonitor).toHaveBeenCalledTimes(1); // status-page subscribers get the DOWN edge only
  });

  it("recovery is announced once, on the second consecutive good check, and the counters are reset", async () => {
    const t = stateful(monitor());
    expect(await t.feed("duu")).toEqual(["DOWN", "DOWN", "UP"]);
    expect(t.fire.mock.calls.map((c) => c[1].status)).toEqual(["DOWN", "UP"]);
    expect(t.notifyMonitor.mock.calls.map((c) => c[1])).toEqual(["DOWN", "UP"]);
    expect(t.row).toMatchObject({ status: "UP", failCount: 0, downCount: 0, recoverCount: 0 });
  });

  it("the progress is stored on the monitor between checks and a failure resets it", async () => {
    const t = stateful(monitor({ recoveryChecks: 3 }));
    await t.feed("du");
    expect(t.row).toMatchObject({ status: "DOWN", recoverCount: 1 });
    await t.feed("u");
    expect(t.row.recoverCount).toBe(2);
    await t.feed("d");
    expect(t.row).toMatchObject({ status: "DOWN", recoverCount: 0 });
  });

  it("the same sample read by two checks counts once toward a recovery (a check faster than the agent reports)", async () => {
    const t = stateful(monitor({ status: "DOWN", failCount: 1, downCount: 1 }));
    const same = { ...GOOD, ts: new Date(Date.now() - 2000) };
    t.unhold(same);
    (t.prisma as unknown as { metric: { findFirst: jest.Mock } }).metric.findFirst.mockImplementation(async () => ({ ...same }));
    expect((await t.svc.runCheck("m1"))!.status).toBe("DOWN");
    expect(t.row).toMatchObject({ recoverCount: 1, lastSampleAt: same.ts });
    expect((await t.svc.runCheck("m1"))!.status).toBe("DOWN"); // no new evidence: still one good sample
    expect(t.row.recoverCount).toBe(1);
    expect(t.fire).not.toHaveBeenCalled();
    // an older row (out of order) is not new evidence either
    (t.prisma as unknown as { metric: { findFirst: jest.Mock } }).metric.findFirst.mockImplementation(async () => ({ ...GOOD, ts: new Date(same.ts.getTime() - 1000) }));
    await t.svc.runCheck("m1");
    expect(t.row.recoverCount).toBe(1);
    // the next real sample completes the recovery
    (t.prisma as unknown as { metric: { findFirst: jest.Mock } }).metric.findFirst.mockImplementation(async () => ({ ...GOOD, ts: new Date(same.ts.getTime() + 1000) }));
    expect((await t.svc.runCheck("m1"))!.status).toBe("UP");
    expect(t.fire).toHaveBeenCalledTimes(1);
  });

  it("recoveryChecks 1 recovers on the first good check, like before", async () => {
    const t = stateful(monitor({ recoveryChecks: 1 }));
    expect(await t.feed("du")).toEqual(["DOWN", "UP"]);
    expect(t.fire).toHaveBeenCalledTimes(2);
  });

  it("an existing DOWN monitor (migrated row: default 2, counter 0) needs two good checks", async () => {
    const t = stateful(monitor({ status: "DOWN", failCount: 3, downCount: 3 }));
    expect(await t.feed("uu")).toEqual(["DOWN", "UP"]);
    expect(t.fire).toHaveBeenCalledTimes(1);
  });

  describe("planned maintenance and outages somebody has taken", () => {
    /** The outage row in memory; `quiet` turns maintenance on and off. */
    const world = (over: Record<string, unknown> = {}) => {
      const state = { quiet: false, outage: null as null | { announced: boolean; told: string[]; ackedAt: Date | null } };
      const alerting = {
        silence: jest.fn(async () => (state.quiet ? { until: new Date(Date.now() + 60_000), title: "Upgrade" } : null)),
        outage: jest.fn(async () => state.outage),
        open: jest.fn(async (_tx: unknown, _id: string, o: { announced: boolean; told?: string[] }) => void (state.outage = { announced: o.announced, told: o.told ?? [], ackedAt: null })),
        close: jest.fn(async () => void (state.outage = null)),
        announced: jest.fn(async () => void (state.outage && (state.outage.announced = true))),
      };
      const t = stateful(monitor({ recoveryChecks: 1, ...over }), alerting);
      return { ...t, state, alerting, said: () => t.fire.mock.calls.map((c) => c[1].status), mailed: () => t.notifyMonitor.mock.calls.map((c) => c[1]) };
    };

    it("an outage inside maintenance that is over before it ends is told to nobody, but stays in the history", async () => {
      const t = world();
      t.state.quiet = true;
      expect(await t.feed("ddu")).toEqual(["DOWN", "DOWN", "UP"]);
      t.state.quiet = false;
      await t.feed("uu");
      expect([t.said(), t.mailed(), t.row.alertPending]).toEqual([[], [], Prisma.DbNull]);
      const beats = (t.prisma.heartbeat.create as jest.Mock).mock.calls.map((c) => [c[0].data.status, c[0].data.important]);
      expect(beats.slice(0, 3)).toEqual([["DOWN", true], ["DOWN", false], ["UP", true]]);
    });

    it("what is still down when maintenance ends is told then, once, to channels and subscribers", async () => {
      const t = world();
      t.state.quiet = true;
      await t.feed("dd");
      expect(t.row.alertPending).toMatchObject({ status: "DOWN", held: true });
      expect(t.state.outage).toMatchObject({ announced: false });
      t.state.quiet = false;
      await t.feed("dd");
      expect([t.said(), t.mailed()]).toEqual([["DOWN"], ["DOWN"]]);
      expect(t.state.outage).toMatchObject({ announced: true });
      await t.feed("u");
      expect([t.said(), t.mailed()]).toEqual([["DOWN", "UP"], ["DOWN", "UP"]]);
    });

    it("a first good answer after maintenance waits for the second one instead of telling an outage that is ending", async () => {
      const t = world({ recoveryChecks: 2 });
      t.state.quiet = true;
      await t.feed("d");
      t.state.quiet = false;
      expect(await t.feed("uu")).toEqual(["DOWN", "UP"]);
      expect(t.said()).toEqual([]);
    });

    it("an outage from before maintenance: its recovery waits for the end and goes where the outage went", async () => {
      const t = world();
      await t.feed("d");
      t.state.quiet = true;
      await t.feed("u");
      expect(t.said()).toEqual(["DOWN"]);
      t.state.quiet = false;
      await t.feed("u");
      expect(t.said()).toEqual(["DOWN", "UP"]);
      expect(t.fire.mock.calls[1][2]).toEqual({ only: ["c1", "c2", "c3"] });
    });

    it("down before, up and down again inside, up after: the channels hear of the end of the outage they know", async () => {
      const t = world();
      await t.feed("d");
      t.state.quiet = true;
      await t.feed("udu");
      expect(t.said()).toEqual(["DOWN"]);
      t.state.quiet = false;
      await t.feed("u");
      expect(t.said()).toEqual(["DOWN", "UP"]);
    });

    it("no reminder during maintenance, and none once somebody has taken the outage; the recovery is still told", async () => {
      const t = world({ resendEvery: 1 });
      await t.feed("dd");
      expect(t.said()).toEqual(["DOWN", "DOWN"]);
      t.state.quiet = true;
      await t.feed("dd");
      t.state.quiet = false;
      t.state.outage!.ackedAt = new Date();
      await t.feed("dd");
      expect(t.said()).toEqual(["DOWN", "DOWN"]);
      await t.feed("u");
      expect(t.said()).toEqual(["DOWN", "DOWN", "UP"]);
    });

    it("a reminder that falls due before the held alert was sent does not take its place", async () => {
      const t = world({ resendEvery: 1 });
      t.state.quiet = true;
      await t.feed("d");
      t.state.quiet = false;
      await t.feed("d");
      expect(t.said()).toEqual(["DOWN"]);
      expect(t.alerting.announced).toHaveBeenCalledTimes(1);
    });

    it("the recovery goes to the channels the outage was escalated to as well", async () => {
      const t = world();
      await t.feed("d");
      t.state.outage!.told = ["boss"];
      await t.feed("u");
      expect(t.fire.mock.calls[1][2]).toEqual({ only: ["c1", "c2", "c3", "boss"], further: ["boss"] });
      expect(t.state.outage).toBeNull();
    });

    it("when maintenance cannot be looked up the alert goes out", async () => {
      const t = world();
      t.alerting.silence.mockRejectedValue(new Error("database is away"));
      await t.feed("d");
      expect(t.said()).toEqual(["DOWN"]);
    });

    it("a healthy monitor asks for nothing", async () => {
      const t = world();
      await t.feed("uuu");
      expect(t.alerting.silence).not.toHaveBeenCalled();
    });
  });

  describe("overlapping checks (a manual check while a scheduled one is in flight)", () => {
    it("a good check that finishes after a later failure cannot announce a recovery", async () => {
      const t = stateful(monitor({ status: "DOWN", failCount: 1, downCount: 1, recoverCount: 1 }));
      const scheduled = t.begin("u"); // read recoverCount=1, probe in flight
      const manual = t.begin("d", { manual: true });
      await manual.release(); // the failure lands first: the streak restarts
      expect(t.row).toMatchObject({ status: "DOWN", recoverCount: 0 });
      const late = await scheduled.release(); // the stale good check finishes last
      expect(late?.status).toBe("DOWN");
      expect(t.row).toMatchObject({ status: "DOWN", recoverCount: 1 });
      expect(t.fire).not.toHaveBeenCalled();
      expect(t.notifyMonitor).not.toHaveBeenCalled();
    });

    it("two overlapping good checks announce the recovery once", async () => {
      const t = stateful(monitor({ status: "DOWN", failCount: 1, downCount: 1, recoverCount: 1 }));
      const a = t.begin("u");
      const b = t.begin("u", { manual: true });
      await a.release();
      await b.release();
      expect(t.row).toMatchObject({ status: "UP", recoverCount: 0 });
      expect(t.fire.mock.calls.map((c) => c[1].status)).toEqual(["UP"]);
      expect(t.notifyMonitor.mock.calls.map((c) => c[1])).toEqual(["UP"]);
    });

    it("two overlapping failures announce DOWN once, with the status-page email compared to the fresh previous state", async () => {
      const t = stateful(monitor({ status: "UP" }));
      const a = t.begin("d");
      const b = t.begin("d", { manual: true });
      await a.release();
      await b.release();
      expect(t.fire.mock.calls.map((c) => c[1].status)).toEqual(["DOWN"]);
      expect(t.notifyMonitor.mock.calls.map((c) => c[1])).toEqual(["DOWN"]);
    });

    it("a threshold edited while the probe is in flight applies at commit time", async () => {
      const t = stateful(monitor({ status: "DOWN", failCount: 1, downCount: 1, recoverCount: 1, recoveryChecks: 2 }));
      const probe = t.begin("u");
      t.row.recoveryChecks = 5; // the operator raises it while the probe runs
      const out = await probe.release();
      expect(out?.status).toBe("DOWN"); // 2 of 5, not the 2 of 2 the stale snapshot had
      expect(t.row).toMatchObject({ status: "DOWN", recoverCount: 2 });
      expect(t.fire).not.toHaveBeenCalled();
    });

    it("R11: an outage alert a channel could not take is kept with the state and sent again by the next check, to that channel only", async () => {
      const t = stateful(monitor({ status: "UP", recoveryChecks: 1 }));
      t.fire.mockResolvedValueOnce(["c1"]); // the first DOWN reached every channel but c1
      expect(await t.feed("d")).toEqual(["DOWN"]);
      expect(t.row.alertPending).toMatchObject({ status: "DOWN", channels: ["c1"] });
      t.fire.mockResolvedValueOnce([]); // the next check: c1 takes it now
      expect(await t.feed("d")).toEqual(["DOWN"]);
      expect(t.fire).toHaveBeenCalledTimes(2);
      expect(t.fire.mock.calls[1][2]).toEqual({ only: ["c1"] });
      expect(t.fire.mock.calls[1][1]).toMatchObject({ status: "DOWN" });
      expect(t.row.alertPending).toBe(Prisma.DbNull); // cleared
      await t.feed("d");
      expect(t.fire).toHaveBeenCalledTimes(2); // nothing left to resend
    });

    it("R11: when the fire itself fails the whole alert is retried by the next check; a channel that never got the outage gets no recovery", async () => {
      const t = stateful(monitor({ status: "UP", recoveryChecks: 1 }));
      t.fire.mockRejectedValueOnce(new Error("db down"));
      await t.feed("d");
      expect(t.row.alertPending).toMatchObject({ status: "DOWN", channels: null });
      t.fire.mockResolvedValueOnce(["c2"]); // retry to all: c2 still cannot take it
      await t.feed("d");
      expect(t.fire.mock.calls[1][2]).toEqual({ only: ["c1", "c2", "c3"] }); // every linked channel: none has it
      expect(t.row.alertPending).toMatchObject({ status: "DOWN", channels: ["c2"] });
      t.fire.mockResolvedValueOnce([]);
      expect(await t.feed("u")).toEqual(["UP"]);
      expect(t.fire.mock.calls[2][1]).toMatchObject({ status: "UP" });
      expect(t.fire.mock.calls[2][2]).toEqual({ only: ["c1", "c3"] }); // every channel but c2, which never got the outage
    });

    it("an outage alert that reached no channel at all is closed without a recovery (and the marker is cleared)", async () => {
      const t = stateful(monitor({ status: "UP", recoveryChecks: 1 }));
      t.fire.mockRejectedValueOnce(new Error("db down")); // the outage fire fails: nobody was told
      await t.feed("d");
      expect(t.row.alertPending).toMatchObject({ status: "DOWN", channels: null });
      expect((t.row.alertPending as { owner?: string }).owner).toBeUndefined(); // released for the next check, not held
      expect(await t.feed("u")).toEqual(["UP"]);
      expect(t.fire.mock.calls.filter((c) => c[1].status === "UP")).toHaveLength(0);
      expect(t.row.alertPending).toBe(Prisma.DbNull);
      expect(t.notifyMonitor.mock.calls.map((c) => c[1])).toEqual(["DOWN", "UP"]); // status-page subscribers are a separate path
    });

    it("R11: a check overlapping the one still handing the outage alert over does not send it a second time", async () => {
      const t = stateful(monitor({ status: "UP", recoveryChecks: 2 }));
      let handOver: (failed: string[]) => void = () => undefined;
      t.fire.mockImplementationOnce(() => new Promise<string[]>((r) => (handOver = r)));
      t.unhold(BAD);
      const first = t.svc.runCheck("m1");
      await until(() => t.fire.mock.calls.length === 1);
      expect(t.row.alertPending).toMatchObject({ status: "DOWN", channels: null, owner: expect.any(String), until: expect.any(String) });
      await t.svc.runCheck("m1"); // "check now" while the first fire is in flight
      expect(t.fire).toHaveBeenCalledTimes(1);
      handOver([]);
      await first;
      expect(t.fire.mock.calls.filter((c) => c[1].status === "DOWN")).toHaveLength(1);
      expect(t.row.alertPending).toBe(Prisma.DbNull);
    });

    it("R11 (M15): two checks retrying the same pending alert at once send it once: the claim decides", async () => {
      const pending = { status: "DOWN", channels: ["c1"], at: "2026-12-14T00:00:00.000Z" };
      const t = stateful(monitor({ status: "DOWN", failCount: 1, downCount: 1, alertPending: pending }));
      const retry = (t.svc as unknown as { retryPending(id: string, p: unknown, s: string, ctx: unknown): Promise<void> }).retryPending.bind(t.svc);
      await Promise.all([retry("m1", { ...pending }, "DOWN", { status: "DOWN" }), retry("m1", { ...pending }, "DOWN", { status: "DOWN" })]);
      expect(t.fire).toHaveBeenCalledTimes(1);
      expect(t.fire.mock.calls[0][2]).toEqual({ only: ["c1"] });
      expect(t.row.alertPending).toBe(Prisma.DbNull);
    });

    it("R11: a claim that ran out (the hub stopped mid-fire) is taken over by the next check; a live claim is left alone", async () => {
      const at = "2026-12-14T00:00:00.000Z";
      const live = stateful(monitor({ status: "DOWN", failCount: 1, downCount: 1, alertPending: { status: "DOWN", channels: null, at, owner: "other", until: new Date(Date.now() + 60_000).toISOString() } }));
      live.unhold(BAD);
      await live.svc.runCheck("m1");
      expect(live.fire).not.toHaveBeenCalled();
      expect(live.row.alertPending).toMatchObject({ owner: "other" });
      const dead = stateful(monitor({ status: "DOWN", failCount: 1, downCount: 1, alertPending: { status: "DOWN", channels: null, at, owner: "gone", until: new Date(Date.now() - 1000).toISOString() } }));
      dead.unhold(BAD);
      await dead.svc.runCheck("m1");
      expect(dead.fire).toHaveBeenCalledTimes(1);
      expect(dead.fire.mock.calls[0][2]).toBeUndefined(); // every channel: none confirmed (a marker without an alert id)
      expect(dead.row.alertPending).toBe(Prisma.DbNull);
    });

    it("R11: a recovery whose fire failed is retried without the channels its outage never reached", async () => {
      const t = stateful(monitor({ status: "UP", recoveryChecks: 1 }));
      t.fire.mockResolvedValueOnce(["c2"]); // the outage reached every channel but c2
      await t.feed("d");
      t.fire.mockResolvedValueOnce(["c2"]); // the retry: c2 still cannot take it
      await t.feed("d");
      t.fire.mockRejectedValueOnce(new Error("db down")); // the recovery fire fails as a whole
      expect(await t.feed("u")).toEqual(["UP"]);
      expect(t.row.alertPending).toMatchObject({ status: "UP", channels: ["c1", "c3"] });
      t.fire.mockResolvedValueOnce([]);
      await t.feed("u");
      expect(t.fire.mock.calls[3][1]).toMatchObject({ status: "UP" });
      expect(t.fire.mock.calls[3][2]).toEqual({ only: ["c1", "c3"] });
      expect(t.row.alertPending).toBe(Prisma.DbNull);
    });

    describe("T7: where the outage alert really went is read from its delivery rows", () => {
      const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
      const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();
      const ups = (t: { fire: jest.Mock }) => t.fire.mock.calls.filter((c) => c[1].status === "UP");
      const outage = (over: Record<string, unknown>) => ({ status: "DOWN", channels: null, at: ago(60_000), id: "o1", ...over });
      const down = (alertPending: Record<string, unknown>) => monitor({ status: "DOWN", failCount: 1, downCount: 1, recoveryChecks: 1, alertPending });

      it("the hub stopped right after writing the outage (its claim still holds, no row yet): the recovery waits, then closes silently when nothing was sent", async () => {
        const t = stateful(down(outage({ owner: "stopped-hub", until: ahead(4 * 60_000) })));
        expect(await t.feed("u")).toEqual(["UP"]);
        expect(ups(t)).toHaveLength(0); // not to every channel: nobody is known to have the outage
        expect(t.row.alertPending).toMatchObject({ status: "UP", channels: [], waiting: ["c1", "c2", "c3"], after: { id: "o1" } });
        (t.row.alertPending as { after: { until: string } }).after.until = ago(1000); // the stopped hub's claim runs out, no row was written
        await t.feed("u");
        expect(ups(t)).toHaveLength(0);
        expect(t.row.alertPending).toBe(Prisma.DbNull);
      });

      it("a hub that stopped mid-fire: the recovery goes where the outage was SENT, waits for the queued one and skips the one it never reached", async () => {
        const t = stateful(down(outage({ owner: "stopped-hub", until: ago(1000) })));
        t.deliveries.push({ alertKey: "o1", channelId: "c1", status: "SENT", attempts: 1 }, { alertKey: "o1", channelId: "c2", status: "PENDING", attempts: 0 });
        expect(await t.feed("u")).toEqual(["UP"]);
        expect(ups(t).map((c) => c[2])).toEqual([{ only: ["c1"] }]);
        expect(t.row.alertPending).toMatchObject({ status: "UP", channels: [], waiting: ["c2"] });
        await t.feed("u"); // c2's outage still queued: nothing to send, nothing rewritten
        expect(ups(t)).toHaveLength(1);
        t.deliveries[1].status = "SENT"; // the queue delivers c2's outage
        await t.feed("u");
        expect(ups(t).map((c) => c[2])).toEqual([{ only: ["c1"] }, { only: ["c2"] }]);
        expect(t.row.alertPending).toBe(Prisma.DbNull);
      });

      it("a queued outage the queue gave up on (DEAD) gets no recovery; one never queued (FAILED, no attempt) neither", async () => {
        const t = stateful(down(outage({ channels: ["c3"] })));
        t.deliveries.push({ alertKey: "o1", channelId: "c1", status: "FAILED", attempts: 2 }, { alertKey: "o1", channelId: "c2", status: "SENT", attempts: 1 }, { alertKey: "o1", channelId: "c3", status: "FAILED", attempts: 0 });
        await t.feed("u");
        expect(ups(t).map((c) => c[2])).toEqual([{ only: ["c2"] }]);
        expect(t.row.alertPending).toMatchObject({ waiting: ["c1"] });
        t.deliveries[0].status = "DEAD";
        await t.feed("u");
        expect(ups(t)).toHaveLength(1);
        expect(t.row.alertPending).toBe(Prisma.DbNull);
      });

      it("an outage handed to every channel (its marker cleared) still decides where the recovery goes: never to a channel the queue gave up on", async () => {
        const t = stateful(monitor({ status: "UP", recoveryChecks: 1 }));
        t.opts.deliverAs = "PENDING"; // handed to every channel, still queued
        expect(await t.feed("d")).toEqual(["DOWN"]);
        expect(t.row.alertPending).toBe(Prisma.DbNull); // nothing owed any more: the marker is gone
        const outageId = t.deliveries[0].alertKey;
        // the queue delivers c1 and c3, and gives up on c2
        for (const d of t.deliveries) d.status = d.channelId === "c2" ? "DEAD" : "SENT";
        expect(await t.feed("u")).toEqual(["UP"]);
        expect(ups(t).map((c) => c[2])).toEqual([{ only: ["c1", "c3"] }]);
        expect(t.deliveries.filter((d) => d.alertKey !== outageId).map((d) => d.channelId).sort()).toEqual(["c1", "c3"]);
      });

      it("a channel linked during the outage gets no recovery for an outage it never saw", async () => {
        const t = stateful(monitor({ status: "UP", recoveryChecks: 1 }));
        await t.feed("d");
        expect(t.row.alertPending).toBe(Prisma.DbNull);
        (t.prisma as unknown as { monitorChannel: { findMany: jest.Mock } }).monitorChannel.findMany.mockResolvedValue([{ channelId: "c1" }, { channelId: "c2" }, { channelId: "c3" }, { channelId: "c4" }]);
        await t.feed("u");
        expect(ups(t).map((c) => c[2])).toEqual([{ only: ["c1", "c2", "c3"] }]);
      });

      it("the outage it follows is forgotten once recovered: the next outage's recovery follows the next outage", async () => {
        const t = stateful(monitor({ status: "UP", recoveryChecks: 1 }));
        await t.feed("du");
        t.fire.mockResolvedValueOnce(["c3"]).mockResolvedValueOnce(["c3"]); // the second outage cannot reach c3 (fire and its retry)
        await t.feed("dd");
        await t.feed("u");
        expect(ups(t).map((c) => c[2])).toEqual([{ only: ["c1", "c2", "c3"] }, { only: ["c1", "c2"] }]);
      });

      it("a check still handing the outage over (live claim): the recovery goes now only where it was SENT; the rest follow once their outage is", async () => {
        const t = stateful(down(outage({ owner: "live-check", until: ahead(60_000) })));
        t.deliveries.push({ alertKey: "o1", channelId: "c1", status: "SENT", attempts: 1 });
        await t.feed("u");
        expect(ups(t).map((c) => c[2])).toEqual([{ only: ["c1"] }]);
        expect(t.row.alertPending).toMatchObject({ waiting: ["c2", "c3"] });
        t.deliveries.push({ alertKey: "o1", channelId: "c2", status: "SENT", attempts: 1 }); // the live check reached c2, then finished
        (t.row.alertPending as { after: { until: string } }).after.until = ago(1000);
        await t.feed("u");
        expect(ups(t).map((c) => c[2])).toEqual([{ only: ["c1"] }, { only: ["c2"] }]);
        expect(t.row.alertPending).toBe(Prisma.DbNull);
      });

      it("an outage still unknown after RECOVERY_WAIT_MS is counted as not reached: its recovery is dropped", async () => {
        const t = stateful(monitor({ status: "UP", alertPending: { status: "UP", channels: [], at: ago(RECOVERY_WAIT_MS + 1000), id: "r1", after: { id: "o1" }, waiting: ["c2"] } }));
        t.deliveries.push({ alertKey: "o1", channelId: "c2", status: "PENDING", attempts: 0 });
        await t.feed("u");
        expect(ups(t)).toHaveLength(0);
        expect(t.row.alertPending).toBe(Prisma.DbNull);
      });

      it("each channel handed the outage is recorded on the marker as it goes; a channel handed without a row (held for a summary) gets the recovery", async () => {
        const t = stateful(monitor({ status: "UP", recoveryChecks: 1 }));
        t.fire.mockImplementationOnce(async (_id: string, _ctx: unknown, _to: unknown, track: { alertKey: string; onHanded(c: string): Promise<void> }) => {
          await track.onHanded("c1"); // held by c1's quiet hours: no delivery row
          return new Promise(() => undefined); // the hub stops here
        });
        t.unhold(BAD);
        void t.svc.runCheck("m1");
        await until(() => !!(t.row.alertPending as { handed?: string[] } | undefined)?.handed);
        const marker = t.row.alertPending as { id: string; handed: string[]; until: string };
        expect(marker.handed).toEqual(["c1"]);
        expect(t.fire.mock.calls[0][3]).toMatchObject({ alertKey: marker.id }); // the rows of this alert carry its id
        marker.until = ago(1000); // the stopped hub's claim runs out
        expect(await t.feed("u")).toEqual(["UP"]);
        expect(ups(t).map((c) => c[2])).toEqual([{ only: ["c1"] }]);
      });

      it("an outage retried after the hub stopped mid-fire goes only to the channels that do not have it yet", async () => {
        const t = stateful(down(outage({ owner: "stopped-hub", until: ago(1000), handed: ["c1"] })));
        t.deliveries.push({ alertKey: "o1", channelId: "c2", status: "SENT", attempts: 1 });
        await t.feed("d");
        expect(t.fire.mock.calls.map((c) => [c[1].status, c[2]])).toEqual([["DOWN", { only: ["c3"] }]]);
        expect(t.fire.mock.calls[0][3]).toMatchObject({ alertKey: "o1" }); // the same alert: its new row joins the old ones
        expect(t.row.alertPending).toBe(Prisma.DbNull);
      });
    });

    it("R10: a scheduled probe of a monitor paused while the probe was in flight records nothing and alerts nobody", async () => {
      const t = stateful(monitor({ status: "UP" }));
      const check = t.begin("d");
      await until(() => t.inFlight() > 0);
      t.row.enabled = false; // paused while the probe reads the metric
      const out = await check.release();
      expect(out).toBeNull();
      expect(t.row).toMatchObject({ status: "UP", failCount: 0 });
      expect(t.prisma.heartbeat.create).not.toHaveBeenCalled();
      expect(t.fire).not.toHaveBeenCalled();
      expect(t.notifyMonitor).not.toHaveBeenCalled();
    });

    it("R10: a manual check of a paused monitor is still recorded (the explicit check-now path is kept)", async () => {
      const t = stateful(monitor({ status: "UP", enabled: false }));
      const check = t.begin("d", { manual: true });
      const out = await check.release();
      expect(out?.status).toBe("DOWN");
      expect(t.prisma.heartbeat.create).toHaveBeenCalledTimes(1);
    });

    it("M02/M03: a limit edited while the probe was in flight discards that verdict and judges once more against the new limit", async () => {
      // 85 % disk: DOWN against the old 80 % limit, healthy against the new 90 % one.
      const at85 = { cpu: 1, memUsed: 1, memTotal: 10, diskUsed: 85, diskTotal: 100 };
      const t = stateful(monitor({ status: "UP", thresholdPct: 80 }));
      const check = t.begin(at85);
      await until(() => t.inFlight() > 0); // the probe has read the monitor (80 %) and its metric read is in flight
      t.row.thresholdPct = 90; // the edit lands between the probe's read of the monitor and its write
      t.unhold(at85); // the re-run's own read answers at once, still 85 %
      const out = await check.release();
      expect(out?.status).toBe("UP");
      expect(t.row).toMatchObject({ status: "UP", thresholdPct: 90 });
      expect(t.fire).not.toHaveBeenCalled();
      expect(t.notifyMonitor).not.toHaveBeenCalled();
    });

    it("re-reads and recomputes when the compare-and-set loses, and gives up (writing nothing) after 5 attempts", async () => {
      const t = stateful(monitor({ status: "DOWN", failCount: 1, downCount: 1, recoverCount: 1 }));
      const cas = t.prisma.monitor.updateMany as jest.Mock;
      cas.mockImplementationOnce(async () => ({ count: 0 })).mockImplementationOnce(async () => ({ count: 0 }));
      const out = await t.svc.runCheck("m1");
      expect(out?.status).toBe("UP"); // third attempt wins
      // the state compare-and-set ran three times (the alert bookkeeping that follows is a separate write)
      expect(cas.mock.calls.filter((c) => (c[0] as { data: { status?: string } }).data.status !== undefined)).toHaveLength(3);
      expect(t.fire).toHaveBeenCalledTimes(1);

      const lost = stateful(monitor({ status: "DOWN", failCount: 1, downCount: 1, recoverCount: 1 }));
      (lost.prisma.monitor.updateMany as jest.Mock).mockImplementation(async () => ({ count: 0 }));
      await expect(lost.svc.runCheck("m1")).rejects.toThrow(/concurrent/);
      expect(lost.prisma.monitor.updateMany).toHaveBeenCalledTimes(5);
      expect(lost.prisma.heartbeat.create).not.toHaveBeenCalled();
      expect(lost.fire).not.toHaveBeenCalled();
    });
  });
});


describe("MonitorRunnerService: a monitor that servers check too", () => {
  const http = { ...metricMonitor(), type: "HTTP", target: "https://shop.example.com/", metric: null, thresholdPct: null, serverId: null, status: "UP", intervalSec: 30, timeoutMs: 1000, upsideDown: false, enabled: true };
  const point = (state: string) => ({ serverId: "s", state, reason: state === "unknown" ? "offline" : null, ms: 5, msg: state === "up" ? "HTTP 200" : "timeout" });
  const real = checkers.HTTP;
  afterEach(() => void (checkers.HTTP = real!));

  const run = async (hubSees: boolean, seen: string[], over: object = {}) => {
    checkers.HTTP = async () => ({ up: hubSees, ms: 1, msg: hubSees ? "HTTP 200" : "timeout" });
    const row = { ...http, ...over };
    const prisma = withTx({
      monitor: { findUnique: jest.fn().mockResolvedValue(row), update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      heartbeat: { create: jest.fn().mockResolvedValue({}) },
    }) as unknown as PrismaService;
    const fire = jest.fn().mockResolvedValue([]);
    const points = { look: jest.fn(async (_m: unknown, own: Promise<unknown>) => ({ own: await own, points: seen.map(point) })) };
    const svc = new MonitorRunnerService(prisma, { fireForMonitor: fire, fireForMonitorAccepted: fire } as never, { decrypt: (v: string) => v } as never, undefined, undefined, points as never);
    return (await svc.runCheck("m1"))!;
  };

  it("is down when more than half of the places say so", async () => {
    expect((await run(false, ["up", "up"])).status).toBe("UP");
    expect(await run(false, ["down", "up"])).toMatchObject({ status: "DOWN", msg: "timeout (down from 2 of 3 places)" });
  });

  it("does not go down because its servers went offline", async () => {
    expect((await run(true, ["unknown", "unknown", "unknown"])).status).toBe("UP");
  });

  it("turns every vote of an upside-down monitor", async () => {
    expect((await run(false, ["down", "down"], { upsideDown: true })).status).toBe("UP");
    expect((await run(true, ["up", "unknown"], { upsideDown: true })).status).toBe("DOWN");
  });
});
