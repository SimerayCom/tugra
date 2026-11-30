import { ConflictException, ForbiddenException, Logger } from "@nestjs/common";
import { ACTOR, RunWorld, defaultPlan } from "../../core/testing/run-world";
import { CLEANUP_REQUEST_KEY } from "../../core/run-engine.service";
import { TEAM } from "../../core/testing/run-world";
import { item, safetyWorld } from "./testing/safety-world";
import { InMemoryRunHints } from "./baseline/run-hints";

// the specs drive a whole run through the engine on a fake clock; give a loaded CI machine room
jest.setTimeout(30_000);

beforeAll(() => {
  jest.spyOn(Logger.prototype, "warn").mockImplementation();
  jest.spyOn(Logger.prototype, "error").mockImplementation();
  jest.spyOn(Logger.prototype, "log").mockImplementation();
});

const importStep = async (w: RunWorld, id: string) => (await w.view(id)).steps.find((s) => s.key === "IMPORT")!;

describe("IMPORT", () => {
  it("applies the frozen secret-free input exactly once and records the op on the run", async () => {
    const w = new RunWorld();
    const id = await w.create({ environmentId: "env1", acks: [{ code: "app.env.unresolved" }], dbDataModes: { "database:_:db1": "volume" } });
    const seen: unknown[] = [];
    const orig = w.port.apply.bind(w.port);
    w.port.apply = async (u, input) => {
      seen.push(input);
      return orig(u, input);
    };
    await w.start(id);
    await w.settle(id);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ sourceKind: "coolify", sessionId: "s1", targetServerId: "srv1", environmentId: "env1", dbDataModes: { "database:_:db1": "volume" } });
    expect(JSON.stringify(seen[0])).not.toMatch(/token|password|secret/i);
    expect(w.store.row(id).opId).toBe("op-1");
    expect((await importStep(w, id)).progress).toMatchObject({ unit: "item" });
    expect(w.store.step(id, "IMPORT").compensation).toMatchObject({ applyDone: true });
  });

  it("an op that is still fanning out is polled, not re-applied", async () => {
    const w = new RunWorld();
    const id = await w.run();
    expect(w.port.calls.filter((c) => c === "apply")).toHaveLength(1);
    expect(w.clock.sleeps).toBeGreaterThan(0);
    expect(w.status(id)).toBe("COMPLETED");
  });

  it("a rollback that finds leftovers fails with import.rollback-incomplete (no silent duplicate on re-apply)", async () => {
    const w = new RunWorld();
    w.port.failItems.add("app:_:web");
    const orig = w.port.rollbackOp.bind(w.port);
    w.port.rollbackOp = async (u, op, o) => {
      await orig(u, op, o);
      const t = w.port.ops.get(op)!.tasks.find((x) => x.status === "ROLLED_BACK" || x.status === "DONE");
      if (t) t.status = "DONE"; // the importer skipped one resource ("rollback skipped: ...")
    };
    const id = await w.run();
    await w.service.retry(ACTOR, id, "IMPORT", {});
    await w.settle(id, "retry");
    expect(w.store.row(id).failureCode).toBe("import.rollback-incomplete");
    expect((await importStep(w, id)).allowed.retry).toBe(false);
  });

  it("apply refusals become deterministic codes: plan-changed is final, a coded conflict keeps its code", async () => {
    const w = new RunWorld();
    w.port.failApplyWith = new ConflictException("the plan changed since it was previewed - re-run the plan and review again");
    const id = await w.run();
    expect(w.store.row(id).failureCode).toBe("import.plan-changed");
    expect((await importStep(w, id)).allowed.retry).toBe(false);

    const w2 = new RunWorld();
    w2.port.failApplyWith = new ConflictException({ statusCode: 409, message: "x", code: "import.mapping_required" });
    const id2 = await w2.run();
    expect(w2.store.row(id2).failureCode).toBe("import.apply.mapping-required");
    expect(w2.store.step(id2, "IMPORT").compensation).toMatchObject({ applyStartedAt: null }); // the service answered: no op was created

    const w3 = new RunWorld();
    w3.port.failApplyWith = new ForbiddenException("insufficient permission for this team");
    const id3 = await w3.run();
    expect(w3.store.row(id3).failureCode).toBe("import.apply.http-403");
    expect(w3.store.step(id3, "IMPORT").compensation).toMatchObject({ applyStartedAt: null }); // a definitive refusal created no op

    // an UNKNOWN failure (not an HTTP answer) may have created the op: the marker stays so a retry adopts it
    const w4 = new RunWorld();
    w4.port.failApplyWith = new Error("socket hang up") as never;
    const id4 = await w4.run();
    expect(w4.store.row(id4).failureCode).toBe("import.apply.failed");
    expect(w4.store.step(id4, "IMPORT").compensation).toMatchObject({ applyStartedAt: expect.any(String) });
  });

  it("the apply refusing for want of the owner's consent (it ended between the check and the apply) is a failure the owner can retry after allowing it again, not a dead end", async () => {
    const w = new RunWorld();
    w.port.failApplyWith = new ForbiddenException({ statusCode: 403, code: "consent_required", message: "allow reading secret values for this import first" });
    const id = await w.run();
    expect(w.store.row(id).failureCode).toBe("import.apply.consent-required");
    expect((await importStep(w, id)).allowed.retry).toBe(true);
    expect(w.store.step(id, "IMPORT").compensation).toMatchObject({ applyStartedAt: null }); // nothing was created
  });

  it("the apply refused because the agent cannot tell variables of two apps apart is a named failure the owner can retry after updating the agent", async () => {
    const w = new RunWorld();
    w.port.failApplyWith = new ConflictException({ statusCode: 409, code: "env_agent_update_required", message: "update the agent on the Coolify host" });
    const id = await w.run();
    expect(w.store.row(id).failureCode).toBe("import.apply.env-agent-update-required");
    expect((await importStep(w, id)).allowed.retry).toBe(true);
    expect(w.store.step(id, "IMPORT").compensation).toMatchObject({ applyStartedAt: null }); // nothing was created
  });

  it("a git app that still needs a source is a warning, not a failure", async () => {
    const w = new RunWorld();
    w.port.gitStatus.set("app:_:web", "needs_source");
    const id = await w.run();
    const g = (await importStep(w, id)).gate!;
    expect(g.passed).toBe(true);
    expect(g.checks.find((c) => c.code === "import.git-needs-source")).toMatchObject({ status: "warn", params: { count: 1 } });
  });

  it("earlyStateless deploys only the apps that depend on nothing, right after the import; DEPLOY_DARK then skips them", async () => {
    const w = new RunWorld();
    const id = await w.run({ options: { ...w.createBody().options, deployWaves: "earlyStateless" } });
    expect(w.status(id)).toBe("COMPLETED");
    const deploys = w.port.calls.filter((c) => c.startsWith("deploy:"));
    expect(deploys).toHaveLength(2); // one per app, each exactly once overall
    const staticApp = [...w.port.ops.get("op-1")!.tasks].find((t) => t.name === "static-site")!.resourceId!;
    expect(deploys[0].startsWith(`deploy:${staticApp}:`)).toBe(true); // the stateless one went first, during IMPORT
    expect(w.store.step(id, "IMPORT").compensation).toMatchObject({ earlyAppIds: [staticApp] });
  });

  it("dry-run projects counts and unacked blockers without touching the importer", async () => {
    const w = new RunWorld();
    w.port.plan_ = defaultPlan({ items: [{ itemRef: "app:_:web", kind: "app", name: "web", proposed: {}, risks: [{ level: "blocker", code: "db.engine.noImport", message: "x" }], dependsOn: [] }] });
    const id = await w.create({ dryRun: true });
    await w.settle(id);
    const items = (await importStep(w, id)).progress!.dryRun!;
    expect(items.map((i) => i.code)).toEqual(expect.arrayContaining(["import.projection", "import.plan-fresh", "import.item-skipped"]));
    expect(w.port.calls).toEqual([]);
  });

  it("dry-run lists the warn risks that have a decision in them, once per code, and none of the others", async () => {
    const w = new RunWorld();
    const item = (name: string, code: string, level: "warn" | "info" = "warn") => ({ itemRef: `service:_:${name}`, kind: "service" as const, name, proposed: {}, risks: [{ level, code, message: "x" }], dependsOn: [] });
    w.port.plan_ = defaultPlan({
      items: [item("search", "service.image.floating"), item("cache", "service.image.floating"), item("blog", "service.deploy.manual"), item("mail", "app.git.private", "info")],
    });
    const id = await w.create({ dryRun: true });
    await w.settle(id);
    const items = (await importStep(w, id)).progress!.dryRun!.filter((i) => i.code === "import.risk-warning");
    expect(items).toEqual([{ code: "import.risk-warning", level: "warn", params: { risk: "service.image.floating", count: 2, items: ["search", "cache"] } }]);
  });
});

