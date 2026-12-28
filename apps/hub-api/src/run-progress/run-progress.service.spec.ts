import { BadGatewayException, NotFoundException, type CallHandler, type ExecutionContext } from "@nestjs/common";
import { lastValueFrom, of } from "rxjs";
import { runContext } from "./run-context";
import { RunProgressInterceptor } from "./run-progress.interceptor";
import { RUN_STALE_MS, RunProgressService, withProgress } from "./run-progress.service";

const KEY = "0b6f3f0e-2f0a-4d9b-9a55-2f3a7d1c9e10";
const flush = () => new Promise((r) => setImmediate(r));

function setup(member = true) {
  const store = new Map<string, string>();
  const redis = { set: jest.fn(async (k: string, v: string) => void store.set(k, v)), get: async (k: string) => store.get(k) ?? null };
  const access = { membershipPermissions: jest.fn(async () => (member ? new Set(["apps:config"]) : null)) };
  return { svc: new RunProgressService(redis as never, access as never), store, redis, access };
}
const of2 = { kind: "import.test", userId: "u1", teamId: "t1", items: [{ id: "a", name: "alpha" }, { id: "b", name: "beta" }] };
const named = <T>(work: () => Promise<T>) => runContext.run({ key: KEY }, work);

describe("RunProgressService", () => {
  it("shows each line while the work runs and the counts when it has ended", async () => {
    const { svc } = setup();
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const work = named(() =>
      svc.track(of2, async (run) => {
        run.start("a");
        run.end("a");
        run.start("b");
        await gate;
        run.end("b", "refused");
        return 7;
      }),
    );
    await flush();
    const mid = await svc.get("u1", KEY);
    expect(mid).toMatchObject({ kind: "import.test", total: 2, done: 1, failed: 0 });
    expect(mid.finishedAt).toBeUndefined();
    expect(mid.items.map((i) => i.state)).toEqual(["done", "running"]);
    go();
    expect(await work).toBe(7);
    await flush();
    const end = await svc.get("u1", KEY);
    expect(end).toMatchObject({ done: 2, failed: 1, finishedAt: expect.any(String) });
    expect(end.items[1]).toMatchObject({ state: "failed", error: "refused" });
    expect(end).not.toHaveProperty("teamId");
  });

  it("records nothing when the client named no run, and the work is the same", async () => {
    const { svc, redis } = setup();
    expect(await svc.track(of2, async (run) => (run.start("a"), "x"))).toBe("x");
    expect(await withProgress(undefined, of2, async (run) => (run.end("a"), "y"))).toBe("y");
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("a refusal ends the running line with its words, leaves the rest unstarted and still reaches the caller", async () => {
    const { svc } = setup();
    await expect(named(() => svc.track(of2, async (run) => { run.start("a"); throw new BadGatewayException("the volume import failed"); }))).rejects.toThrow("the volume import failed");
    await flush();
    const r = await svc.get("u1", KEY);
    expect(r.items).toEqual([expect.objectContaining({ state: "failed", error: "the volume import failed" }), expect.objectContaining({ state: "halted" })]);
  });

  it("does not repeat the text of an unexpected error", async () => {
    const { svc, store } = setup();
    await expect(named(() => svc.track(of2, async (run) => { run.start("a"); throw new Error("connect postgres://u:hunter2@db"); }))).rejects.toThrow();
    await flush();
    expect([...store.values()].join()).not.toContain("hunter2");
  });

  it("work inside a followed run does not write over it", async () => {
    const { svc } = setup();
    await named(() => svc.track(of2, () => svc.track({ ...of2, kind: "inner", items: [] }, async () => undefined)));
    await flush();
    expect(await svc.get("u1", KEY)).toMatchObject({ kind: "import.test", total: 2, done: 2 });
  });

  it("answers its own user only, and only while they are in the team", async () => {
    const { svc, access } = setup();
    await named(() => svc.track(of2, async () => undefined));
    await flush();
    await expect(svc.get("u2", KEY)).rejects.toBeInstanceOf(NotFoundException);
    access.membershipPermissions.mockResolvedValue(null);
    await expect(svc.get("u1", KEY)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("a run the hub stopped in the middle of reads as interrupted, not as running for ever", async () => {
    const { svc, store } = setup();
    const old = new Date(Date.now() - RUN_STALE_MS - 1000).toISOString();
    store.set(`run:progress:u1:${KEY}`, JSON.stringify({ kind: "import.test", teamId: "t1", startedAt: old, beatAt: old, total: 3, done: 1, failed: 0, items: [{ id: "a", name: "alpha", state: "done" }, { id: "b", name: "beta", state: "running" }, { id: "c", name: "gamma", state: "pending" }] }));
    expect(await svc.get("u1", KEY)).toMatchObject({ interrupted: true, finishedAt: old, done: 2, failed: 1, items: [{ state: "done" }, { state: "failed", error: expect.stringContaining("the hub restarted") }, { state: "halted" }] });
  });

  it("a store that does not answer never stops the work", async () => {
    const { svc, redis } = setup();
    redis.set.mockRejectedValue(new Error("down"));
    expect(await named(() => svc.track(of2, async (run) => (run.start("a"), run.end("a"), 1)))).toBe(1);
  });
});

describe("RunProgressInterceptor", () => {
  const ctx = (headers: Record<string, unknown>, user: unknown = { userId: "u1" }) => ({ getType: () => "http", switchToHttp: () => ({ getRequest: () => ({ headers, user }) }) }) as unknown as ExecutionContext;
  const handler: CallHandler = { handle: () => of(runContext.getStore()) };
  const seen = (c: ExecutionContext) => lastValueFrom(new RunProgressInterceptor().intercept(c, handler));

  it("passes on a UUID of a signed-in caller and nothing else", async () => {
    expect(await seen(ctx({ "x-run-key": KEY.toUpperCase() }))).toEqual({ key: KEY });
    expect(await seen(ctx({ "x-run-key": "../fleet:job:1" }))).toBeUndefined();
    expect(await seen(ctx({ "x-run-key": [KEY, KEY] }))).toBeUndefined();
    expect(await seen(ctx({ "x-run-key": KEY }, null))).toBeUndefined();
  });
});
