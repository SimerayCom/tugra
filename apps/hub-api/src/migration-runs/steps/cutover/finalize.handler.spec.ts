import { Logger } from "@nestjs/common";
import { H, makeRig, zoneRec, type Rig, type RigOpts } from "./testing/cutover-rig";
import { Crash } from "./testing/step-driver";

beforeEach(() => jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined));
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const apps = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `a${i + 1}`, host: H(i + 1), hasData: true }));
const zoneFor = (n: number) => Array.from({ length: n }, (_, i) => zoneRec(`r${i + 1}`, H(i + 1)));

async function afterObserve(o: RigOpts = {}): Promise<Rig> {
  const rig = makeRig({ apps: apps(2), zone: zoneFor(2), ...o, options: { ttlPolicy: "skip-ack", ...(o.options ?? {}) } });
  const swap = rig.driver.run.topology === "swap-proxy";
  if (swap) {
    rig.world.server.proxyBind = "none";
    rig.host.tugra = { status: "running", ports: [] };
    for (const h of [H(1), H(2)]) rig.host.dark.set(h, { verify: 0, status: 200, traefik404: false });
  } else await rig.driver.drive(rig.handlers.dns);
  await rig.driver.drive(rig.handlers.tls);
  rig.driver.setStep("VERIFY", { status: "PASSED" });
  rig.driver.approve("VERIFY", "d".repeat(64), { acceptDataRisk: true, expiresAt: null });
  expect((await rig.driver.drive(rig.handlers.cut, { between: () => rig.cutover.idle() })).status).toBe("PASSED");
  rig.driver.setStep("CUTOVER", { status: "PASSED" });
  rig.driver.setStep("OBSERVE", { status: "PASSED" });
  return rig;
}

