import { join } from "node:path";
import { StepHandlerRegistryService } from "../../core/step-handler.registry";
import type { RunSnapshot } from "../../core/run-contract";
import { VX_409 } from "../../../importer/volume-stream/vx-constants";
import { DATA_CODES, SOURCE_STATS_CHECK } from "./data-contract";
import { DataFinalHandler, VERIFY_REPORT_GRACE_MS, WRITERS_FROZEN_CHECK } from "./data-final.handler";
import { MAX_AUTO_OBJECT_STARTS } from "./handler-util";
import { MigratorRunner } from "./launcher/migrator-runner.service";
import { MemoryCheckStore } from "./verify/check-store";
import { SourceHostFake } from "./testing/source-host-fake";
import { FakeCaps, FakeDataPort, FakeObjectPort, FakeSourceApi, NOW, answered, copied, database, inspected, makeCtx, makeRun, makeSnap, volume, type CtxHarness } from "./testing/fakes";

const FROZEN = { DATA_SEED: { status: "PASSED" as const }, FREEZE: { status: "PASSED" as const } };

function build(run: RunSnapshot = makeRun()) {
  const registry = new StepHandlerRegistryService();
  const data = new FakeDataPort(makeSnap());
  const objects = new FakeObjectPort();
  const caps = new FakeCaps();
  const host = new SourceHostFake({ containers: [] });
  const runner = new MigratorRunner(host, data, caps, join(host.dir, "runs"));
  const checks = new MemoryCheckStore();
  const handler = new DataFinalHandler(registry, data, objects, caps, runner, checks);
  handler.onModuleInit();
  /** The migrator's source-side `--verify` report for these databases has reached the hub. */
  const reported = async (...refs: string[]): Promise<void> => {
    for (const r of refs) await checks.upsert({ runId: run.id, stepKey: "VERIFY", checkId: SOURCE_STATS_CHECK, subject: r, status: "unknown", evidenceKind: "migrator-reported", evidence: {}, at: new Date("2026-11-20T10:00:00.000Z") });
  };
  const ctx = (o: Partial<Parameters<typeof makeCtx>[0]> = {}): CtxHarness => makeCtx({ key: "DATA_FINAL", run, steps: { ...FROZEN, ...(o.steps ?? {}) }, ...o, ...(o.steps ? { steps: { ...FROZEN, ...o.steps } } : {}) });
  return { registry, data, objects, caps, host, handler, ctx, checks, reported };
}

const attach = (id: string) => ({ DATA_SEED: { evidence: { attestations: [], attachments: [{ kind: "object-migration" as const, resourceId: id, byUserId: "user1", at: "x" }] } } });

describe("DataFinalHandler gates", () => {
  it("registers as DATA_FINAL (operator, UNDOABLE)", () => {
    expect(build().registry.require("DATA_FINAL")).toMatchObject({ kind: "operator", rollback: "UNDOABLE" });
  });

  it("will not act until FREEZE passed", async () => {
    const { handler, ctx } = build();
    const h = makeCtx({ key: "DATA_FINAL", run: makeRun(), steps: { FREEZE: { status: "WAITING_OPERATOR" } } });
    const pre = handler.preGate(h.ctx, await handler.observe(h.ctx));
    expect(pre.passed).toBe(false);
    expect(pre.checks[0]).toMatchObject({ id: "frozen", code: "data-final.source-not-frozen" });
    expect(handler.preGate(ctx().ctx, await handler.observe(ctx().ctx)).passed).toBe(true);
  });

  it("structural blockers: agent runner off the same host, and volumes while the streamed copy is disabled", async () => {
    const run = makeRun({ options: { sourceRunner: "agent" } });
    const a = build(run);
    const ha = a.ctx({ run });
    expect(a.handler.preGate(ha.ctx, await a.handler.observe(ha.ctx)).checks.map((c) => c.id)).toContain("agent-same-host");
    const b = build();
    b.data.snap = makeSnap({ vxEnabled: false, volumes: [inspected("volume:s:a:data")] });
    const hb = b.ctx();
    expect(b.handler.preGate(hb.ctx, await b.handler.observe(hb.ctx)).checks.map((c) => c.id)).toContain("vx-disabled");
    a.host.dispose();
    b.host.dispose();
  });
});

