import { SourceHostFake } from "./testing/source-host-fake";
import { FakeSourceApi, answered, makeCtx, makeRun, makeSnap } from "./testing/fakes";
import { WRITER_CODES, copyFloor, foldRestart, readFrozenWriters, writerChecks } from "./writer-check";

const hex = (c: string) => c.repeat(64);
const APP = "app:_:wapp1";
const SVC = "service:_:wsvc1";

describe("R28: the writers the freeze stopped stay stopped for the whole window", () => {
  const snap = makeSnap({ apps: [{ itemRef: APP, name: "shop" }], services: [{ itemRef: SVC, name: "search" }] });

  it("api: a resource Coolify runs again (a push with auto-deploy, a Deploy click) is named and blocks; all stopped passes", async () => {
    const run = makeRun({ inputs: { sourceController: answered("api" as const) } });
    const ctx = makeCtx({ key: "DATA_FINAL", run, steps: { FREEZE: { status: "PASSED", compensation: { freeze: { controller: "api", api: [{ kind: "application", uuid: "wapp1", itemRef: APP }] } } } } }).ctx;
    const api = new FakeSourceApi();
    api.states.set("wapp1", "running");
    const w = await readFrozenWriters(ctx, snap, { api });
    expect(w).toEqual({ running: ["shop"], runningRefs: [APP], unknown: 0, total: 1 });
    expect(writerChecks(w)).toEqual([expect.objectContaining({ status: "fail", code: WRITER_CODES.restarted, params: { count: 1, names: ["shop"] } })]);
    api.states.set("wapp1", "stopped");
    expect(writerChecks(await readFrozenWriters(ctx, snap, { api }))).toEqual([expect.objectContaining({ status: "pass", code: WRITER_CODES.stopped })]);
    api.states.set("wapp1", "unknown");
    expect(writerChecks(await readFrozenWriters(ctx, snap, { api }))[0].status).toBe("unknown");
  });

  it("agent: a redeploy's NEW container (another name and id than the one the freeze stopped) is found by name", async () => {
    const run = makeRun({ topology: "swap-proxy", inputs: { sourceController: answered("agent" as const) } });
    const recorded = { id: hex("a"), name: "wapp1-101010101010", image: "wapp1:abc", ports: "", itemRef: APP };
    const ctx = makeCtx({ key: "DATA_FINAL", run, steps: { FREEZE: { status: "PASSED", compensation: { freeze: { controller: "agent", containers: [recorded] } } } } }).ctx;
    const host = new SourceHostFake({
      containers: [
        { id: hex("a"), name: "wapp1-101010101010", image: "wapp1:abc", running: false },
        { id: hex("b"), name: "wapp1-202020202020", image: "wapp1:def", running: true },
        { id: hex("c"), name: "other-303030303030", image: "x:1", running: true },
      ],
    });
    const w = await readFrozenWriters(ctx, snap, { host });
    expect(w?.running).toEqual(["shop"]);
    const quiet = new SourceHostFake({ containers: [{ id: hex("a"), name: "wapp1-101010101010", image: "wapp1:abc", running: false }, { id: hex("c"), name: "other-303030303030", image: "x:1", running: true }] });
    expect(writerChecks(await readFrozenWriters(ctx, snap, { host: quiet }))[0]).toMatchObject({ status: "pass" });
  });

  it("api: a resource that was already stopped at the freeze and runs now is a writer too, unless the move no longer stops it", async () => {
    const run = makeRun({ inputs: { sourceController: answered("api" as const) } });
    const freeze = { controller: "api", api: [], idle: [{ kind: "application", uuid: "wapp1", itemRef: APP }, { kind: "database", uuid: "wdb1", itemRef: "database:_:wdb1" }] };
    const ctx = makeCtx({ key: "DATA_FINAL", run, steps: { FREEZE: { status: "PASSED", compensation: { freeze } } } }).ctx;
    const api = new FakeSourceApi();
    api.states.set("wapp1", "stopped");
    api.states.set("wdb1", "running"); // not on the stop list of `snap`: its dump needs it up
    expect(await readFrozenWriters(ctx, snap, { api })).toEqual({ running: [], unknown: 0, total: 1 });
    api.states.set("wapp1", "running");
    expect(await readFrozenWriters(ctx, snap, { api })).toEqual({ running: ["shop"], runningRefs: [APP], unknown: 0, total: 1 });
  });

  it("api: an already stopped resource deleted since cannot write; when nothing at all is found the session proves nothing", async () => {
    const run = makeRun({ inputs: { sourceController: answered("api" as const) } });
    const read = (rec: { api: unknown[]; idle: unknown[] }, api: FakeSourceApi) =>
      readFrozenWriters(makeCtx({ key: "DATA_FINAL", run, steps: { FREEZE: { status: "PASSED", compensation: { freeze: { controller: "api", ...rec } } } } }).ctx, snap, { api });
    const app = { kind: "application", uuid: "wapp1", itemRef: APP };
    const svc = { kind: "service", uuid: "wsvc1", itemRef: SVC };
    const api = new FakeSourceApi();
    api.states.set("wapp1", "stopped");
    api.states.set("wsvc1", "stopped");
    api.deleted.add("wsvc1");
    expect(await read({ api: [app], idle: [svc] }, api)).toEqual({ running: [], unknown: 0, total: 1 });
    expect(await read({ api: [svc], idle: [app] }, api)).toMatchObject({ unknown: 1, total: 2 }); // one the freeze stopped stays unknown, as before
    api.deleted.add("wapp1");
    expect(await read({ api: [], idle: [app, svc] }, api)).toEqual({ running: [], unknown: 2, total: 2 });
  });

  it("agent: a file-copied database that was already stopped at the freeze and runs now is a writer; one the freeze did not know is not", async () => {
    const DB = "database:_:wdb1";
    const withDb = makeSnap({ apps: [{ itemRef: APP, name: "shop" }], services: [], databases: [{ itemRef: DB, name: "pg", plane: "volume" }] } as never);
    const run = makeRun({ topology: "swap-proxy", inputs: { sourceController: answered("agent" as const) } });
    const host = new SourceHostFake({ containers: [{ id: hex("d"), name: "wdb1", image: "postgres:16", running: true }] });
    const read = (idle?: unknown) =>
      readFrozenWriters(makeCtx({ key: "DATA_FINAL", run, steps: { FREEZE: { status: "PASSED", compensation: { freeze: { controller: "agent", containers: [], ...(idle ? { idle } : {}) } } } } }).ctx, withDb, { host });
    expect((await read([{ kind: "database", uuid: "wdb1", itemRef: DB }]))!.running).toEqual(["pg"]);
    expect((await read())!.running).toEqual([]);
    host.dispose();
  });

  it("claims nothing without a hub-side reader: a manual freeze, a freeze that has not passed, no port", async () => {
    const run = makeRun();
    for (const steps of [{ FREEZE: { status: "PASSED" as const, compensation: { freeze: { controller: "manual" } } } }, { FREEZE: { status: "RUNNING" as const, compensation: { freeze: { controller: "api", api: [] } } } }]) {
      expect(await readFrozenWriters(makeCtx({ key: "DATA_FINAL", run, steps }).ctx, snap, { api: new FakeSourceApi() })).toBeNull();
    }
    const apiCtx = makeCtx({ key: "DATA_FINAL", run, steps: { FREEZE: { status: "PASSED", compensation: { freeze: { controller: "api", api: [] } } } } }).ctx;
    expect(await readFrozenWriters(apiCtx, snap, {})).toBeNull();
    expect(writerChecks(null)).toEqual([]);
  });
});