describe("IMPORT dry-run: the floating images behind the warning", () => {
  it("carry the member, the image the source writes and the version it shows, so the result screen can pin them", async () => {
    const w = new RunWorld();
    const svc = (name: string) => ({ itemRef: `service:_:${name}`, kind: "service" as const, name, proposed: { imageFloating: ["meili"] }, risks: [{ level: "warn" as const, code: "service.image.floating", message: "x" }], dependsOn: [] });
    const plan = defaultPlan({ items: [svc("search"), svc("cache")] });
    w.port.plan_ = { ...plan, preflight: { ...plan.preflight!, services: [{ name: "search", itemRef: "service:_:search", floating: [{ member: "meili", image: "getmeili/meilisearch:latest", seen: "getmeili/meilisearch:v1.8.0" }], members: 1, note: "" }, { name: "cache", itemRef: "service:_:cache", floating: [{ member: "meili", image: "getmeili/meilisearch:latest" }], members: 1, note: "" }] } } as never;
    const id = await w.create({ dryRun: true });
    await w.settle(id);
    const item = (await importStep(w, id)).progress!.dryRun!.find((i) => i.code === "import.risk-warning")!;
    expect(item.params).toMatchObject({ risk: "service.image.floating", count: 2, imageCount: 2, imageItems: ["service:_:cache", "service:_:search"], imageMembers: ["meili", "meili"], images: ["getmeili/meilisearch:latest", "getmeili/meilisearch:latest"], imageSeen: ["", "getmeili/meilisearch:v1.8.0"] });
  });

  it("a member pinned by the stack's own choices is not listed", async () => {
    const w = new RunWorld();
    const it1 = { itemRef: "service:_:search", kind: "service" as const, name: "search", proposed: { imageFloating: ["meili"] }, risks: [{ level: "warn" as const, code: "service.image.floating", message: "x" }], dependsOn: [] };
    w.port.plan_ = defaultPlan({ items: [it1] });
    const id = await w.create({ dryRun: true, serviceChoices: { "service:_:search": { pins: { meili: "getmeili/meilisearch:v1.8.0" } } } });
    await w.settle(id);
    const item = (await importStep(w, id)).progress!.dryRun!.find((i) => i.code === "import.risk-warning")!;
    expect(item.params).not.toHaveProperty("imageItems");
  });
});

