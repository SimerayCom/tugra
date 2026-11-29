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

describe("a copy run made from another run keeps the source-host lock", () => {
  it("a finished dry run promoted to the real copy run locks the source host like a run made directly", async () => {
    const w = new RunWorld();
    w.env.serversById.set("srv-src", { id: "srv-src", name: "coolify-web-1", teamId: TEAM });
    w.port.sourceHosts = async () => [{ ref: "uuid-web-1", controlPlane: false, tugraServerId: "srv-src" }];
    const d = await w.create({ dryRun: true });
    await w.settle(d);
    await w.acceptWarnings(d);
    expect(w.store.serverLocks.has("srv-src")).toBe(false);
    const promoted = await w.service.start(ACTOR, d, {});
    expect(w.store.serverLocks.get("srv-src")).toBe(promoted.id);
    expect(w.store.serverLocks.get(SERVER)).toBe(promoted.id);
  });

  it("a campaign's new run for a server locks the source host again, even when the old session ended", async () => {
    const w = new RunWorld();
    w.env.serversById.set("srv-src", { id: "srv-src", name: "coolify-web-1", teamId: TEAM });
    w.port.sourceHosts = async () => [{ ref: "uuid-web-1", controlPlane: false, tugraServerId: "srv-src" }];
    const id = await w.create({ campaign: "move-1" });
    await w.service.abort(ACTOR, id, { confirmName: id });
    await w.settle(id);
    expect(w.status(id)).toBe("ABORTED");
    expect(w.store.serverLocks.has("srv-src")).toBe(false);
    const made = await w.service.recreate(ACTOR, id);
    expect(w.store.serverLocks.get("srv-src")).toBe(made.id);
    // the session ran out: the source servers the run's options already map still lock
    const w2 = new RunWorld();
    w2.port.sourceHosts = async () => {
      throw new Error("session-expired");
    };
    const id2 = await w2.create({ campaign: "move-1" });
    await w2.service.abort(ACTOR, id2, { confirmName: id2 });
    await w2.settle(id2);
    (w2.store.runs.get(id2) as { options: Record<string, unknown> }).options = { ...(w2.store.runs.get(id2) as { options: Record<string, unknown> }).options, sourceHostServers: { "uuid-web-1": "srv-src" } };
    const made2 = await w2.service.recreate(ACTOR, id2);
    expect(w2.store.serverLocks.get("srv-src")).toBe(made2.id);
  });
});