describe("R28: the copy floor after a writer ran mid-copy", () => {
  const FREEZE = new Date("2026-11-20T09:00:00.000Z");
  const NOW_ = new Date("2026-11-20T10:00:00.000Z");
  const snap = makeSnap({ apps: [{ itemRef: APP, name: "shop" }] });
  it("nothing copied counts while the writer runs; after it stops only what finished later counts; it never moves before the freeze", () => {
    const seen = foldRestart(null, { running: ["shop"], runningRefs: [APP], unknown: 0, total: 1 }, snap, true, NOW_)!;
    expect(seen).toMatchObject({ names: ["shop"], refs: [APP], staleVolumes: [] });
    expect(copyFloor(FREEZE, seen, NOW_)).toEqual(NOW_);
    // an unreadable read does not clear it
    expect(foldRestart(seen, { running: [], unknown: 1, total: 1 }, snap, true, new Date("2026-11-20T10:01:00.000Z"))).toBe(seen);
    const cleared = foldRestart(seen, { running: [], unknown: 0, total: 1 }, snap, true, new Date("2026-11-20T10:02:00.000Z"))!;
    expect(copyFloor(FREEZE, cleared, NOW_)).toEqual(new Date("2026-11-20T10:02:00.000Z"));
    // seen running again: the floor waits again
    expect(foldRestart(cleared, { running: ["shop"], runningRefs: [APP], unknown: 0, total: 1 }, snap, true, NOW_)?.clearedAt).toBeUndefined();
    expect(copyFloor(FREEZE, null, NOW_)).toBe(FREEZE);
    // before the copy started: nothing recorded
    expect(foldRestart(null, { running: ["shop"], runningRefs: [APP], unknown: 0, total: 1 }, snap, false, NOW_)).toBeNull();
  });
});