describe("FINALIZE", () => {
  it("restores the original TTL of every verified host, revokes the migration token and stamps the window end", async () => {
    const rig = await afterObserve();
    expect(rig.zone.records.map((r) => r.ttl)).toEqual([60, 60]);
    rig.driver.run.freezeEndedAt = null;
    const r = await rig.driver.drive(rig.handlers.fin);
    expect(r.status).toBe("PASSED");
    expect(rig.zone.records.map((x) => x.ttl)).toEqual([3600, 3600]);
    expect(rig.prisma.cutoverDomain.rows.every((x) => x.finalizedAt)).toBe(true);
    expect(rig.world.tokenActive).toBe(false);
    expect(rig.driver.eventCodes()).toEqual(expect.arrayContaining(["finalize.ttl-restored", "finalize.token-revoked"]));
    expect(rig.driver.run.freezeEndedAt).toBeInstanceOf(Date);
  });

  it("says by name which apps no longer deploy on a push in Coolify (the freeze switched it off), and still passes", async () => {
    const rig = await afterObserve();
    rig.world.names.set("app:_:a1", "shop");
    const api = [
      { kind: "application", uuid: "a1", itemRef: "app:_:a1", autoDeployHeld: true, autoDeployOff: true },
      { kind: "application", uuid: "a2", itemRef: "app:_:a2" }, // it was off before the move: nothing to say
      { kind: "database", uuid: "d1", itemRef: "database:_:d1" },
    ];
    rig.driver.setStep("FREEZE", { status: "PASSED", compensation: { freeze: { controller: "api", api, idle: [{ kind: "application", uuid: "gone1", itemRef: "app:_:gone1", autoDeployHeld: true, autoDeployOff: true }] } } });
    const r = await rig.driver.drive(rig.handlers.fin);
    expect(r.status).toBe("PASSED");
    expect(r.gate!.checks).toContainEqual(expect.objectContaining({ status: "warn", code: "finalize.source-auto-deploy-off", params: { count: 2, names: ["shop", "gone1"] } }));
  });

  it("an app whose auto-deploy could not be switched off is never called off: a push there still starts the old copy", async () => {
    const rig = await afterObserve();
    rig.world.names.set("app:_:a1", "shop");
    const item = (uuid: string, over: object) => ({ kind: "application", uuid, itemRef: `app:_:${uuid}`, ...over });
    // a2 has no mark: frozen by a hub that did not record whether the switch was made, so nothing is claimed about it
    rig.driver.setStep("FREEZE", { status: "PASSED", compensation: { freeze: { controller: "api", api: [item("a1", { autoDeployHeld: true, autoDeployOff: false }), item("a2", { autoDeployHeld: true })] } } });
    const r = await rig.driver.drive(rig.handlers.fin);
    expect(r.status).toBe("PASSED");
    expect(r.gate!.checks).toContainEqual(expect.objectContaining({ status: "warn", code: "finalize.source-auto-deploy-on", params: { count: 1, names: ["shop"] } }));
    expect(r.gate!.checks.map((c) => c.code)).not.toContain("finalize.source-auto-deploy-off");
  });

  it("says nothing of Coolify's auto-deploy when the freeze switched none off", async () => {
    const rig = await afterObserve();
    rig.driver.setStep("FREEZE", { status: "PASSED", compensation: { freeze: { controller: "api", api: [{ kind: "application", uuid: "a1", itemRef: "app:_:a1" }] } } });
    const r = await rig.driver.drive(rig.handlers.fin);
    expect(r.status).toBe("PASSED");
    expect(r.gate!.checks.map((c) => c.code)).not.toContain("finalize.source-auto-deploy-off");
  });

  it("is idempotent: a second pass touches nothing", async () => {
    const rig = await afterObserve();
    await rig.driver.drive(rig.handlers.fin);
    const patches = rig.zone.calls.filter((c) => c.startsWith("patch:")).length;
    const r = await rig.driver.tick(rig.handlers.fin);
    expect(r.status).toBe("PASSED");
    expect(rig.driver.rec("FINALIZE").attempt).toBe(1);
    expect(rig.zone.calls.filter((c) => c.startsWith("patch:")).length).toBe(patches);
  });

  it("a crash between the TTL restore and the token revoke resumes without restoring twice", async () => {
    const rig = await afterObserve();
    rig.world.mutations = 0;
    rig.world.crashAt = { n: 1, methods: ["revokeMigrationToken"] };
    await expect(rig.driver.tick(rig.handlers.fin)).rejects.toBeInstanceOf(Crash);
    expect(rig.zone.records.map((x) => x.ttl)).toEqual([3600, 3600]);
    const patches = rig.zone.calls.filter((c) => c.startsWith("patch:")).length;
    rig.world.crashAt = null;
    expect((await rig.driver.drive(rig.handlers.fin)).status).toBe("PASSED");
    expect(rig.zone.calls.filter((c) => c.startsWith("patch:")).length).toBe(patches);
    expect(rig.world.tokenActive).toBe(false);
  });

  it("needs CUTOVER and OBSERVE behind it (a skipped OBSERVE counts)", async () => {
    const rig = await afterObserve();
    rig.driver.setStep("OBSERVE", { status: "RUNNING" });
    const r = await rig.driver.tick(rig.handlers.fin);
    expect(r.status).toBe("WAITING_OPERATOR");
    expect(r.gate!.checks.find((c) => c.id === "finalize.observe-passed")).toMatchObject({ status: "fail" });
    rig.driver.setStep("OBSERVE", { status: "SKIPPED" });
    expect((await rig.driver.drive(rig.handlers.fin)).status).toBe("PASSED");
  });

  it("manualFinalize waits for a typed approval bound to the verified hosts; a stale hash is void and nothing is finalized meanwhile", async () => {
    const rig = await afterObserve({ options: { manualFinalize: true } });
    const w = await rig.driver.tick(rig.handlers.fin);
    expect(w.status).toBe("WAITING_APPROVAL");
    const binding = (w.wait as unknown as { binding: { inputHash: string; confirm: string; ponr: boolean } }).binding;
    expect(binding).toMatchObject({ confirm: "run-id", ponr: false });
    expect(rig.zone.records.map((x) => x.ttl)).toEqual([60, 60]);
    rig.driver.approve("FINALIZE", "0".repeat(64));
    expect((await rig.driver.tick(rig.handlers.fin)).status).toBe("WAITING_APPROVAL");
    rig.driver.approve("FINALIZE", binding.inputHash);
    expect((await rig.driver.drive(rig.handlers.fin)).status).toBe("PASSED");
    expect(rig.zone.records.map((x) => x.ttl)).toEqual([3600, 3600]);
  });

  it("swap-proxy has no DNS to restore: only the token is revoked", async () => {
    const rig = await afterObserve({ run: { topology: "swap-proxy", mode: "takeover" } });
    const finalize = jest.spyOn(rig.cutover, "finalize");
    const r = await rig.driver.drive(rig.handlers.fin);
    expect(r.status).toBe("PASSED");
    expect(finalize).not.toHaveBeenCalled();
    expect(rig.world.tokenActive).toBe(false);
  });

  it("a token that is already gone still passes", async () => {
    const rig = await afterObserve();
    rig.world.tokenActive = false;
    const r = await rig.driver.drive(rig.handlers.fin);
    expect(r.status).toBe("PASSED");
    expect(rig.driver.eventCodes()).toContain("finalize.token-already-revoked");
  });

  it("it is irreversible and benign: every compensation is a no-op", async () => {
    const rig = await afterObserve();
    await rig.driver.drive(rig.handlers.fin);
    for (const how of ["abort", "cleanup", "reverse"] as const) expect((await rig.driver.compensate(rig.handlers.fin, how)).outcome).toBe("nothing-to-do");
    expect(rig.zone.records.map((x) => x.ttl)).toEqual([3600, 3600]);
  });

  it("dry run writes nothing", async () => {
    const rig = makeRig({ apps: apps(1), zone: zoneFor(1), run: { dryRun: true, options: undefined } });
    await rig.driver.tick(rig.handlers.fin);
    expect(rig.driver.rec("FINALIZE").progress!.dryRun!.map((i) => i.code)).toEqual(["finalize.dry.restore-ttl", "finalize.dry.revoke-token"]);
    expect(rig.world.tokenActive).toBe(true);
    expect(rig.writes).toEqual([]);
  });
});