describe("IMPORT abort covers what IMPORT itself left behind", () => {
  it("earlyStateless: an abort before DEPLOY_DARK starts stops the apps the early wave deployed", async () => {
    const w = new RunWorld({ stubs: { DNS_PREPARE: { blocked: (x) => !x.done.has("go") } } });
    const id = await w.run({ options: { ...w.createBody().options, deployWaves: "earlyStateless" } });
    expect(w.stepStatus(id, "DEPLOY_DARK")).toBe("PENDING");
    const early = (w.store.step(id, "IMPORT").compensation as { earlyAppIds: string[] }).earlyAppIds;
    expect(early).toHaveLength(1);
    expect(w.port.apps.get(early[0])!.status).toBe("RUNNING");
    await w.service.abort(ACTOR, id, { confirmName: id });
    await w.settle(id);
    expect(w.status(id)).toBe("ABORTED");
    expect(w.port.apps.get(early[0])!.status).toBe("STOPPED");
    expect(w.port.calls).toContain(`stopApp:${early[0]}`);
  });

  it("earlyStateless: an early deployment still queued at abort is cancelled and never brings the app up", async () => {
    const w = new RunWorld({ stubs: { DNS_PREPARE: { blocked: (x) => !x.done.has("go") } } });
    w.port.queueDeploys = true;
    const id = await w.create({ options: { ...w.createBody().options, deployWaves: "earlyStateless" } });
    await w.start(id);
    const pass = w.engine.drive(id);
    for (let i = 0; i < 2000 && !w.port.deploys.length; i++) await new Promise((r) => setImmediate(r));
    expect(w.port.deploys).toHaveLength(1);
    await w.service.abort(ACTOR, id, { confirmName: id });
    w.engine.interrupt(id);
    await pass;
    await w.settle(id);
    expect(w.status(id)).toBe("ABORTED");
    w.port.settleDeploys(); // the queue drains after the abort finished
    expect(w.port.deploys[0].status).toBe("CANCELLED");
    expect([...w.port.apps.values()].some((a) => a.status === "RUNNING")).toBe(false);
  });

  it("a crash between apply and recording the op id, then an abort: the orphan op is adopted, cancelled, and cleanable", async () => {
    const w = new RunWorld();
    const dying = w.bootId;
    const orig = w.port.apply.bind(w.port);
    w.port.apply = async (u, input) => {
      const r = await orig(u, input);
      w.store.killAfterOwnedWrites(1, dying); // the process dies right after the importer accepted the apply
      return r;
    };
    const id = await w.create();
    await w.start(id);
    await w.engine.drive(id);
    expect(w.store.isDead(dying)).toBe(true);
    expect(w.store.row(id).opId).toBeNull();
    w.restart();
    await w.service.abort(ACTOR, id, { confirmName: id });
    await w.settle(id);
    expect(w.status(id)).toBe("ABORTED");
    expect(w.port.calls).toContain("cancel:op-1");
    expect(w.store.row(id).opId).toBe("op-1");
    expect(w.store.codes(id)).toContain("import.op-adopted");
    // the adopted op makes the run cleanable
    await w.service.cleanup(ACTOR, id, { confirmName: id, includeData: false, dataConfirmNames: [] });
    await w.settle(id);
    expect(w.status(id)).toBe("ROLLED_BACK");
    expect(w.port.calls).toContain("rollback:op-1:run-owned");
  });
});

