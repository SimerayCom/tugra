import { Logger } from "@nestjs/common";
import { ACTOR, RunWorld, SERVER, TEAM } from "./testing/run-world";

jest.setTimeout(30_000);
beforeAll(() => {
  jest.spyOn(Logger.prototype, "warn").mockImplementation();
  jest.spyOn(Logger.prototype, "log").mockImplementation();
});

describe("the source hosts of a copy run are locked", () => {
  it("a copy run locks the Tugra server of its source host, so no other run takes that machine over in place while it is open", async () => {
    const w = new RunWorld();
    w.env.serversById.set("srv-src", { id: "srv-src", name: "coolify-web-1", teamId: TEAM });
    w.port.sourceHosts = async () => [{ ref: "uuid-web-1", controlPlane: false, tugraServerId: "srv-src" }];
    const id = await w.create();
    expect(w.store.serverLocks.get("srv-src")).toBe(id);
    expect(w.store.serverLocks.get(SERVER)).toBe(id);
    w.port.sourceHosts = undefined;
    await expect(w.service.create(ACTOR, w.createBody({ targetServerId: "srv-src", topology: "swap-proxy" }), { inPlace: true })).rejects.toThrow(/server-has-live-run/);
  });

  it("a dry run and a same-machine swap lock nothing more", async () => {
    const w = new RunWorld();
    w.port.sourceHosts = async () => [{ ref: "uuid-web-1", controlPlane: false, tugraServerId: "srv-src" }];
    await w.create({ dryRun: true });
    expect(w.store.serverLocks.has("srv-src")).toBe(false);
  });
});

describe("a retried step counts from the retry", () => {
  it("startedAt is the retry's time and the old attempt's progress is gone", async () => {
    const w = new RunWorld();
    w.port.failItems.add("app:_:web");
    const id = await w.run();
    for (let i = 0; i < 6 && w.status(id) !== "FAILED"; i++) await w.settle(id);
    expect(w.status(id)).toBe("FAILED");
    const key = w.store.row(id).failureStep as "IMPORT";
    const before = (await w.store.steps(id)).find((s) => s.key === key)!;
    w.clock.advance(4 * 3_600_000);
    await w.service.retry(ACTOR, id, key, {});
    const after = (await w.store.steps(id)).find((s) => s.key === key)!;
    expect(after.startedAt!.getTime()).toBe(w.clock.now().getTime());
    expect(after.startedAt!.getTime()).toBeGreaterThan(before.startedAt!.getTime());
    expect(after.progress).toBeNull();
  });
});

describe("a campaign made of many runs reads the fleet once", () => {
  it("a run a campaign makes after it checked the plan is not read from the source again; a run made alone still is", async () => {
    const w = new RunWorld();
    await w.service.create(ACTOR, w.createBody({ scope: { include: ["app:_:web"] } }), { planVerified: true });
    expect(w.port.reads).not.toContain("planHash");
    expect(w.port.scopeCalls.at(-1)).toMatchObject({ recentPlan: true });
    const w2 = new RunWorld();
    await w2.create({ scope: { include: ["app:_:web"] } });
    expect(w2.port.reads).toContain("planHash");
    expect(w2.port.scopeCalls.at(-1)?.recentPlan).toBeUndefined();
  });
});
