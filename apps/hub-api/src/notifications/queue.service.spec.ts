// Keep the SSRF validators real; only stub the HTTP transport that providers ultimately call.
jest.mock("./safe-url", () => ({ ...jest.requireActual("./safe-url"), safeSend: jest.fn() }));

import { ConfigService } from "@nestjs/config";
import { BUSY_GAVE_UP, DeliveryBusyError, MAX_BUSY_ROUNDS, NotificationQueueService, SEND_CLAIM_MS, sanitizeError } from "./queue.service";
import { NotifI18nService } from "./notif-i18n.service";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { RedisService } from "../redis/redis.service";
import { safeSend } from "./safe-url";
import type { NotificationEvent } from "./event";

const mockSend = safeSend as jest.Mock;
const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
const crypto = {
  encrypt: (s: string) => `enc(${s})`,
  decrypt: (s: string) => s.replace(/^enc\(/, "").replace(/\)$/, ""),
} as unknown as CryptoService;
// Default config returns a non-numeric webBaseUrl for every key → Number(NOTIFY_DEDUPE_WINDOW_SEC) is NaN
// → dedupe disabled, so the existing tests are unaffected without touching them.
const config = { get: () => "https://web.test" } as unknown as ConfigService;
// A config with a real dedupe window (60s) for the throttle tests.
const dedupeConfig = { get: (k: string) => (k === "NOTIFY_DEDUPE_WINDOW_SEC" ? 60 : "https://web.test") } as unknown as ConfigService;
// Redis stub whose firstInWindow is a no-op (never consulted when dedupe is disabled).
const noRedis = { firstInWindow: jest.fn().mockResolvedValue(true) } as unknown as RedisService;

// In-memory dedupe backend with an advanceable clock — mirrors SET NX EX semantics without a real Redis.
function fakeRedis() {
  const store = new Map<string, number>();
  const clock = { now: 0 };
  const svc = {
    firstInWindow: jest.fn(async (key: string, ttl: number) => {
      const exp = store.get(key);
      if (exp != null && exp > clock.now) return false;
      store.set(key, clock.now + ttl);
      return true;
    }),
    // the held repeat is recorded for its later summary (a working Redis); a failed write would send the alert instead
    ledgerAdd: jest.fn().mockResolvedValue(1),
    incr: jest.fn().mockResolvedValue(1),
  } as unknown as RedisService;
  return { svc, advance: (s: number) => { clock.now += s; } };
}

const EVENT: NotificationEvent = { type: "deploy_failed", teamId: "t1", ctx: { appName: "blog", appId: "app1" } };
const webhookChannel = { id: "c1", type: "webhook", configEnc: `enc(${JSON.stringify({ url: "https://hook" })})` };

function make(prisma: Partial<PrismaService>, redis: RedisService = noRedis, cfg: ConfigService = config) {
  return new NotificationQueueService(prisma as PrismaService, crypto, audit, cfg, new NotifI18nService(), redis, {} as never);
}
const createsOf = (prisma: PrismaService) => (prisma.notificationDelivery.create as jest.Mock).mock.calls.length;
// handleFailed is private (the real worker wires it); invoke it directly in the unit test.
const callFailed = (svc: NotificationQueueService, job: unknown, err: Error): Promise<void> =>
  (svc as unknown as { handleFailed(j: unknown, e: Error): Promise<void> }).handleFailed(job, err);
