import { VolumeAppRestartService } from "./volume-app-restart.service";

const T0 = new Date("2026-12-28T10:00:00Z");
const LATER = T0.getTime() + 3_600_000;

type Row = Record<string, unknown> & { id: string; appRestart: string; restartTriedAt: Date | null };

function make(o: { row?: Partial<Row>; app?: Record<string, unknown>; send?: jest.Mock; online?: string[]; deployment?: (where: Record<string, unknown>) => object | null; move?: object | null } = {}) {
  const row: Row = {
    id: "vb1", appId: "app1", volumeName: "data", status: "FAILED", runId: "run1", runServerId: "s1", runVolume: "shop_data",
    appRestart: "WAITING", restartTriedAt: null, createdAt: T0, completedAt: T0, ...o.row,
  };
  const app = { id: "app1", name: "blog", teamId: "t1", serverId: "s1", clusterId: null, constraintServerId: null, status: "RUNNING", ...o.app };
  const isOpen = () => ["WAITING", "DOWN"].includes(row.appRestart);
  const prisma = {
    volumeBackup: {
      findMany: jest.fn(async () => (isOpen() && !row.restartTriedAt ? [{ ...row, app }] : [])),
      // one row that is compared before it is written, as the database does
      updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        if (!isOpen() || ("restartTriedAt" in where && where.restartTriedAt !== row.restartTriedAt)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    deployment: { findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => o.deployment?.(where) ?? null) },
    appMove: { findFirst: jest.fn().mockResolvedValue(o.move ?? null) },
  };
  const send = o.send ?? jest.fn().mockResolvedValue({ exitCode: 0, output: "TUGRA_QUIESCE recovered run=run1\n" });
  const fire = jest.fn().mockResolvedValue(undefined);
  const svc = new VolumeAppRestartService(
    prisma as never,
    { connectedServerIds: () => o.online ?? ["s1"], sendCommand: send } as never,
    { register: jest.fn() } as never,
    { fireForEvent: fire } as never,
    { log: jest.fn().mockResolvedValue(undefined) } as never,
  );
  return { svc, row, send, fire, prisma };
}

describe("VolumeAppRestartService", () => {
  it("two looks at once when the agent is back make one attempt, on that run's own marker", async () => {
    const { svc, row, send, fire } = make();
    await Promise.all([svc.look(LATER), svc.look(LATER)]);
    await svc.look(LATER);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe("s1");
    expect(send.mock.calls[0][1]).toContain("/shop_data.run1.ids");
    expect(row.appRestart).toBe("STARTED");
    expect(fire).not.toHaveBeenCalled();
  });

  it("a container that still does not start: DOWN, reported once and not tried again", async () => {
    const { svc, row, send, fire } = make({ send: jest.fn().mockResolvedValue({ exitCode: 0, output: "TUGRA_QUIESCE recovery incomplete run=run1\n" }) });
    await svc.look(LATER);
    await svc.look(LATER);
    expect(row.appRestart).toBe("DOWN");
    expect(send).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledWith("t1", "volume_backup_failed", expect.objectContaining({ appId: "app1", notStarted: "data", failedVolumes: "" }));
  });

  it("no agent: nothing is sent; a volume in use or a lost connection is no attempt, and the next look tries", async () => {
    const away = make({ online: [] });
    await away.svc.look(LATER);
    expect(away.prisma.volumeBackup.findMany).not.toHaveBeenCalled();
    const send = jest.fn().mockResolvedValueOnce({ exitCode: 76, output: "" }).mockRejectedValueOnce(new Error("gone")).mockResolvedValueOnce({ exitCode: 0, output: "" });
    const { svc, row, fire } = make({ send });
    await svc.look(LATER);
    expect([row.appRestart, row.restartTriedAt]).toEqual(["WAITING", null]);
    await svc.look(LATER);
    expect([row.appRestart, row.restartTriedAt]).toEqual(["WAITING", null]);
    await svc.look(LATER);
    expect(row.appRestart).toBe("CLOSED"); // the server has no marker of the run: there is nothing left to start
    expect(fire).not.toHaveBeenCalled();
  });

  it.each([
    ["stopped by hand", { app: { status: "STOPPED" } }],
    ["moved to another server", { app: { serverId: "s2" } }],
    ["deployed again since", { deployment: (w: Record<string, unknown>) => (w.status === "SUCCESS" ? { id: "d2" } : null) }],
  ])("an app %s is not started: what the run left behind is forgotten", async (_n, o) => {
    const { svc, row, send, fire } = make({ ...o, send: jest.fn().mockResolvedValue({ exitCode: 0, output: "" }) });
    await svc.look(LATER);
    expect(row.appRestart).toBe("SKIPPED");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).not.toContain("docker start");
    expect(send.mock.calls[0][1]).toMatch(/rm -f .*\/shop_data\.run1\.ids/);
    expect(fire).not.toHaveBeenCalled();
  });

  it("what could not be forgotten on the server stays open: it is taken up again later", async () => {
    const { svc, row, fire } = make({ app: { status: "STOPPED" }, send: jest.fn().mockResolvedValue({ exitCode: 1, output: "" }) });
    await svc.look(LATER);
    expect(row.appRestart).toBe("WAITING");
    expect(row.restartTriedAt).not.toBeNull();
    expect(fire).not.toHaveBeenCalled();
  });

  it("a deployment or a move that runs now is waited for", async () => {
    for (const o of [{ deployment: (w: Record<string, unknown>) => (w.status === "RUNNING" ? { id: "d2" } : null) }, { move: { id: "m1", phase: "COPY" } }]) {
      const { svc, row, send } = make(o);
      await svc.look(LATER);
      expect(send).not.toHaveBeenCalled();
      expect([row.appRestart, row.restartTriedAt]).toEqual(["WAITING", null]);
    }
  });
});
