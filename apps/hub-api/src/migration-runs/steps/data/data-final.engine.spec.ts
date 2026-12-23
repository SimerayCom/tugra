/** DATA_FINAL driven by the real engine: the wrap-up it records while it acts must count when the engine checks the step right after. */
import { STEP_KEYS } from "../../core/run-contract";
import { RunWorld } from "../../core/testing/run-world";
import { DataFinalHandler } from "./data-final.handler";
import { MigratorRunner } from "./launcher/migrator-runner.service";
import { MemoryCheckStore } from "./verify/check-store";
import { FakeCaps, FakeDataPort, FakeObjectPort, makeSnap } from "./testing/fakes";
import { SourceHostFake } from "./testing/source-host-fake";

const OWN = ["DATA_FINAL", "PREFLIGHT", "IMPORT", "REMAP_ENV", "DEPLOY_DARK"];

it("DATA_FINAL through the engine passes on its first pass", async () => {
  const w = new RunWorld({ stubKeys: STEP_KEYS.filter((k) => !OWN.includes(k)) });
  const data = new FakeDataPort(makeSnap({ apps: [{ itemRef: "app:s:abc", name: "web" }], services: [], databases: [], volumes: [] }));
  const host = new SourceHostFake({ containers: [] });
  const caps = new FakeCaps();
  new DataFinalHandler(w.registry, data, new FakeObjectPort(), caps, new MigratorRunner(host, data, caps), new MemoryCheckStore()).onModuleInit();
  const id = await w.create();
  await w.start(id);
  await w.settle(id);
  host.dispose();
  expect(w.store.step(id, "DATA_FINAL")).toMatchObject({ status: "PASSED", lastError: null, compensation: { wrapped: true } });
});