const updateManyOf = (prisma: PrismaService) => prisma.notificationDelivery.updateMany as jest.Mock;
function prismaMock(over: Record<string, unknown> = {}) {
  return {
    notificationDelivery: {
      create: jest.fn().mockResolvedValue({ id: "d1" }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    notificationChannel: { findUnique: jest.fn().mockResolvedValue(webhookChannel) },
    ...over,
  } as unknown as PrismaService;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSend.mockResolvedValue(undefined);
});

describe("NotificationQueueService — inline (test-mode) delivery", () => {
  it("enqueue snapshots a PENDING delivery then marks SENT on success", async () => {
    const prisma = prismaMock();
    await make(prisma).enqueue("c1", EVENT);
    const create = (prisma.notificationDelivery.create as jest.Mock).mock.calls[0][0];
    expect(create.data).toMatchObject({ channelId: "c1", event: "deploy_failed", level: "failure", title: expect.any(String), summary: expect.any(String) });
    expect(create.data.status).toBeUndefined(); // schema default PENDING
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect((prisma.notificationDelivery.updateMany as jest.Mock)).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "d1", status: { not: "SENT" } }, data: expect.objectContaining({ status: "SENT", attempts: 1 }) }),
    );
  });

  it("enqueue swallows a provider failure (marks FAILED + audits, resolves)", async () => {
    mockSend.mockRejectedValue(new Error("webhook: HTTP 500"));
    const prisma = prismaMock();
    await expect(make(prisma).enqueue("c1", EVENT)).resolves.toBeUndefined();
    expect((prisma.notificationDelivery.updateMany as jest.Mock)).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }),
    );
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "notification.failed", target: "c1" }));
  });

  it("deliverNow records FAILED and RETHROWS so the test button surfaces the error", async () => {
    mockSend.mockRejectedValue(new Error("webhook: HTTP 401"));
    const prisma = prismaMock();
    await expect(make(prisma).deliverNow("c1", EVENT)).rejects.toThrow(/401/);
    expect((prisma.notificationDelivery.updateMany as jest.Mock)).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }),
    );
    expect(audit.log).not.toHaveBeenCalled(); // deliverNow does not audit (mirrors legacy test())
  });

  it("a cascade-deleted channel makes an attempt a no-op (no send, no throw)", async () => {
    const prisma = prismaMock({ notificationChannel: { findUnique: jest.fn().mockResolvedValue(null) } });
    await expect(make(prisma).enqueue("c1", EVENT)).resolves.toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("enqueue NEVER throws when the delivery-row create fails (best-effort — loop isolation)", async () => {
    const prisma = prismaMock({
      notificationDelivery: { create: jest.fn().mockRejectedValue(new Error("P2003 FK violation")), updateMany: jest.fn() },
    });
    await expect(make(prisma).enqueue("c1", EVENT)).resolves.toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled(); // couldn't even record → skip, don't abort the caller
  });
});

