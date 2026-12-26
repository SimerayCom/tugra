import { VerifyConfigSchema } from "./dto";
import { defaultRestoreTestCron, nextRestoreTest, restoreTestOn, restoreTestSchedule } from "./restore-test-plan";
import { restoreTestView } from "./restore-tests.service";

const db = (o: object = {}) => ({ id: "db1", name: "shop", engine: "POSTGRES", restoreTestMode: null as string | null, verifyEnabled: false, verifyIntervalHours: null as number | null, verifyCron: null as string | null, ...o });
const team = (on: boolean, cron: string | null = null) => ({ restoreTestEnabled: on, restoreTestCron: cron });

describe("is a database restore-tested on a schedule?", () => {
  it.each([
    ["off, whatever else is set", { restoreTestMode: "off", verifyEnabled: true }, true, false],
    ["on, in a team that has them off", { restoreTestMode: "on" }, false, true],
    ["no choice, a schedule from before the choice existed", { verifyEnabled: true }, false, true],
    ["no choice, the team has them on", {}, true, true],
    ["no choice, the team has them off", {}, false, false],
  ])("%s", (_n, o, teamOn, expected) => {
    expect(restoreTestOn(db(o), team(teamOn))).toBe(expected);
    expect(restoreTestView(db(o), team(teamOn)).active).toBe(expected);
  });
  it("a stopped database is not tested because of the team's switch, only by its own choice", () => {
    expect(restoreTestOn(db({ status: "STOPPED" }), team(true))).toBe(false);
    expect(restoreTestOn(db({ status: "STOPPED", restoreTestMode: "on" }), team(true))).toBe(true);
  });
  it("never an engine that cannot be backed up, nor the temporary database of a test", () => {
    expect(restoreTestOn(db({ engine: "LIBSQL", restoreTestMode: "on" }), team(true))).toBe(false);
    expect(restoreTestOn(db({ temporary: true }), team(true))).toBe(false);
  });
});

describe("when it is tested", () => {
  it("the database's cron, its interval, the team's time, then once a week at a moment of its own", () => {
    const all = { verifyCron: "0 4 * * 0", verifyIntervalHours: 48 };
    expect(restoreTestSchedule(db({ ...all, verifyEnabled: true }), team(true, "0 5 * * 1"))).toEqual({ schedule: { cron: "0 4 * * 0" }, from: "database" });
    expect(restoreTestSchedule(db({ ...all, restoreTestMode: "on", verifyCron: null }), team(true, "0 5 * * 1"))).toEqual({ schedule: { intervalHours: 48 }, from: "database" });
    expect(restoreTestSchedule(db(), team(true, "0 5 * * 1"))).toEqual({ schedule: { cron: "0 5 * * 1" }, from: "team" });
    // left over from a schedule that was switched off: the team's time counts
    expect(restoreTestSchedule(db(all), team(true, "0 5 * * 1")).from).toBe("team");
    expect(restoreTestSchedule(db({ verifyIntervalHours: 24 }), team(true)).from).toBe("default");
    expect(restoreTestSchedule(db(), team(true))).toEqual({ schedule: { cron: defaultRestoreTestCron("db1") }, from: "default" });
  });
  it("the weekly moments are stable, valid, and spread over the week", () => {
    const crons = Array.from({ length: 200 }, (_, i) => defaultRestoreTestCron(`db${i}`));
    expect(defaultRestoreTestCron("db7")).toBe(crons[7]);
    for (const cron of crons) expect(VerifyConfigSchema.safeParse({ enabled: true, cron }).success).toBe(true);
    expect(new Set(crons.map((c) => c.split(" ")[4])).size).toBe(7);
    expect(new Set(crons).size).toBeGreaterThan(190);
  });
  it("tells the next run", () => {
    const now = new Date(1_790_000_000_000);
    const n = nextRestoreTest({ cron: defaultRestoreTestCron("db1") }, now)!;
    expect(n.getTime() - now.getTime()).toBeGreaterThan(0);
    expect(n.getTime() - now.getTime()).toBeLessThanOrEqual(7 * 86_400_000 + 3_600_000);
    expect(nextRestoreTest({ intervalHours: 24 }, now)!.getTime() % 86_400_000).toBe(0);
    expect(restoreTestView(db(), team(false)).nextRun).toBeNull();
  });
});
