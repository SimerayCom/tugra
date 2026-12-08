import { ProjectMovesService } from "./project-moves.service";

const H = 3600_000;
const NOW = new Date("2026-12-10T10:00:00.000Z");
type Row = Record<string, unknown>;
const move = (id: string, hoursLeft: number, plan: Row = {}, over: Row = {}): Row => ({
  id, teamId: "t1", actorId: "u1", projectId: `p-${id}`, phase: "COMPLETED", archiveUntil: new Date(NOW.getTime() + hoursLeft * H),
  plan: { v: 1, apps: { a1: { stage: "redeployed", moveId: `mv-${id}`, links: [] } }, dbs: {}, ...plan }, ...over,
});

function make(rows: Row[], withNotifications = true) {
  const fired: { teamId: string; type: string; ctx: Row }[] = [];
  const stamped: Row[] = [];
  const purged: string[] = [];
  const prisma = {
    projectMove: {
      findMany: jest.fn(async ({ where }: { where: { archiveUntil: { gt: Date; lte?: Date; lt?: Date } } }) =>
        rows.filter((r) => (!where.archiveUntil.gt || (r.archiveUntil as Date) > where.archiveUntil.gt) && (!where.archiveUntil.lte || (r.archiveUntil as Date) <= where.archiveUntil.lte) && (!where.archiveUntil.lt || (r.archiveUntil as Date) < where.archiveUntil.lt))),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Row }) => void Object.assign(rows.find((r) => r.id === where.id)!, data)),
    },
    appMove: { updateMany: jest.fn(async (a: Row) => void stamped.push(a)) },
    project: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => ({ name: `proj ${where.id}` })) },
  };
  const svc = Object.assign(Object.create(ProjectMovesService.prototype) as object, {
    prisma,
    log: { warn: jest.fn() },
    notifications: withNotifications ? { fireForEvent: jest.fn(async (teamId: string, type: string, ctx: Row) => void fired.push({ teamId, type, ctx })) } : undefined,
    access: { teamRole: jest.fn(async () => "OWNER") },
    audit: { log: jest.fn() },
    purge: jest.fn(async (_u: string, row: { id: string }) => void purged.push(row.id)),
  }) as unknown as ProjectMovesService;
  return { svc, rows, fired, stamped, purged };
}

describe("the safety copy of a project move (row 92)", () => {
  it("is announced once, two days before it is removed, and the app moves it started are marked so they do not announce it again", async () => {
    const t = make([move("m1", 40)]);
    expect(await t.svc.remindDue(NOW)).toEqual(["m1"]);
    expect(t.fired).toEqual([{ teamId: "t1", type: "move_archive_expiring", ctx: { kind: "project", projectId: "p-m1", name: "proj p-m1", archiveUntil: new Date(NOW.getTime() + 40 * H).toISOString(), hours: 40 } }]);
    expect(t.stamped).toEqual([{ where: { id: { in: ["mv-m1"] }, archiveReminderAt: null }, data: { archiveReminderAt: NOW } }]);
    expect((t.rows[0].plan as { safetyRemindedAt?: string }).safetyRemindedAt).toBe(NOW.toISOString());
    expect(await t.svc.remindDue(new Date(NOW.getTime() + H))).toEqual([]);
    expect(t.fired).toHaveLength(1);
  });

  it("is not announced early, after it expired, when it was already removed, or when notifications are not wired", async () => {
    const t = make([move("far", 90), move("gone", -1), move("purged", 10, { safetyPurged: true })]);
    expect(await t.svc.remindDue(NOW)).toEqual([]);
    expect(await make([move("m", 10)], false).svc.remindDue(NOW)).toEqual([]);
  });

  it("the removal only ever looks at moves whose archiveUntil has PASSED: a move with time left is never purged", async () => {
    const t = make([move("m1", 10)]);
    expect(await t.svc.purgeDue(NOW)).toEqual([]);
    expect(t.purged).toEqual([]);
    expect(await t.svc.purgeDue(new Date(NOW.getTime() + 11 * H))).toEqual(["m1"]);
  });
});
