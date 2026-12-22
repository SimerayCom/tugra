import { StepHandlerRegistryService } from "../../core/step-handler.registry";
import { DATA_CODES, type FreezeRecord } from "./data-contract";
import { FreezeHandler, UNRESOLVED_CHECK } from "./freeze.handler";
import { buildDokployInspectScript, buildServiceStartScript, buildServiceStateScript, buildServiceStopScript, parseDokployInspect } from "./source-control/dokploy-scripts";
import { parseMarks } from "./source-control/source-scripts";
import { SourceHostFake, ctrId, type SourceHostFakeOptions } from "./testing/source-host-fake";
import { FakeCaps, FakeDataPort, FakeSourceApi, answered, makeCtx, makeRun, makeSnap, type CtxHarness } from "./testing/fakes";
import { readFrozenWriters } from "./writer-check";

const WEB = "webserviceid000000000001";
const OFF = "offserviceid000000000002";
const OTHER = "otherserviceid0000000003";
const STACK = "stackserviceid0000000004";
const CTR = ctrId("a");
const APPROVAL = { byUserId: "user1", at: "2026-11-20T09:59:00.000Z", boundHash: "f".repeat(64), acks: [], confirmedName: "cmrun00000001", acceptDataRisk: false, expiresAt: null };

const world = (o: Partial<SourceHostFakeOptions> = {}): SourceHostFakeOptions => ({
  services: [
    { id: WEB, name: "shop-web-k3x9qa", image: "shop-web-k3x9qa:latest", replicas: 3 },
    { id: OFF, name: "shop-off-aaaaaa", image: "nginx:1@sha256:" + "1".repeat(64), replicas: 0 },
    { id: OTHER, name: "shop-web-k3x9qa-2", image: "postgres:16", replicas: 1 }, // a name that only starts the same
    { id: STACK, name: "shop-stk-bbbbbb_api", image: "api:1", replicas: 2, stack: "shop-stk-bbbbbb" },
  ],
  containers: [
    { id: CTR, name: "shop-cmp-cccccc-db-1", image: "mysql:8", ports: "", running: true, project: "shop-cmp-cccccc" },
    { id: ctrId("b"), name: "shop-web-k3x9qa.1.x1y2z3", image: "shop-web-k3x9qa:latest", ports: "", running: true },
  ],
  ...o,
});
const REFS = ["app:_:shop-web-k3x9qa", "app:_:shop-off-aaaaaa", "app:_:shop-stk-bbbbbb", "app:_:shop-cmp-cccccc"];

/** What the freeze of `world()` records, and that host once it is frozen (`web`: the replicas the web service has by now). */
const FROZEN: FreezeRecord = {
  controller: "agent",
  containers: [{ id: CTR, name: "shop-cmp-cccccc-db-1", image: "mysql:8", ports: "", itemRef: REFS[3] }],
  services: [
    { id: WEB, name: "shop-web-k3x9qa", image: "shop-web-k3x9qa:latest", replicas: 3, itemRef: REFS[0] },
    { id: STACK, name: "shop-stk-bbbbbb_api", image: "api:1", replicas: 2, itemRef: REFS[2] },
  ],
};
const frozenWorld = (web = 0): Partial<SourceHostFakeOptions> => {
  const w = world();
  const now: Record<string, number> = { [WEB]: web, [STACK]: 0 };
  return { services: w.services!.map((s) => ({ ...s, replicas: now[s.id] ?? s.replicas })), containers: w.containers.map((c) => (c.id === CTR ? { ...c, running: false } : c)) };
};

let host: SourceHostFake;
afterEach(() => host?.dispose());

function build(o: Partial<SourceHostFakeOptions> = {}, refs = REFS) {
  host = new SourceHostFake(world(o));
  const run = makeRun({ sourceKind: "dokploy", topology: "two-box", options: { sourceRunner: "agent", sourceHostServers: { _: "srv-src" } }, inputs: { sourceController: answered("agent" as const) } });
  const snap = makeSnap({ apps: refs.map((itemRef) => ({ itemRef, name: itemRef.split(":")[2] })), services: [] });
  const handler = new FreezeHandler(new StepHandlerRegistryService(), new FakeDataPort(snap), new FakeSourceApi(), host, new FakeCaps());
  const ctx = (c: Partial<Parameters<typeof makeCtx>[0]> = {}): CtxHarness => makeCtx({ key: "FREEZE", run, approval: APPROVAL, steps: { DATA_SEED: { status: "PASSED" }, DNS_PREPARE: { status: "SKIPPED" } }, ...c } as Parameters<typeof makeCtx>[0]);
  return { handler, ctx, snap };
}
const counts = () => Object.fromEntries(host.services().map((s) => [s.id, s.replicas]));

