import { MoveHeldSettingsService } from "./move-held-settings.service";

function make(rows: Array<{ id: string; kind: string; targetId: string; enabled: boolean; releasedAt: Date | null }>) {
  const prisma = {
    migrationHeldSetting: {
      findMany: jest.fn(async ({ where }: { where: { releasedAt: unknown } }) => rows.filter((r) => (where.releasedAt === null ? r.releasedAt === null : r.releasedAt !== null))),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: { releasedAt: Date | null } }) => {
        const r = rows.find((x) => x.id === where.id)!;
        r.releasedAt = data.releasedAt;
        return r;
      }),
    },
    scheduledTask: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (where.id === "gone" ? null : { appId: "A1", enabled: false })) },
    database: { findUnique: jest.fn(async () => ({ backupEnabled: false, backupCron: "0 0 * * *" })) },
  };
  const tasks = { update: jest.fn().mockResolvedValue({}) };
  const backups = { setSchedule: jest.fn().mockResolvedValue({}) };
  return { svc: new MoveHeldSettingsService(prisma as never, tasks as never, backups as never), prisma, tasks, backups };
}

describe("MoveHeldSettingsService", () => {
  it("switches on what the source had on, as the actor, once; a task the source had off stays off", async () => {
    const rows = [
      { id: "h1", kind: "task", targetId: "T1", enabled: true, releasedAt: null },
      { id: "h2", kind: "task", targetId: "T2", enabled: false, releasedAt: null },
      { id: "h3", kind: "backup", targetId: "D1", enabled: true, releasedAt: null },
    ];
    const m = make(rows);
    expect(await m.svc.release("u1", "op-1")).toEqual({ tasks: 1, backups: 1, failed: 0 });
    expect(m.tasks.update).toHaveBeenCalledTimes(1);
    expect(m.tasks.update).toHaveBeenCalledWith("u1", "A1", "T1", { enabled: true });
    // only the switch: the schedule the carry wrote stays
    expect(m.backups.setSchedule).toHaveBeenCalledWith("u1", "D1", { enabled: true });
    expect(rows.every((r) => r.releasedAt)).toBe(true);
    expect(await m.svc.release("u1", "op-1")).toEqual({ tasks: 0, backups: 0, failed: 0 });
  });

  it("a failure is counted (and the row stays held for the next try)", async () => {
    const rows = [{ id: "h1", kind: "task", targetId: "T1", enabled: true, releasedAt: null }];
    const m = make(rows);
    m.tasks.update.mockRejectedValueOnce(new Error("forbidden"));
    expect(await m.svc.release("u1", "op-1")).toEqual({ tasks: 0, backups: 0, failed: 1 });
    expect(rows[0].releasedAt).toBeNull();
  });

  it("the give-back switches the released ones off again", async () => {
    const rows = [{ id: "h1", kind: "backup", targetId: "D1", enabled: true, releasedAt: new Date() }];
    const m = make(rows);
    m.prisma.database.findUnique.mockResolvedValue({ backupEnabled: true, backupCron: "0 0 * * *" });
    expect(await m.svc.rehold("u1", "op-1")).toEqual({ tasks: 0, backups: 1, failed: 0 });
    expect(m.backups.setSchedule).toHaveBeenCalledWith("u1", "D1", { enabled: false });
    expect(rows[0].releasedAt).toBeNull();
  });
});
