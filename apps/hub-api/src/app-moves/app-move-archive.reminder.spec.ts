import { AppMoveArchiveSweeper, ARCHIVE_REMIND_BEFORE_MS } from "./app-move-archive.sweeper";

const H = 3600_000;
const NOW = new Date("2026-12-10T10:00:00.000Z");
type Row = Record<string, unknown>;
const mv = (id: string, hoursLeft: number, over: Row = {}): Row => ({
  id, appId: `app-${id}`, appName: `blog-${id}`, teamId: "t1", phase: "COMPLETED", sourceServerId: "s1", targetServerId: "s2",
  volumes: [{ name: "data", dockerName: "tugra_appv_x_data", state: "APPLIED" }], parentId: null, archiveUntil: new Date(NOW.getTime() + hoursLeft * H), sourcePurgedAt: null, archiveReminderAt: null, ...over,
});

/** Prisma that really applies the filters the sweeper uses (phase, stamps, archiveUntil gt/lt/lte). */
function make(rows: Row[], withNotifications = true, parents: Record<string, Row> = {}) {
  const sent: { server: string; script: string }[] = [];
  const fired: { teamId: string; type: string; ctx: Row }[] = [];
  const cmp = (v: unknown, c: Row): boolean => (!("gt" in c) || (v as Date) > (c.gt as Date)) && (!("lte" in c) || (v as Date) <= (c.lte as Date)) && (!("lt" in c) || (v as Date) < (c.lt as Date));
  const ok = (r: Row, where: Row): boolean =>
    Object.entries(where).every(([k, c]) => (c && typeof c === "object" && !(c instanceof Date) ? cmp(r[k], c as Row) : r[k] === c));
  const prisma = {
    appMove: {
      findMany: jest.fn(async ({ where }: { where: Row }) => rows.filter((r) => ok(r, where))),
      findFirst: jest.fn(async () => null),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Row }) => void Object.assign(rows.find((r) => r.id === where.id)!, data)),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hit = rows.filter((r) => ok(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
    },
    application: { findUnique: jest.fn(async () => ({ serverId: "s2" })) },
    projectMove: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => parents[where.id] ?? null) },
  };
  const agentWs = { isOnline: () => true, sendCommand: jest.fn(async (server: string, script: string) => (sent.push({ server, script }), { exitCode: 0, output: "TUGRA_VX_VOL tugra_appv_x_data removed\nTUGRA_VX_CLEANUP_DONE\n" })) };
  const notifications = { fireForEvent: jest.fn(async (teamId: string, type: string, ctx: Row) => void fired.push({ teamId, type, ctx })) };
  return { sweeper: new AppMoveArchiveSweeper(prisma as never, agentWs as never, withNotifications ? (notifications as never) : undefined), rows, sent, fired };
}

describe("the safety copy of an app move (row 92)", () => {
  it("is announced once, a day before it is removed, with the move's name and date", async () => {
    const t = make([mv("a", 20)]);
    expect(await t.sweeper.remind(NOW)).toEqual(["a"]);
    expect(t.fired).toEqual([{ teamId: "t1", type: "move_archive_expiring", ctx: { kind: "app", appId: "app-a", name: "blog-a", archiveUntil: new Date(NOW.getTime() + 20 * H).toISOString(), hours: 20 } }]);
    expect(t.rows[0].archiveReminderAt).toEqual(NOW);
    expect(await t.sweeper.remind(new Date(NOW.getTime() + H))).toEqual([]); // never twice
    expect(t.fired).toHaveLength(1);
  });

  it("is not announced early (more than a day away), after it expired, once purged, or when the team has no notifications wired", async () => {
    const t = make([mv("far", ARCHIVE_REMIND_BEFORE_MS / H + 5), mv("gone", -2), mv("purged", 5, { sourcePurgedAt: NOW }), mv("other", 5, { phase: "ROLLED_BACK" })]);
    expect(await t.sweeper.remind(NOW)).toEqual([]);
    expect(await make([mv("a", 5)], false).sweeper.remind(NOW)).toEqual([]);
  });

  it("a notification that fails to go out is not retried every hour and does not stop the sweep", async () => {
    const t = make([mv("a", 5), mv("b", 6)]);
    (t.sweeper as unknown as { notifications: { fireForEvent: jest.Mock } }).notifications.fireForEvent.mockRejectedValueOnce(new Error("channel down"));
    expect(await t.sweeper.remind(NOW)).toEqual(["a", "b"]);
    expect(t.rows.every((r) => r.archiveReminderAt)).toBe(true);
  });

  it("the copy is NEVER removed before archiveUntil: a sweep inside the reminder window announces it and sends no command to any server", async () => {
    const t = make([mv("a", 3)]);
    const out = await t.sweeper.sweep(NOW);
    expect(out).toEqual({ a: "reminder" });
    expect(t.sent).toEqual([]);
    expect(t.rows[0].sourcePurgedAt).toBeNull();
  });

  it("once archiveUntil has passed, the same sweep removes it (and only then)", async () => {
    const t = make([mv("a", 3)]);
    const later = new Date(NOW.getTime() + 3 * H + 1000);
    const out = await t.sweeper.sweep(later);
    expect(out.a).toBe("archive:purged");
    expect(t.sent).toHaveLength(1);
    expect(t.rows[0].sourcePurgedAt).toBeInstanceOf(Date);
  });
});

describe("a project move owns the retention of its apps' archives (finding 7)", () => {
  const later = new Date(NOW.getTime() + 3 * H + 1000);
  const parent = (over: Row = {}): Row => ({ phase: "COMPLETED", archiveUntil: new Date(NOW.getTime() + 48 * H), ...over });

  it("an app move that belongs to a project move is NOT purged at its own deadline while the project's deadline has not come (a later app may still be moving)", async () => {
    const t = make([mv("child", 3, { parentId: "pm1" })], true, { pm1: parent() });
    const out = await t.sweeper.sweep(later);
    expect(out.child).toBeUndefined();
    expect(t.sent).toEqual([]);
    expect(t.rows[0].sourcePurgedAt).toBeNull();
  });

  it("...nor while the project move is unfinished, failed or undone (its outcome is not known): a timer never removes a safety copy a human may need", async () => {
    for (const phase of ["MOVING", "FAILED", "ROLLED_BACK", "ROLLING_BACK"]) {
      const t = make([mv("child", 3, { parentId: "pm1" })], true, { pm1: parent({ phase, archiveUntil: null }) });
      await t.sweeper.sweep(later);
      expect(t.sent).toEqual([]);
    }
    const gone = make([mv("child", 3, { parentId: "pm-gone" })]);
    await gone.sweeper.sweep(later);
    expect(gone.sent).toEqual([]); // a parent that cannot be found: not a reason to delete
  });

  it("once the project move is COMPLETED and ITS deadline has passed, the archive is removed as usual", async () => {
    const t = make([mv("child", 3, { parentId: "pm1" })], true, { pm1: parent({ archiveUntil: new Date(NOW.getTime() + 2 * H) }) });
    const out = await t.sweeper.sweep(later);
    expect(out.child).toBe("archive:purged");
  });

  it("an app move of a project never announces its own deadline (the project's reminder covers it, with the project's date)", async () => {
    const t = make([mv("child", 5, { parentId: "pm1" }), mv("alone", 5)]);
    expect(await t.sweeper.remind(NOW)).toEqual(["alone"]);
  });
});

