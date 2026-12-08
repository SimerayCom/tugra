import { MonitorRunnerService } from "./runner.service";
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
  const notifications = { fireForMonitor: fire } as unknown as NotificationsService;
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
    expect(fire).toHaveBeenCalledWith("m2", expect.objectContaining({ status: "DOWN" }));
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
    const notifications = { fireForMonitor: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService;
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

describe("MonitorRunnerService — recovery hysteresis (persisted across checks)", () => {
  const GOOD = { cpu: 1, memUsed: 1, memTotal: 10, diskUsed: 10, diskTotal: 100 };
  const BAD = { cpu: 1, memUsed: 1, memTotal: 10, diskUsed: 95, diskTotal: 100 };

  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setImmediate(r));
    if (!cond()) throw new Error("condition never became true");
  };

  /** A stateful fake: every `update` is written back, so the next `runCheck` reads what the last one stored. */
  function stateful(initial: Record<string, unknown>) {
    const row = { ...initial };
    let sample: Record<string, unknown> = GOOD;
    const fire = jest.fn().mockResolvedValue(undefined);
    const notifyMonitor = jest.fn().mockResolvedValue(undefined);
    /** When set, every metric read waits for the test to release it (a probe that is "in flight"). */
    const inflight: Array<{ kind: "u" | "d"; release: () => void }> = [];
    let hold = false;
    const prisma = withTx({
      monitor: {
        findUnique: jest.fn().mockImplementation(async () => ({ ...row })),
        update: jest.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => Object.assign(row, data)),
        // Compare-and-set: only writes when the row still has the status and counters the caller read.
        updateMany: jest.fn().mockImplementation(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          const { id: _id, ...expected } = where;
          if (Object.entries(expected).some(([k, v]) => row[k] !== v)) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      metric: {
        findFirst: jest.fn().mockImplementation(async () => {
          if (!hold) return { ...sample, ts: new Date() };
          const kind = plan.shift() ?? "u";
          return new Promise((resolve) =>
            inflight.push({ kind, release: () => resolve({ ...(kind === "u" ? GOOD : BAD), ts: new Date() }) }),
          );
        }),
      },
      heartbeat: { create: jest.fn().mockResolvedValue({}) },
    }) as unknown as PrismaService;
    const plan: Array<"u" | "d"> = []; // result of each held probe, in the order the checks were begun
    let begun = 0;
    const crypto = { decrypt: (v: string) => v } as unknown as CryptoService;
    const svc = new MonitorRunnerService(prisma, { fireForMonitor: fire } as unknown as NotificationsService, crypto, { notifyMonitor } as never);
    return {
      row,
      fire,
      notifyMonitor,
      prisma: prisma as unknown as { monitor: { updateMany: unknown }; heartbeat: { create: unknown } },
      svc,
      /** Starts a check whose probe stays in flight until `release()`; resolves when the check has finished. */
      begin(kind: "u" | "d", opts: { manual?: boolean } = {}) {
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
    expect(t.fire).toHaveBeenCalledWith("m1", expect.objectContaining({ status: "DOWN" }));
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

    it("re-reads and recomputes when the compare-and-set loses, and gives up (writing nothing) after 5 attempts", async () => {
      const t = stateful(monitor({ status: "DOWN", failCount: 1, downCount: 1, recoverCount: 1 }));
      const cas = t.prisma.monitor.updateMany as jest.Mock;
      cas.mockImplementationOnce(async () => ({ count: 0 })).mockImplementationOnce(async () => ({ count: 0 }));
      const out = await t.svc.runCheck("m1");
      expect(out?.status).toBe("UP"); // third attempt wins
      expect(cas).toHaveBeenCalledTimes(3);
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