describe("DataFinalHandler with an operator-run migrator", () => {
  it("asks for the final run with the exact flags while work remains", async () => {
    const { handler, ctx, data } = build();
    data.snap = makeSnap({ volumes: [inspected("volume:s:a:data")], databases: [database("database:s:pg", { task: "none" })] });
    const h = ctx();
    const obs = await handler.observe(h.ctx);
    expect(handler.postGate(h.ctx, obs).passed).toBe(false);
    const res = await handler.act(h.ctx, obs);
    expect(res).toMatchObject({
      outcome: "wait",
      wait: { kind: "operator", code: DATA_CODES.runMigrator, offersCommand: true, params: { phase: "final", pending: 2, flags: ["--arms", "all", "--resync", "--verify", "--verify-mode", "estimate", "--hub-outage-wait", "30m"] } },
    });
    expect(obs.progress).toEqual({ done: 0, total: 2, unit: "item" });
  });

  it("a stream that is running right now is polled, not re-requested", async () => {
    const { handler, ctx, data } = build();
    data.snap = makeSnap({ volumes: [inspected("volume:s:a:data", 10, 1, { state: "COPYING" })] });
    const h = ctx();
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toEqual({ outcome: "continue", pollAfterMs: 10_000 });
  });

  it("a failed volume asks for a re-run (the copy resumes by part) and says how many things are failing", async () => {
    const { handler, ctx, data } = build();
    data.snap = makeSnap({ volumes: [inspected("volume:s:a:data", 10, 1, { state: "FAILED", error: VX_409.diverged }), copied("volume:s:b:data")] });
    const h = ctx();
    const obs = await handler.observe(h.ctx);
    expect(handler.postGate(h.ctx, obs).checks.find((c) => c.code === DATA_CODES.finalVolumeDiverged)).toBeDefined();
    expect(await handler.act(h.ctx, obs)).toMatchObject({ outcome: "wait", wait: { code: DATA_CODES.runMigrator, params: { failing: 1, pending: 1 } } });
  });

  it("wraps up when everything is in: revokes the token, ends the capability this run added, and only then passes", async () => {
    const { handler, ctx, data, caps, reported } = build();
    await reported("database:s:pg");
    data.snap = makeSnap({ tokenActive: true, volumes: [copied("volume:s:a:data")], databases: [database("database:s:pg", { task: "done" })] });
    caps.granted.add("migrate");
    const h = ctx({ steps: { DATA_SEED: { compensation: { capAdded: true } } } });
    const obs = await handler.observe(h.ctx);
    expect(handler.postGate(h.ctx, obs).passed).toBe(false); // data is in, but the step has not wrapped up yet
    expect(handler.postGate(h.ctx, obs).checks.map((c) => c.code)).toContain("data-final.wrap-up-pending");
    expect(await handler.act(h.ctx, obs)).toEqual({ outcome: "done" });
    expect(data.revoked).toBe(1);
    expect(caps.granted.has("migrate")).toBe(false);
    expect(h.comp.wrapped).toBe(true);
    expect(h.events.map((e) => e.code)).toContain("data-final.wrapped-up");

    const h2 = ctx({ steps: { DATA_SEED: { compensation: { capAdded: true } }, DATA_FINAL: { compensation: h.comp } } });
    expect(handler.postGate(h2.ctx, await handler.observe(h2.ctx)).passed).toBe(true);
  });

  it("never revokes a capability the owner had granted before the run", async () => {
    const { handler, ctx, data, caps } = build();
    data.snap = makeSnap({ volumes: [copied("volume:s:a:data")] });
    caps.granted.add("migrate");
    const h = ctx();
    await handler.act(h.ctx, await handler.observe(h.ctx));
    expect(caps.granted.has("migrate")).toBe(true);
    expect(caps.log).not.toContain("release");
  });

  it("an unsupported engine and an excluded volume only warn: the step still completes, and both stay visible", async () => {
    const { handler, ctx, data } = build();
    data.snap = makeSnap({ databases: [database("database:s:mongo", { plane: "unsupported", engine: "MONGO" })], volumes: [volume("volume:s:x:data", { excluded: true, state: "EXCLUDED" })] });
    const h = ctx();
    const obs = await handler.observe(h.ctx);
    const g = handler.postGate(h.ctx, obs);
    expect(g.checks.filter((c) => c.status === "warn")).toHaveLength(2);
    expect(await handler.act(h.ctx, obs)).toEqual({ outcome: "done" });
  });

  it("entries that differ from the inspection block the wrap-up and are named", async () => {
    const { handler, ctx, data } = build();
    data.snap = makeSnap({ tokenActive: true, volumes: [inspected("volume:s:a:data", 10, 100, { state: "DONE", entries: 90 })] });
    const h = ctx();
    const obs = await handler.observe(h.ctx);
    expect(await handler.act(h.ctx, obs)).toMatchObject({ outcome: "wait", wait: { code: DATA_CODES.finalEntriesMismatch } });
    expect(data.revoked).toBe(0);
    expect(h.comp.wrapped).toBeUndefined();
  });

  it("a crash right after the token was revoked but before the marker is harmless: the next tick wraps up again", async () => {
    const { handler, ctx, data } = build();
    data.snap = makeSnap({ tokenActive: false, volumes: [copied("volume:s:a:data")] });
    const h = ctx();
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toEqual({ outcome: "done" });
    expect(data.revoked).toBe(1); // idempotent revoke
  });

  it("fails with a fixed code when the op is gone", async () => {
    const { handler, ctx } = build();
    await expect(handler.observe(ctx({ run: makeRun({ opId: null }) }).ctx)).rejects.toMatchObject({ code: DATA_CODES.opMissing });
  });
});