describe("NotificationQueueService — worker failed-handler (retry → DEAD)", () => {
  const failedJob = (attemptsMade: number, attempts = 5) => ({
    data: { deliveryId: "d1", channelId: "c1", event: EVENT },
    attemptsMade,
    opts: { attempts },
  });

  it("interim retry marks FAILED and does NOT audit dead", async () => {
    const prisma = prismaMock();
    await callFailed(make(prisma), failedJob(2), new Error("boom"));
    expect(updateManyOf(prisma)).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "d1", status: { notIn: ["SENT", "DEAD"] }, attempts: { lte: 2 } }, data: expect.objectContaining({ status: "FAILED", attempts: 2 }) }),
    );
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("the final attempt marks DEAD and audits notification.dead", async () => {
    const prisma = prismaMock();
    await callFailed(make(prisma), failedJob(5), new Error("boom"));
    expect(updateManyOf(prisma)).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "DEAD", attempts: 5 }) }),
    );
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "notification.dead", target: "c1" }));
  });

  it("DEAD boundary: attemptsMade 4 → FAILED, 5 → DEAD (pins >= attempts)", async () => {
    const p4 = prismaMock();
    await callFailed(make(p4), failedJob(4), new Error("x"));
    expect(updateManyOf(p4)).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
    const p5 = prismaMock();
    await callFailed(make(p5), failedJob(5), new Error("x"));
    expect(updateManyOf(p5)).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "DEAD" }) }));
  });

  it("Q13: a late final failure of a delivery that was SENT meanwhile changes nothing and audits no notification.dead", async () => {
    const prisma = prismaMock();
    updateManyOf(prisma).mockResolvedValue({ count: 0 }); // the guard (not SENT/DEAD, not older) matched nothing
    await callFailed(make(prisma), failedJob(5), new Error("late"));
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("Q14: a late failure of an older attempt can not overwrite a newer recorded attempt (DEAD stays DEAD, attempts never go back)", async () => {
    // a tiny row store honouring the where clause the service sends
    const row = { id: "d1", status: "PENDING", attempts: 0 };
    const updateMany = jest.fn(async ({ where, data }: { where: { id: string; status: { notIn: string[] }; attempts: { lte: number } }; data: Partial<typeof row> }) => {
      if (where.id !== row.id || where.status.notIn.includes(row.status) || row.attempts > where.attempts.lte) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    });
    const prisma = prismaMock({ notificationDelivery: { create: jest.fn(), updateMany } });
    const svc = make(prisma);
    await callFailed(svc, failedJob(5), new Error("final"));
    expect(row).toMatchObject({ status: "DEAD", attempts: 5 });
    await callFailed(svc, failedJob(1), new Error("late first"));
    expect(row).toMatchObject({ status: "DEAD", attempts: 5 });
    row.status = "FAILED"; row.attempts = 3;
    await callFailed(svc, failedJob(2), new Error("late second"));
    expect(row).toMatchObject({ status: "FAILED", attempts: 3 });
  });

  it("handleFailed(undefined) is a no-op", async () => {
    const prisma = prismaMock();
    await callFailed(make(prisma), undefined, new Error("x"));
    expect(updateManyOf(prisma)).not.toHaveBeenCalled();
  });
});

