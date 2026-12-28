import { warmBuildBlocker } from "./warm-build-slot";

describe("when the build after a move may use its server", () => {
  function db(o: { own?: number; building?: number; queued?: unknown[]; appMoves?: number; projectMoves?: number }) {
    return {
      deployment: {
        count: jest.fn(async (a: { where: { appId?: string } }) => (a.where.appId ? (o.own ?? 0) : (o.building ?? 0))),
        findMany: jest.fn(async () => (o.queued ?? []).map((waitReason) => ({ waitReason }))),
      },
      appMove: { count: jest.fn(async () => o.appMoves ?? 0) },
      projectMove: { count: jest.fn(async () => o.projectMoves ?? 0) },
    };
  }
  const ask = (o: Parameters<typeof db>[0]) => warmBuildBlocker(db(o) as never, "s1", "a1");

  it("only when nothing builds, waits to build or moves there", async () => {
    expect(await ask({})).toBeNull();
    expect(await ask({ own: 1 })).toBe("deploy_active");
    expect(await ask({ building: 1 })).toBe("server_busy");
    expect(await ask({ queued: [null] })).toBe("server_busy");
    expect(await ask({ queued: [{ code: "ram", needBytes: 1, freeBytes: 0, running: 1, limit: null }] })).toBe("server_busy");
    expect(await ask({ appMoves: 1 })).toBe("server_busy");
    expect(await ask({ projectMoves: 1 })).toBe("server_busy");
  });

  it("a deployment its gate holds does not keep it waiting for days", async () => {
    expect(await ask({ queued: [{ code: "gate", waits: [{ code: "approval", until: null }] }] })).toBeNull();
  });
});
