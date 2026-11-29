import { BadRequestException, Logger, UnprocessableEntityException } from "@nestjs/common";
import type { InPlaceRunPort, RunTakeoverState } from "../../../coolify-inplace/inplace-run";
import { ACTOR, RunWorld, SERVER, defaultPlan } from "../../core/testing/run-world";
import { decideReuse } from "./import-reuse";
import type { PriorOp } from "./import-ports";
import type { RunSettingsReport } from "../../../importer/settings/import-settings.service";

jest.setTimeout(30_000);

beforeAll(() => {
  jest.spyOn(Logger.prototype, "warn").mockImplementation();
  jest.spyOn(Logger.prototype, "error").mockImplementation();
  jest.spyOn(Logger.prototype, "log").mockImplementation();
});

/**
 * The takeover service as DEPLOY_DARK sees it: like the real one it plans from the run's own operation and refuses (422 takeover_no_apps) an
 * operation that holds no record. `prepared` = the operations (and the items of each) it was asked to plan.
 */
function takeover(w: () => RunWorld) {
  const prepared: Array<{ runId: string; opId: string; items: string[] }> = [];
  const states = new Map<string, RunTakeoverState>();
  const port: InPlaceRunPort = {
    runState: async (_u, runId) => states.get(runId) ?? null,
    runPrepare: async (_u, i) => {
      const op = w().port.ops.get(i.opId)!;
      const items = op.tasks.filter((t) => t.status === "DONE" && !!t.resourceId).map((t) => t.itemRef as string);
      if (items.length === 0) throw new UnprocessableEntityException({ statusCode: 422, message: "takeover_no_apps", code: "takeover_no_apps" });
      prepared.push({ runId: i.runId, opId: i.opId, items });
      const st = { id: `tk-${i.runId}`, status: "TESTING", failureCode: null, items: [], gate: { ok: true }, pending: 0, certWorkLeft: false, verified: false, proxy: {}, bindBefore: "public" } as unknown as RunTakeoverState;
      states.set(i.runId, st);
      return st;
    },
    runSwap: async () => {
      throw new Error("not used");
    },
    runVerify: async () => {
      throw new Error("not used");
    },
    runGiveBack: async () => null,
  };
  return { port, prepared };
}

/** A world whose in-place runs stop at VERIFY (the owner's approval) and whose IMPORT of the default plan is nothing but the three records. */
function world() {
  const t = takeover(() => w);
  const w: RunWorld = new RunWorld({ inPlacePort: t.port, stubs: { VERIFY: { blocked: () => true }, TLS_PREISSUE: { applicable: () => false } } });
  w.port.remapNothing = true; // an in-place import with nothing to rewrite
  return { w, t };
}

const createInPlace = async (w: RunWorld): Promise<string> => (await w.service.create(ACTOR, w.createBody({ topology: "swap-proxy", mode: "takeover" }), { inPlace: true })).id;
const drive = async (w: RunWorld, id: string): Promise<void> => {
  await w.start(id);
  await w.settle(id);
};
/** The first campaign: the run imports the server and the owner gives it back (the run is aborted, its import cancelled). */
async function firstCampaign(w: RunWorld): Promise<string> {
  const id = await createInPlace(w);
  await drive(w, id);
  expect(w.store.row(id).currentStep).toBe("VERIFY");
  await w.service.abort(ACTOR, id, { confirmName: id });
  await w.settle(id);
  expect(w.status(id)).toBe("ABORTED");
  return id;
}
const events = async (w: RunWorld, id: string) => (await w.service.events(ACTOR, id, { afterSeq: 0, limit: 500 })).events;
const applies = (w: RunWorld): number => w.port.calls.filter((c) => c === "apply").length;

