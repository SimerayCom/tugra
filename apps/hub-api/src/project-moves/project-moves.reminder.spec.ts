import { ProjectMovesService } from "./project-moves.service";

const H = 3600_000;
const NOW = new Date("2026-12-10T10:00:00.000Z");
type Row = Record<string, unknown>;
const move = (id: string, hoursLeft: number, plan: Row = {}, over: Row = {}): Row => ({
  id, teamId: "t1", actorId: "u1", projectId: `p-${id}`, phase: "COMPLETED", reminderAt: null, archiveUntil: new Date(NOW.getTime() + hoursLeft * H),
  plan: { v: 1, apps: { a1: { stage: "redeployed", moveId: `mv-${id}`, links: [] } }, dbs: {}, ...plan }, ...over,
});

/** A prisma that really applies the filters the service uses, so what the query asks the DATABASE for is what is tested. */
function make(rows: Row[], withNotifications = true) {
  const fired: { teamId: string; type: string; ctx: Row }[] = [];
  const purged: string[] = [];
  const ok = (r: Row, where: Row): boolean =>
    Object.entries(where).every(([k, c]) => {
      if (c && typeof c === "object" && !(c instanceof Date)) {
        const x = c as { gt?: Date; lte?: Date; lt?: Date };
        const v = r[k] as Date;
        return (!x.gt || v > x.gt) && (!x.lte || v <= x.lte) && (!x.lt || v < x.lt);
      }
      return r[k] === c;
    });
  const queries: Row[] = [];
  const prisma = {
    projectMove: {
      findMany: jest.fn(async ({ where, take }: { where: Row; take?: number }) => (queries.push(where), rows.filter((r) => ok(r, where)).slice(0, take))),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hit = rows.filter((r) => ok(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
      update: jest.fn(async () => {
        throw new Error("the reminder must never rewrite a plan");
      }),
    },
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
  return { svc, rows, fired, purged, prisma, queries };
}

describe("the safety copy of a project move (row 92)", () => {
  it("is announced once, two days before it is removed", async () => {
    const t = make([move("m1", 40)]);
    expect(await t.svc.remindDue(NOW)).toEqual(["m1"]);
    expect(t.fired).toEqual([{ teamId: "t1", type: "move_archive_expiring", ctx: { kind: "project", projectId: "p-m1", name: "proj p-m1", archiveUntil: new Date(NOW.getTime() + 40 * H).toISOString(), hours: 40 } }]);
    expect(t.rows[0].reminderAt).toEqual(NOW);
    expect(await t.svc.remindDue(new Date(NOW.getTime() + H))).toEqual([]);
    expect(t.fired).toHaveLength(1);
  });

  it("is not announced early, after it expired, or when notifications are not wired", async () => {
    const t = make([move("far", 90), move("gone", -1)]);
    expect(await t.svc.remindDue(NOW)).toEqual([]);
    expect(await make([move("m", 10)], false).svc.remindDue(NOW)).toEqual([]);
  });

  it("two sweeps over the same row announce it ONCE (an atomic claim on a column of its own), and neither ever rewrites the plan", async () => {
    const t = make([move("m1", 10, { safetyPurged: false })]);
    const [a, b] = await Promise.all([t.svc.remindDue(NOW), t.svc.remindDue(NOW)]);
    expect([...a, ...b]).toEqual(["m1"]);
    expect(t.fired).toHaveLength(1);
    expect(t.prisma.projectMove.update).not.toHaveBeenCalled(); // a stale plan can no longer be written back over a purge's `safetyPurged`
  });

  it("a safety copy that was already removed is claimed (it never comes back) but not announced", async () => {
    const t = make([move("m1", 10, { safetyPurged: true })]);
    expect(await t.svc.remindDue(NOW)).toEqual([]);
    expect(t.fired).toEqual([]);
    expect(t.rows[0].reminderAt).toEqual(NOW);
  });

  it("rows that cannot be announced do not crowd the ones that can out of the page: the database filters them first", async () => {
    const already = Array.from({ length: 60 }, (_, n) => move(`old${n}`, 5, {}, { reminderAt: new Date(NOW.getTime() - H) }));
    const t = make([...already, move("late", 20)]);
    expect(await t.svc.remindDue(NOW)).toEqual(["late"]);
    expect(t.queries[0]).toMatchObject({ phase: "COMPLETED", reminderAt: null });
  });

  it("the removal only ever looks at moves whose archiveUntil has PASSED: a move with time left is never purged", async () => {
    const t = make([move("m1", 10)]);
    expect(await t.svc.purgeDue(NOW)).toEqual([]);
    expect(t.purged).toEqual([]);
    expect(await t.svc.purgeDue(new Date(NOW.getTime() + 11 * H))).toEqual(["m1"]);
  });
});
