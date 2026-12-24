import { ApplicationsService } from "./applications.service";

const parent = { id: "app1", name: "web", teamId: "t1", serverId: "s1", source: "GIT", gitUrl: "https://git.example.com/u/r.git", domain: "x.com", previewEnabled: true, previewExcludeKeys: [], envEnc: null, envMetaEnc: null };
type Row = Record<string, unknown> & { id: string };
type Dep = { id: string; appId: string; status: string };

/** The service over an in-memory table of previews and deploys; `send` is the agent. */
function setup(o: { rows?: Row[]; deps?: Dep[]; send?: jest.Mock } = {}) {
  const rows: Row[] = o.rows ?? [{ ...parent, id: "pv1", isPreview: true, parentAppId: "app1", prNumber: 5, prHeadSha: "sha1", createdAt: new Date(0), parent: { previewTtlHours: 1 }, deployments: [] }];
  const deps: Dep[] = o.deps ?? [];
  const log: string[] = [];
  const active = (id: string) => deps.filter((d) => d.appId === id && ["QUEUED", "RUNNING"].includes(d.status));
  const drop = (id: string) => { const i = rows.findIndex((r) => r.id === id); if (i >= 0) rows.splice(i, 1); return i >= 0 ? 1 : 0; };
  const application = {
    findFirst: jest.fn(async ({ where }: { where: { id?: string; prNumber?: number } }) => rows.find((r) => (where.id ? r.id === where.id : r.prNumber === where.prNumber)) ?? null),
    findMany: jest.fn(async () => [...rows]),
    create: jest.fn(async ({ data }: { data: Row }) => { const r = { ...data, id: `new${rows.length + 1}` }; rows.push(r); log.push("create"); return r; }),
    update: jest.fn(async ({ where, data }: { where: { id: string }; data: object }) => Object.assign(rows.find((r) => r.id === where.id) as Row, data)),
    updateMany: jest.fn(async ({ where, data }: { where: { id: string }; data: object }) => { const r = rows.find((x) => x.id === where.id); if (r) Object.assign(r, data); return { count: r ? 1 : 0 }; }),
    delete: jest.fn(async ({ where }: { where: { id: string } }) => { drop(where.id); log.push("delete"); }),
    deleteMany: jest.fn(async ({ where }: { where: { id: string } }) => { const count = active(where.id).length ? 0 : drop(where.id); if (count) log.push("delete"); return { count }; }),
  };
  const prisma: Record<string, unknown> = {
    application,
    deployment: { findMany: jest.fn(async ({ where }: { where: { appId: string } }) => active(where.appId)) },
    server: { findMany: jest.fn().mockResolvedValue([{ id: "s1" }]) },
    appMove: { findFirst: jest.fn().mockResolvedValue(null) },
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn().mockResolvedValue([{ serverId: "s1" }]),
  };
  prisma.$transaction = (fn: (tx: unknown) => unknown) => fn(prisma);
  const svc = Object.create(ApplicationsService.prototype) as ApplicationsService;
  const audit = jest.fn().mockResolvedValue(undefined);
  Object.assign(svc, { previewRetryAt: new Map(), previewTurns: new Map(), prisma, audit: { log: audit }, agentWs: { sendCommand: o.send ?? jest.fn().mockResolvedValue({ exitCode: 0, output: "" }) } });
  const inner = svc as unknown as Record<string, unknown>;
  const submit = jest.fn(async (app: Row, _actor: string, _nc?: boolean, _key?: string | null, opts?: { onQueued?: () => void }) => { log.push(`deploy ${app.id}`); opts?.onQueued?.(); });
  inner.submitDeploy = submit;
  return { svc, inner, rows, deps, log, audit, submit, prisma };
}

/** An agent whose answer the test gives. */
function heldAgent() {
  let answer!: () => void;
  const send = jest.fn(() => new Promise((r) => (answer = () => r({ exitCode: 0, output: "" }))));
  return { send, answer: () => answer() };
}
const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