describe("DataFinalHandler object migrations", () => {
  const view = (status: string, bucket: string) => ({ id: "om1", status, buckets: [{ srcBucket: "media", selected: true, status: bucket, diffMissing: null, diffDiffer: null, diffExtra: null }] });

  it("runs the final pass (the writers are frozen), then the diff, then lets the step wrap up", async () => {
    const { handler, ctx, objects } = build();
    objects.add(view("SEEDED", "SEEDED"));
    const h = ctx({ steps: attach("om1") });
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toEqual({ outcome: "continue", pollAfterMs: 10_000 });
    expect(objects.calls).toEqual(["final:om1"]);

    // the final pass finished: the runner reports FINAL -> verify
    objects.views.get("om1")!.status = "FINAL";
    objects.views.get("om1")!.buckets[0].status = "FINAL";
    const h2 = ctx({ steps: attach("om1") });
    expect(await handler.act(h2.ctx, await handler.observe(h2.ctx))).toEqual({ outcome: "continue", pollAfterMs: 10_000 });
    expect(objects.calls).toEqual(["final:om1", "verify:om1"]);

    objects.views.get("om1")!.status = "DONE";
    objects.views.get("om1")!.buckets[0].status = "VERIFIED";
    const h3 = ctx({ steps: attach("om1") });
    const obs3 = await handler.observe(h3.ctx);
    expect(handler.postGate(h3.ctx, obs3).checks.find((c) => c.id.startsWith("bucket"))?.status).toBe("pass");
    expect(await handler.act(h3.ctx, obs3)).toEqual({ outcome: "done" });
  });

  it("a bucket the diff says DIFFERS is not verified again by itself: the operator decides, and retry re-runs the final pass", async () => {
    const { handler, ctx, objects } = build();
    objects.add({ id: "om1", status: "FINAL", buckets: [{ srcBucket: "media", selected: true, status: "DIFFERS", diffMissing: 2, diffDiffer: 0, diffExtra: 0 }] });
    const h = ctx({ steps: attach("om1") });
    const res = await handler.act(h.ctx, await handler.observe(h.ctx));
    expect(res).toMatchObject({ outcome: "wait", wait: { code: DATA_CODES.finalObjectDiffers } });
    expect(objects.calls).toEqual([]);
    const r = ctx({ steps: attach("om1"), trigger: "retry" });
    await handler.act(r.ctx, await handler.observe(r.ctx));
    expect(objects.calls).toEqual(["final:om1"]);
  });

  it("a failing pass is retried automatically only a few times, then it is reported", async () => {
    const { handler, ctx, objects } = build();
    objects.add({ id: "om1", status: "FAILED", buckets: [{ srcBucket: "media", selected: true, status: "FAILED", diffMissing: null, diffDiffer: null, diffExtra: null }] });
    let comp: Record<string, unknown> = {};
    for (let i = 0; i < MAX_AUTO_OBJECT_STARTS + 2; i++) {
      objects.views.get("om1")!.status = "FAILED";
      objects.views.get("om1")!.buckets[0].status = "FAILED";
      const h = ctx({ steps: { ...attach("om1"), DATA_FINAL: { compensation: comp } } });
      await handler.act(h.ctx, await handler.observe(h.ctx));
      comp = h.comp;
    }
    expect(objects.calls.filter((c) => c.startsWith("final:"))).toHaveLength(MAX_AUTO_OBJECT_STARTS);
    // an explicit retry is always honoured
    objects.views.get("om1")!.status = "FAILED";
    objects.views.get("om1")!.buckets[0].status = "FAILED";
    const r = ctx({ steps: { ...attach("om1"), DATA_FINAL: { compensation: comp } }, trigger: "retry" });
    await handler.act(r.ctx, await handler.observe(r.ctx));
    expect(objects.calls.filter((c) => c.startsWith("final:"))).toHaveLength(MAX_AUTO_OBJECT_STARTS + 1);
  });

  it("an object migration that is still seeding is DATA_SEED's business: the final pass is not started on it", async () => {
    const { handler, ctx, objects } = build();
    objects.add({ id: "om1", status: "PREFLIGHTED" });
    const h = ctx({ steps: attach("om1") });
    await handler.act(h.ctx, await handler.observe(h.ctx));
    expect(objects.calls).toEqual([]);
  });

  it("a vanished migration fails hard; a rejected start is retryable", async () => {
    const { handler, ctx, objects } = build();
    const g = ctx({ steps: attach("gone") });
    expect(await handler.act(g.ctx, await handler.observe(g.ctx))).toMatchObject({ outcome: "fail", code: DATA_CODES.seedObjectGone, retryable: false });
    objects.add(view("SEEDED", "SEEDED"));
    objects.failStart = true;
    const h = ctx({ steps: attach("om1") });
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toMatchObject({ outcome: "fail", code: DATA_CODES.seedObjectStartRejected, retryable: true });
  });
});