describe("a new run of a server an earlier run already imported (the owner gave it back and started a new campaign)", () => {
  it("takes the earlier records over: no new import, no new record, the takeover plans all items and the run reaches VERIFY", async () => {
    const { w, t } = world();
    const first = await firstCampaign(w);
    expect(w.port.ops.get("op-1")!.cancelRequested).toBe(true); // what the give-back left on the operation
    const recordsBefore = [...w.port.apps.keys(), ...w.port.dbs.keys()].sort();

    const id = await createInPlace(w);
    await drive(w, id);

    expect(applies(w)).toBe(1); // only the first campaign applied
    expect(w.store.row(id).opId).toBe("op-1");
    expect(w.store.row(first).opId).toBeNull();
    expect(w.store.row(first).opHistory).toEqual(["op-1"]);
    expect(w.port.ops.get("op-1")!.cancelRequested).toBe(false);
    expect([...w.port.apps.keys(), ...w.port.dbs.keys()].sort()).toEqual(recordsBefore);
    expect(w.port.calls.some((c) => c.startsWith("rollback"))).toBe(false);
    const mine = t.prepared.filter((p) => p.runId === id);
    expect(mine).toEqual([{ runId: id, opId: "op-1", items: expect.arrayContaining(["database:_:db1", "app:_:web", "app:_:static"]) }]);
    expect(mine[0].items).toHaveLength(3);
    expect(w.store.row(id).currentStep).toBe("VERIFY");
    expect(w.stepStatus(id, "IMPORT")).toBe("PASSED");
    expect(w.stepStatus(id, "DEPLOY_DARK")).toBe("PASSED");
    const ev = (await events(w, id)).find((e) => e.code === "import.reused");
    expect(ev?.params).toEqual({ op: "op-1", run: first, count: 3 });
    const gate = (await w.view(id)).steps.find((s) => s.key === "IMPORT")!.gate!;
    expect(gate.checks.find((c) => c.id === "import.tasks")).toMatchObject({ code: "import.tasks-done", params: { done: 3, skipped: 0, total: 3 } });
  });

  it("REMAP_ENV works on the adopted operation: the cancel the give-back left on it is lifted (the importer refuses a cancelled operation)", async () => {
    const { w } = world();
    await firstCampaign(w);
    w.port.remapNothing = false;
    const id = await createInPlace(w);
    await drive(w, id);
    expect(w.port.calls).toContain("remapApply:op-1");
    expect(w.port.calls.filter((c) => c === "remapApply:op-1")).toHaveLength(1);
    expect(w.stepStatus(id, "REMAP_ENV")).toBe("PASSED");
    expect(w.store.row(id).currentStep).toBe("VERIFY");
  });

  it("the earlier run's own cleanup can no longer touch the records the new run uses", async () => {
    const { w } = world();
    const first = await firstCampaign(w);
    const id = await createInPlace(w);
    await drive(w, id);
    await w.service.abort(ACTOR, id, { confirmName: id });
    await w.settle(id);
    // aborting the new run cancels the operation again (it is the run's), and a cleanup of the OLD run finds nothing of its own to roll back
    expect(w.port.ops.get("op-1")!.cancelRequested).toBe(true);
    await w.service.cleanup(ACTOR, first, { confirmName: first, includeData: false, dataConfirmNames: [] }).catch(() => undefined);
    await w.settle(first);
    expect(w.port.calls.filter((c) => c.startsWith("rollback"))).toEqual([]);
    expect(w.store.row(id).opId).toBe("op-1");
  });

  it("items new since the earlier import are imported as usual and join the earlier operation, so the takeover sees everything", async () => {
    const { w, t } = world();
    await firstCampaign(w);
    w.port.plan_ = defaultPlan({
      items: [...defaultPlan().items, { itemRef: "app:_:fresh", kind: "app", name: "fresh", proposed: { domain: "fresh.example.com" }, risks: [], dependsOn: [] }],
    } as never);

    const id = await createInPlace(w);
    await drive(w, id);

    expect(applies(w)).toBe(2);
    const own = w.store.row(id).opHistory[0];
    expect(own).toBeDefined();
    expect(w.port.calls).toContain(`adopt:op-1<-${own}`);
    expect(w.store.row(id).opId).toBe("op-1");
    expect(w.store.row(id).opHistory).toEqual([own]);
    expect(w.port.ops.get(own)!.tasks.every((x) => x.status === "SKIPPED")).toBe(true); // what is left of it: the repeats
    expect(t.prepared.filter((p) => p.runId === id)[0].items.sort()).toEqual(["app:_:fresh", "app:_:static", "app:_:web", "database:_:db1"]);
    expect(w.store.row(id).currentStep).toBe("VERIFY");
    expect((await events(w, id)).find((e) => e.code === "import.reused")?.params).toMatchObject({ op: "op-1", count: 3 });
  });

  it("a run that failed before this existed (takeover-no-apps) can be tried again: IMPORT runs once more, takes the earlier records over and the run goes on", async () => {
    const { w } = world();
    const first = await firstCampaign(w);
    // the old behaviour: the import of the new run came out empty and the takeover refused it, not retryable
    const real = { p: w.port.priorImports!.bind(w.port), a: w.port.adoptOp!.bind(w.port) };
    (w.port as { priorImports?: unknown }).priorImports = undefined;
    const id = await createInPlace(w);
    await drive(w, id);
    expect(w.status(id)).toBe("FAILED");
    const dark = (await w.view(id)).steps.find((s) => s.key === "DEPLOY_DARK")!;
    expect(dark.lastError).toBe("deploy-dark.inplace-refused");
    expect(dark.lastErrorParams).toMatchObject({ reason: "takeover-no-apps" });
    const own = w.store.row(id).opId!;
    expect(own).not.toBe("op-1");
    expect([...w.port.ops.get(own)!.tasks].every((x) => x.status === "SKIPPED")).toBe(true);
    // stored as not retryable by the old code: the page now offers Try again anyway
    const stored = w.store.step(id, "DEPLOY_DARK");
    (stored.gate as { checks: Array<{ params: Record<string, unknown> }> }).checks[0].params.retryable = false;
    expect(dark.allowed.retry).toBe(true);

    (w.port as { priorImports?: unknown }).priorImports = real.p;
    (w.port as { adoptOp?: unknown }).adoptOp = real.a;
    await w.service.retry(ACTOR, id, "DEPLOY_DARK", {});
    await w.settle(id, "retry");

    expect(w.store.row(id).opId).toBe("op-1");
    expect(w.store.row(id).opHistory).toEqual([own]);
    expect(w.store.row(first).opId).toBeNull();
    expect(w.status(id)).toBe("WAITING");
    expect(w.store.row(id).currentStep).toBe("VERIFY");
    expect(w.stepStatus(id, "DEPLOY_DARK")).toBe("PASSED");
    expect(applies(w)).toBe(2); // the run's own empty import is not repeated
  });

  it("when only DEPLOY_DARK notices, it says in plain words to press Try again (retryable), and Try again uses the earlier import", async () => {
    const { w } = world();
    await firstCampaign(w);
    // IMPORT does not see the earlier import (the world cannot say at that moment), DEPLOY_DARK does
    const real = w.port.priorImports!.bind(w.port);
    let blind = true;
    w.port.priorImports = async (u, i) => (blind && w.store.row(i.runId).currentStep === "IMPORT" ? [] : real(u, i)); // only IMPORT's first looks come back empty
    const id = await createInPlace(w);
    await drive(w, id);
    expect(w.status(id)).toBe("FAILED");
    const dark = (await w.view(id)).steps.find((s) => s.key === "DEPLOY_DARK")!;
    expect(dark.lastError).toBe("deploy-dark.inplace-reuse-ready");
    expect(dark.allowed.retry).toBe(true);
    blind = false;
    await w.service.retry(ACTOR, id, "DEPLOY_DARK", {});
    await w.settle(id, "retry");
    expect(w.store.row(id).opId).toBe("op-1");
    expect(w.store.row(id).currentStep).toBe("VERIFY");
  });

  it("the earlier records spread over two operations: refused before anything changes, naming the server, retryable", async () => {
    const { w } = world();
    const all = defaultPlan();
    w.port.plan_ = defaultPlan({ items: all.items.slice(0, 2) } as never);
    await firstCampaign(w); // op-1: the database and the web app
    w.port.plan_ = defaultPlan({ items: all.items.slice(2) } as never);
    await firstCampaign(w); // op-2: the static site
    w.port.plan_ = all;
    const before = [w.port.apps.size, w.port.dbs.size, applies(w)];

    const id = await createInPlace(w);
    await drive(w, id);

    expect(w.status(id)).toBe("FAILED");
    const imp = (await w.view(id)).steps.find((s) => s.key === "IMPORT")!;
    expect(imp.lastError).toBe("import.reuse-several-ops");
    expect(imp.lastErrorParams).toEqual({ server: "tugra-box", count: 2 });
    expect(imp.allowed.retry).toBe(true);
    expect([w.port.apps.size, w.port.dbs.size, applies(w)]).toEqual(before);
    expect(w.store.row(id).opId).toBeNull();
    expect(w.port.calls.filter((c) => c.startsWith("adopt"))).toEqual([]);
  });

  it("an earlier operation a live run still holds is refused before anything changes", async () => {
    const { w } = world();
    const first = await firstCampaign(w);
    w.store.force(first, { status: "WAITING" }); // still a live run (its server lock is not the point of this check)
    const id = await createInPlace(w);
    await drive(w, id);
    expect(w.status(id)).toBe("FAILED");
    const imp = (await w.view(id)).steps.find((s) => s.key === "IMPORT")!;
    expect(imp.lastError).toBe("import.reuse-live-run");
    expect(imp.lastErrorParams).toEqual({ server: "tugra-box", run: first, status: "waiting" });
    expect(applies(w)).toBe(1);
    expect(w.store.row(first).opId).toBe("op-1"); // untouched
    expect(w.port.ops.get("op-1")!.cancelRequested).toBe(true);
  });

  it("an earlier operation of another user is refused, and a retry after the owner of that run gave it back goes on", async () => {
    const { w } = world();
    await firstCampaign(w);
    w.port.ops.get("op-1")!.userId = "someone-else";
    const id = await createInPlace(w);
    await drive(w, id);
    const imp = (await w.view(id)).steps.find((s) => s.key === "IMPORT")!;
    expect(imp.lastError).toBe("import.reuse-other-owner");
    expect(imp.lastErrorParams).toEqual({ server: "tugra-box" });
    expect(w.store.row(id).opId).toBeNull();
    w.port.ops.get("op-1")!.userId = ACTOR.userId;
    await w.service.retry(ACTOR, id, "IMPORT", {});
    await w.settle(id, "retry");
    expect(w.store.row(id).opId).toBe("op-1");
    expect(w.store.row(id).currentStep).toBe("VERIFY");
  });

  it("a server nobody imported before is imported as always, and a copy run (not in place) never looks at earlier imports", async () => {
    const { w } = world();
    const id = await createInPlace(w);
    await drive(w, id);
    expect(applies(w)).toBe(1);
    expect(w.store.row(id).opId).toBe("op-1");
    expect(w.port.reads).toContain("priorImports"); // looked, found nothing
    expect(w.port.calls.some((c) => c.startsWith("adopt"))).toBe(false);
    const copy = new RunWorld();
    const cid = await copy.run();
    expect(copy.port.reads).not.toContain("priorImports");
    expect(copy.store.row(cid).opId).toBe("op-1");
  });

  it("the run's server is SERVER", () => {
    expect(SERVER).toBe("srv1");
  });
});

