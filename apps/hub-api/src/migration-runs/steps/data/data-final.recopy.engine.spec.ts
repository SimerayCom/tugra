/** DATA_FINAL driven by the real engine: what the step records while it observes and acts must hold for the rest of the same pass. */
import { join } from "node:path";
import { STEP_KEYS } from "../../core/run-contract";
import { usePrismaStore } from "../../core/testing/prisma-over-memory";
import { RunWorld } from "../../core/testing/run-world";
import { DataFinalHandler } from "./data-final.handler";
import { MigratorRunner } from "./launcher/migrator-runner.service";
import { FakeCaps, FakeDataPort, FakeObjectPort, FakeSourceApi, copied, database, makeSnap } from "./testing/fakes";
import { SourceHostFake } from "./testing/source-host-fake";
import { MemoryCheckStore } from "./verify/check-store";

const OWN = ["DATA_FINAL", "PREFLIGHT", "IMPORT", "REMAP_ENV", "DEPLOY_DARK"];
const APP = "app:_:wapp1";
const DB = "database:_:db1";

async function world(store: string, snap: ReturnType<typeof makeSnap>, runner: "operator" | "agent", running: boolean) {
  const w = new RunWorld({ stubKeys: STEP_KEYS.filter((k) => !OWN.includes(k)) });
  const data = new FakeDataPort(snap);
  const caps = new FakeCaps();
  const host = new SourceHostFake({ containers: [] });
  const api = new FakeSourceApi();
  api.states.set("wapp1", running ? "running" : "stopped");
  const migrator = new MigratorRunner(host, data, caps, join(host.dir, "runs"));
  new DataFinalHandler(w.registry, data, new FakeObjectPort(), caps, migrator, new MemoryCheckStore(), undefined, api).onModuleInit();
  (w.store as unknown as { seq: number }).seq = 1_000_000; // the launcher takes ids of a real length only
  if (store === "prisma") usePrismaStore(w);
  const id = await w.create();
  const run = w.store.runs.get(id)!;
  if (runner === "agent") run.options = { ...(run.options as object), sourceRunner: "agent", sourceHostServers: { _: "srv-src" } } as never;
  run.freezeStartedAt = new Date(w.clock.now().getTime() - 3_600_000);
  w.store.stepRows.get(id)!.find((s) => s.key === "FREEZE")!.compensation = { freeze: { controller: "api", api: [{ kind: "application", uuid: "wapp1", itemRef: APP }] } } as never;
  await w.start(id);
  await w.settle(id);
  return { w, id, data, api, host, migrator, step: () => w.store.step(id, "DATA_FINAL"), launches: () => host.runs.filter((r) => r.script.includes("TUGRA_RUN_EOF")).length };
}

describe.each(["memory", "prisma"])("DATA_FINAL through the engine, %s store", (store) => {
  it("passes as soon as the data is in and it has wrapped up", async () => {
    const t = await world(store, makeSnap({ apps: [{ itemRef: APP, name: "shop" }], volumes: [copied("volume:_:wapp1:data")] }), "operator", false);
    expect(t.step()).toMatchObject({ status: "PASSED", lastError: null });
    t.host.dispose();
  });

  it("copies the databases once more after a writer ran and was stopped, and that one copy is enough", async () => {
    const old = new Date(new RunWorld().clock.now().getTime() - 60_000).toISOString();
    const dump = (finishedAt: string) => makeSnap({ apps: [{ itemRef: APP, name: "shop" }], databases: [database(DB, { task: "done", finishedAt })] });
    const t = await world(store, dump(old), "agent", true);
    const seen = () => (t.step().compensation as { writersRestarted?: { at: string; clearedAt?: string } } | null)?.writersRestarted;
    expect(seen()).toMatchObject({ names: ["shop"] });
    expect(t.launches()).toBe(0); // held while the writer runs
    // the owner stops the writer: the dump is taken again
    const doneAt = (at: string) => new Date(at).getTime() + 5_000;
    t.migrator.status = async (_run, launch) => (launch ? { state: t.w.clock.now().getTime() >= doneAt(launch.at) ? "finished" : "running", rc: 0, result: null } : null) as never;
    t.data.snapshot = async () => {
      const launch = (t.step().compensation as { launch?: { at: string } } | null)?.launch;
      return dump(launch && t.w.clock.now().getTime() >= doneAt(launch.at) ? new Date(doneAt(launch.at)).toISOString() : old);
    };
    t.api.states.set("wapp1", "stopped");
    t.w.clock.advance(60_000);
    await t.w.settle(t.id);
    expect(t.launches()).toBe(1);
    expect(seen()?.clearedAt).toBeDefined(); // what the look before the launch recorded is still there after it
    expect(t.step()).toMatchObject({ status: "PASSED", lastError: null });
    t.host.dispose();
  });
});
