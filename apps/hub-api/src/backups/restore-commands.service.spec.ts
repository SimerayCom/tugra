import { AgentCommandTimeoutException, AgentDisconnectedException, AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import type { AdoptedCommand } from "../agent-gateway/agent-ws.server";
import { InFlightRegistry } from "../in-flight/in-flight.registry";
import { AWAY_MS, RestoreCommandsService, RestoreStillOutException } from "./restore-commands.service";

const HOUR = 3_600_000;
const work = { serverId: "s1", item: { id: "db1", label: "shop", serverIds: ["s1"], teamId: "t1" }, restoreId: "r1", audit: { actor: "u1", action: "database.restore", target: "db1", meta: { backupId: "b1" } } };

/** Redis (one hash) outlives a hub; everything else belongs to one hub process. */
function redisHash() {
  const h = new Map<string, string>();
  return { h, client: { hset: async (_k: string, f: string, v: string) => h.set(f, v), hdel: async (_k: string, f: string) => h.delete(f), hgetall: async () => Object.fromEntries(h) } };
}
function hub(redis: ReturnType<typeof redisHash>, o: { online?: () => boolean; journal?: boolean; send?: () => Promise<{ exitCode: number; output: string }>; adopt?: () => Promise<AdoptedCommand> } = {}) {
  const registry = new InFlightRegistry(redis as never);
  const sendCommand = jest.fn(async (...a: unknown[]) => {
    const opts = a[6] as { reqId?: string; beforeSend?: (id: string) => Promise<void> };
    await opts.beforeSend?.(opts.reqId as string);
    return (o.send ?? (async () => ({ exitCode: 0, output: "ok" })))();
  });
  const adoptCommand = jest.fn(async (_s: string, _id: string, _c: unknown, _ms: number) => (o.adopt ?? (async () => ({ kind: "result" as const, exitCode: 0, output: "ok", killed: false })))());
  const audit = { log: jest.fn(async () => undefined) };
  const svc = new RestoreCommandsService({ sendCommand, adoptCommand, isOnline: o.online ?? (() => true), agentSupports: () => o.journal !== false } as never, registry, audit as never);
  const paused = jest.fn(async (ms: number) => void (now += ms));
  (svc as unknown as { pause: typeof paused }).pause = paused;
  const late = jest.fn(async () => undefined);
  svc.late = late;
  return { svc, registry, sendCommand, adoptCommand, audit, late };
}
let now: number;
beforeEach(() => {
  now = new Date("2026-12-26T10:00:00Z").getTime();
  jest.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => jest.restoreAllMocks());

const never = () => new Promise<never>(() => undefined);
const settled = () => new Promise((r) => setImmediate(r));

describe("a script that overwrites data", () => {
  it("is journaled by the agent under an id that is written down before it is sent, and forgotten when it ends", async () => {
    const redis = redisHash();
    const during: unknown[] = [];
    const t = hub(redis, { send: async () => (during.push(...(await t.registry.unfinished())), { exitCode: 3, output: "no" }) });
    expect(await t.svc.run(work, "cmd", HOUR, true)).toEqual({ exitCode: 3, output: "no" });
    expect(t.sendCommand).toHaveBeenCalledWith("s1", "cmd", "backup", HOUR, undefined, undefined, expect.objectContaining({ durable: true, sensitive: true, reqId: expect.stringMatching(/^rst-/) }));
    expect(during).toEqual([expect.objectContaining({ kind: "restore", id: "db1", label: "shop" })]);
    expect(redis.h.size).toBe(0);
    expect(t.audit.log).not.toHaveBeenCalled(); // the caller is there and writes it
  });
  it("an agent without a journal gets the plain command", async () => {
    const redis = redisHash();
    const t = hub(redis, { journal: false });
    await t.svc.run(work, "cmd", HOUR, true);
    expect(t.sendCommand).toHaveBeenCalledWith("s1", "cmd", "backup", HOUR, undefined, undefined, { sensitive: true });
  });
  it("a dropped connection does not end it: the caller gets the outcome from the agent that came back, and it is not sent again", async () => {
    let up = false;
    const t = hub(redisHash(), { online: () => (up = now > new Date("2026-12-26T10:01:00Z").getTime()), send: async () => Promise.reject(new AgentDisconnectedException()) });
    expect(await t.svc.run(work, "cmd", HOUR)).toEqual({ exitCode: 0, output: "ok" });
    expect(up).toBe(true);
    expect(t.sendCommand).toHaveBeenCalledTimes(1);
  });
  it.each([
    [{ kind: "interrupted", output: "" }, /restarted/],
    [{ kind: "unknown" }, /no record/],
  ] as [AdoptedCommand, RegExp][])("the outcome is lost (%o): said as such, and no longer in flight", async (r, why) => {
    const redis = redisHash();
    const t = hub(redis, { send: async () => Promise.reject(new AgentDisconnectedException()), adopt: async () => r });
    await expect(t.svc.run(work, "cmd", HOUR)).rejects.toThrow(why);
    expect(redis.h.size).toBe(0);
  });
  it("the hub gave up on the answer before it came: the agent is asked", async () => {
    const t = hub(redisHash(), { send: async () => Promise.reject(new AgentCommandTimeoutException()) });
    expect(await t.svc.run(work, "cmd", HOUR)).toEqual({ exitCode: 0, output: "ok" });
  });
  it("it could not be written down and its agent stays away: lost, not still to come, because nobody would ask later", async () => {
    const redis = redisHash();
    redis.client.hset = async () => Promise.reject(new Error("redis down"));
    const t = hub(redis, { online: () => false, send: async () => Promise.reject(new AgentDisconnectedException()) });
    const e = await t.svc.run(work, "cmd", 100 * HOUR).catch((x) => x);
    expect(e).toBeInstanceOf(AgentDisconnectedException);
    expect(e).not.toBeInstanceOf(RestoreStillOutException);
  });
  it("never sent (the agent was offline): thrown as it is, nothing is asked", async () => {
    const redis = redisHash();
    const t = hub(redis, { send: async () => Promise.reject(new AgentOfflineException()) });
    await expect(t.svc.run(work, "cmd", HOUR)).rejects.toBeInstanceOf(AgentOfflineException);
    expect(t.adoptCommand).not.toHaveBeenCalled();
    expect(redis.h.size).toBe(0);
  });
  it("the agent stays away: the caller is let go and an update is not held, but it is asked about once the agent is back", async () => {
    let up = false;
    const redis = redisHash();
    const t = hub(redis, { online: () => up, send: async () => Promise.reject(new AgentDisconnectedException()) });
    const from = now;
    await expect(t.svc.run(work, "cmd", 100 * HOUR)).rejects.toBeInstanceOf(RestoreStillOutException);
    expect(now - from).toBeGreaterThan(AWAY_MS);
    expect(await t.registry.unfinished()).toEqual([]);
    await t.svc.pickUp();
    expect(t.adoptCommand).not.toHaveBeenCalled();
    up = true;
    await t.svc.pickUp();
    expect(t.late).toHaveBeenCalledWith("r1", { exitCode: 0, output: "ok" });
    expect(redis.h.size).toBe(0);
  });
});

describe("the hub restarted while an agent was at it", () => {
  /** A hub that is gone: it sent the script and never heard back. */
  async function gone() {
    const redis = redisHash();
    void hub(redis, { send: never }).svc.run(work, "cmd", 100 * HOUR);
    await settled();
    now += 5 * HOUR;
    return redis;
  }
  it("it is on the list from the first moment and stays there while the agent works", async () => {
    const redis = await gone();
    const next = hub(redis, { adopt: never });
    expect(await next.registry.unfinished()).toEqual([{ kind: "restore", ...work.item, since: expect.any(String) }]);
    void next.svc.pickUp();
    await settled();
    await next.svc.pickUp(); // a second look does not ask again
    expect(next.adoptCommand).toHaveBeenCalledTimes(1);
    expect(next.adoptCommand.mock.calls[0][3]).toBeLessThan(96 * HOUR);
    expect(await next.registry.unfinished()).toHaveLength(1);
  });
  it.each([
    [0, "SUCCESS"],
    [1, "FAILED"],
  ])("exit %i: the row, the audit log and the list learn it", async (exitCode, status) => {
    const redis = await gone();
    const next = hub(redis, { adopt: async () => ({ kind: "result", exitCode, output: "x", killed: false }) });
    await next.svc.pickUp();
    expect(next.late).toHaveBeenCalledWith("r1", { exitCode, output: "x" });
    expect(next.audit.log).toHaveBeenCalledWith({ actor: "u1", action: "database.restore", target: "db1", meta: { backupId: "b1", status, exitCode, foundLater: true } });
    expect(await next.registry.unfinished()).toEqual([]);
  });
  it("it ended while the hub was down, long past its own time limit: the agent is still asked, also when it takes a while to come back", async () => {
    const redis = redisHash();
    void hub(redis, { send: never }).svc.run(work, "cmd", 300_000);
    await settled();
    now += 5 * HOUR;
    const back = now + 60_000;
    const next = hub(redis, { online: () => now > back });
    await next.svc.pickUp();
    expect(next.late).toHaveBeenCalledWith("r1", { exitCode: 0, output: "ok" });
  });
  it("a server that never comes back is not waited for without end", async () => {
    const redis = await gone();
    const next = hub(redis, { online: () => false });
    await next.svc.pickUp();
    expect(await next.registry.unfinished()).toEqual([]); // away: no update is held
    expect(redis.h.size).toBe(1);
    now += 12 * 24 * HOUR;
    await next.svc.pickUp();
    expect(next.late).toHaveBeenCalledWith("r1", { exitCode: null, output: expect.stringContaining("did not come back") });
    expect(redis.h.size).toBe(0);
  });
  it("the update restarted the agent as well: it is over, and says why", async () => {
    const next = hub(await gone(), { adopt: async () => ({ kind: "interrupted", output: "" }) });
    await next.svc.pickUp();
    expect(next.late).toHaveBeenCalledWith("r1", { exitCode: null, output: expect.stringContaining("the agent restarted") });
  });
  it("the outcome could not be written: it is kept and tried again", async () => {
    const redis = await gone();
    const next = hub(redis);
    next.late.mockRejectedValueOnce(new Error("db down"));
    await next.svc.pickUp();
    expect(redis.h.size).toBe(1);
    await next.svc.pickUp();
    expect(redis.h.size).toBe(0);
  });
});
