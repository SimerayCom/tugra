import { finalItems, ProjectMovesService } from "./project-moves.service";
import { ProjectMoveRunnerService } from "./project-move-runner.service";
import type { StoredPlan } from "./project-move-state";

describe("what the Move a project screen shows for each item", () => {
  const items = [
    { kind: "database", refId: "d1", name: "redis", childId: null, phase: "copying" },
    { kind: "application", refId: "a1", name: "api", childId: null, phase: "moved" },
  ];

  it("after a rollback nothing reads as still copying; after a stop the finished items stay moved", () => {
    expect(finalItems("ROLLED_BACK", items).map((i) => i.phase)).toEqual(["rolled_back", "rolled_back"]);
    expect(finalItems("FAILED", items).map((i) => i.phase)).toEqual(["stopped", "moved"]);
    expect(finalItems("MOVING", items)).toEqual(items);
  });

  it("a database shows its real step: creating the copy, backing up, restoring, moved", () => {
    const svc = Object.create(ProjectMoveRunnerService.prototype) as ProjectMoveRunnerService;
    const phase = (stage: string) =>
      svc.refreshItems([items[0]] as never, { dbs: { d1: { stage, configOnly: false } }, apps: {} } as unknown as StoredPlan)[0].phase;
    expect(["pending", "created", "provisioned", "backed_up", "restored"].map(phase)).toEqual(["pending", "creating", "backing_up", "restoring", "moved"]);
  });
});

describe("the measured downtime in the move view", () => {
  const T = "2026-12-15T10:00:00.000Z";
  const row = (phase: string, plan: unknown) => ({ id: "pm1", projectId: "p1", sourceServerId: "s1", targetServerId: "s2", phase, items: [], retainDays: 7, archiveUntil: null, failureReason: null, createdAt: new Date(T), finishedAt: null, plan });
  const view = (r: ReturnType<typeof row>) => (Object.create(ProjectMovesService.prototype) as ProjectMovesService).toView(r as never);
  const plan = { downtime: { freezeStartedAt: T, freezeEndedAt: "2026-12-15T10:00:30.000Z", apps: { a1: { stoppedAt: T, servedAt: "2026-12-15T10:00:20.000Z" } } } };

  it("a move that ended without a report (rolled back) still shows how long its stopped writer was down", () => {
    const v = view(row("ROLLED_BACK", plan));
    expect(v.report).toMatchObject({ checks: [], dns: [], warnings: [] });
    expect(v.report?.downtime).toMatchObject({ totalSeconds: 20, databaseFreeze: { seconds: 30 }, apps: [{ itemRef: "a1", seconds: 20 }] });
  });

  it("a move with no measurement has no report", () => {
    expect(view(row("ROLLED_BACK", {})).report).toBeNull();
  });
});