describe("IMPORT abort and cleanup", () => {
  async function abortedWorld() {
    const w = new RunWorld({ stubs: { TLS_PREISSUE: { blocked: (x) => !x.done.has("go") } } });
    const id = await w.run();
    expect(w.status(id)).toBe("WAITING");
    await w.service.abort(ACTOR, id, { confirmName: id });
    await w.settle(id);
    expect(w.status(id)).toBe("ABORTED");
    return { w, id };
  }

  it("abort cancels the op (revoking its token) but deletes nothing; the Tugra copies stay, stopped", async () => {
    const { w } = await abortedWorld();
    expect(w.port.calls).toContain("cancel:op-1");
    expect(w.port.calls.some((c) => c.startsWith("rollback:"))).toBe(false);
    expect([...w.port.apps.values()].every((a) => a.status === "STOPPED")).toBe(true);
    expect([...w.port.dbs.values()].every((d) => d.status === "STOPPED")).toBe(true);
    expect(w.port.apps.size + w.port.dbs.size).toBe(3);
  });

  it("cleanup needs admin scope + the typed run id, records the request for IMPORT and rolls back with the run-owned allowance", async () => {
    const { w, id } = await abortedWorld();
    await expect(w.service.cleanup({ ...ACTOR, scopes: ["deploy"] }, id, { confirmName: id, includeData: false, dataConfirmNames: [] })).rejects.toThrow(/insufficient-scope/);
    await expect(w.service.cleanup(ACTOR, id, { confirmName: "x", includeData: false, dataConfirmNames: [] })).rejects.toThrow(/bad-confirmation/);
    const v = await w.service.cleanup(ACTOR, id, { confirmName: id, includeData: false, dataConfirmNames: ["ignored"] });
    expect(v.status).toBe("ROLLING_BACK");
    expect(w.store.row(id).activeKey).toBe("srv:srv1"); // cleanup re-takes the server
    expect((w.store.step(id, "IMPORT").compensation as Record<string, unknown>)[CLEANUP_REQUEST_KEY]).toEqual({ includeData: false, dataConfirmNames: [] });
    await w.settle(id);
    // the started DB holds data: without includeData + its typed name it is kept and reported for manual removal
    expect(w.status(id)).toBe("ROLLED_BACK");
    expect(w.port.calls).toContain("rollback:op-1:run-owned");
    expect(w.port.apps.size).toBe(0);
    expect(w.port.dbs.size).toBe(1);
    expect((await w.service.report(ACTOR, id)).manual).toEqual([{ code: "import.cleanup-kept", params: { name: "pg-main", kind: "database" } }]);
    expect(w.store.row(id).activeKey).toBeNull();
  });

  it("includeData with the typed name removes the data-bearing database too", async () => {
    const { w, id } = await abortedWorld();
    await w.service.cleanup(ACTOR, id, { confirmName: id, includeData: true, dataConfirmNames: ["pg-main"] });
    await w.settle(id);
    expect(w.status(id)).toBe("ROLLED_BACK");
    expect(w.port.calls).toContain("rollback:op-1:run-owned:data");
    expect(w.port.dbs.size).toBe(0);
    expect((await w.service.report(ACTOR, id)).manual).toEqual([]);
  });

  it("cleanup is refused when another live run holds the server, and for a run that was not aborted", async () => {
    const { w, id } = await abortedWorld();
    const other = await w.create();
    await expect(w.service.cleanup(ACTOR, id, { confirmName: id, includeData: false, dataConfirmNames: [] })).rejects.toThrow(/server-has-live-run/);
    expect(w.status(id)).toBe("ABORTED");
    await w.service.abort(ACTOR, other, { confirmName: other });
    await w.settle(other);
    const fresh = await w.create();
    await expect(w.service.cleanup(ACTOR, fresh, { confirmName: fresh, includeData: false, dataConfirmNames: [] })).rejects.toThrow(/run-not-cleanable/);
  });
});

// ───────────────────────────── grup-7 safety rules ─────────────────────────────

type SafetyWorld = ReturnType<typeof safetyWorld>["w"];
const items = [
  item("app:src-a:web", "web", { source: "GIT", domain: "web.example.test" }),
  item("app:src-a:api", "api", { source: "GIT", domain: "api.example.test" }),
  item("app:src-b:queue", "queue-worker", { source: "GIT", domain: null }),
];
const idOf = (w: SafetyWorld, name: string) => [...w.port.apps.values()].find((a) => a.name === name)!.id;
const callsOf = (w: SafetyWorld, prefix: string) => w.port.calls.filter((c) => c.startsWith(prefix));

/** push-to-deploy switches (every app is created ON unless named in `off`) and a prebuild that records its calls. */
function wire(w: SafetyWorld, opts: { off?: string[]; prebuild?: (appId: string) => Promise<{ built: boolean }> } = {}) {
  const sw = new Map<string, boolean>();
  const port = w.port as unknown as Record<string, unknown>;
  port.autoDeployState = async (_u: string, id: string) => (w.port.apps.has(id) ? (sw.get(id) ?? !(opts.off ?? []).includes(w.port.apps.get(id)!.name)) : null);
  port.setAutoDeploy = async (_u: string, id: string, v: boolean) => {
    w.port.calls.push(`autoDeploy:${id}:${v ? "on" : "off"}`);
    sw.set(id, v);
  };
  port.prebuild = async (_u: string, id: string) => {
    w.port.calls.push(`prebuild:${id}`);
    return opts.prebuild ? opts.prebuild(id) : { built: true };
  };
  return sw;
}
const earlyOpts = (w: SafetyWorld, over: Record<string, unknown>) => ({ ...w.createBody().options, ...over });

