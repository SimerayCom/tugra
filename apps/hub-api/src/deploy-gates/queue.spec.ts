import { ApplicationsService } from "../applications/applications.service";
import { GATE_KEY_PREFIX, REPLACED_LOG, asGateWait } from "./claim";
import { NO_GATE, targetOf, type GateSettings } from "./settings";

const sha = "a".repeat(40);
const min = (n: number) => new Date(Date.now() + n * 60_000);
type Row = Record<string, unknown> & { id: string };

/** The queue of one app over rows in memory: only what claimNext and the gate read and write. */
function world(settings: Partial<GateSettings> | null, o: { app?: object; deployments?: Partial<Row>[]; gates?: Row[]; run?: object | null; move?: boolean } = {}) {
  const app = { id: "a1", teamId: "t1", source: "GIT", gitUrl: "https://github.com/a/b", gitBranch: "main", gitCommit: null, isPreview: false, inlineDockerfile: null, ...o.app };
  const deployments: Row[] = (o.deployments ?? [{}]).map((d, i) => ({ id: `d${i + 1}`, appId: "a1", status: "QUEUED", kind: "DEPLOY", trigger: "manual", idempotencyKey: null, commitSha: null, commitPinned: false, pastGate: false, waitReason: null, createdAt: min(i - 100), ...d }));
  const gates = new Map<string, Row>((o.gates ?? []).map((g) => [g.deploymentId as string, { target: targetOf(app as never), commitSha: null, commitState: "looking", lookups: 0, createdAt: min(-1), approvedAt: null, forcedAt: null, stopped: null, ...g }]));
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: "a1", composeAdoptConvertingAt: null, deployGate: settings && { ...NO_GATE, ...settings } }]),
    appMove: { findFirst: jest.fn().mockResolvedValue(o.move ? { id: "m1", phase: "DEPLOYING" } : null) },
    application: { findUnique: jest.fn().mockResolvedValue(app) },
    testRun: { findFirst: jest.fn().mockResolvedValue(o.run ?? null) },
    deployment: {
      count: jest.fn(async () => deployments.filter((d) => d.status === "RUNNING").length),
      findFirst: jest.fn(async (a: { where: { id: { notIn: string[] } } }) => deployments.find((d) => d.status === "QUEUED" && !a.where.id.notIn.includes(d.id)) ?? null),
      findUnique: jest.fn(async (a: { where: { id: string } }) => deployments.find((d) => d.id === a.where.id)),
      updateMany: jest.fn(async (a: { where: { id: string | { in: string[] } }; data: object }) => {
        const ids = typeof a.where.id === "string" ? [a.where.id] : a.where.id.in;
        const hit = deployments.filter((d) => ids.includes(d.id) && d.status === "QUEUED");
        for (const d of hit) Object.assign(d, a.data);
        return { count: hit.length };
      }),
    },
    deploymentGate: {
      findUnique: jest.fn(async (a: { where: { deploymentId: string } }) => gates.get(a.where.deploymentId) ?? null),
      create: jest.fn(async (a: { data: Row }) => {
        const row = { approvedAt: null, forcedAt: null, stopped: null, ...a.data };
        gates.set(a.data.deploymentId as string, row);
        return row;
      }),
      update: jest.fn(async (a: { where: { deploymentId: string }; data: object }) => Object.assign(gates.get(a.where.deploymentId)!, a.data)),
    },
  };
  const svc = Object.create(ApplicationsService.prototype) as { claimNext(id: string): Promise<Row | null> };
  Object.assign(svc, { prisma: { $transaction: (run: (t: unknown) => unknown) => run(tx) }, lease: { bootId: "boot" }, buildWait: async () => null });
  const claim = () => svc.claimNext("a1");
  return { claim, deployments, gates, tx };
}
const waits = (r: Row) => asGateWait(r.waitReason)?.waits.map((w) => w.code);

