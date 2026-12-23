/** FREEZE driven by the real engine: what a step records while it acts must count when the engine checks the step right after. */
import { STEP_KEYS } from "../../core/run-contract";
import { RunWorld } from "../../core/testing/run-world";
import { FreezeHandler } from "./freeze.handler";
import { FakeCaps, FakeDataPort, FakeSourceApi, makeSnap } from "./testing/fakes";
import { SourceHostFake, ctrId } from "./testing/source-host-fake";

const OWN = ["FREEZE", "PREFLIGHT", "IMPORT", "REMAP_ENV", "DEPLOY_DARK"];

async function approveFreeze(controller: "api" | "agent" | "manual", o: { stopped?: string[]; compensation?: unknown; stopSource?: boolean } = {}) {
  const w = new RunWorld({ stubKeys: STEP_KEYS.filter((k) => !OWN.includes(k)) });
  const data = new FakeDataPort(makeSnap({ apps: [{ itemRef: "app:s:abc", name: "web" }, { itemRef: "app:s:def", name: "api" }], services: [] }));
  const api = new FakeSourceApi();
  for (const u of o.stopped ?? []) api.states.set(u, "stopped");
  const host = new SourceHostFake({ containers: ["abc", "def"].map((u, i) => ({ id: ctrId(i ? "b" : "a"), name: `${u}-17000000000${i}`, image: `${u}:1`, ports: "", running: !o.stopped?.includes(u) })) });
  new FreezeHandler(w.registry, data, api, host, new FakeCaps()).onModuleInit();
  const base = w.createBody();
  const id = await w.create({ options: { ...base.options, ...(o.stopSource ? { stopSource: true } : {}) }, inputs: { sourceController: controller, tickGapAcceptMinutes: 10_000 } } as never);
  if (controller === "agent") {
    const r = w.store.runs.get(id)!;
    r.options = { ...(r.options as object), sourceHostServers: { s: "srv-src" } } as never; // the hub derives it from the agent on the source host
  }
  await w.start(id);
  await w.settle(id);
  if (o.compensation) w.store.stepRows.get(id)!.find((r) => r.key === "FREEZE")!.compensation = o.compensation as never;
  await w.approveCurrent(id, { confirmName: id });
  await w.settle(id, "approve");
  host.dispose();
  const st = w.store.step(id, "FREEZE");
  return { status: st.status, lastError: st.lastError, api };
}

describe("FREEZE through the engine passes on the first approval", () => {
  it("api: something runs", async () => {
    expect(await approveFreeze("api", { stopped: ["def"] })).toMatchObject({ status: "PASSED", lastError: null });
  });

  it("api: everything was already stopped", async () => {
    expect(await approveFreeze("api", { stopped: ["abc", "def"] })).toMatchObject({ status: "PASSED", lastError: null });
  });

  it("agent: the containers it just stopped", async () => {
    expect(await approveFreeze("agent")).toMatchObject({ status: "PASSED", lastError: null });
  });

  it("manual, with the migrator stopping the source itself", async () => {
    expect(await approveFreeze("manual", { stopSource: true })).toMatchObject({ status: "PASSED", lastError: null });
  });

  it("api: a hub that stopped before the last auto-deploy switch finishes by itself", async () => {
    const item = (u: string) => ({ kind: "application", uuid: u, itemRef: `app:s:${u}`, autoDeployHeld: true });
    const r = await approveFreeze("api", { stopped: ["abc", "def"], compensation: { freeze: { controller: "api", api: [item("abc")], idle: [item("def")] }, autoDeployPending: true } });
    expect(r).toMatchObject({ status: "PASSED", lastError: null });
    expect(Object.fromEntries(r.api.autoDeploys)).toEqual({ abc: false, def: false });
  });
});