describe("IMPORT push-to-deploy hold (R17/R64)", () => {
  it("switches push-to-deploy off for every imported app before anything is deployed, and records the ids first", async () => {
    const { w } = safetyWorld(items);
    const sw = wire(w);
    const id = await w.run({ options: earlyOpts(w, { deployWaves: "earlyStateless" }) });
    expect(w.status(id)).toBe("COMPLETED");
    const offs = callsOf(w, "autoDeploy:").filter((c) => c.endsWith(":off"));
    expect(offs).toHaveLength(3);
    const firstDeploy = w.port.calls.findIndex((c) => c.startsWith("deploy:"));
    expect(w.port.calls.indexOf(offs[offs.length - 1])).toBeLessThan(firstDeploy);
    expect([...sw.values()].every((v) => v === false)).toBe(true);
    const comp = w.store.step(id, "IMPORT").compensation as { autoDeployHeld: string[] };
    expect([...comp.autoDeployHeld].sort()).toEqual([idOf(w, "api"), idOf(w, "queue-worker"), idOf(w, "web")].sort());
    const step = await importStep(w, id);
    expect(step.gate!.checks).toContainEqual(expect.objectContaining({ id: "import.auto-deploy", status: "pass", code: "import.auto-deploy-held" }));
    expect((await w.service.events(ACTOR, id, { afterSeq: 0, limit: 500 })).events.find((e) => e.code === "import.auto-deploy-held")?.params).toEqual({ count: 3 });
  });

  it("an app that already had push-to-deploy off is left alone: never touched, never recorded (so never switched on later)", async () => {
    const { w } = safetyWorld(items);
    wire(w, { off: ["api"] });
    const id = await w.run();
    expect(w.status(id)).toBe("COMPLETED");
    expect(callsOf(w, "autoDeploy:")).toHaveLength(2);
    const comp = w.store.step(id, "IMPORT").compensation as { autoDeployHeld: string[] };
    expect(comp.autoDeployHeld).not.toContain(idOf(w, "api"));
  });

  it("a failing switch fails the step retryably, and the retry switches the rest without re-switching the done ones", async () => {
    const { w } = safetyWorld(items);
    const sw = wire(w);
    const set = (w.port as unknown as { setAutoDeploy: (u: string, id: string, v: boolean) => Promise<void> }).setAutoDeploy;
    let fail = true;
    (w.port as unknown as { setAutoDeploy: unknown }).setAutoDeploy = async (u: string, id: string, v: boolean) => {
      if (fail && w.port.apps.get(id)!.name === "api") throw new Error("denied");
      return set(u, id, v);
    };
    const id = await w.run();
    expect(w.store.row(id).failureCode).toBe("import.auto-deploy.failed");
    fail = false;
    await w.service.retry(ACTOR, id, "IMPORT", {});
    await w.settle(id, "retry");
    expect(w.status(id)).toBe("COMPLETED");
    expect([...sw.values()].every((v) => v === false)).toBe(true);
    const comp = w.store.step(id, "IMPORT").compensation as { autoDeployHeld: string[] };
    expect(new Set(comp.autoDeployHeld).size).toBe(3);
  });

  it("without the capability (a port that cannot read or set the switch) nothing is checked", async () => {
    const { w } = safetyWorld(items);
    const id = await w.run();
    expect(w.status(id)).toBe("COMPLETED");
    expect((await importStep(w, id)).gate!.checks.map((c) => c.id)).not.toContain("import.auto-deploy");
  });
});

describe("IMPORT earlyBuild (R27/C5)", () => {
  it("builds every app image, workers included, during IMPORT, nothing started; DEPLOY_DARK then starts only the ordinary apps", async () => {
    const { w } = safetyWorld(items);
    wire(w);
    const id = await w.run({ options: earlyOpts(w, { deployWaves: "earlyBuild" }) });
    expect(w.status(id)).toBe("COMPLETED");
    expect(callsOf(w, "prebuild:").sort()).toEqual([idOf(w, "api"), idOf(w, "queue-worker"), idOf(w, "web")].map((a) => `prebuild:${a}`).sort());
    const lastBuild = Math.max(...callsOf(w, "prebuild:").map((c) => w.port.calls.indexOf(c)));
    const firstDeploy = w.port.calls.findIndex((c) => c.startsWith("deploy:"));
    expect(lastBuild).toBeLessThan(firstDeploy); // every build finished before the first start
    expect(w.port.deploys.map((d) => d.appId).sort()).toEqual([idOf(w, "api"), idOf(w, "web")].sort()); // the worker stays held
    expect((await importStep(w, id)).gate!.checks).toContainEqual(expect.objectContaining({ id: "import.early-build", status: "pass", code: "import.early-build-done", params: { built: 3, total: 3 } }));
  });

  it("IMPORT does not pass while images are still to be built", async () => {
    const { w } = safetyWorld(items);
    wire(w, { prebuild: async () => Promise.reject(new Error("docker build failed")) });
    const id = await w.run({ options: earlyOpts(w, { deployWaves: "earlyBuild" }) });
    expect(w.stepStatus(id, "IMPORT")).toBe("FAILED");
    expect(w.store.row(id).failureCode).toBe("import.early-build-failed");
    expect(w.port.deploys).toHaveLength(0);
  });

  it("a retry rebuilds only the images that are not built yet", async () => {
    const { w } = safetyWorld(items);
    let broken = true;
    wire(w, { prebuild: async (id) => (broken && w.port.apps.get(id)!.name === "api" ? Promise.reject(new Error("x")) : { built: true }) });
    const id = await w.run({ options: earlyOpts(w, { deployWaves: "earlyBuild" }) });
    expect(w.stepStatus(id, "IMPORT")).toBe("FAILED");
    const before = callsOf(w, "prebuild:").length;
    broken = false;
    await w.service.retry(ACTOR, id, "IMPORT", {});
    await w.settle(id, "retry");
    expect(w.status(id)).toBe("COMPLETED");
    const again = callsOf(w, "prebuild:").slice(before);
    expect(again.sort()).toEqual([`prebuild:${idOf(w, "api")}`, `prebuild:${idOf(w, "queue-worker")}`].sort()); // `web` was built before the failure and is not built again
  });

  it("an app with nothing to build (an image app) is simply recorded, not an error", async () => {
    const { w } = safetyWorld(items);
    wire(w, { prebuild: async () => ({ built: false }) });
    const id = await w.run({ options: earlyOpts(w, { deployWaves: "earlyBuild" }) });
    expect(w.status(id)).toBe("COMPLETED");
  });

  it("builds run deployConcurrency at a time per TARGET server, the servers in parallel", async () => {
    const run = async (serverMap: Record<string, string> | undefined, n: number) => {
      const { w } = safetyWorld(items.slice(0, 2).concat(item("app:src-b:c", "c", { source: "GIT", domain: "c.example.test" }), item("app:src-b:d", "d", { source: "GIT", domain: "d.example.test" })));
      for (const [sid, name] of [["srv2", "host-2"], ["srv3", "host-3"]] as const) w.env.serversById.set(sid, { id: sid, name, teamId: TEAM });
      const serverOf = (name: string) => (serverMap ? (["web", "api"].includes(name) ? "srv2" : "srv3") : "srv1");
      let now = 0;
      let max = 0;
      const per = new Map<string, number>();
      const maxPer = new Map<string, number>();
      wire(w, {
        prebuild: async (id) => {
          const sv = serverOf(w.port.apps.get(id)!.name);
          now++;
          per.set(sv, (per.get(sv) ?? 0) + 1);
          max = Math.max(max, now);
          maxPer.set(sv, Math.max(maxPer.get(sv) ?? 0, per.get(sv)!));
          for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
          now--;
          per.set(sv, per.get(sv)! - 1);
          return { built: true };
        },
      });
      const id = await w.run({ ...(serverMap ? { serverMap } : {}), options: earlyOpts(w, { deployWaves: "earlyBuild", deployConcurrency: n }) });
      expect(w.status(id)).toBe("COMPLETED");
      return { max, maxPer: Object.fromEntries(maxPer) };
    };
    expect((await run(undefined, 1)).max).toBe(1);
    expect((await run(undefined, 2)).max).toBe(2);
    const multi = await run({ "src-a": "srv2", "src-b": "srv3" }, 1);
    expect(multi.max).toBe(2);
    expect(multi.maxPer).toEqual({ srv2: 1, srv3: 1 });
  });

  it("an abort mid-build stops cleanly: nothing was started, so nothing needs stopping", async () => {
    const { w } = safetyWorld(items, undefined, { TLS_PREISSUE: { blocked: (x) => !x.done.has("go") } });
    wire(w);
    const id = await w.run({ options: earlyOpts(w, { deployWaves: "earlyBuild" }) });
    await w.service.abort(ACTOR, id, { confirmName: id });
    await w.settle(id);
    expect(w.status(id)).toBe("ABORTED");
    expect(callsOf(w, "stopApp:").some((c) => c.endsWith(idOf(w, "queue-worker")))).toBe(false);
  });
});