describe("DataFinalHandler with the same-host (agent) runner", () => {
  const sameHost = () => makeRun({ topology: "swap-proxy", options: { sourceRunner: "agent" } });

  it("launches the final run through the agent and records it", async () => {
    const run = sameHost();
    const { handler, ctx, data, host, caps } = build(run);
    data.snap = makeSnap({ volumes: [inspected("volume:s:a:data")], databases: [database("database:s:pg", { task: "none" })] });
    const h = ctx({ run });
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toEqual({ outcome: "continue", pollAfterMs: 10_000 });
    const launch = host.runs.find((r) => r.script.includes("TUGRA_RUN_EOF"))!;
    expect(launch.script).toContain("'--resync' '--verify' '--verify-mode' 'estimate'");
    expect(h.comp.launch).toMatchObject({ seq: 1, phase: "final" });
    expect(caps.log).toEqual(["ensure:added"]);
    host.dispose();
  });

  it("a migrator that finished with a fatal exit (auth, skew...) fails with its exit code, not a loop", async () => {
    const run = sameHost();
    const { handler, ctx, data, host } = build(run);
    data.snap = makeSnap({ databases: [database("database:s:pg", { task: "none" })] });
    const h = ctx({ run, steps: { DATA_FINAL: { compensation: { launchSeq: 1, launch: { seq: 1, phase: "final", at: "x" } } } } });
    const obs = await handler.observe(h.ctx);
    obs.launcher = { state: "finished", rc: 3, result: { exit: 3, code: "auth", counts: {}, items: [] } };
    expect(await handler.act(h.ctx, obs)).toMatchObject({ outcome: "fail", code: DATA_CODES.finalMigratorExit, params: { exit: 3, code: "auth" }, retryable: true });
    host.dispose();
  });

  it("a running migrator is polled; a partial (exit 1) finish with work left relaunches to resume", async () => {
    const run = sameHost();
    const { handler, ctx, data, host } = build(run);
    data.snap = makeSnap({ databases: [database("database:s:pg", { task: "none" })] });
    const comp = { launchSeq: 1, launch: { seq: 1, phase: "final", at: "x" } };
    const h = ctx({ run, steps: { DATA_FINAL: { compensation: comp } } });
    const obs = await handler.observe(h.ctx);
    obs.launcher = { state: "running" };
    expect(await handler.act(h.ctx, obs)).toEqual({ outcome: "continue", pollAfterMs: 10_000 });
    obs.launcher = { state: "finished", rc: 1, result: null };
    expect(await handler.act(h.ctx, obs)).toEqual({ outcome: "continue", pollAfterMs: 10_000 });
    expect(h.comp.launchSeq).toBe(2);
    host.dispose();
  });
});

describe("DataFinalHandler.compensate", () => {
  it("abort cancels everything in flight, revokes the token and ends the migrator it launched", async () => {
    const run = makeRun({ topology: "swap-proxy", options: { sourceRunner: "agent" } });
    const { handler, ctx, data, objects, host, caps } = build(run);
    data.snap = makeSnap({ volumes: [volume("volume:s:a:data", { state: "COPYING" }), volume("volume:s:b:data", { state: "DONE" })] });
    objects.add({ id: "om1", status: "FINALIZING", buckets: [{ srcBucket: "media", selected: true, status: "FINALIZING", diffMissing: null, diffDiffer: null, diffExtra: null }] });
    const h = ctx({ run, steps: { ...attach("om1"), DATA_FINAL: { compensation: { launchSeq: 1, launch: { seq: 1, phase: "final", at: "x" } } } } });
    expect(await handler.compensate(h.ctx, "abort")).toEqual({ outcome: "done" });
    expect(data.aborted).toEqual(["volume:s:a:data"]);
    expect(data.revoked).toBe(1);
    expect(objects.calls).toEqual(["cancel:om1"]);
    expect(host.runs.some((r) => r.script.includes("docker stop -t 30"))).toBe(true);
    expect(caps.granted.has("migrate")).toBe(false);
    host.dispose();
  });

  it("with --stop-source the operator must restart what the migrator stopped (the hub does not know which)", async () => {
    const run = makeRun({ options: { stopSource: true } });
    const { handler, ctx } = build(run);
    expect(await handler.compensate(ctx({ run }).ctx, "abort")).toEqual({ outcome: "manual", manual: [{ code: DATA_CODES.finalStopSourceManual }] });
  });

  it("cleanup and reverse are not its business; an incomplete abort is reported", async () => {
    const { handler, ctx, data } = build();
    expect(await handler.compensate(ctx().ctx, "cleanup")).toEqual({ outcome: "nothing-to-do" });
    expect(await handler.compensate(ctx().ctx, "reverse")).toEqual({ outcome: "nothing-to-do" });
    data.abortTransfers = async () => {
      throw new Error("x");
    };
    data.snap = makeSnap({ volumes: [volume("volume:s:a:data", { state: "COPYING" })] });
    expect(await handler.compensate(ctx().ctx, "abort")).toMatchObject({ outcome: "failed", code: "data-final.abort-incomplete" });
  });
});

