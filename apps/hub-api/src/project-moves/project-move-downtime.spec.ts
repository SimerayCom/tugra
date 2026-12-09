import { downtimeOf, markFreezeEnd, markFreezeStart, markServed, markStopped } from "./project-move-downtime";
import { buildReport } from "./project-move-report";
import { parsePlan } from "./project-move-state";

const at = (s: number) => new Date(Date.parse("2026-12-15T10:00:00.000Z") + s * 1000);
const iso = (s: number) => at(s).toISOString();

describe("project move downtime bookkeeping", () => {
  it("keeps the first stop and the first serve of an app, and only an app that stopped can serve", () => {
    const plan = parsePlan({});
    markServed(plan, "a1", at(3)); // never stopped: no entry
    expect(plan.downtime).toBeUndefined();
    markStopped(plan, "a1", at(5));
    markStopped(plan, "a1", at(9)); // stopped again behind our back: the first stop stands
    markServed(plan, "a1", at(20));
    markServed(plan, "a1", at(40));
    expect(plan.downtime?.apps).toEqual({ a1: { stoppedAt: iso(5), servedAt: iso(20) } });
  });

  it("the freeze window starts once and ends once", () => {
    const plan = parsePlan({});
    markFreezeStart(plan, at(1));
    markFreezeStart(plan, at(2));
    markFreezeEnd(plan, at(30));
    markFreezeEnd(plan, at(60));
    expect(plan.downtime).toMatchObject({ freezeStartedAt: iso(1), freezeEndedAt: iso(30) });
  });

  it("is kept by parsePlan (a hub restart resumes with it) and dropped when it is malformed", () => {
    const d = { freezeStartedAt: iso(0), apps: { a1: { stoppedAt: iso(1), servedAt: iso(4) }, a2: { stoppedAt: 5 }, a3: "x" } };
    expect(parsePlan({ downtime: d }).downtime).toEqual({ freezeStartedAt: iso(0), apps: { a1: { stoppedAt: iso(1), servedAt: iso(4) } } });
    expect(parsePlan({ downtime: "x" }).downtime).toBeUndefined();
  });

  it("reports seconds per app and over the whole move; an app still down has no seconds and so has no total", () => {
    const plan = parsePlan({});
    markStopped(plan, "a1", at(5));
    markStopped(plan, "a2", at(8));
    markServed(plan, "a1", at(47));
    expect(downtimeOf(plan.downtime, (id) => id.toUpperCase())).toEqual({
      apps: [
        { itemRef: "a1", name: "A1", stoppedAt: iso(5), servedAt: iso(47), seconds: 42 },
        { itemRef: "a2", name: "A2", stoppedAt: iso(8), servedAt: null, seconds: null },
      ],
      totalSeconds: null,
    });
    markServed(plan, "a2", at(60));
    expect(downtimeOf(plan.downtime, (id) => id)?.totalSeconds).toBe(55); // 5 -> 60
  });

  it("nothing recorded, nothing reported", () => {
    expect(downtimeOf(undefined, (id) => id)).toBeUndefined();
  });

  it("the report carries it", () => {
    const d = { apps: [], totalSeconds: null };
    const r = buildReport({ targetServerId: "s2", targetIp: null, apps: [], dbs: [], repointDns: false, retainDays: 0, warnings: [], downtime: d });
    expect(r.downtime).toBe(d);
    expect(buildReport({ targetServerId: "s2", targetIp: null, apps: [], dbs: [], repointDns: false, retainDays: 0, warnings: [] }).downtime).toBeUndefined();
  });
});