describe("IMPORT earlyStateless never starts a held worker (R26/C13)", () => {
  it("deploys the stateless apps that serve traffic, not the queue worker", async () => {
    const { w } = safetyWorld(items);
    const id = await w.run({ options: earlyOpts(w, { deployWaves: "earlyStateless" }) });
    expect(w.status(id)).toBe("COMPLETED");
    expect(w.port.deploys.map((d) => d.appId).sort()).toEqual([idOf(w, "api"), idOf(w, "web")].sort());
    const comp = w.store.step(id, "IMPORT").compensation as { earlyAppIds: string[] };
    expect(comp.earlyAppIds).not.toContain(idOf(w, "queue-worker"));
  });
});

describe("IMPORT earlyStateless never starts an image app on an image the source may not run (R11)", () => {
  const D = `sha256:${"e".repeat(64)}`;
  const search = item("app:src-a:search", "search", { source: "IMAGE", image: "getmeili/meilisearch:latest", domain: "s.example.test" });
  const site = item("app:src-a:site", "site", { source: "GIT", domain: "site.example.test" });
  const exact = (key: string, value: string) => ({ kind: "exact-image" as const, key, scope: "", value, evidence: "host-loop-reported" as const });
  const early = (w: SafetyWorld, id: string) => ((w.store.step(id, "IMPORT").compensation ?? {}) as { earlyAppIds?: string[] }).earlyAppIds ?? [];
  const events = async (w: SafetyWorld, id: string) => (await w.service.events(ACTOR, id, { afterSeq: 0, limit: 500 })).events;
  const recordExact = (w: SafetyWorld) => {
    (w.port as unknown as { pinExactImage: unknown }).pinExactImage = async (_u: string, t: { id: string }) => {
      w.port.calls.push(`exact:${t.id}`);
      return { pinned: true, state: "pinned" };
    };
  };
  /** The run of a floating image app: PREFLIGHT asks the owner to accept the open floating tag, then the run goes on. */
  const go = async (w: SafetyWorld, hints: InMemoryRunHints, recorded: Parameters<InMemoryRunHints["upsert"]>[1] = []) => {
    const id = await w.create({ options: earlyOpts(w, { deployWaves: "earlyStateless" }) });
    await hints.upsert(id, recorded);
    await w.start(id);
    await w.settle(id);
    if (w.stepStatus(id, "PREFLIGHT") === "WAITING_APPROVAL") {
      const b = (await w.view(id)).nextAction.approval!;
      await w.service.approve(ACTOR, id, "PREFLIGHT", { boundHash: b.inputHash, acks: b.requiredAcks });
      await w.settle(id, "approve");
    }
    return id;
  };

  it("a floating tag with no exact image yet is kept out of the early wave (named once) and starts at DEPLOY_DARK, after the inventory could write its image", async () => {
    const hints = new InMemoryRunHints();
    const { w } = safetyWorld([search, site], hints);
    recordExact(w);
    const id = await go(w, hints);
    expect(w.status(id)).toBe("COMPLETED");
    expect(early(w, id)).toEqual([idOf(w, "site")]);
    const held = (await events(w, id)).filter((e) => e.code === "import.early-wave-held");
    expect(held).toHaveLength(1);
    expect(held[0].params).toEqual({ count: 1, items: ["search"] });
    expect(w.port.deploys.map((d) => d.appId).sort()).toEqual([idOf(w, "search"), idOf(w, "site")].sort()); // each exactly once, the image app by DEPLOY_DARK
    expect(w.port.deploys[0].appId).toBe(idOf(w, "site"));
  });

  it("with the exact image already known it is written into the record first and the app goes early", async () => {
    const hints = new InMemoryRunHints();
    const { w } = safetyWorld([search, site], hints);
    recordExact(w);
    const id = await go(w, hints, [exact("app:src-a:search", `getmeili/meilisearch:latest@${D}`)]);
    expect(w.status(id)).toBe("COMPLETED");
    expect(early(w, id).sort()).toEqual([idOf(w, "search"), idOf(w, "site")].sort());
    const firstExact = w.port.calls.findIndex((c) => c === `exact:${idOf(w, "search")}`);
    expect(firstExact).toBeGreaterThanOrEqual(0);
    expect(firstExact).toBeLessThan(w.port.calls.findIndex((c) => c.startsWith(`deploy:${idOf(w, "search")}`)));
  });

  it("an item the owner unticked, an image already on a digest and an app with no image need no wait", async () => {
    const off = new InMemoryRunHints();
    const a = safetyWorld([search], off);
    const id = await go(a.w, off, [{ kind: "exact-off", key: "app:src-a:search", scope: "", value: "off", evidence: "operator-attested" }]);
    expect(early(a.w, id)).toEqual([idOf(a.w, "search")]);
    const c = safetyWorld([item("app:src-a:pinned", "pinned", { source: "IMAGE", image: `getmeili/meilisearch:v1.40.0@${D}`, domain: "p.example.test" }), site]);
    const id3 = await c.w.run({ options: earlyOpts(c.w, { deployWaves: "earlyStateless" }) });
    expect(early(c.w, id3).sort()).toEqual([idOf(c.w, "pinned"), idOf(c.w, "site")].sort());
  });

  it("a hint a port cannot write holds nothing back: the app still waits for DEPLOY_DARK", async () => {
    const hints = new InMemoryRunHints();
    const { w } = safetyWorld([search], hints); // no pinExactImage on this port
    const id = await go(w, hints, [exact("app:src-a:search", `getmeili/meilisearch:latest@${D}`)]);
    expect(early(w, id)).toEqual([]);
  });
});

