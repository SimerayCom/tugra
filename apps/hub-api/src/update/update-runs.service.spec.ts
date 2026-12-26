import { appVersion } from "@tugra/shared";
import { parseRunFacts, UpdateRunsService } from "./update-runs.service";
import * as nextDeploy from "./next-deploy";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const steps = [{ step: "snapshot", at: at(10) }, { step: "pull", at: at(20) }, { step: "recreate", at: at(80) }];
const row = (o: object = {}) => ({
  id: "r1", fromVersion: "0.0.1", toVersion: "0.0.2", actor: "u", auto: false, status: "running", code: null, error: null, needBytes: null, haveBytes: null, steps: null, snapshotPath: null, filesPath: null,
  checkout: "/opt/tugra", recovery: null, checkedBefore: true, apps: null, interrupted: null, notes: null, changelogUrl: null, startedAt: new Date(at(0)), finishedAt: null as Date | null, ...o,
});

function rig(run: ReturnType<typeof row>, status: object | null) {
  const updateMany = jest.fn(async ({ where, data }: { where: { status: string }; data: object }) => {
    if (run.status !== where.status) return { count: 0 };
    Object.assign(run, data);
    return { count: 1 };
  });
  const prisma = {
    updateRun: { findFirst: jest.fn(async (q: { where?: { status: string } }) => (q.where && run.status !== q.where.status ? null : run)), findUnique: jest.fn(async () => run), updateMany },
    application: { findMany: jest.fn().mockResolvedValue([{ id: "a", name: "shop", serverId: "n1" }]) },
    server: { count: jest.fn().mockResolvedValue(2), findMany: jest.fn().mockResolvedValue([{ id: "n1", name: "node-1" }]) },
  };
  const kv = new Map<string, string>();
  const redis = { get: jest.fn(async (k: string) => kv.get(k) ?? (k === "instance:update:status" && status ? JSON.stringify(status) : null)), set: jest.fn(async (k: string, v: string) => void kv.set(k, v)) };
  return { run, prisma, forget: () => void redis.get.mockImplementation(async (k: string) => kv.get(k) ?? null), svc: new UpdateRunsService(prisma as never, redis as never, {} as never, {} as never) };
}

describe("what the update helper reports", () => {
  it("steps, the copy and the replaced files; anything of another form is left out", () => {
    const f = parseRunFacts(JSON.stringify({ steps: [...steps, { step: "rm -rf", at: at(1) }, { step: "pull", at: "x" }], snapshot: "/repo/backups/a.dump", files: "/repo/backups/h" }));
    expect(f).toMatchObject({ steps, snapshot: "/repo/backups/a.dump", files: "/repo/backups/h", rolledBack: false, recovery: null });
    expect(parseRunFacts("{").steps).toEqual([]);
    expect(parseRunFacts(JSON.stringify({ snapshot: "a\nb" })).snapshot).toBeNull();
  });
  it("a helper of an older release says only in words that it put the previous version back", () => {
    expect(parseRunFacts(JSON.stringify({ phase: "failed", error: "update to 2 failed health check; restored 1 and verified healthy; pre-update backup: x" })).rolledBack).toBe(true);
    expect(parseRunFacts(JSON.stringify({ phase: "failed", error: "recreate failed; restored 1" })).rolledBack).toBe(true);
    expect(parseRunFacts(JSON.stringify({ phase: "failed", error: "pre-update backup failed; nothing was changed" })).rolledBack).toBe(false);
  });
});