describe("the queue and the gate", () => {
  it("an app without a gate is not looked at twice", async () => {
    const w = world(null);
    expect(await w.claim()).toMatchObject({ id: "d1", status: "RUNNING", commitPinned: false });
    expect(w.tx.application.findUnique).not.toHaveBeenCalled();
  });

  it("holds a deployment, says why, and writes nothing while nothing changes", async () => {
    const w = world({ approval: true });
    expect(await w.claim()).toBeNull();
    expect(waits(w.deployments[0])).toEqual(["commit", "approval"]);
    expect(w.gates.get("d1")).toMatchObject({ commitState: "looking", appId: "a1" });
    const writes = w.tx.deployment.updateMany.mock.calls.length;
    expect(await w.claim()).toBeNull();
    expect(w.tx.deployment.updateMany.mock.calls).toHaveLength(writes);
  });

  it("starts what was approved, on exactly the commit that was approved", async () => {
    const w = world({ approval: true }, { gates: [{ id: "g", deploymentId: "d1", commitSha: sha, commitState: "known", approvedAt: new Date() }] });
    expect(await w.claim()).toMatchObject({ status: "RUNNING", commitSha: sha, commitPinned: true });
  });

  it("an approval is void when the app now deploys something else", async () => {
    const w = world({ approval: true }, { gates: [{ id: "g", deploymentId: "d1", target: "another", commitSha: sha, commitState: "known", approvedAt: new Date(), forcedAt: new Date() }] });
    expect(await w.claim()).toBeNull();
    expect(w.gates.get("d1")).toMatchObject({ approvedAt: null, forcedAt: null, commitSha: null, commitState: "looking" });
  });

  it("what the app deploys now gets all the time there is, however long the one before it waited", async () => {
    const w = world({ testProfileId: "p1", testWaitMin: 30 }, { gates: [{ id: "g", deploymentId: "d1", target: "another", createdAt: min(-60) }] });
    expect(await w.claim()).toBeNull();
    expect(w.deployments[0]).toMatchObject({ status: "QUEUED" });
    expect(waits(w.deployments[0])).toEqual(["commit"]);
    // the same wait, for the same thing, is over by then
    const late = world({ testProfileId: "p1", testWaitMin: 30 }, { gates: [{ id: "g", deploymentId: "d1", createdAt: min(-60) }] });
    expect(await late.claim()).toBeNull();
    expect(late.gates.get("d1")).toMatchObject({ stopped: "commit_unknown" });
  });

  it("asks for the run of this team, this profile and this commit; a red one ends the deployment and the next gets its turn", async () => {
    const w = world({ testProfileId: "p1" }, { deployments: [{ trigger: "checks", commitSha: sha }], run: { id: "r1", state: "FINISHED", result: "FAILED", revisionMatch: null } });
    expect(await w.claim()).toBeNull();
    expect(w.tx.testRun.findFirst.mock.calls[0][0].where).toEqual({ teamId: "t1", profileId: "p1", commitSha: sha, parentId: null });
    expect(w.deployments[0]).toMatchObject({ status: "CANCELLED", logs: "Not started: the tests of this commit failed." });
    expect(w.gates.get("d1")).toMatchObject({ stopped: "tests_failed", toldAt: null });
  });

  it("a rerun that was cancelled does not wipe out the failure before it", async () => {
    const w = world({ testProfileId: "p1", whenUnknown: "pass" }, { deployments: [{ trigger: "checks", commitSha: sha }] });
    w.tx.testRun.findFirst.mockResolvedValueOnce({ id: "r2", state: "FINISHED", result: "CANCELLED", revisionMatch: null }).mockResolvedValueOnce({ result: "FAILED", revisionMatch: null });
    expect(await w.claim()).toBeNull();
    expect(w.gates.get("d1")).toMatchObject({ stopped: "tests_failed" });
  });

  it("a held deployment does not lock the app: a newer one that may start does, and replaces it", async () => {
    const w = world({ approval: true }, { deployments: [{}, {}], gates: [{ id: "g", deploymentId: "d2", commitSha: sha, commitState: "known", approvedAt: new Date() }] });
    expect(await w.claim()).toMatchObject({ id: "d2", status: "RUNNING" });
    expect(w.deployments[0]).toMatchObject({ status: "CANCELLED", logs: REPLACED_LOG });
  });

  it("deploy anyway, moves and previews pass; a freeze holds everything else", async () => {
    const freeze: Partial<GateSettings> = { freezes: [{ repeat: "once", startsAt: min(-5).toISOString(), endsAt: min(5).toISOString() }] };
    const held = world(freeze, { app: { source: "IMAGE", gitUrl: null, image: "nginx" } });
    expect(await held.claim()).toBeNull();
    expect(waits(held.deployments[0])).toEqual(["freeze"]);
    expect(await world(freeze, { gates: [{ id: "g", deploymentId: "d1", forcedAt: new Date() }] }).claim()).toMatchObject({ status: "RUNNING", commitPinned: false });
    expect(await world(freeze, { deployments: [{ idempotencyKey: `${GATE_KEY_PREFIX}d0`, pastGate: true, commitSha: sha }] }).claim()).toMatchObject({ status: "RUNNING" });
    expect(await world(freeze, { deployments: [{ trigger: "move", idempotencyKey: "move:m1" }], move: true }).claim()).toMatchObject({ status: "RUNNING" });
    expect(await world(freeze, { app: { isPreview: true } }).claim()).toMatchObject({ status: "RUNNING" });
  });

  it("a deployment that waited goes on when the gate is switched off", async () => {
    const w = world(null, { deployments: [{ waitReason: { code: "gate", waits: [{ code: "approval", until: null }] } }], gates: [{ id: "g", deploymentId: "d1" }] });
    expect(await w.claim()).toMatchObject({ status: "RUNNING" });
  });
});

describe("the commit that is built", () => {
  const svc = Object.create(ApplicationsService.prototype) as { moveBuildOverride(dep: object, app: object): { sha: string } | null };
  const app = { source: "GIT", gitUrl: "https://github.com/a/b", gitCommit: null };
  it("is the pinned one, also when the app is pinned to a tag; without a pin it is what the branch points at", () => {
    expect(svc.moveBuildOverride({ idempotencyKey: null, trigger: "manual", commitSha: sha, commitPinned: true }, app)?.sha).toBe(sha);
    expect(svc.moveBuildOverride({ idempotencyKey: null, trigger: "checks", commitSha: sha, commitPinned: true }, { ...app, gitCommit: "v1" })?.sha).toBe(sha);
    expect(svc.moveBuildOverride({ idempotencyKey: null, trigger: "checks", commitSha: sha, commitPinned: false }, { ...app, gitCommit: "v1" })).toBeNull();
    expect(svc.moveBuildOverride({ idempotencyKey: null, trigger: "manual", commitSha: sha, commitPinned: false }, app)).toBeNull();
  });
});

it("a stored wait is read back only in its own shape", () => {
  expect(asGateWait({ code: "ram", needBytes: 1 })).toBeNull();
  expect(asGateWait({ code: "gate", waits: [{ code: "soon" }] })).toBeNull();
  expect(asGateWait({ code: "gate", waits: [{ code: "freeze", until: 5 }, null] })).toEqual({ code: "gate", waits: [{ code: "freeze", until: null }] });
});