describe("IMPORT pins floating images before any deploy path (R11)", () => {
  const DIGEST = `sha256:${"e".repeat(64)}`;
  const imgItems = [
    item("app:src-a:img", "proxy", { source: "IMAGE", image: "ghcr.io/example/imageproxy:latest", domain: "img.example.test" }),
    item("app:src-a:tunnel", "tunnel-agent", { source: "IMAGE", image: "ghcr.io/example/tunnel", domain: null }),
  ];
  const pins = [
    { kind: "image-pin" as const, key: "ghcr.io/example/imageproxy:latest", scope: "src-a", value: DIGEST, evidence: "host-loop-reported" as const },
    { kind: "image-pin" as const, key: "ghcr.io/example/tunnel", scope: "", value: DIGEST, evidence: "operator-attested" as const },
  ];
  const record = (w: SafetyWorld) => {
    const pinned: Array<[string, string]> = [];
    const done = new Set<string>();
    (w.port as unknown as { pinImage: unknown }).pinImage = async (_u: string, appId: string, digest: string) => {
      w.port.calls.push(`pin:${appId}`);
      if (done.has(appId)) return { pinned: false };
      done.add(appId);
      pinned.push([w.port.apps.get(appId)!.name, digest]);
      return { pinned: true };
    };
    return pinned;
  };

  it("an app the early wave deploys, and a worker that is only released after the point of no return, are both pinned first", async () => {
    const hints = new InMemoryRunHints();
    const { w } = safetyWorld(imgItems, hints);
    const pinned = record(w);
    const id = await w.create({ options: earlyOpts(w, { deployWaves: "earlyStateless" }) });
    await hints.upsert(id, pins);
    await w.start(id);
    await w.settle(id);
    expect(w.status(id)).toBe("COMPLETED");
    // the held worker (no domain) is pinned at IMPORT although nothing deploys it before the cutover
    expect(pinned.sort()).toEqual([["proxy", DIGEST], ["tunnel-agent", DIGEST]]);
    const firstDeploy = w.port.calls.findIndex((c) => c.startsWith("deploy:"));
    expect(w.port.calls.filter((c) => c.startsWith("pin:")).length).toBeGreaterThan(0);
    expect(w.port.calls.findIndex((c) => c.startsWith("pin:") && c.endsWith(idOf(w, "tunnel-agent")))).toBeLessThan(firstDeploy);
    expect(w.port.calls.findIndex((c) => c.startsWith("pin:") && c.endsWith(idOf(w, "proxy")))).toBeLessThan(firstDeploy);
    expect(w.port.deploys.map((d) => d.appId)).toEqual([idOf(w, "proxy")]); // the worker stays stopped
  });

  it("the step does not pass until the pins are applied, and a failing pin fails it retryably", async () => {
    const hints = new InMemoryRunHints();
    const { w } = safetyWorld(imgItems, hints);
    record(w);
    let fail = true;
    const orig = (w.port as unknown as { pinImage: (u: string, a: string, d: string) => Promise<{ pinned: boolean }> }).pinImage;
    (w.port as unknown as { pinImage: unknown }).pinImage = async (u: string, a: string, d: string) => {
      if (fail) throw new Error("registry denied");
      return orig(u, a, d);
    };
    const id = await w.create();
    await hints.upsert(id, pins);
    await w.start(id);
    await w.settle(id);
    expect(w.store.row(id).failureCode).toBe("import.image-pin.failed");
    expect(w.port.deploys).toEqual([]);
    fail = false;
    await w.service.retry(ACTOR, id, "IMPORT", {});
    await w.settle(id, "retry");
    expect(w.status(id)).toBe("COMPLETED");
  });

  it("an image on a version tag is never touched, even when a digest was recorded for that exact ref", async () => {
    const hints = new InMemoryRunHints();
    const { w } = safetyWorld([item("app:src-a:v", "versioned", { source: "IMAGE", image: "ghcr.io/example/app:1.2.3", domain: "v.example.test" })], hints);
    const pinned = record(w);
    const id = await w.create();
    await hints.upsert(id, [{ kind: "image-pin", key: "ghcr.io/example/app:1.2.3", scope: "", value: DIGEST, evidence: "operator-attested" }]);
    await w.start(id);
    await w.settle(id);
    expect(w.status(id)).toBe("COMPLETED");
    expect(pinned).toEqual([]);
    expect(w.port.calls.some((c) => c.startsWith("pin:"))).toBe(false);
  });
});