describe("DataFinalHandler.dryRun", () => {
  it("shows the flags and what would move, and changes nothing", async () => {
    const { handler, ctx, data, objects } = build();
    data.snap = makeSnap({ volumes: [inspected("volume:s:a:data")], databases: [database("database:s:m", { plane: "unsupported", engine: "MONGO" })] });
    const items = await handler.dryRun(ctx({ run: makeRun({ dryRun: true }) }).ctx);
    expect(items[0]).toMatchObject({ code: "data-final.dry.plan", params: { runner: "operator", stopSource: false } });
    expect(items.some((i) => i.code === DATA_CODES.finalDbUnsupported && i.level === "warn")).toBe(true);
    expect(data.tokens + data.revoked + data.aborted.length + objects.calls.length).toBe(0);
    void answered;
  });
});

const FREEZE_AT = new Date("2026-11-20T09:30:00.000Z");
const before = "2026-11-20T09:00:00.000Z"; // the warm seed
const after = "2026-11-20T09:45:00.000Z"; // the final dump
const frozenRun = (o: Parameters<typeof makeRun>[0] = {}) => ({ ...makeRun(o), freezeStartedAt: FREEZE_AT });

describe("DataFinalHandler: a warm-seeded database is not the final copy", () => {
  it("with only databases (warm seed done before the freeze) and no pending volume, the final run is still asked for, and the step does not wrap up", async () => {
    const run = frozenRun({ options: { warmDbSeed: true } });
    const { handler, ctx, data } = build(run);
    data.snap = makeSnap({ tokenActive: true, databases: [database("database:s:pg", { task: "done", finishedAt: before })] });
    const h = ctx({ run });
    const obs = await handler.observe(h.ctx);
    expect(handler.postGate(h.ctx, obs).checks.find((c) => c.id.startsWith("db-restored"))).toMatchObject({ status: "unknown", params: { stale: true } });
    expect(await handler.act(h.ctx, obs)).toMatchObject({ outcome: "wait", wait: { code: DATA_CODES.runMigrator, params: { phase: "final", pending: 1 } } });
    expect(data.revoked).toBe(0);
    expect(h.comp.wrapped).toBeUndefined();
  });

  it("the same-host runner launches the final run for it", async () => {
    const run = frozenRun({ topology: "swap-proxy", options: { sourceRunner: "agent", warmDbSeed: true } });
    const { handler, ctx, data, host } = build(run);
    data.snap = makeSnap({ databases: [database("database:s:pg", { task: "done", finishedAt: before })] });
    const h = ctx({ run });
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toEqual({ outcome: "continue", pollAfterMs: 10_000 });
    expect(host.runs.some((r) => r.script.includes("'--resync'"))).toBe(true);
    host.dispose();
  });

  it("a dump restored after the freeze is the final copy and lets the step wrap up; one with no finish time proves nothing", async () => {
    const run = frozenRun();
    const { handler, ctx, data, reported } = build(run);
    await reported("database:s:pg");
    data.snap = makeSnap({ tokenActive: true, databases: [database("database:s:pg", { task: "done", finishedAt: after })] });
    const h = ctx({ run });
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toEqual({ outcome: "done" });
    expect(data.revoked).toBe(1);

    data.snap = makeSnap({ databases: [database("database:s:pg", { task: "done", finishedAt: null })] });
    const h2 = ctx({ run });
    expect(await handler.act(h2.ctx, await handler.observe(h2.ctx))).toMatchObject({ outcome: "wait", wait: { code: DATA_CODES.runMigrator } });
  });
});