// Every docker call of the real scripts starts a process. The three tests with this limit make 14 to 19 of them: 0.6 to 0.7 s on an idle
// machine, 1.9 s at background priority, and an estimated 7 s on a loaded CI host (a test with 11 calls ran past 4 s there).
const MANY_CALLS_MS = 15_000;

describe("FREEZE with the agent on a Dokploy host", () => {
  it("scales the services to zero, stops the compose containers and records both", async () => {
    const { handler, ctx } = build();
    const h = ctx();
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toEqual({ outcome: "done" });
    expect(h.comp.freeze).toEqual(FROZEN); // one already at zero is not in it: it is never started later
    expect(counts()).toEqual({ [WEB]: 0, [OFF]: 0, [OTHER]: 1, [STACK]: 0 });
    expect(host.container(CTR).running).toBe(false);
    expect(host.container(ctrId("b")).running).toBe(true); // a Swarm task is never stopped as a container
    expect(host.forbiddenCalls()).toEqual([]);
  }, MANY_CALLS_MS);

  it("reads the frozen source as stopped, and an abort restores the counts", async () => {
    const { handler, ctx } = build(frozenWorld());
    const h = ctx({ steps: { FREEZE: { compensation: { freeze: FROZEN } } } } as never);
    const obs = await handler.observe(h.ctx);
    expect(obs.states).toEqual({ total: 3, stopped: 3, running: 0, unknown: 0 });
    expect(handler.postGate(h.ctx, obs).passed).toBe(true);
    expect(await handler.compensate(h.ctx, "abort")).toEqual({ outcome: "done" });
    expect(counts()).toEqual({ [WEB]: 3, [OFF]: 0, [OTHER]: 1, [STACK]: 2 });
    expect(host.container(CTR).running).toBe(true);
    expect(host.forbiddenCalls()).toEqual([]);
  }, MANY_CALLS_MS);

  it("a service that Dokploy deployed again after the freeze is a running writer", async () => {
    const read = async (web: number) => {
      const { ctx, snap } = build(frozenWorld(web));
      const later = makeCtx({ key: "DATA_FINAL", run: ctx().ctx.run, steps: { FREEZE: { status: "PASSED", compensation: { freeze: FROZEN } } } } as never);
      const view = await readFrozenWriters(later.ctx, snap, { host });
      host.dispose();
      return view;
    };
    expect(await read(0)).toMatchObject({ running: [], unknown: 0, total: 4 });
    expect((await read(1))!.running).toEqual(["shop-web-k3x9qa"]);
  }, MANY_CALLS_MS);

  it("stops nothing for a service without a replica count, and nobody can accept it as not found", async () => {
    const { handler, ctx } = build({ services: [{ id: WEB, name: "shop-web-k3x9qa", image: "a:1", replicas: 1, global: true }, { id: STACK, name: "shop-stk-bbbbbb_api", image: "api:1", replicas: 2, stack: "shop-stk-bbbbbb" }] });
    const h = ctx({ steps: { FREEZE: { evidence: { attestations: [{ checkId: UNRESOLVED_CHECK, byUserId: "user1", at: "x" }], attachments: [] } } } } as never);
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toMatchObject({ outcome: "fail", code: DATA_CODES.freezeNotScalable, params: { count: 1, names: ["shop-web-k3x9qa"] } });
    expect(h.comp.freeze).toBeUndefined();
    expect(host.calls().some((c) => c[1] === "scale")).toBe(false);
  });

  it("a global service that appears after the freeze is a running writer", async () => {
    const { ctx, snap } = build({ services: [{ id: WEB, name: "shop-web-k3x9qa", image: "a:1", replicas: 1, global: true }] }, REFS.slice(0, 1));
    const later = makeCtx({ key: "DATA_FINAL", run: ctx().ctx.run, steps: { FREEZE: { status: "PASSED", compensation: { freeze: { controller: "agent", containers: [] } } } } } as never);
    expect((await readFrozenWriters(later.ctx, snap, { host }))!.running).toEqual(["shop-web-k3x9qa"]);
  });

  it("stops nothing when an item matches nothing (a name with a dot is not dropped either): the operator is asked", async () => {
    const { handler, ctx } = build({}, ["app:_:my.site-ab12cd", "app:_:shop-gone-dddddd"]);
    const h = ctx();
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toMatchObject({ outcome: "wait", wait: { code: DATA_CODES.freezeContainerUnresolved, params: { count: 2 } } });
    expect(h.comp.freeze).toBeUndefined();
    expect(host.calls().some((c) => c[1] === "scale")).toBe(false);
  });

  it("refuses a cluster of several nodes, and a host whose services cannot be read, before anything is stopped", async () => {
    const many = build({ nodes: 3 });
    const h = many.ctx();
    expect(await many.handler.act(h.ctx, await many.handler.observe(h.ctx))).toMatchObject({ outcome: "fail", code: DATA_CODES.freezeSeveralNodes, params: { nodes: 3 } });
    expect(counts()[WEB]).toBe(3);
    host.dispose();
    const worker = build({ services: undefined });
    const h2 = worker.ctx();
    expect(await worker.handler.act(h2.ctx, await worker.handler.observe(h2.ctx))).toMatchObject({ outcome: "fail", code: DATA_CODES.freezeAgentFailed });
    expect(host.container(CTR).running).toBe(true);
  });
});