describe("IMPORT hands the exact images the run already knows to the importer, outside the plan hash (R11)", () => {
  const D = `sha256:${"e".repeat(64)}`;
  const imgItems = [item("app:src-a:img", "proxy", { source: "IMAGE", image: "ghcr.io/example/imageproxy:1.4", domain: "img.example.test" })];
  const capture = (w: SafetyWorld) => {
    const seen: Array<Record<string, unknown>> = [];
    const orig = w.port.apply.bind(w.port);
    w.port.apply = async (u, input) => {
      seen.push(input as unknown as Record<string, unknown>);
      return orig(u, input);
    };
    return seen;
  };

  it("a recorded exact image rides in the apply input as imagePins; the plan hash the run was reviewed on is the one sent", async () => {
    const hints = new InMemoryRunHints();
    const { w } = safetyWorld(imgItems, hints);
    const seen = capture(w);
    const id = await w.create();
    await hints.upsert(id, [{ kind: "exact-image", key: "app:src-a:img", scope: "", value: `ghcr.io/example/imageproxy:1.4@${D} 1.4.2`, evidence: "host-loop-reported" }]);
    await w.start(id);
    await w.settle(id);
    expect(seen).toHaveLength(1);
    expect(seen[0].imagePins).toEqual({ "app:src-a:img": `ghcr.io/example/imageproxy:1.4@${D}` });
    expect(seen[0].planHash).toBe(w.store.row(id).planHash);
  });

  it("with nothing recorded (or the owner unticked it) the apply input has no imagePins at all: it is exactly what it was before", async () => {
    const plain = safetyWorld(imgItems);
    const seenPlain = capture(plain.w);
    await plain.w.run();
    expect(seenPlain[0]).not.toHaveProperty("imagePins");
    const hints = new InMemoryRunHints();
    const { w } = safetyWorld(imgItems, hints);
    const seen = capture(w);
    const id = await w.create();
    await hints.upsert(id, [
      { kind: "exact-image", key: "app:src-a:img", scope: "", value: `ghcr.io/example/imageproxy:1.4@${D}`, evidence: "host-loop-reported" },
      { kind: "exact-off", key: "app:src-a:img", scope: "", value: "off", evidence: "operator-attested" },
    ]);
    await w.start(id);
    await w.settle(id);
    expect(seen[0]).not.toHaveProperty("imagePins");
  });
});

describe("IMPORT counts the run's own items", () => {
  it("a campaign run that owns 2 of 4 apps says 2 settled, not the other servers' items as skipped", async () => {
    const w = new RunWorld();
    const app = (srv: string, ref: string) => ({ itemRef: `app:${srv}:${ref}`, kind: "app" as const, name: ref, proposed: {}, risks: [], dependsOn: [] });
    w.port.plan_ = defaultPlan({ items: [app("srvA", "shop"), app("srvA", "blog"), app("srvB", "api"), app("srvB", "cron")], preflight: { databases: [], services: [], appsWithVolumeData: 0, hosts: [{ ref: "srvA" }, { ref: "srvB" }] } as never });
    w.port.mappingFor = () => ({ version: 1, effective: [], projects: [], gitSources: [], conflicts: [], orphans: [], mappingHash: "f".repeat(32), counts: { renamed: 0, moved: 0, excluded: 2, aliased: 0, newProjects: 0, newEnvironments: 0 } }) as never;
    const id = await w.run({ scope: { sourceServers: ["srvA"] } });
    for (let i = 0; i < 6; i++) await w.settle(id);
    const step = await importStep(w, id);
    const check = step.gate!.checks.find((c) => c.id === "import.tasks")!;
    expect(check.params).toMatchObject({ done: 2, skipped: 0, total: 2 });
    expect(step.progress).toMatchObject({ total: 2 });
  });
});