describe("DataFinalHandler: the migration token outlives the migrator's verify report", () => {
  it("same-host: a migrator that is still running (its verify phase) is waited for; the token is not revoked under it", async () => {
    const run = frozenRun({ topology: "swap-proxy", options: { sourceRunner: "agent" } });
    const { handler, ctx, data, host } = build(run);
    data.snap = makeSnap({ tokenActive: true, volumes: [copied("volume:s:a:data")], databases: [database("database:s:pg", { task: "done", finishedAt: after })] });
    const comp = { launchSeq: 1, launch: { seq: 1, phase: "final", at: "x", tag: "final" } };
    const h = ctx({ run, steps: { DATA_FINAL: { compensation: comp } } });
    const obs = await handler.observe(h.ctx);
    obs.launcher = { state: "running" };
    expect(await handler.act(h.ctx, obs)).toEqual({ outcome: "continue", pollAfterMs: 10_000 });
    expect(data.revoked).toBe(0);
    expect(h.comp.wrapped).toBeUndefined();
    // an unreachable agent is "unknown", never "finished"
    obs.launcher = null;
    expect((await handler.act(h.ctx, obs)).outcome).toBe("continue");
    expect(data.revoked).toBe(0);
    // finished: nothing more is coming
    obs.launcher = { state: "finished", rc: 0, result: null };
    expect(await handler.act(h.ctx, obs)).toEqual({ outcome: "done" });
    expect(data.revoked).toBe(1);
    host.dispose();
  });

  it("operator-run: the step waits for the source-side report of every logical database, then wraps up", async () => {
    const run = frozenRun();
    const { handler, ctx, data, reported } = build(run);
    data.snap = makeSnap({ tokenActive: true, databases: [database("database:s:a", { task: "done", finishedAt: after }), database("database:s:b", { task: "done", finishedAt: after }), database("database:s:vol", { plane: "volume" })] });
    await reported("database:s:a");
    const h = ctx({ run });
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toEqual({ outcome: "continue", pollAfterMs: 10_000 });
    expect(data.revoked).toBe(0);
    expect(h.comp.dataCompleteAt).toBe(NOW.toISOString());
    expect(h.events.map((e) => e.code)).toContain(DATA_CODES.finalAwaitVerifyReport);

    await reported("database:s:b");
    const h2 = ctx({ run, steps: { DATA_FINAL: { compensation: h.comp } } });
    expect(await handler.act(h2.ctx, await handler.observe(h2.ctx))).toEqual({ outcome: "done" });
    expect(data.revoked).toBe(1);
  });

  it("a report from before the freeze does not count (it belongs to an earlier pass)", async () => {
    const run = frozenRun();
    const { handler, ctx, data, checks } = build(run);
    data.snap = makeSnap({ tokenActive: true, databases: [database("database:s:a", { task: "done", finishedAt: after })] });
    await checks.upsert({ runId: run.id, stepKey: "VERIFY", checkId: SOURCE_STATS_CHECK, subject: "database:s:a", status: "unknown", evidenceKind: "migrator-reported", evidence: {}, at: new Date(before) });
    const h = ctx({ run });
    expect((await handler.act(h.ctx, await handler.observe(h.ctx))).outcome).toBe("continue");
    expect(data.revoked).toBe(0);
  });

  it("the wait is bounded: after the grace window (a run without --verify, a dead migrator) the step wraps up and says the report is missing", async () => {
    const run = frozenRun();
    const { handler, ctx, data } = build(run);
    data.snap = makeSnap({ tokenActive: true, databases: [database("database:s:a", { task: "done", finishedAt: after })] });
    const startedWaiting = { dataCompleteAt: NOW.toISOString() };
    const early = ctx({ run, steps: { DATA_FINAL: { compensation: startedWaiting } }, now: new Date(NOW.getTime() + VERIFY_REPORT_GRACE_MS - 1000) });
    expect((await handler.act(early.ctx, await handler.observe(early.ctx))).outcome).toBe("continue");
    const late = ctx({ run, steps: { DATA_FINAL: { compensation: startedWaiting } }, now: new Date(NOW.getTime() + VERIFY_REPORT_GRACE_MS + 1000) });
    expect(await handler.act(late.ctx, await handler.observe(late.ctx))).toEqual({ outcome: "done" });
    expect(data.revoked).toBe(1);
    expect(late.events.map((e) => [e.level, e.code])).toContainEqual(["warn", DATA_CODES.finalVerifyReportMissing]);
  });

  it("nothing to wait for without a logical database", async () => {
    const run = frozenRun();
    const { handler, ctx, data } = build(run);
    data.snap = makeSnap({ volumes: [copied("volume:s:a:data")] });
    const h = ctx({ run });
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toEqual({ outcome: "done" });
  });
});

describe("DataFinalHandler: the object final pass needs frozen writers", () => {
  const stopSourceRun = () => makeRun({ options: { stopSource: true } });
  const seeded = () => ({ id: "om1", status: "SEEDED", buckets: [{ srcBucket: "media", selected: true, status: "SEEDED", diffMissing: null, diffDiffer: null, diffExtra: null }] });

  it("manual control that only relies on --stop-source does not tell the object service the writers are frozen, until the operator attests it", async () => {
    const run = stopSourceRun();
    const { handler, ctx, objects } = build(run);
    objects.add(seeded());
    const h = ctx({ run, steps: attach("om1") });
    expect(await handler.act(h.ctx, await handler.observe(h.ctx))).toMatchObject({ outcome: "wait", wait: { code: DATA_CODES.finalObjectsWritersNotFrozen, attest: [WRITERS_FROZEN_CHECK] } });
    expect(objects.calls).toEqual([]);

    const att = { DATA_FINAL: { evidence: { attestations: [{ checkId: WRITERS_FROZEN_CHECK, byUserId: "user1", at: "x" }], attachments: [] } } };
    const h2 = ctx({ run, steps: { ...attach("om1"), ...att } });
    expect(await handler.act(h2.ctx, await handler.observe(h2.ctx))).toEqual({ outcome: "continue", pollAfterMs: 10_000 });
    expect(objects.calls).toEqual(["final:om1"]);
  });

  it("an attested manual freeze, or a hub-verified controller, needs no extra attestation", async () => {
    const run = stopSourceRun();
    const a = build(run);
    a.objects.add(seeded());
    const ha = a.ctx({ run, steps: { ...attach("om1"), FREEZE: { status: "PASSED", evidence: { attestations: [{ checkId: "source-quiesced", byUserId: "user1", at: "x" }], attachments: [] } } } });
    await a.handler.act(ha.ctx, await a.handler.observe(ha.ctx));
    expect(a.objects.calls).toEqual(["final:om1"]);

    const apiRun = makeRun({ options: { stopSource: true }, inputs: { sourceController: answered("api" as const) } });
    const b = build(apiRun);
    b.objects.add(seeded());
    const hb = b.ctx({ run: apiRun, steps: attach("om1") });
    await b.handler.act(hb.ctx, await b.handler.observe(hb.ctx));
    expect(b.objects.calls).toEqual(["final:om1"]);
  });

  it("without --stop-source (a manual freeze is attested by FREEZE's own gate) the final pass starts as before", async () => {
    const { handler, ctx, objects } = build();
    objects.add(seeded());
    const h = ctx({ steps: attach("om1") });
    await handler.act(h.ctx, await handler.observe(h.ctx));
    expect(objects.calls).toEqual(["final:om1"]);
  });
});

