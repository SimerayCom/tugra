import { finalItems } from "./project-moves.service";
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
