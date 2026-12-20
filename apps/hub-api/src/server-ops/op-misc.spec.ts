import { buildBuildCachePruneScript } from "../deploy/deploy-script";
import { RUNNING_COUNT_SCRIPT } from "./patch.service";

describe("builder.prune / docker.running-count: the agent's catalog operations (protocol v3)", () => {
  it("the golden cases the agent's Go builders are checked against are what the hub sends as scripts", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const gold = require("../../../../packages/shared/fixtures/op-misc.json") as { cases: Array<{ op: string; script: string }> };
    expect(Object.fromEntries(gold.cases.map((c) => [c.op, c.script]))).toEqual({ "builder.prune": buildBuildCachePruneScript(), "docker.running-count": RUNNING_COUNT_SCRIPT });
  });
});