/** The settings carry as the real one behaves: it reads the source through the run's session, so an ended session throws session_ended. */
function wireCarry(w: RunWorld, fail?: () => Error | null): { calls: number } {
  const seen = { calls: 0 };
  (w.port as unknown as { carrySettings: unknown }).carrySettings = async (): Promise<RunSettingsReport> => {
    seen.calls++;
    const err = fail?.() ?? (w.port.session !== "active" ? new BadRequestException({ statusCode: 400, code: "session_ended", message: "import session expired or revoked - reconnect" }) : null);
    if (err) throw err;
    return { sections: [{ section: "scheduledTasks", source: 0, carried: 0, failed: 0, notCarried: {} }], ownerSections: [] };
  };
  return seen;
}
/** A server given back once, then a second run that came out empty (its DEPLOY_DARK refused: takeover-no-apps), ready to be tried again. */
async function emptySecondRun(w: RunWorld): Promise<string> {
  await firstCampaign(w);
  const real = { p: w.port.priorImports!.bind(w.port), a: w.port.adoptOp!.bind(w.port) };
  (w.port as { priorImports?: unknown }).priorImports = undefined;
  const id = await createInPlace(w);
  await drive(w, id);
  expect(w.status(id)).toBe("FAILED");
  (w.port as { priorImports?: unknown }).priorImports = real.p;
  (w.port as { adoptOp?: unknown }).adoptOp = real.a;
  return id;
}

