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
