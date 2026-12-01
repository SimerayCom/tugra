import { ImportPortService } from "./import-port.service";

/** A tiny in-memory table set: just what the reuse reads and writes of the port need, with the same shapes Prisma returns. */
interface Task { id: string; opId: string; serverId: string; itemRef: string | null; kind: string; status: string; resourceType: string | null; resourceId: string | null }
interface Op { id: string; kind: string; actorId: string; meta: Record<string, unknown>; cancelRequestedAt: Date | null }
interface Run { id: string; status: string; opId: string | null; opHistory: string[] }

function make(o: { ops: Op[]; tasks: Task[]; runs: Run[]; apps?: string[]; dbs?: string[]; steps?: Record<string, unknown> }) {
  const t = { ops: o.ops, tasks: o.tasks, runs: o.runs };
  const inList = (v: unknown, list: unknown): boolean => !Array.isArray((list as { in?: unknown[] })?.in) || (list as { in: unknown[] }).in.includes(v);
  const matches = (x: Task, w: Record<string, unknown>): boolean =>
    (!w.itemRef || inList(x.itemRef, w.itemRef)) &&
    (!w.status || x.status === w.status) &&
    (!w.kind || inList(x.kind, w.kind)) &&
    (!w.resourceType || inList(x.resourceType, w.resourceType)) &&
    (!w.serverId || inList(x.serverId, w.serverId)) &&
    (!w.opId || (typeof w.opId === "string" ? x.opId === w.opId : "in" in (w.opId as object) ? inList(x.opId, w.opId) : x.opId !== (w.opId as { not: string }).not));
  const prisma = {
    bulkTask: {
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) => t.tasks.filter((x) => matches(x, where)).map((x) => ({ ...x }))),
      delete: jest.fn(async ({ where }: { where: { id: string } }) => void t.tasks.splice(t.tasks.findIndex((x) => x.id === where.id), 1)),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<Task> }) => void Object.assign(t.tasks.find((x) => x.id === where.id)!, data)),
    },
    bulkOperation: {
      findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => t.ops.filter((x) => where.id.in.includes(x.id)).map((x) => ({ ...x, tasks: t.tasks.filter((k) => k.opId === x.id) }))),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
        const x = t.ops.find((k) => k.id === where.id);
        return x ? { ...x, tasks: t.tasks.filter((k) => k.opId === x.id) } : null;
      }),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<Op> }) => void Object.assign(t.ops.find((x) => x.id === where.id)!, data)),
    },
    migrationRunStep: { findUnique: jest.fn(async ({ where }: { where: { runId_key: { runId: string } } }) => ((o.steps ?? {})[where.runId_key.runId] !== undefined ? { compensation: (o.steps ?? {})[where.runId_key.runId] } : null)) },
    application: { findMany: jest.fn(async () => (o.apps ?? []).map((id) => ({ id }))) },
    database: { findMany: jest.fn(async () => (o.dbs ?? []).map((id) => ({ id }))) },
    migrationRun: {
      findMany: jest.fn(async ({ where }: { where: { id: { not: string } } }) => t.runs.filter((r) => r.id !== where.id.not && (r.opId !== null || r.opHistory.length > 0)).map((r) => ({ ...r }))),
      findFirst: jest.fn(async ({ where }: { where: { id: { not: string }; opId: string } }) => t.runs.find((r) => r.id !== where.id.not && r.opId === where.opId) ?? null),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: { opId?: null; opHistory?: { push: string } } }) => {
        const r = t.runs.find((x) => x.id === where.id)!;
        if (data.opId === null) r.opId = null;
        if (data.opHistory) r.opHistory = [...r.opHistory, data.opHistory.push];
      }),
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(prisma),
  };
  const svc = new ImportPortService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  return { svc, t, prisma };
}

const task = (id: string, opId: string, itemRef: string, over: Partial<Task> = {}): Task => ({ id, opId, serverId: "srv1", itemRef, kind: itemRef.startsWith("database") ? "database" : "app", status: "DONE", resourceType: itemRef.startsWith("database") ? "database" : "application", resourceId: `res-${id}`, ...over });
const op = (id: string, over: Partial<Op> = {}): Op => ({ id, kind: "import", actorId: "u1", meta: { serverId: "srv1" }, cancelRequestedAt: null, ...over });