describe("Try again of a run past its first import, with the source session gone", () => {
  it("adopts the earlier import, then waits for a live session (the reconnect) instead of failing with a sentence about consent, and goes on once there is one", async () => {
    const { w } = world();
    const carry = wireCarry(w);
    const id = await emptySecondRun(w);
    expect(carry.calls).toBeGreaterThan(0);
    w.port.session = "expired";

    await w.service.retry(ACTOR, id, "DEPLOY_DARK", {});
    await w.settle(id, "retry");

    expect(w.store.row(id).opId).toBe("op-1"); // the earlier import is taken over: nothing is read for that
    expect(w.status(id)).toBe("WAITING");
    expect(w.stepStatus(id, "IMPORT")).toBe("WAITING_OPERATOR");
    const v = await w.view(id);
    expect(v.nextAction).toMatchObject({ kind: "session", stepKey: "IMPORT", code: "step.session-expired" });
    expect(w.store.row(id).failureCode).toBeNull();

    w.port.session = "active";
    await w.settle(id);
    expect(w.status(id)).toBe("WAITING");
    expect(w.store.row(id).currentStep).toBe("VERIFY");
    expect(w.stepStatus(id, "IMPORT")).toBe("PASSED");
    expect(w.stepStatus(id, "DEPLOY_DARK")).toBe("PASSED");
  });

  it("a settings carry that finds the session gone anyway: the next look parks on the session, and the run goes on once there is one", async () => {
    const { w } = world();
    let ended = false;
    wireCarry(w, () => {
      if (!ended) return null;
      w.port.session = "expired";
      return new BadRequestException({ statusCode: 400, code: "session_ended", message: "x" });
    });
    const id = await emptySecondRun(w);
    ended = true; // the session reads as active, yet the carry's own read finds it ended
    await w.service.retry(ACTOR, id, "DEPLOY_DARK", {});
    await w.settle(id, "retry");
    expect(w.stepStatus(id, "IMPORT")).toBe("WAITING_OPERATOR");
    expect((await w.view(id)).nextAction).toMatchObject({ kind: "session", code: "step.session-expired" });
    ended = false;
    w.port.session = "active";
    await w.settle(id);
    expect(w.store.row(id).currentStep).toBe("VERIFY");
    expect(w.stepStatus(id, "IMPORT")).toBe("PASSED");
  });

  it("any other error of the carry is a failure of its own, not the consent sentence", async () => {
    const { w } = world();
    let boom: Error | null = null;
    wireCarry(w, () => boom);
    const id = await emptySecondRun(w);
    boom = new Error("agent unreachable");
    await w.service.retry(ACTOR, id, "DEPLOY_DARK", {});
    await w.settle(id, "retry");
    expect(w.stepStatus(id, "IMPORT")).toBe("FAILED");
    expect(w.store.row(id).failureCode).toBe("import.settings.failed");
  });
});

