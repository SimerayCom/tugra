import { ApplicationsService } from "./applications.service";
import { PreviewExpirySchedulerService } from "./preview-expiry.scheduler.service";
import { FakeTicks } from "../scheduler/testing/fake-ticks";

const HOUR = 3600_000;
const NOW = new Date("2026-12-22T12:00:00Z");
const ago = (h: number) => new Date(NOW.getTime() - h * HOUR);

interface Row { id: string; parentAppId: string; serverId: string; createdAt: Date; parent: { previewTtlHours: number | null }; deployments: { createdAt: Date; status: string }[] }
const row = (over: Partial<Row> = {}): Row => ({ id: "pv1", parentAppId: "app1", serverId: "s1", createdAt: ago(200), parent: { previewTtlHours: 24 }, deployments: [{ createdAt: ago(30), status: "SUCCESS" }], ...over });

function setup(rows: Row[], o: { online?: string[]; fresh?: Partial<Row>; moving?: boolean; deleted?: number; send?: jest.Mock } = {}) {
  const deleteMany = jest.fn().mockResolvedValue({ count: o.deleted ?? 1 });
  const audit = jest.fn().mockResolvedValue(undefined);
  const send = o.send ?? jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
  const findMany = jest.fn().mockResolvedValue(rows);
  const svc = Object.create(ApplicationsService.prototype) as ApplicationsService;
  Object.assign(svc, {
    previewRetryAt: new Map<string, number>(),
    previewTurns: new Map<string, Promise<void>>(),
    prisma: {
      application: {
        findMany,
        findFirst: jest.fn(async ({ where }: { where: { id: string } }) => { const r = rows.find((x) => x.id === where.id); return r ? { ...r, source: "GIT", ...o.fresh } : null; }),
        deleteMany,
      },
      server: { findMany: jest.fn().mockResolvedValue((o.online ?? ["s1"]).map((id) => ({ id }))) },
      appMove: { findFirst: jest.fn().mockResolvedValue(o.moving ? { id: "m1", phase: "SYNC" } : null) },
    },
    agentWs: { sendCommand: send },
    audit: { log: audit },
  });
  return { svc, deleteMany, audit, send, findMany };
}

describe("ApplicationsService.expirePreviews", () => {
  it("removes a preview with no deploy for the app's preview lifetime: containers first, then the record", async () => {
    const h = setup([row()]);
    expect(await h.svc.expirePreviews(NOW)).toBe(1);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.deleteMany.mock.calls[0][0].where).toMatchObject({ id: "pv1", isPreview: true });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ actor: "system", action: "preview.expired", target: "pv1", meta: expect.objectContaining({ ttlHours: 24, parentAppId: "app1" }) }));
  });
  it("a deploy restarts the clock; a preview that never deployed counts from its creation", async () => {
    const h = setup([row({ deployments: [{ createdAt: ago(23), status: "SUCCESS" }] }), row({ id: "pv2", createdAt: ago(2), deployments: [] })]);
    expect(await h.svc.expirePreviews(NOW)).toBe(0);
    expect(h.send).not.toHaveBeenCalled();
    expect(await setup([row({ createdAt: ago(25), deployments: [] })]).svc.expirePreviews(NOW)).toBe(1);
  });
  it("only asks for previews whose app has a lifetime and that have no waiting or running deploy", async () => {
    const h = setup([]);
    await h.svc.expirePreviews(NOW);
    expect(h.findMany.mock.calls[0][0].where).toEqual({ isPreview: true, parent: { is: { previewTtlHours: { not: null } } }, deployments: { none: { status: { in: ["QUEUED", "RUNNING"] } } } });
  });
  it("leaves a preview on an offline server and one whose app is being moved", async () => {
    const off = setup([row()], { online: [] });
    expect(await off.svc.expirePreviews(NOW)).toBe(0);
    expect(off.send).not.toHaveBeenCalled();
    const mv = setup([row()], { moving: true });
    expect(await mv.svc.expirePreviews(NOW)).toBe(0);
    expect(mv.send).not.toHaveBeenCalled();
  });
  it("looks again right before the removal: a deploy or a longer lifetime since the listing keeps the preview", async () => {
    for (const fresh of [{ deployments: [{ createdAt: ago(0), status: "SUCCESS" }] }, { parent: { previewTtlHours: 48 } }, { parent: { previewTtlHours: null } }]) {
      const h = setup([row()], { fresh });
      expect(await h.svc.expirePreviews(NOW)).toBe(0);
      expect(h.send).not.toHaveBeenCalled();
    }
  });
  it("a deploy started by hand during the removal keeps the record", async () => {
    const h = setup([row()], { deleted: 0 });
    expect(await h.svc.expirePreviews(NOW)).toBe(0);
    expect(h.deleteMany.mock.calls[0][0].where.deployments).toEqual({ none: { status: { in: ["QUEUED", "RUNNING"] } } });
    expect(h.audit).not.toHaveBeenCalledWith(expect.objectContaining({ action: "preview.expired" }));
  });
  it("a failed removal keeps the record, does not stop the others, and is not retried every tick", async () => {
    const send = jest.fn().mockResolvedValueOnce({ exitCode: 1, output: "" }).mockResolvedValue({ exitCode: 0, output: "" });
    const h = setup([row(), row({ id: "pv2" })], { send });
    expect(await h.svc.expirePreviews(NOW)).toBe(1);
    expect(h.deleteMany).toHaveBeenCalledTimes(1);
    expect(h.deleteMany.mock.calls[0][0].where.id).toBe("pv2");
    await h.svc.expirePreviews(new Date(NOW.getTime() + HOUR / 4));
    expect(send).toHaveBeenCalledTimes(3); // pv2 again (the fake still lists it), pv1 is waiting
    await h.svc.expirePreviews(new Date(NOW.getTime() + 7 * HOUR));
    expect(send).toHaveBeenCalledTimes(5);
  });
});

describe("PreviewExpirySchedulerService", () => {
  it("registers one tick outside tests, none in tests", async () => {
    const prev = process.env.NODE_ENV;
    try {
      const expirePreviews = jest.fn().mockResolvedValue(1);
      const quiet = new FakeTicks();
      await new PreviewExpirySchedulerService(quiet.asService(), { expirePreviews } as never).onApplicationBootstrap();
      expect(quiet.registered).toEqual([]);
      process.env.NODE_ENV = "production";
      const t = new FakeTicks();
      await new PreviewExpirySchedulerService(t.asService(), { expirePreviews } as never).onApplicationBootstrap();
      await t.run("preview-expiry");
      expect(expirePreviews).toHaveBeenCalledTimes(1);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});