describe("priorImports", () => {
  it("names the operation that still holds live records for the asked items, who holds it, and what else it holds", async () => {
    const m = make({
      ops: [op("op-1"), op("op-2")],
      tasks: [task("a", "op-1", "app:_:web"), task("b", "op-1", "database:_:db1"), task("c", "op-1", "app:_:other"), task("d", "op-2", "app:_:web", { resourceId: "gone" })],
      runs: [{ id: "run-1", status: "ABORTED", opId: "op-1", opHistory: [] }, { id: "run-0", status: "FAILED", opId: null, opHistory: ["op-1"] }],
      apps: ["res-a", "res-c"],
      dbs: ["res-b"],
    });
    const r = await m.svc.priorImports("u1", { runId: "run-new", serverIds: ["srv1"], itemRefs: ["app:_:web", "database:_:db1"], excludeOpId: null });
    // op-2's record is gone, so it is no operation to take over
    expect(r).toEqual([{ opId: "op-1", actorId: "u1", running: false, runs: [{ id: "run-1", status: "ABORTED", current: true }, { id: "run-0", status: "FAILED", current: false }], refs: ["app:_:web", "database:_:db1"], extra: 1 }]);
  });
  it("never offers the run's own operation, an operation that was rolled back or one still running", async () => {
    const m = make({ ops: [op("op-1", { meta: { serverId: "srv1", rolledBackAt: "2026-11-01" } }), op("op-2"), op("op-3")], tasks: [task("a", "op-1", "app:_:web"), task("b", "op-2", "app:_:web"), task("c", "op-3", "app:_:web"), task("d", "op-3", "app:_:x", { status: "RUNNING", resourceId: null })], runs: [], apps: ["res-a", "res-b", "res-c"] });
    const r = await m.svc.priorImports("u1", { runId: "r", serverIds: ["srv1"], itemRefs: ["app:_:web"], excludeOpId: "op-2" });
    expect(r.map((x) => [x.opId, x.running])).toEqual([["op-3", true]]);
  });
});

describe("adoptOp", () => {
  const world = () =>
    make({
      ops: [op("op-1", { cancelRequestedAt: new Date() }), op("op-2")],
      tasks: [task("a", "op-1", "app:_:web"), task("b", "op-1", "database:_:db1"), task("n1", "op-2", "app:_:web", { status: "SKIPPED", resourceType: null, resourceId: null }), task("n2", "op-2", "app:_:fresh"), task("n3", "op-2", "app:_:left", { status: "SKIPPED", resourceType: null, resourceId: null })],
      runs: [{ id: "run-1", status: "ABORTED", opId: "op-1", opHistory: [] }],
    });
  it("lets the given-back run go, lifts the cancel its abort left, and moves only what is not a repeat; no record is created or removed", async () => {
    const m = world();
    const r = await m.svc.adoptOp("u1", { runId: "run-2", opId: "op-1", fromOpId: "op-2" });
    expect(r).toEqual({ ok: true, moved: 2 });
    expect(m.t.runs[0]).toMatchObject({ opId: null, opHistory: ["op-1"] });
    expect(m.t.ops[0].cancelRequestedAt).toBeNull();
    expect(m.t.tasks.filter((x) => x.opId === "op-1").map((x) => x.id).sort()).toEqual(["a", "b", "n2", "n3"]);
    expect(m.t.tasks.filter((x) => x.opId === "op-2").map((x) => x.id)).toEqual(["n1"]); // the repeat stays behind
    // the records of the earlier import are untouched
    expect(m.t.tasks.find((x) => x.id === "a")).toMatchObject({ status: "DONE", resourceId: "res-a" });
    // again (a crash after it): nothing more happens
    expect(await m.svc.adoptOp("u1", { runId: "run-2", opId: "op-1", fromOpId: "op-2" })).toEqual({ ok: true, moved: 0 });
    expect(m.t.runs[0].opHistory).toEqual(["op-1"]);
  });
  it("a row of the earlier operation that has no record gives way to the new import of the same item", async () => {
    const m = world();
    m.t.tasks.push(task("old", "op-1", "app:_:fresh", { status: "FAILED", resourceType: null, resourceId: null }));
    await m.svc.adoptOp("u1", { runId: "run-2", opId: "op-1", fromOpId: "op-2" });
    expect(m.t.tasks.filter((x) => x.opId === "op-1" && x.itemRef === "app:_:fresh").map((x) => x.id)).toEqual(["n2"]);
  });
  it("refuses, writing nothing, an operation another user made, one still running, one a live run holds, one that is gone", async () => {
    const snap = (m: ReturnType<typeof world>) => JSON.stringify([m.t.runs, m.t.ops, m.t.tasks]);
    const a = world();
    a.t.ops[0].actorId = "u9";
    const before = snap(a);
    expect(await a.svc.adoptOp("u1", { runId: "run-2", opId: "op-1", fromOpId: "op-2" })).toEqual({ ok: false, reason: "not-yours" });
    expect(snap(a)).toBe(before);
    const b = world();
    b.t.tasks[0].status = "RUNNING";
    expect(await b.svc.adoptOp("u1", { runId: "run-2", opId: "op-1", fromOpId: null })).toEqual({ ok: false, reason: "running" });
    const c = world();
    c.t.runs[0].status = "WAITING";
    const cb = snap(c);
    expect(await c.svc.adoptOp("u1", { runId: "run-2", opId: "op-1", fromOpId: "op-2" })).toEqual({ ok: false, reason: "live-run", run: "run-1", status: "WAITING" });
    expect(snap(c)).toBe(cb);
    const d = world();
    expect(await d.svc.adoptOp("u1", { runId: "run-2", opId: "op-404", fromOpId: null })).toEqual({ ok: false, reason: "gone" });
  });
});