describe("a settings carry that was incomplete, tried again after the session ended", () => {
  it("waits on the session, and once there is one it carries again instead of failing with the old report", async () => {
    const { w } = world();
    let unreadable = false;
    (w.port as unknown as { carrySettings: unknown }).carrySettings = async (): Promise<RunSettingsReport> => {
      if (w.port.session !== "active") throw new BadRequestException({ statusCode: 400, code: "session_ended", message: "x" });
      return { sections: [{ section: "scheduledTasks", source: 0, carried: 0, failed: 0, notCarried: {}, ...(unreadable ? { unreadable: "forbidden" as const } : {}) }], ownerSections: [] };
    };
    const id = await emptySecondRun(w);
    unreadable = true;
    await w.service.retry(ACTOR, id, "DEPLOY_DARK", {});
    await w.settle(id, "retry");
    expect(w.store.row(id).failureCode).toBe("import.settings-tasks-unreadable");

    w.port.session = "expired";
    await w.service.retry(ACTOR, id, "IMPORT", {});
    await w.settle(id, "retry");
    expect(w.stepStatus(id, "IMPORT")).toBe("WAITING_OPERATOR");
    expect((await w.view(id)).nextAction.kind).toBe("session");

    unreadable = false;
    w.port.session = "active";
    await w.settle(id);
    expect(w.store.row(id).currentStep).toBe("VERIFY");
    expect(w.stepStatus(id, "IMPORT")).toBe("PASSED");
  });
});