describe("Dokploy service scripts", () => {
  const svc = { id: WEB, name: "shop-web-k3x9qa", image: "a:1", replicas: 3, itemRef: REFS[0] };
  const run = async (script: string) => (await host.run("s", script, "migrate", 20_000)).output;

  it("a task that does not end is a failure, never a stop", async () => {
    host = new SourceHostFake(world({ stuck: [WEB] }));
    expect(parseMarks(await run(buildServiceStopScript([svc], 1)), "TUGRA_SVC_STOP", ["stopped", "failed"], [WEB]).get(WEB)).toBe("failed");
    expect(parseMarks(await run(buildServiceStateScript([svc])), "TUGRA_SVC_STATE", ["true", "false"], [WEB]).get(WEB)).toBe("true");
  });
  it("a container that still shuts down is a running writer, although Swarm counts no task", async () => {
    host = new SourceHostFake(world({ services: [{ id: WEB, name: svc.name, image: "a:1", replicas: 0, lingering: 1 }] }));
    expect(parseMarks(await run(buildServiceStopScript([svc], 0)), "TUGRA_SVC_STOP", ["stopped", "failed"], [WEB]).get(WEB)).toBe("failed");
    expect(parseMarks(await run(buildServiceStateScript([svc])), "TUGRA_SVC_STATE", ["true", "false"], [WEB]).get(WEB)).toBe("true");
  });
  it("a recorded service with another name, or gone, is left alone", async () => {
    host = new SourceHostFake(world());
    const other = { ...svc, name: "someone-else" };
    const gone = { ...svc, id: "goneserviceid00000000009" };
    const out = parseMarks(await run(buildServiceStopScript([other, gone], 1)), "TUGRA_SVC_STOP", ["stopped", "gone", "mismatch"], [WEB, gone.id]);
    expect([...out]).toEqual([[WEB, "mismatch"], [gone.id, "gone"]]);
    expect(counts()[WEB]).toBe(3);
  });
  it("a service that was started meanwhile keeps its count", async () => {
    host = new SourceHostFake(world({ services: [{ id: WEB, name: svc.name, image: "a:1", replicas: 1 }] }));
    expect(parseMarks(await run(buildServiceStartScript([svc])), "TUGRA_SVC_START", ["started"], [WEB]).get(WEB)).toBe("started");
    expect(counts()[WEB]).toBe(1);
  });
  it("when docker does not answer nothing is called gone or stopped", async () => {
    host = new SourceHostFake({ containers: [] });
    expect(await run(buildServiceStateScript([svc]))).toBe(`TUGRA_SVC_STATE\t${WEB}\tfailed\n`);
    expect(await run(buildServiceStopScript([svc], 1))).toBe(`TUGRA_SVC_STOP\t${WEB}\tfailed\n`);
  });
  it("refuses what it cannot quote safely, and drops lines it did not ask for", () => {
    expect(() => buildDokployInspectScript(["app:_:a b"])).toThrow();
    for (const bad of [{ ...svc, id: "x; reboot" }, { ...svc, name: "a b" }, { ...svc, replicas: -1 }]) expect(() => buildServiceStopScript([bad])).toThrow();
    const line = (...f: string[]) => f.join("\t");
    const d = parseDokployInspect([line("TUGRA_NODES", "1"), line("TUGRA_SVC", REFS[0], WEB, "n", "a:1", "2"), line("TUGRA_SVC", "app:_:x", OFF, "n", "a:1", "2"), line("TUGRA_SVC", REFS[0], OTHER, "n", "a:1; id", "2"), line("TUGRA_DCTR", REFS[0], "short", "n", "a", "", "running")].join("\n"), REFS);
    expect(d).toEqual({ nodes: 1, services: [{ id: WEB, name: "n", image: "a:1", replicas: 2, itemRef: REFS[0] }], containers: [], unsupported: [] });
  });
});