describe("DataFinalHandler: launch budget and retry", () => {
  const sameHost = () => frozenRun({ topology: "swap-proxy", options: { sourceRunner: "agent" } });

  it("an explicit retry after a fatal migrator exit launches again (and renews the launch budget) instead of failing with the same exit", async () => {
    const run = sameHost();
    const { handler, ctx, data, host } = build(run);
    data.snap = makeSnap({ databases: [database("database:s:pg", { task: "none" })] });
    const comp = { launchSeq: 3, launchBudgetFrom: 0, launch: { seq: 3, phase: "final", at: "x", tag: "final" } };
    const fatal = { state: "finished" as const, rc: 3, result: { exit: 3, code: "auth", counts: {}, items: [] } };

    const tick = ctx({ run, steps: { DATA_FINAL: { compensation: comp } } });
    const o1 = await handler.observe(tick.ctx);
    o1.launcher = fatal;
    expect(await handler.act(tick.ctx, o1)).toMatchObject({ outcome: "fail", code: DATA_CODES.finalMigratorExit });

    const retry = ctx({ run, trigger: "retry", steps: { DATA_FINAL: { compensation: comp } } });
    const o2 = await handler.observe(retry.ctx);
    o2.launcher = fatal;
    expect(await handler.act(retry.ctx, o2)).toEqual({ outcome: "continue", pollAfterMs: 10_000 });
    expect(retry.comp).toMatchObject({ launchSeq: 4, launchBudgetFrom: 3, launch: { seq: 4, phase: "final", tag: "final" } });
    host.dispose();
  });

  it("without a retry the budget still stops a migrator that keeps finishing short", async () => {
    const run = sameHost();
    const { handler, ctx, data, host } = build(run);
    data.snap = makeSnap({ databases: [database("database:s:pg", { task: "none" })] });
    const h = ctx({ run, steps: { DATA_FINAL: { compensation: { launchSeq: 3, launchBudgetFrom: 0, launch: { seq: 3, phase: "final", at: "x", tag: "final" } } } } });
    const o = await handler.observe(h.ctx);
    o.launcher = { state: "finished", rc: 1, result: null };
    expect(await handler.act(h.ctx, o)).toMatchObject({ outcome: "fail", code: DATA_CODES.launcherFailed, params: { reason: "too-many-launches" } });
    host.dispose();
  });
});

describe("DataFinalHandler: R28 the freeze holds for the whole window", () => {
  it("a writer Coolify started again blocks the copy before it starts and the step before it passes, by name", async () => {
    const registry = new StepHandlerRegistryService();
    const run = makeRun({ inputs: { sourceController: answered("api" as const) } });
    const data = new FakeDataPort(makeSnap({ apps: [{ itemRef: "app:_:wapp1", name: "shop" }], volumes: [copied("volume:_:wapp1:data")] }));
    const caps = new FakeCaps();
    const host = new SourceHostFake({ containers: [] });
    const api = new FakeSourceApi();
    api.states.set("wapp1", "running");
    const handler = new DataFinalHandler(registry, data, new FakeObjectPort(), caps, new MigratorRunner(host, data, caps, join(host.dir, "runs")), new MemoryCheckStore(), undefined, api);
    handler.onModuleInit();
    const freeze = { status: "PASSED" as const, compensation: { freeze: { controller: "api", api: [{ kind: "application", uuid: "wapp1", itemRef: "app:_:wapp1" }] } } };
    const h = makeCtx({ key: "DATA_FINAL", run, steps: { DATA_SEED: { status: "PASSED" }, FREEZE: freeze } });
    const obs = await handler.observe(h.ctx);
    const pre = handler.preGate(h.ctx, obs);
    expect(pre.passed).toBe(false);
    expect(pre.checks).toContainEqual(expect.objectContaining({ id: "writers-stopped", status: "fail", code: "data.writers-restarted", params: { count: 1, names: ["shop"] } }));
    expect(handler.postGate(h.ctx, obs).checks).toContainEqual(expect.objectContaining({ code: "data.writers-restarted" }));
    api.states.set("wapp1", "stopped");
    const again = await handler.observe(h.ctx);
    expect(handler.preGate(h.ctx, again).checks).toContainEqual(expect.objectContaining({ id: "writers-stopped", status: "pass" }));
  });
});