describe("the page of an in-place run whose step failed while its source session is gone", () => {
  it("says where the session reads from, so the card offers the reconnect whatever the step failed for", async () => {
    const { w } = world();
    wireCarry(w, () => new Error("agent unreachable"));
    const s = w.env.sessions.get("s1")!;
    s.baseUrl = "agent://srv-agent";
    const id = await createInPlace(w);
    await drive(w, id);
    expect(w.store.row(id).failureCode).toBe("import.settings.failed");
    expect((await w.view(id)).sourceSession).toMatchObject({ state: "active", viaAgent: true, agentServerId: "srv-agent" });
    s.state = "expired";
    expect((await w.view(id)).sourceSession).toMatchObject({ state: "expired", viaAgent: true, agentServerId: "srv-agent" });
  });

  it("a failed copy run carries nothing of it", async () => {
    const w = new RunWorld();
    wireCarry(w, () => new Error("agent unreachable"));
    const id = await w.run();
    w.store.force(id, { status: "FAILED" });
    expect((await w.view(id)).sourceSession).toBeUndefined();
  });
});

describe("the consent for secret values at IMPORT of a run that only adopts an earlier import", () => {
  it("is not asked there: nothing is read to adopt records that exist already (the carry back-fill asks at its real need)", async () => {
    const { w } = world();
    await firstCampaign(w);
    w.port.consent = { applies: true, standing: false, classes: ["env"], agentServerId: "srv-coolify" };
    const id = await createInPlace(w);
    await drive(w, id);
    expect(w.store.row(id).opId).toBe("op-1");
    expect(w.store.row(id).currentStep).toBe("VERIFY");
    expect(applies(w)).toBe(1);
  });

  it("still waits for the consent when the run has something to import (records new since the earlier import)", async () => {
    const { w } = world();
    await firstCampaign(w);
    w.port.plan_ = defaultPlan({
      items: [...defaultPlan().items, { itemRef: "app:_:fresh", kind: "app", name: "fresh", proposed: { domain: "fresh.example.com" }, risks: [], dependsOn: [] }],
    } as never);
    w.port.consent = { applies: true, standing: false, classes: ["env"], agentServerId: "srv-coolify" };
    const id = await createInPlace(w);
    await drive(w, id);
    expect((await w.view(id)).nextAction).toMatchObject({ stepKey: "IMPORT", code: "import.consent-required" });
    expect(applies(w)).toBe(1);
  });
});

/** push-to-deploy switches of the world's apps: every app is created ON unless named in `off`. */
function wireAutoDeploy(w: RunWorld, off: string[] = []): Map<string, boolean> {
  const sw = new Map<string, boolean>();
  const port = w.port as unknown as Record<string, unknown>;
  port.autoDeployState = async (_u: string, id: string) => (w.port.apps.has(id) ? (sw.get(id) ?? !off.includes(w.port.apps.get(id)!.name)) : null);
  port.setAutoDeploy = async (_u: string, id: string, v: boolean) => {
    w.port.calls.push(`autoDeploy:${id}:${v ? "on" : "off"}`);
    sw.set(id, v);
  };
  return sw;
}
const appId = (w: RunWorld, name: string): string => [...w.port.apps.values()].find((a) => a.name === name)!.id;
const heldOf = (w: RunWorld, id: string): string[] => ((w.store.step(id, "IMPORT").compensation as { autoDeployHeld?: string[] } | null)?.autoDeployHeld ?? []).slice().sort();