describe("NotificationQueueService — a job that runs again (Q11)", () => {
  const runJob = (svc: NotificationQueueService, job: unknown): Promise<void> =>
    (svc as unknown as { handleJob(j: unknown): Promise<void> }).handleJob(job);
  const job = { name: "deliver", data: { deliveryId: "d1", channelId: "c1", event: EVENT }, attemptsMade: 0 };

  /** One delivery row honouring the where clauses the service sends (status guard, the send claim and its age). */
  function deliveryRow() {
    const row: { status: string; sendingAt: Date | null } = { status: "PENDING", sendingAt: null };
    type Where = { status?: { not?: string; notIn?: string[] }; sendingAt?: Date | null; OR?: Array<{ sendingAt: null | { lt: Date } }>; attempts?: unknown };
    const holds = (w: Where) =>
      (!w.status?.not || row.status !== w.status.not) &&
      (!w.status?.notIn || !w.status.notIn.includes(row.status)) &&
      (!("sendingAt" in w) || row.sendingAt === w.sendingAt) &&
      (!w.OR || w.OR.some((o) => (o.sendingAt === null ? row.sendingAt === null : !!row.sendingAt && row.sendingAt < o.sendingAt.lt)));
    const delivery = {
      create: jest.fn(),
      findUnique: jest.fn(async () => ({ status: row.status })),
      updateMany: jest.fn(async ({ where, data }: { where: Where; data: Partial<typeof row> }) => {
        if (!holds(where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    };
    return { row, delivery };
  }

  it("the same deliver job processed twice reaches the provider once: the SENT row is the receipt", async () => {
    const { row, delivery } = deliveryRow();
    const svc = make(prismaMock({ notificationDelivery: delivery }));
    await runJob(svc, job);
    await runJob(svc, { ...job, attemptsMade: 1 }); // e.g. a stalled job re-run after the send was recorded
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({ status: "SENT", sendingAt: null });
  });

  it("Q11: two workers running the same job AT ONCE send once; the second is retried later and finds the receipt", async () => {
    const { row, delivery } = deliveryRow();
    const svc = make(prismaMock({ notificationDelivery: delivery }));
    let finish: () => void = () => undefined;
    mockSend.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    const first = runJob(svc, job);
    for (let i = 0; i < 50 && mockSend.mock.calls.length === 0; i++) await new Promise((r) => setImmediate(r));
    expect(mockSend).toHaveBeenCalledTimes(1); // the first worker is at the provider
    await expect(runJob(svc, { ...job, attemptsMade: 1 })).rejects.toThrow(/another worker/); // the stalled copy waits instead
    expect(mockSend).toHaveBeenCalledTimes(1);
    await callFailed(svc, { ...job, opts: { attempts: 5 }, attemptsMade: 1 }, new DeliveryBusyError());
    expect(row.status).toBe("PENDING"); // the busy copy records nothing on the row
    finish();
    await first;
    await runJob(svc, { ...job, attemptsMade: 2 }); // its retry
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(row.status).toBe("SENT");
  });

  it("Q11: a claim left by a worker that stopped is taken over once it runs out; a failed send gives its claim back at once", async () => {
    const { row, delivery } = deliveryRow();
    row.sendingAt = new Date(Date.now() - SEND_CLAIM_MS - 1000);
    const svc = make(prismaMock({ notificationDelivery: delivery }));
    mockSend.mockRejectedValueOnce(new Error("webhook: HTTP 502"));
    await expect(runJob(svc, job)).rejects.toThrow(/502/);
    expect(row.sendingAt).toBeNull();
    await runJob(svc, { ...job, attemptsMade: 1 });
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(row.status).toBe("SENT");
  });

  it("Q11: a send that outlasts the claim (a slow SMTP server) keeps renewing it: a second worker arriving after SEND_CLAIM_MS still waits", async () => {
    jest.useFakeTimers({ now: Date.parse("2026-12-15T10:00:00Z"), doNotFake: ["setImmediate", "nextTick"] });
    try {
      const { row, delivery } = deliveryRow();
      const svc = make(prismaMock({ notificationDelivery: delivery }));
      let finish: () => void = () => undefined;
      mockSend.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
      const first = runJob(svc, job);
      for (let i = 0; i < 50 && mockSend.mock.calls.length === 0; i++) await new Promise((r) => setImmediate(r));
      await jest.advanceTimersByTimeAsync(SEND_CLAIM_MS + 5_000); // still at the provider, past the first claim's limit
      await expect(runJob(svc, { ...job, attemptsMade: 1 })).rejects.toThrow(/another worker/);
      expect(mockSend).toHaveBeenCalledTimes(1);
      finish();
      await first;
      expect(row).toMatchObject({ status: "SENT", sendingAt: null });
      await jest.advanceTimersByTimeAsync(SEND_CLAIM_MS); // no renewal after the send: nothing writes the claim back
      expect(row.sendingAt).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("Q11: when every attempt finds the delivery busy the last one schedules a follow-up (not left open); it sends once when the holder had stopped", async () => {
    const { row, delivery } = deliveryRow();
    row.sendingAt = new Date(); // another worker holds the send
    const svc = make(prismaMock({ notificationDelivery: delivery }));
    const add = jest.fn().mockResolvedValue(undefined);
    (svc as unknown as { queue: { add: jest.Mock } }).queue = { add };
    await expect(runJob(svc, { ...job, attemptsMade: 4, opts: { attempts: 5 } })).resolves.toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledTimes(1);
    const [name, data, opts] = add.mock.calls[0];
    expect(name).toBe("deliver");
    expect(data).toEqual({ ...job.data, round: 1, attemptBase: 5 });
    expect(opts).toMatchObject({ attempts: 5, jobId: "deliver-d1-busy-1" });
    expect(opts.delay).toBeGreaterThan(SEND_CLAIM_MS); // a stopped holder's claim has run out by then
    row.sendingAt = new Date(Date.now() - SEND_CLAIM_MS - 1000);
    await runJob(svc, { name: "deliver", data, attemptsMade: 0, opts: { attempts: 5 } });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(row.status).toBe("SENT");
  });

  it("Q11: a follow-up still busy after MAX_BUSY_ROUNDS closes the row DEAD (outcome unknown) and audits it; the holder's later SENT still wins", async () => {
    const { row, delivery } = deliveryRow();
    row.sendingAt = new Date();
    const svc = make(prismaMock({ notificationDelivery: delivery }));
    const add = jest.fn().mockResolvedValue(undefined);
    (svc as unknown as { queue: { add: jest.Mock } }).queue = { add };
    await runJob(svc, { name: "deliver", data: { ...job.data, round: MAX_BUSY_ROUNDS, attemptBase: 20 }, attemptsMade: 4, opts: { attempts: 5 } });
    expect(add).not.toHaveBeenCalled();
    expect(row.status).toBe("DEAD");
    expect(delivery.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "DEAD", attempts: 25, lastError: BUSY_GAVE_UP }) }));
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "notification.dead", target: "c1" }));
    await (svc as unknown as { markSent(id: string, n: number): Promise<void> }).markSent("d1", 3); // the holder finishes after all
    expect(row.status).toBe("SENT");
  });

  it("Q11: a follow-up's failures count on from the attempts before it (never recorded as an earlier attempt), and its own last one is final", async () => {
    const prisma = prismaMock();
    const svc = make(prisma);
    await callFailed(svc, { data: { ...job.data, round: 1, attemptBase: 5 }, attemptsMade: 2, opts: { attempts: 5 } }, new Error("boom"));
    expect(updateManyOf(prisma)).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ attempts: { lte: 7 } }), data: expect.objectContaining({ status: "FAILED", attempts: 7 }) }),
    );
    await callFailed(svc, { data: { ...job.data, round: 1, attemptBase: 5 }, attemptsMade: 5, opts: { attempts: 5 } }, new Error("boom"));
    expect(updateManyOf(prisma)).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "DEAD", attempts: 10 }) }));
  });

  it("an unreadable delivery row does not block the send (fail-open: a lost alert is worse than a rare duplicate)", async () => {
    const prisma = prismaMock({
      notificationDelivery: { create: jest.fn(), findUnique: jest.fn().mockRejectedValue(new Error("db down")), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    });
    await runJob(make(prisma), job);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});

describe("NotificationQueueService — a switched-off channel (Q15)", () => {
  const runJob = (svc: NotificationQueueService, job: unknown): Promise<void> =>
    (svc as unknown as { handleJob(j: unknown): Promise<void> }).handleJob(job);
  it("a queued delivery of a channel switched off meanwhile is closed as dropped, sends nothing and is not retried", async () => {
    const prisma = prismaMock({ notificationChannel: { findUnique: jest.fn().mockResolvedValue({ ...webhookChannel, enabled: false }) } });
    await expect(runJob(make(prisma), { name: "deliver", data: { deliveryId: "d1", channelId: "c1", event: EVENT }, attemptsMade: 0 })).resolves.toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
    expect(updateManyOf(prisma)).toHaveBeenCalledWith({ where: { id: "d1", status: { notIn: ["SENT", "DEAD"] } }, data: { status: "DEAD", attempts: 1, lastError: "dropped: channel disabled" } });
  });
  it("the test button still reaches a switched-off channel", async () => {
    const prisma = prismaMock({ notificationChannel: { findUnique: jest.fn().mockResolvedValue({ ...webhookChannel, enabled: false }) } });
    await make(prisma).deliverNow("c1", EVENT);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});

describe("NotificationQueueService — queued (prod) path", () => {
  it("puts ONLY {deliveryId, channelId, event} on the job — never the channel config", async () => {
    const prisma = prismaMock();
    const svc = make(prisma);
    const add = jest.fn().mockResolvedValue(undefined);
    (svc as unknown as { queue: { add: jest.Mock } }).queue = { add };
    await svc.enqueue("c1", EVENT);
    expect(mockSend).not.toHaveBeenCalled(); // queued, not sent inline
    const [name, data, opts] = add.mock.calls[0];
    expect(name).toBe("deliver");
    expect(data).toEqual({ deliveryId: "d1", channelId: "c1", event: EVENT });
    expect(JSON.stringify(data)).not.toContain("configEnc");
    expect(JSON.stringify(data)).not.toContain("enc(");
    expect(JSON.parse(JSON.stringify(data))).toEqual(data); // JSON round-trips cleanly for Redis
    expect(opts).toMatchObject({ attempts: 5, backoff: { type: "exponential", delay: 10_000 }, removeOnComplete: 1000, removeOnFail: { count: 5000 } });
  });

  it("records FAILED (not stuck PENDING) and does not throw when queue.add rejects (Redis down)", async () => {
    const prisma = prismaMock();
    const svc = make(prisma);
    (svc as unknown as { queue: { add: jest.Mock } }).queue = { add: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")) };
    await expect(svc.enqueue("c1", EVENT)).resolves.toBeUndefined();
    expect(updateManyOf(prisma)).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
  });
});

describe("NotificationQueueService — dedupe / throttle window", () => {
  const monitorDown: NotificationEvent = { type: "monitor_down", teamId: "t1", ctx: { monitorId: "m1", status: "DOWN" } };
  const monitorUp: NotificationEvent = { type: "monitor_up", teamId: "t1", ctx: { monitorId: "m1", status: "UP" } };

  it("T7: a monitor alert's key is stamped on its delivery row (where the alert went survives a hub restart); other rows carry none", async () => {
    const prisma = prismaMock();
    const svc = make(prisma);
    await svc.enqueueAccepted("c1", { type: "monitor_down", teamId: "t1", ctx: { status: "DOWN" } }, { alertKey: "a1" });
    await svc.enqueueAccepted("c1", EVENT);
    const calls = (prisma.notificationDelivery.create as jest.Mock).mock.calls.map((c) => c[0].data);
    expect(calls[0]).toMatchObject({ channelId: "c1", event: "monitor_down", alertKey: "a1" });
    expect(calls[1].alertKey).toBeUndefined();
  });

  it("does NOT dedupe when the window is unset/0 (firstInWindow never consulted)", async () => {
    const prisma = prismaMock();
    const redis = { firstInWindow: jest.fn() } as unknown as RedisService;
    await make(prisma, redis).enqueue("c1", EVENT); // default config → NaN window → disabled
    await make(prisma, redis).enqueue("c1", EVENT);
    expect(redis.firstInWindow).not.toHaveBeenCalled();
    expect(createsOf(prisma)).toBe(2); // both go through
  });

  it("suppresses a repeat of the same (channel,event,entity) within the window (no row, no send)", async () => {
    const prisma = prismaMock();
    const fr = fakeRedis();
    const q = make(prisma, fr.svc, dedupeConfig);
    await q.enqueue("c1", EVENT);
    await q.enqueue("c1", EVENT);
    expect(createsOf(prisma)).toBe(1);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("allows the alert again after the window lapses", async () => {
    const prisma = prismaMock();
    const fr = fakeRedis();
    const q = make(prisma, fr.svc, dedupeConfig);
    await q.enqueue("c1", EVENT);
    fr.advance(61);
    await q.enqueue("c1", EVENT);
    expect(createsOf(prisma)).toBe(2);
  });

  it("keys on the entity: a different resource is not suppressed", async () => {
    const prisma = prismaMock();
    const fr = fakeRedis();
    const q = make(prisma, fr.svc, dedupeConfig);
    await q.enqueue("c1", EVENT); // appId app1
    await q.enqueue("c1", { type: "deploy_failed", teamId: "t1", ctx: { appName: "shop", appId: "app2" } });
    expect(createsOf(prisma)).toBe(2);
  });

  it("does NOT dedupe monitor events — the runner owns their cadence (a real re-DOWN after recovery must fire)", async () => {
    const prisma = prismaMock();
    const fr = fakeRedis();
    const q = make(prisma, fr.svc, dedupeConfig);
    await q.enqueue("c1", monitorDown);
    await q.enqueue("c1", monitorUp);
    await q.enqueue("c1", monitorDown); // a genuine re-DOWN after recovery — must NOT be swallowed
    expect(createsOf(prisma)).toBe(3);
    expect(fr.svc.firstInWindow).not.toHaveBeenCalled(); // monitors bypass the dedupe gate entirely
  });

  it("does NOT dedupe an event with no unique entity id (token_expiring by non-unique name)", async () => {
    const prisma = prismaMock();
    const fr = fakeRedis();
    const q = make(prisma, fr.svc, dedupeConfig);
    const tok: NotificationEvent = { type: "token_expiring", teamId: "t1", ctx: { tokenName: "ci", days: 7 } };
    await q.enqueue("c1", tok);
    await q.enqueue("c1", tok); // two distinct tokens named "ci" (or two members) → both must alert
    expect(createsOf(prisma)).toBe(2);
    expect(fr.svc.firstInWindow).not.toHaveBeenCalled();
  });

  it("fails open: a Redis error never drops the alert", async () => {
    const prisma = prismaMock();
    const redis = { firstInWindow: jest.fn().mockRejectedValue(new Error("redis down")) } as unknown as RedisService;
    await make(prisma, redis, dedupeConfig).enqueue("c1", EVENT);
    expect(createsOf(prisma)).toBe(1);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});

describe("sanitizeError", () => {
  it("redacts credential-looking substrings and clamps to 200 chars", () => {
    const out = sanitizeError(new Error("POST https://api.example/send?token=SUPERSECRET failed with bearer abc123"));
    expect(out).not.toContain("SUPERSECRET");
    expect(out).not.toContain("abc123");
    expect(out).toContain("***");
    expect(sanitizeError(new Error("x".repeat(500))).length).toBeLessThanOrEqual(200);
  });

  it("leaves a benign HTTP status message intact", () => {
    expect(sanitizeError(new Error("webhook: HTTP 500"))).toBe("webhook: HTTP 500");
  });
});

describe("NotificationQueueService.enqueueAccepted: did the alert actually get handed over?", () => {
  it("inline (test) mode: an attempt was made and recorded, accepted; a provider failure is recorded on its row, still accepted", async () => {
    const prisma = prismaMock();
    expect(await make(prisma).enqueueAccepted("c1", EVENT)).toBe(true);
    mockSend.mockRejectedValueOnce(new Error("HTTP 500"));
    expect(await make(prismaMock()).enqueueAccepted("c1", EVENT)).toBe(true);
  });

  it("a snapshot that could not be stored (the row create fails) is NOT accepted", async () => {
    const prisma = prismaMock({ notificationDelivery: { create: jest.fn().mockRejectedValue(new Error("P2003 FK violation")), updateMany: jest.fn() } });
    expect(await make(prisma).enqueueAccepted("c1", EVENT)).toBe(false);
  });

  it("queued (prod) mode: a job that was added is accepted; one the queue refused (Redis down) is not", async () => {
    const ok = make(prismaMock());
    (ok as unknown as { queue: { add: jest.Mock } }).queue = { add: jest.fn().mockResolvedValue(undefined) };
    expect(await ok.enqueueAccepted("c1", EVENT)).toBe(true);
    const down = make(prismaMock());
    (down as unknown as { queue: { add: jest.Mock } }).queue = { add: jest.fn().mockRejectedValue(new Error("ECONNREFUSED")) };
    expect(await down.enqueueAccepted("c1", EVENT)).toBe(false);
  });

  it("enqueue itself stays best-effort and returns nothing", async () => {
    await expect(make(prismaMock()).enqueue("c1", EVENT)).resolves.toBeUndefined();
  });
});