describe("priorAutoDeployHeld", () => {
  const base = () =>
    make({
      ops: [op("op-1"), op("op-2")],
      tasks: [task("a", "op-1", "app:_:web"), task("b", "op-1", "app:_:api"), task("c", "op-1", "database:_:db1"), task("d", "op-2", "app:_:other")],
      runs: [],
      steps: { "run-1": { autoDeployHeld: ["res-a", "res-d", "not-a-record", 7] }, "run-2": { applyDone: true }, "run-3": null },
    });
  it("gives the apps the earlier run held that belong to the operation in use, and nothing else", async () => {
    expect(await base().svc.priorAutoDeployHeld({ heldRunId: "run-1", opId: "op-1" })).toEqual(["res-a"]);
  });
  it("an earlier run that held nothing, has no compensation or no IMPORT step gives an empty list", async () => {
    const m = base();
    for (const r of ["run-2", "run-3", "run-unknown"]) expect(await m.svc.priorAutoDeployHeld({ heldRunId: r, opId: "op-1" })).toEqual([]);
  });
  it("follows a chain of reused imports back to the run that held them (a run in between recorded nothing), only for the same operation, and stops on a loop", async () => {
    const m = make({
      ops: [op("op-1"), op("op-2")],
      tasks: [task("a", "op-1", "app:_:web"), task("b", "op-1", "app:_:api"), task("d", "op-2", "app:_:other")],
      runs: [],
      steps: {
        "run-3": { reuse: { state: "done", opId: "op-1", run: "run-2" } },
        "run-2": { reuse: { state: "done", opId: "op-1", run: "run-1" } },
        "run-1": { autoDeployHeld: ["res-a", "res-b", "res-d"] },
        "run-x": { reuse: { state: "done", opId: "op-2", run: "run-1" } },
        "loop-a": { reuse: { state: "done", opId: "op-1", run: "loop-b" } },
        "loop-b": { reuse: { state: "done", opId: "op-1", run: "loop-a" } },
      },
    });
    expect((await m.svc.priorAutoDeployHeld({ heldRunId: "run-3", opId: "op-1" })).sort()).toEqual(["res-a", "res-b"]);
    expect(await m.svc.priorAutoDeployHeld({ heldRunId: "run-x", opId: "op-1" })).toEqual([]);
    expect(await m.svc.priorAutoDeployHeld({ heldRunId: "loop-a", opId: "op-1" })).toEqual([]);
  });
});