describe("push-to-deploy of apps an earlier run held", () => {
  it("the new run takes over the apps the earlier run switched off, so the release after the switch restores exactly those", async () => {
    const { w } = world();
    const sw = wireAutoDeploy(w);
    const first = await firstCampaign(w);
    const earlier = heldOf(w, first);
    expect(earlier).toEqual([appId(w, "web"), appId(w, "static-site")].sort());
    expect([...sw.values()].every((v) => v === false)).toBe(true);

    const id = await createInPlace(w);
    await drive(w, id);

    expect(w.store.row(id).opId).toBe("op-1");
    // the reused apps are off already, so the run's own hold touched nothing; its compensation carries what the earlier run held
    expect(heldOf(w, id)).toEqual(earlier);
    expect(w.port.calls.filter((c) => c.startsWith("autoDeploy:") && c.endsWith(":off"))).toHaveLength(earlier.length); // only the first campaign's
  });

  it("the post-PONR release switches the carried ids back on", async () => {
    const { w } = world();
    const sw = wireAutoDeploy(w);
    const first = await firstCampaign(w);
    const id = await createInPlace(w);
    await drive(w, id);
    const { PostPonrRelease, heldAutoDeployIds } = await import("./baseline/post-ponr");
    const ids = heldOf(w, id);
    expect(ids).toHaveLength(2);
    // what the release reads is IMPORT's compensation of the new run
    const ctx = { stepState: () => ({ compensation: w.store.step(id, "IMPORT").compensation }) } as never;
    expect(heldAutoDeployIds(ctx).sort()).toEqual(ids);
    const calls: string[] = [];
    const release = new PostPonrRelease({
      autoDeployState: async (_u: string, a: string) => sw.get(a) ?? null,
      setAutoDeploy: async (_u: string, a: string, v: boolean) => {
        calls.push(`${a}:${v}`);
        sw.set(a, v);
      },
      opSnapshot: async () => ({ tasks: [], planItems: [] }),
      appState: async () => ({ exists: false }),
    } as never);
    const rctx = {
      run: { ...w.store.row(id), ponrAt: new Date(), status: "RUNNING" },
      dryRun: false,
      actor: { userId: ACTOR },
      stepState: () => ({ compensation: w.store.step(id, "IMPORT").compensation }),
      assertLease: async () => undefined,
      emit: async () => undefined,
    } as never;
    await release.run(rctx).catch(() => undefined);
    void first;
    expect(calls.sort()).toEqual(ids.map((a) => `${a}:true`).sort());
  });

  it("an app the earlier run did not hold (it had push-to-deploy off before) stays off: it is never carried", async () => {
    const { w } = world();
    const sw = wireAutoDeploy(w, ["static-site"]);
    const first = await firstCampaign(w);
    expect(heldOf(w, first)).toEqual([appId(w, "web")]);
    const id = await createInPlace(w);
    await drive(w, id);
    expect(heldOf(w, id)).toEqual([appId(w, "web")]);
    expect(heldOf(w, id)).not.toContain(appId(w, "static-site"));
    expect(sw.get(appId(w, "static-site"))).toBeUndefined();
  });

  it("an id the earlier run held that is not an app of the reused operation is left out", async () => {
    const { w } = world();
    wireAutoDeploy(w);
    const first = await firstCampaign(w);
    const comp = w.store.step(first, "IMPORT").compensation as { autoDeployHeld: string[] };
    comp.autoDeployHeld.push("app-of-another-op");
    (w.store as unknown as { stepRows: Map<string, Array<{ key: string; compensation: unknown }>> }).stepRows.get(first)!.find((s) => s.key === "IMPORT")!.compensation = comp;
    const id = await createInPlace(w);
    await drive(w, id);
    expect(heldOf(w, id)).not.toContain("app-of-another-op");
    expect(heldOf(w, id)).toHaveLength(2);
  });
});

describe("decideReuse", () => {
  const op = (over: Partial<PriorOp> = {}): PriorOp => ({ opId: "op-1", actorId: "u1", running: false, runs: [{ id: "run-1", status: "ABORTED", current: true }], refs: ["app:_:a"], extra: 0, ...over });
  it("nothing earlier = none; one given-back operation = use; every other shape is a refusal naming the server", () => {
    expect(decideReuse([], "box")).toEqual({ kind: "none" });
    expect(decideReuse([op({ refs: [] })], "box")).toEqual({ kind: "none" });
    expect(decideReuse([op()], "box")).toEqual({ kind: "use", op: op() });
    expect(decideReuse([op(), op({ opId: "op-2" })], "box")).toEqual({ kind: "refuse", code: "import.reuse-several-ops", params: { server: "box", count: 2 } });
    expect(decideReuse([op({ running: true })], "box")).toMatchObject({ code: "import.reuse-running" });
    expect(decideReuse([op({ runs: [{ id: "run-1", status: "COMPLETED", current: true }] })], "box")).toMatchObject({ code: "import.reuse-live-run", params: { run: "run-1", status: "completed" } });
    expect(decideReuse([op({ runs: [] })], "box")).toMatchObject({ code: "import.reuse-no-run" });
    expect(decideReuse([op({ extra: 2 })], "box")).toMatchObject({ code: "import.reuse-extra-items", params: { count: 2 } });
    // a run that only has it in its history (it let go of it) does not hold it
    expect(decideReuse([op({ runs: [{ id: "run-1", status: "FAILED", current: false }] })], "box").kind).toBe("use");
  });
});