describe("operations on one request's preview run one after the other", () => {
  it("a label put back while the preview is being removed deploys a new preview", async () => {
    const agent = heldAgent();
    const h = setup({ send: agent.send });
    const gone = h.svc.removePreviewByPr("app1", 5);
    await settle();
    expect(agent.send).toHaveBeenCalledTimes(1);
    const back = h.svc.upsertPreview(parent as never, 5, "feat", { headSha: "sha1", onlyIfHeadChanged: true });
    await settle();
    agent.answer();
    await Promise.all([gone, back]);
    expect(h.log).toEqual(["delete", "create", "deploy new1"]);
    expect(h.rows).toHaveLength(1);
  });
  it("a push while an idle preview expires waits, then gets a new preview", async () => {
    const agent = heldAgent();
    const h = setup({ send: agent.send });
    const sweep = h.svc.expirePreviews(new Date());
    await settle();
    expect(agent.send).toHaveBeenCalledTimes(1);
    const push = h.svc.upsertPreview(parent as never, 5, "feat", { headSha: "sha2" });
    await settle();
    agent.answer();
    expect(await sweep).toBe(1);
    await push;
    expect(h.log).toEqual(["delete", "create", "deploy new1"]);
  });
  it("another request does not wait, and neither does a push during a build", async () => {
    const agent = heldAgent();
    const h = setup({ send: agent.send });
    const gone = h.svc.removePreviewByPr("app1", 5);
    await settle();
    h.submit.mockImplementation((app, _a, _n, _k, opts) => { h.log.push(`deploy ${app.id}`); opts?.onQueued?.(); return new Promise(() => undefined); }); // a build that does not end
    void h.svc.upsertPreview(parent as never, 6, "other", { headSha: "a" });
    await settle();
    void h.svc.upsertPreview(parent as never, 6, "other", { headSha: "b" });
    await settle();
    expect(h.log).toEqual(["create", "deploy new2", "deploy new2"]);
    agent.answer();
    await gone;
  });
  it("a failed removal gives the turn on", async () => {
    const h = setup({ send: jest.fn().mockRejectedValue(new Error("agent offline")) });
    const gone = h.svc.removePreviewByPr("app1", 5);
    const push = h.svc.upsertPreview(parent as never, 5, "feat", { headSha: "sha2" });
    await expect(gone).rejects.toThrow(/did not converge/);
    await push;
    expect(h.log).toEqual(["deploy pv1"]);
  });
  it("a label put back after a removal that failed half way deploys the same commit again", async () => {
    const h = setup({ send: jest.fn().mockRejectedValue(new Error("agent offline")) });
    await expect(h.svc.removePreviewByPr("app1", 5)).rejects.toThrow(/did not converge/);
    await h.svc.upsertPreview(parent as never, 5, "feat", { headSha: "sha1", onlyIfHeadChanged: true });
    expect(h.log).toEqual(["deploy pv1"]);
  });
  it("submitDeploy reports the row as queued before the deploy runs", async () => {
    const h = setup();
    const order: string[] = [];
    delete h.inner.submitDeploy; // the real one
    Object.assign(h.inner, {
      underAppLock: jest.fn().mockResolvedValue({ row: { id: "d1" }, replay: false }),
      claimNext: jest.fn(async () => { order.push("claim"); return { id: "d1" }; }),
      executeDeploy: jest.fn(async () => { order.push("run"); }),
    });
    await (h.inner.submitDeploy as (...a: unknown[]) => Promise<unknown>).call(h.svc, { id: "pv1" }, "webhook:pr", false, null, { onQueued: () => order.push("queued") });
    expect(order).toEqual(["queued", "claim", "run"]);
  });
});

describe("removing a preview that is being deployed", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("stops its deploys and waits for them to end before it touches the server", async () => {
    const h = setup({ deps: [{ id: "d1", appId: "pv1", status: "RUNNING" }, { id: "d2", appId: "pv1", status: "QUEUED" }, { id: "x", appId: "other", status: "RUNNING" }] });
    const send = (h.inner.agentWs as { sendCommand: jest.Mock }).sendCommand;
    const cancel = jest.fn(async (id: string) => { if (id === "d2") h.deps[1].status = "CANCELLED"; return true; });
    h.inner.cancelMoveDeployment = cancel;
    const gone = h.svc.removePreviewByPr("app1", 5);
    await jest.advanceTimersByTimeAsync(3000);
    expect(cancel.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(["d1", "d2"]));
    expect(cancel).not.toHaveBeenCalledWith("x", expect.anything());
    expect(send).not.toHaveBeenCalled();
    h.deps[0].status = "CANCELLED";
    await jest.advanceTimersByTimeAsync(1000);
    await gone;
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.rows).toHaveLength(0);
  });
  it("keeps the preview when a deploy does not end", async () => {
    const h = setup({ deps: [{ id: "d1", appId: "pv1", status: "RUNNING" }] });
    h.inner.cancelMoveDeployment = jest.fn().mockResolvedValue(false);
    const gone = expect(h.svc.removePreviewByPr("app1", 5)).rejects.toThrow(/still running/);
    await jest.advanceTimersByTimeAsync(130_000);
    await gone;
    expect(h.rows).toHaveLength(1);
    expect((h.inner.agentWs as { sendCommand: jest.Mock }).sendCommand).not.toHaveBeenCalled();
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "preview.remove_failed" }));
  });
});

describe("a move of the app that starts while its preview is being created", () => {
  const push = (inner: Record<string, unknown>) => (inner.upsertPreview as (...a: unknown[]) => Promise<unknown>).call(inner, parent, 7, "feat");

  it("creates nothing once the move holds the app, and reads the move under the app's row lock", async () => {
    const t = setup({ rows: [] });
    // no move at the first look; one is there when the app's row is locked
    (t.prisma.appMove as { findFirst: jest.Mock }).findFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: "mv1", phase: "QUEUED" });
    await push(t.inner);
    expect(t.rows).toEqual([]);
    expect(t.submit).not.toHaveBeenCalled();
    expect(((t.prisma.$queryRaw as jest.Mock).mock.calls[0][0] as string[]).join("?")).toMatch(/"Application".*FOR NO KEY UPDATE/); // waits for a move's FOR UPDATE, not for the key-share lock a finishing preview deploy takes
    const looks = (t.prisma.appMove as { findFirst: jest.Mock }).findFirst.mock.invocationCallOrder;
    expect(looks[1]).toBeGreaterThan((t.prisma.$queryRaw as jest.Mock).mock.invocationCallOrder[0]); // looked again only once it held the lock
    expect(t.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "preview.skipped", target: "app1", meta: { prNumber: 7, reason: "app-move-in-progress" } }));
  });

  it("creates the preview on the server the app is on now, not on the one it was read from", async () => {
    const t = setup({ rows: [] });
    (t.prisma.$queryRaw as jest.Mock).mockResolvedValue([{ serverId: "s2" }]);
    await push(t.inner);
    expect(t.rows).toEqual([expect.objectContaining({ prNumber: 7, serverId: "s2" })]);
    expect(t.submit).toHaveBeenCalledTimes(1);
  });
});