describe("closing the record of an update", () => {
  const saved = process.env.TUGRA_VERSION;
  beforeEach(() => void (process.env.TUGRA_VERSION = "0.0.2")); // the release the update went to runs
  afterEach(() => {
    jest.restoreAllMocks();
    if (saved === undefined) delete process.env.TUGRA_VERSION;
    else process.env.TUGRA_VERSION = saved;
  });
  const affected = { version: "0.0.2", total: 4, stopping: [{ appId: "a", name: "shop", serverId: "s", setting: "options" as const, reason: "r", fix: null, already: false }], unread: [], more: 0 };

  it("a finished update: steps with their times, the copy as a path on the server, and the affected apps as the new release sees them", async () => {
    jest.spyOn(nextDeploy, "nextDeployReport").mockResolvedValue(affected);
    const { svc, run } = rig(row(), { phase: "done", targetVersion: "0.0.2", error: null, steps, snapshot: "/repo/backups/a.dump" });
    const v = (await svc.view("r1"))!;
    expect(run.status).toBe("succeeded");
    expect(v).toMatchObject({ status: "succeeded", phase: null, snapshot: "/opt/tugra/backups/a.dump", agentsBehind: 2, checkedBefore: true });
    expect(v.steps.map((s) => [s.step, s.durationMs])).toEqual([["snapshot", 10_000], ["pull", 60_000], ["recreate", expect.any(Number)]]);
    expect(v.apps).toEqual({ total: 4, more: 0, unread: [], stopping: [expect.objectContaining({ name: "shop", server: "node-1" })] });
  });
  it("put back by hand after it worked: the open record that came back with the old database is not called a success", async () => {
    process.env.TUGRA_VERSION = "0.0.1";
    const { svc } = rig(row(), { phase: "done", targetVersion: "0.0.2", error: null, steps });
    expect(await svc.view("r1")).toMatchObject({ status: "rolled_back", code: "went_back", current: "0.0.1", apps: null });
  });
  it("put back by hand days later, when the helper's word is long gone: still told apart from an update that failed", async () => {
    jest.spyOn(nextDeploy, "nextDeployReport").mockResolvedValue(affected);
    const { svc, run, forget } = rig(row(), { phase: "done", targetVersion: "0.0.2", error: null, steps });
    expect((await svc.view("r1"))!.status).toBe("succeeded");
    forget();
    Object.assign(run, row()); // the restored database has the row as it was when its snapshot was taken
    process.env.TUGRA_VERSION = "0.0.1";
    expect(await svc.view("r1")).toMatchObject({ status: "rolled_back", code: "went_back" });
    const other = rig(row(), null); // an update that never answered has no such word
    expect(await other.svc.view("r1")).toMatchObject({ status: "failed", code: "no_answer" });
  });
  it("a copy that was removed again when the update failed is not named any more; an older helper that names none at the end is no such word", async () => {
    const kept = { snapshotPath: "/repo/backups/a.dump" };
    const gone = rig(row(kept), { phase: "failed", targetVersion: "0.0.2", error: "pull failed", steps });
    expect((await gone.svc.view("r1"))!.snapshot).toBeNull();
    const silent = rig(row(kept), { phase: "failed", targetVersion: "0.0.2", error: "pull failed" });
    expect((await silent.svc.view("r1"))!.snapshot).toBe("/opt/tugra/backups/a.dump");
  });
  it("the affected apps could not be told: said as unknown, not as none", async () => {
    jest.spyOn(nextDeploy, "nextDeployReport").mockRejectedValue(new Error("x"));
    const { svc } = rig(row(), { phase: "done", targetVersion: "0.0.2", error: null });
    expect((await svc.view("r1"))!.apps).toBeNull();
  });
  it.each([
    ["rolled_back", { phase: "failed", error: "health", result: "rolled_back" }],
    ["failed", { phase: "failed", error: "no room", code: "disk_space", needBytes: 9, haveBytes: 1 }],
    ["recovery", { phase: "recovery_required", error: "by hand", recovery: { version: "0.0.1", hubDigest: "", webDigest: "", pins: false, filesDir: "/repo/backups/h" } }],
  ])("%s is told apart, with what went wrong", async (status, s) => {
    const { svc } = rig(row(), { targetVersion: "0.0.2", ...s });
    const v = (await svc.view("r1"))!;
    expect(v).toMatchObject({ status, error: s.error, agentsBehind: null, apps: null });
    if (status === "failed") expect(v).toMatchObject({ code: "disk_space", needBytes: 9, haveBytes: 1 });
    expect(v.recovery).toEqual(status === "recovery" ? { version: "0.0.1", hubDigest: "", webDigest: "", pins: false, filesDir: "/opt/tugra/backups/h" } : null);
  });
  it("while it runs the phase and the steps so far are shown, and the last word of ANOTHER update does not close it", async () => {
    const live = rig(row(), { phase: "pulling", targetVersion: "0.0.2", error: null, steps: steps.slice(0, 2) });
    expect(await live.svc.view("r1")).toMatchObject({ status: "running", phase: "pulling", steps: [{ durationMs: 10_000 }, { step: "pull", durationMs: null }] });
    const other = rig(row({ startedAt: new Date() }), { phase: "failed", targetVersion: "0.0.9", error: "old" });
    expect(await other.svc.view("r1")).toMatchObject({ status: "running", phase: "queued", error: null });
  });
  it("no answer for longer than the helper keeps it: closed by the release that runs, marked as such", async () => {
    jest.spyOn(nextDeploy, "nextDeployReport").mockResolvedValue(affected);
    const arrived = rig(row({ toVersion: appVersion() }), null);
    expect(await arrived.svc.view("r1")).toMatchObject({ status: "succeeded", code: "no_answer" });
    const not = rig(row({ toVersion: "99.0.0" }), null);
    expect(await not.svc.view("r1")).toMatchObject({ status: "failed", code: "no_answer" });
  });
  it("a closed record is not changed by a later status", async () => {
    const { svc, run } = rig(row({ status: "succeeded", finishedAt: new Date(at(90)) }), { phase: "failed", targetVersion: "0.0.2", error: "later" });
    await svc.view("r1");
    expect(run).toMatchObject({ status: "succeeded", error: null });
  });
});
