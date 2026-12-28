import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { AgentDisconnectedException } from "../../agent-gateway/agent-offline.exception";
import type { CheckResult } from "../checkers";
import { MonitorPointsService } from "./points.service";

const monitor = (over: object = {}) => ({ id: "m1", teamId: "t1", type: "HTTP", target: "https://shop.example.com/", method: null, httpOptionsEnc: null, timeoutMs: 1000, intervalSec: 30, maxRedirects: 10, ignoreTls: false, acceptedStatus: [], auto: false, appId: null, upsideDown: false, ...over }) as never;
const up: CheckResult = { up: true, ms: 1, msg: "HTTP 200" };
const down: CheckResult = { up: false, ms: 1, msg: "HTTP 503" };
const answer = (a: object) => async () => ({ exitCode: 0, output: JSON.stringify(a) });

function make(serverIds = ["s1", "s2"]) {
  const rows = serverIds.map((id) => ({ server: { id, publicIp: "93.184.216.34", publicIpv6: null } }));
  const monitorPoint = { findMany: jest.fn(async (_q?: object) => rows), updateMany: jest.fn(async (_q: { data: object }) => ({ count: 1 })), deleteMany: jest.fn(), createMany: jest.fn() };
  const prisma = { monitorPoint, server: { count: jest.fn(async () => serverIds.length) }, $transaction: jest.fn(async () => []) };
  const ws = { isOnline: jest.fn((_id: string) => true), supportsOp: jest.fn((_id: string) => true), sendOp: jest.fn(async (_id: string, ..._rest: unknown[]) => answer({ code: "ok", status: 200, ms: 5 })()) };
  return { svc: new MonitorPointsService(prisma as never, ws as never), prisma, ws };
}
const states = (r: { points: { state: string; reason: string | null }[] }) => r.points.map((p) => p.reason ?? p.state);

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("MonitorPointsService", () => {
  afterEach(() => jest.useRealTimers());

  it("asks each server under its own capability, tells it its own address, and keeps what it saw", async () => {
    const w = make(["s1"]);
    const r = await w.svc.look(monitor(), Promise.resolve(down));
    expect(states(r)).toEqual(["up"]);
    expect(w.ws.sendOp).toHaveBeenCalledWith("s1", "net.probe", expect.objectContaining({ target: "https://shop.example.com/", own: "93.184.216.34" }), "probe", 6000);
    expect(w.prisma.monitorPoint.updateMany.mock.calls[0]![0]).toMatchObject({ where: { monitorId: "m1", serverId: "s1" }, data: { state: "up", reason: null, ms: 5, msg: "HTTP 200" } });
    // servers of the monitor's team only, also when one was moved after it was chosen
    expect(w.prisma.monitorPoint.findMany.mock.calls[0]![0]).toMatchObject({ where: { monitorId: "m1", server: { teamId: "t1" } } });
  });

  it("a server that cannot look is unknown, never down", async () => {
    const w = make(["offline", "old", "refused", "dropped", "broken"]);
    w.ws.isOnline.mockImplementation((id) => id !== "offline");
    w.ws.supportsOp.mockImplementation((id) => id !== "old");
    w.ws.sendOp.mockImplementation(async (id) => {
      if (id === "refused") throw new ForbiddenException("not granted");
      if (id === "dropped") throw new AgentDisconnectedException();
      throw new Error("socket");
    });
    expect(states(await w.svc.look(monitor(), Promise.resolve(down)))).toEqual(["offline", "outdated", "not_granted", "offline", "no_answer"]);
  });

  it("what a server saw before it went away does not count on", async () => {
    const w = make(["s1"]);
    w.ws.sendOp.mockImplementationOnce(answer({ code: "timeout", ms: 1000 }));
    expect(states(await w.svc.look(monitor(), Promise.resolve(down)))).toEqual(["down"]);
    w.ws.isOnline.mockReturnValue(false);
    expect(states(await w.svc.look(monitor(), Promise.resolve(down)))).toEqual(["offline"]);
  });

  it("does not hold up a check that is fine, and counts the late answer at the next one", async () => {
    const w = make(["s1"]);
    let late = (_: { exitCode: number; output: string }) => {};
    w.ws.sendOp.mockImplementationOnce(() => new Promise((resolve) => (late = resolve)));
    expect(states(await w.svc.look(monitor(), Promise.resolve(up)))).toEqual(["waiting"]);
    late({ exitCode: 0, output: JSON.stringify({ code: "timeout", ms: 1000 }) });
    await settle();
    w.ws.sendOp.mockImplementationOnce(() => new Promise(() => undefined));
    expect(states(await w.svc.look(monitor(), Promise.resolve(up)))).toEqual(["down"]);
  });

  it("waits for all of them when the hub itself sees a problem", async () => {
    jest.useFakeTimers();
    const w = make(["s1"]);
    w.ws.sendOp.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve({ exitCode: 0, output: '{"code":"ok","status":200,"ms":5}' }), 5500)));
    const r = w.svc.look(monitor(), Promise.resolve(down));
    await jest.advanceTimersByTimeAsync(5500);
    expect(states(await r)).toEqual(["up"]);
  });

  it("an answer about another address is not used", async () => {
    const w = make(["s1"]);
    await w.svc.look(monitor(), Promise.resolve(down));
    w.ws.sendOp.mockImplementationOnce(() => new Promise(() => undefined));
    expect(states(await w.svc.look(monitor({ target: "https://other.example.com/" }), Promise.resolve(up)))).toEqual(["waiting"]);
  });

  it("looks at the new address at once, also while the look at the old one still runs", async () => {
    const w = make(["s1"]);
    let late = (_: { exitCode: number; output: string }) => {};
    w.ws.sendOp.mockImplementationOnce(() => new Promise((resolve) => (late = resolve)));
    await w.svc.look(monitor(), Promise.resolve(up));
    const other = monitor({ target: "https://other.example.com/" });
    expect(states(await w.svc.look(other, Promise.resolve(down)))).toEqual(["up"]);
    expect(w.ws.sendOp).toHaveBeenCalledTimes(2);
    // and what the old one says afterwards is not written over it
    late({ exitCode: 0, output: JSON.stringify({ code: "timeout", ms: 1000 }) });
    await settle();
    expect(w.prisma.monitorPoint.updateMany).toHaveBeenCalledTimes(1);
    w.ws.sendOp.mockImplementationOnce(() => new Promise(() => undefined));
    expect(states(await w.svc.look(other, Promise.resolve(up)))).toEqual(["up"]);
  });

  it("sends nothing for an address that is not public", async () => {
    const w = make(["s1"]);
    expect(states(await w.svc.look(monitor({ target: "http://10.0.0.5/" }), Promise.resolve(up)))).toEqual(["blocked"]);
    expect(w.ws.sendOp).not.toHaveBeenCalled();
  });

  it("takes only servers of the team, and only monitors servers can look at", async () => {
    const w = make(["s1"]);
    await expect(w.svc.assertPossible("t1", monitor(), ["s1", "foreign"])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(w.svc.assertPossible("t1", monitor({ httpOptionsEnc: "enc" }), ["s1"])).rejects.toBeInstanceOf(BadRequestException);
    await expect(w.svc.assertPossible("t1", monitor({ type: "PING" }), [])).resolves.toBeUndefined();
    await expect(w.svc.assertPossible("t1", monitor(), ["s1"])).resolves.toBeUndefined();
  });
});