describe("FINALIZE: the importer's source tags", () => {
  it("takes imported / coolify / coolify-service off the run's apps, keeps the owner's tags and says how many apps changed", async () => {
    const rig = await afterObserve();
    rig.world.appTags.set("a1", ["imported", "coolify", "prod", "team-blue"]);
    rig.world.appTags.set("a2", ["imported", "coolify-service"]);
    const r = await rig.driver.drive(rig.handlers.fin);
    expect(r.status).toBe("PASSED");
    expect(rig.world.appTags.get("a1")).toEqual(["prod", "team-blue"]);
    expect(rig.world.appTags.get("a2")).toEqual([]);
    const ev = rig.driver.events.find((e) => e.code === "finalize.source-tags-cleared");
    expect(ev).toMatchObject({ level: "info", params: { count: 2 } });
  });

  it("a second pass changes nothing and says nothing", async () => {
    const rig = await afterObserve();
    rig.world.appTags.set("a1", ["imported", "dokploy", "keep"]);
    await rig.driver.drive(rig.handlers.fin);
    await rig.driver.tick(rig.handlers.fin);
    expect(rig.world.appTags.get("a1")).toEqual(["keep"]);
    expect(rig.driver.eventCodes().filter((c) => c === "finalize.source-tags-cleared")).toHaveLength(1);
  });

  it("a failure is reported but never fails the step", async () => {
    const rig = await afterObserve();
    rig.world.clearTagsFails = true;
    rig.world.appTags.set("a1", ["imported", "coolify"]);
    const r = await rig.driver.drive(rig.handlers.fin);
    expect(r.status).toBe("PASSED");
    expect(rig.world.tokenActive).toBe(false);
    expect(rig.driver.events.find((e) => e.code === "finalize.source-tags-failed")).toMatchObject({ level: "warn" });
    expect(rig.driver.eventCodes()).not.toContain("finalize.source-tags-cleared");
  });

  it("covers the ops an IMPORT retry left behind as well as the current one", async () => {
    const rig = await afterObserve();
    rig.driver.run.opHistory = ["op0"];
    const spy = jest.spyOn(rig.world, "clearSourceTags");
    await rig.driver.drive(rig.handlers.fin);
    expect(spy).toHaveBeenCalledWith(["op1", "op0"]);
  });
});

describe("FINALIZE: a lowered TTL that never flipped", () => {
  const withBlockedHost = async (): Promise<Rig> => {
    const rig = makeRig({ apps: apps(3), zone: zoneFor(3), options: { ttlPolicy: "skip-ack" } });
    await rig.driver.drive(rig.handlers.dns);
    await rig.driver.drive(rig.handlers.tls);
    // DNS_PREPARE lowered all three TTLs; the third host is then parked (tunnel-routed) and never flips
    const third = rig.prisma.cutoverDomain.rows.find((r) => r.hostname === H(3))!;
    third.state = "BLOCKED";
    third.blockReason = "tunnel-routed";
    rig.driver.setStep("VERIFY", { status: "PASSED" });
    rig.driver.approve("VERIFY", "d".repeat(64), { acceptDataRisk: true, expiresAt: null });
    expect((await rig.driver.drive(rig.handlers.cut, { between: () => rig.cutover.idle() })).status).toBe("PASSED");
    rig.driver.setStep("CUTOVER", { status: "PASSED" });
    rig.driver.setStep("OBSERVE", { status: "PASSED" });
    return rig;
  };

  it("puts the original TTL back on a host that was lowered but never flipped (BLOCKED), not only on the verified ones", async () => {
    const rig = await withBlockedHost();
    expect(rig.zone.records.map((r) => r.ttl)).toEqual([60, 60, 60]);
    const r = await rig.driver.drive(rig.handlers.fin);
    expect(r.status).toBe("PASSED");
    expect(rig.zone.records.map((x) => x.ttl)).toEqual([3600, 3600, 3600]);
    expect(rig.driver.eventCodes()).toContain("finalize.ttl-restored-unflipped");
  });

  it("the post gate names a lowered-but-unflipped host as pending until it is restored", async () => {
    const rig = await withBlockedHost();
    const gate = await rig.driver.postGateOf(rig.handlers.fin);
    expect(gate.passed).toBe(false);
    expect(gate.checks.find((c) => c.id === "finalize.ttl-unflipped")).toMatchObject({ status: "fail", code: "finalize.ttl-unflipped-pending", params: { hosts: [H(3)] } });
    await rig.driver.drive(rig.handlers.fin);
    expect((await rig.driver.postGateOf(rig.handlers.fin)).passed).toBe(true);
  });
});

