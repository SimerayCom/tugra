import { MonitorRunnerService } from "./runner.service";
import { PrismaService } from "../prisma/prisma.service";
import { NotificationsService } from "../notifications/notifications.service";
import { CryptoService } from "../crypto/crypto.service";

function make(monitor: Record<string, unknown>, latestMetric: Record<string, unknown> | null) {
  const fire = jest.fn().mockResolvedValue(undefined);
  const prisma = {
    monitor: {
      findUnique: jest.fn().mockResolvedValue(monitor),
      update: jest.fn().mockResolvedValue({}),
    },
    metric: { findFirst: jest.fn().mockResolvedValue(latestMetric) },
    heartbeat: { create: jest.fn().mockResolvedValue({}) },
  } as unknown as PrismaService;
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
    const prisma = {
      monitor: { findUnique: jest.fn().mockResolvedValue(monitor), update: jest.fn().mockResolvedValue({}) },
      heartbeat: { create: jest.fn().mockResolvedValue({}) },
    } as unknown as PrismaService;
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

  /** A stateful fake: every `update` is written back, so the next `runCheck` reads what the last one stored. */
  function stateful(initial: Record<string, unknown>) {
    const row = { ...initial };
    let sample: Record<string, unknown> = GOOD;
    const fire = jest.fn().mockResolvedValue(undefined);
    const notifyMonitor = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      monitor: {
        findUnique: jest.fn().mockImplementation(async () => ({ ...row })),
        update: jest.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => Object.assign(row, data)),
      },
      metric: { findFirst: jest.fn().mockImplementation(async () => ({ ...sample, ts: new Date() })) },
      heartbeat: { create: jest.fn().mockResolvedValue({}) },
    } as unknown as PrismaService;
    const crypto = { decrypt: (v: string) => v } as unknown as CryptoService;
    const svc = new MonitorRunnerService(prisma, { fireForMonitor: fire } as unknown as NotificationsService, crypto, { notifyMonitor } as never);
    return {
      row,
      fire,
      notifyMonitor,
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
});