describe("DataFinalHandler: R28 a writer that ran again after the final copy started", () => {
  const FREEZE_AT = new Date("2026-11-20T09:00:00.000Z");
  const freezeStep = { status: "PASSED" as const, compensation: { freeze: { controller: "api", api: [{ kind: "application", uuid: "wapp1", itemRef: "app:_:wapp1" }] } } };
  function setup(snap: ReturnType<typeof makeSnap>) {
    const registry = new StepHandlerRegistryService();
    const run = { ...makeRun({ inputs: { sourceController: answered("api" as const) } }), freezeStartedAt: FREEZE_AT };
    const data = new FakeDataPort(snap);
    const caps = new FakeCaps();
    const host = new SourceHostFake({ containers: [] });
    const api = new FakeSourceApi();
    const handler = new DataFinalHandler(registry, data, new FakeObjectPort(), caps, new MigratorRunner(host, data, caps, join(host.dir, "runs")), new MemoryCheckStore(), undefined, api);
    handler.onModuleInit();
    const h = makeCtx({ key: "DATA_FINAL", run, steps: { DATA_SEED: { status: "PASSED" }, FREEZE: freezeStep } });
    return { data, api, handler, h, host };
  }

  it("takes every database dump again once the writer is stopped: a dump from before that is not the final copy", async () => {
    const db = "database:_:db1";
    const { data, api, handler, h, host } = setup(makeSnap({ apps: [{ itemRef: "app:_:wapp1", name: "shop" }], databases: [database(db, { task: "done", finishedAt: "2026-11-20T09:30:00.000Z" })] }));
    api.states.set("wapp1", "running");
    const seen = await handler.observe(h.ctx);
    expect(handler.preGate(h.ctx, seen).checks).toContainEqual(expect.objectContaining({ code: "data.writers-restarted" }));
    expect(h.events).toContainEqual(expect.objectContaining({ code: "data.writers-restarted-recopy", params: { count: 1, names: ["shop"] } }));
    // the owner stops it again: the dump taken before that is stale, the step asks for the copy again instead of wrapping up
    api.states.set("wapp1", "stopped");
    h.clock.now = new Date("2026-11-20T10:05:00.000Z");
    const after = await handler.observe(h.ctx);
    expect(handler.preGate(h.ctx, after).passed).toBe(true);
    expect(handler.postGate(h.ctx, after).passed).toBe(false);
    const res = await handler.act(h.ctx, after);
    expect(res).toMatchObject({ outcome: "wait", wait: { code: DATA_CODES.runMigrator, params: expect.objectContaining({ pending: 1 }) } });
    expect(data.revoked).toBe(0);
    // the dump taken again after the writer stopped counts
    data.snap = { ...data.snap, databases: [database(db, { task: "done", finishedAt: "2026-11-20T10:10:00.000Z" })] };
    h.clock.now = new Date("2026-11-20T10:11:00.000Z");
    const fresh = await handler.observe(h.ctx);
    expect(handler.postGate(h.ctx, fresh).checks).toContainEqual(expect.objectContaining({ id: expect.stringContaining("db-restored"), status: "pass" }));
    host.dispose();
  });

  it("a started file copy of the writer cannot be taken again: it blocks by name for good, other apps' volumes are not blamed", async () => {
    const mine = { ...copied("volume:_:wapp1:data"), ownerName: "shop" };
    const other = { ...copied("volume:_:wapp2:data"), ownerName: "blog" };
    const { api, handler, h, host } = setup(makeSnap({ apps: [{ itemRef: "app:_:wapp1", name: "shop" }], volumes: [mine, other] }));
    api.states.set("wapp1", "running");
    await handler.observe(h.ctx);
    api.states.set("wapp1", "stopped");
    const after = await handler.observe(h.ctx);
    const pre = handler.preGate(h.ctx, after);
    expect(pre.passed).toBe(false);
    expect(pre.checks).toContainEqual(expect.objectContaining({ id: "writers-restarted-copied", status: "fail", code: "data.writers-restarted-copied", params: { count: 1, names: ["shop"], writers: ["shop"] } }));
    expect(handler.postGate(h.ctx, after).passed).toBe(false);
    host.dispose();
  });

  it("a writer seen running before the copy started only holds the start: stopped again, nothing is stale", async () => {
    const { api, handler, h, host } = setup(makeSnap({ apps: [{ itemRef: "app:_:wapp1", name: "shop" }], volumes: [inspected("volume:_:wapp1:data")] }));
    api.states.set("wapp1", "running");
    expect(handler.preGate(h.ctx, await handler.observe(h.ctx)).passed).toBe(false);
    api.states.set("wapp1", "stopped");
    expect(handler.preGate(h.ctx, await handler.observe(h.ctx)).passed).toBe(true);
    expect(h.comp.writersRestarted).toBeUndefined();
    host.dispose();
  });
});
