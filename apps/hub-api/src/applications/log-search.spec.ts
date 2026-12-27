import { NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { AgentCommandTimeoutException, AgentDisconnectedException, AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { DeploymentLogsService } from "./deployment-logs.service";
import { MASK } from "./log-mask";
import { buildContext, buildLines, keptFrom, LogSearchSchema, searchBuilds } from "./log-search";

const SECRET = "env-secret-value-1";
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number) => new Date(Date.now() - ms);
const deployment = (id: string, over: Record<string, unknown>) => ({ id, status: "SUCCESS", kind: "DEPLOY", createdAt: ago(0), startedAt: null as Date | null, buildFinishedAt: null as Date | null, liveAt: null as Date | null, durationMs: null, failureReason: null, commitSha: null, commitMessage: null, ...over });
const line = (ms: number, text: string) => `${ago(ms).toISOString()} stdout ${text}\n`;

/** An app whose first version went live 5 hours ago, whose second one failed in its build 2 hours ago and whose third one is live for an hour. */
const ROWS = [
  deployment("d3", { createdAt: ago(HOUR + 5 * MIN), startedAt: ago(HOUR + 5 * MIN), buildFinishedAt: ago(HOUR + MIN), liveAt: ago(HOUR), durationMs: 5 * MIN, commitSha: "c3", commitMessage: `use ${SECRET}` }),
  deployment("d2", { status: "FAILED", createdAt: ago(2 * HOUR), startedAt: ago(2 * HOUR), durationMs: 2 * MIN, failureReason: "build_failed", commitSha: "c2" }),
  deployment("d1", { createdAt: ago(5 * HOUR), startedAt: ago(5 * HOUR), buildFinishedAt: ago(5 * HOUR - MIN), liveAt: ago(5 * HOUR - 2 * MIN), durationMs: 2 * MIN, commitSha: "c1" }),
];
const RUN = line(4 * HOUR, "error one") + line(90 * MIN, "error two") + line(30 * MIN, "error three");
const LOGS: Record<string, string> = {
  d1: "Step 1\nerror? no\nTUGRA_DIGEST=error\n",
  d2: `cloning\nnpm error code 1 ${SECRET}\n\u001b[31merror: build failed\u001b[0m\n`,
  d3: "Step 1\ndone\n",
};

function make(over: Record<string, unknown> = {}) {
  const apps = {
    logSearchFacts: jest.fn().mockResolvedValue({ rows: ROWS, builds: true }),
    storedLogs: jest.fn().mockResolvedValue({ output: RUN, stored: true, more: false, containers: ["_"], oldestDay: ago(5 * HOUR).toISOString().slice(0, 10), at: null }),
    storedLogContext: jest.fn().mockResolvedValue({ lines: ["a"], match: 0 }),
    deploymentLogTexts: jest.fn(async (_u: string, _a: string, ids: string[]) => new Map(ids.filter((i) => LOGS[i]).map((i) => [i, LOGS[i]]))),
    ...over,
  };
  const none = { findMany: jest.fn().mockResolvedValue([]) };
  const prisma = {
    application: { findUnique: jest.fn().mockResolvedValue({ id: "app1", teamId: "t1", environmentId: "e1", env: { A: SECRET } }) },
    sharedVariable: none, projectVariable: none, environmentVariable: none, appRunSecrets: { findUnique: jest.fn().mockResolvedValue(null) },
  };
  const links = { resolveLinkedEnv: jest.fn().mockResolvedValue({}) };
  const service = new DeploymentLogsService(apps as never, prisma as never, { decrypt: (s: string) => s } as never, links as never, { resolveSecretEnv: jest.fn().mockResolvedValue({}) } as never);
  return { service, apps };
}
const BOTH = ["run", "build"] as const;
const shape = (r: { sections: { deploymentId: string | null; build: { text: string }[]; run: number }[] }) => r.sections.map((s) => [s.deploymentId, s.build.map((b) => b.text), s.run]);

describe("a log search across deployments", () => {
  it("puts every line, running and build, under the deployment it belongs to, in time order", async () => {
    const r = await make().service.search("u1", "app1", { q: "error", sources: BOTH }, { mask: true });
    expect(LogSearchSchema.parse(r)).toEqual(r);
    expect(shape(r)).toEqual([
      ["d1", ["error? no"], 1],
      ["d2", [`npm error code 1 ${MASK}`, "error: build failed"], 0], // its build failed, so no running line is its
      ["d1", [], 1], // the first version served on
      ["d3", [], 1],
    ]);
    expect(r.output).toBe(RUN);
    expect(r.deployments.map((d) => [d.id, d.status, d.commitMessage])).toEqual([["d3", "SUCCESS", `use ${MASK}`], ["d2", "FAILED", null], ["d1", "SUCCESS", null]]);
  });

  it("masks a build line even when a colour code stands inside the value, and shows it raw to who may read secrets", async () => {
    const logs = { deploymentLogTexts: jest.fn().mockResolvedValue(new Map([["d2", `error ${SECRET.slice(0, 5)}\u001b[0m${SECRET.slice(5)}`]])) };
    const { service } = make(logs);
    expect(JSON.stringify(await service.search("u1", "app1", { sources: ["build"] }, { mask: true }))).not.toContain(SECRET);
    // a guess at the hidden value finds nothing
    expect((await service.search("u1", "app1", { q: SECRET.slice(0, 8), sources: ["build"] }, { mask: true })).sections).toEqual([]);
    expect(JSON.stringify((await service.search("u1", "app1", { sources: ["build"] }, { mask: false })).sections)).toContain(SECRET);
  });

  it("asks the server for one deployment's own time only, and not at all when it never ran", async () => {
    const { service, apps } = make();
    await service.search("u1", "app1", { sources: ["run"], deployment: "d1" }, { mask: false });
    const q = apps.storedLogs.mock.calls[0][2];
    expect(q.ranges).toEqual([{ deploymentId: "d1", from: ROWS[2].buildFinishedAt!.toISOString(), to: ROWS[0].buildFinishedAt!.toISOString() }]);
    expect(q.since).toBe(q.ranges[0].from);
    apps.storedLogs.mockClear();
    const failed = await service.search("u1", "app1", { sources: BOTH, deployment: "d2" }, { mask: false });
    expect(apps.storedLogs).not.toHaveBeenCalled();
    expect(shape(failed)).toEqual([["d2", ["cloning", `npm error code 1 ${SECRET}`, "error: build failed"], 0]]);
    await expect(service.search("u1", "app1", { sources: BOTH, deployment: "other" }, { mask: false })).rejects.toBeInstanceOf(NotFoundException);
  });

  it("with the server offline: the build lines, and that the rest is missing; a plain error when only stored lines were asked for", async () => {
    for (const gone of [new AgentDisconnectedException(), new AgentCommandTimeoutException(), new AgentOfflineException()]) {
      const r = await make({ storedLogs: jest.fn().mockRejectedValue(gone) }).service.search("u1", "app1", { q: "failed", sources: BOTH }, { mask: true });
      expect(r).toMatchObject({ offline: true, output: "", keptFrom: null });
      expect(shape(r)).toEqual([["d2", ["error: build failed"], 0]]);
    }
    const { service } = make({ storedLogs: jest.fn().mockRejectedValue(new AgentOfflineException()) });
    const e = await service.search("u1", "app1", { sources: ["run"] }, { mask: true }).catch((x) => x);
    expect(e).toBeInstanceOf(ServiceUnavailableException);
    expect(e.getResponse()).toMatchObject({ code: "agent_offline" });
  });

  it("says that the answer was cut: by the server, by the agent and by the build limit", async () => {
    const stored = { stored: true, containers: [], oldestDay: null, at: null };
    const by = async (over: Record<string, unknown>, limit?: number) => (await make(over).service.search("u1", "app1", { sources: BOTH, limit }, { mask: false })).more;
    expect(await by({})).toBe(false);
    expect(await by({ storedLogs: jest.fn().mockResolvedValue({ ...stored, output: RUN, more: true }) })).toBe(true);
    expect(await by({}, 2)).toBe(true);
    const cut = await make({ storedLogs: jest.fn().mockResolvedValue({ ...stored, output: `${RUN}2026-12-02T00:00:00Z stdout half\n…(truncated)`, more: false }) }).service.search("u1", "app1", { sources: ["run"] }, { mask: false });
    expect(cut).toMatchObject({ more: true, output: RUN });
  });

  it("gives the lines around a build line, masked like the search", async () => {
    const { service, apps } = make();
    const found = (await service.search("u1", "app1", { q: "build failed", sources: ["build"] }, { mask: true })).sections[0].build[0];
    expect(await service.context("u1", "app1", { deployment: "d2", line: found.line }, { mask: true })).toEqual({ lines: ["cloning", `npm error code 1 ${MASK}`, "error: build failed"], match: 2 });
    await service.context("u1", "app1", { at: "2026-12-01T00:00:00.123456789Z", container: "_" }, { mask: true });
    expect(apps.storedLogContext).toHaveBeenCalledWith("u1", "app1", "2026-12-01T00:00:00.123456789Z", "_", { mask: true });
    for (const q of [{}, { at: "now" }, { deployment: "d2" }]) await expect(service.context("u1", "app1", q, { mask: true })).rejects.toThrow();
    await expect(service.context("u1", "app1", { deployment: "gone", line: 1 }, { mask: true })).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("the parts of a search", () => {
  it("a build log is read without the deploy script's own lines; a line keeps its place", () => {
    expect(buildLines(`one\n\nTUGRA_STEP=x\n${"a".repeat(64)}\r\ntwo\n`)).toEqual([{ line: 1, text: "one" }, { line: 5, text: "two" }]);
  });

  it("the newest builds fill the limit first", () => {
    const r = searchBuilds([{ id: "new", log: "a1\na2" }, { id: "old", log: "a3\na4" }], "a", 3);
    expect([...r.found]).toEqual([["new", [{ line: 1, text: "a1" }, { line: 2, text: "a2" }]], ["old", [{ line: 2, text: "a4" }]]]);
    expect(r.more).toBe(true);
  });

  it("around a build line: ten on each side", () => {
    const log = Array.from({ length: 40 }, (_, i) => `l${i + 1}`).join("\n");
    const c = buildContext(log, 20);
    expect(c.lines).toHaveLength(21);
    expect(c.lines[c.match!]).toBe("l20");
    expect(buildContext(log, 99)).toEqual({ lines: [], match: null });
  });

  it("says from when lines are kept: surely removed past the retention, not claimed for a gap", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const old = [deployment("d", { liveAt: new Date("2026-12-04T00:00:00Z") })] as never;
    expect(keptFrom("2026-12-01T00:00:00.000Z", "2026-12-05", old, now)).toEqual({ at: "2026-12-05T00:00:00.000Z", removed: true });
    expect(keptFrom("2026-12-01T00:00:00.000Z", null, old, now)).toEqual({ at: "2026-12-03T00:00:00.000Z", removed: true });
    expect(keptFrom("2026-12-04T00:00:00.000Z", "2026-12-07", old, now)).toEqual({ at: "2026-12-07T00:00:00.000Z", removed: false });
    // an app that is newer than the window has nothing missing
    expect(keptFrom("2026-12-04T00:00:00.000Z", "2026-12-07", [deployment("d", { liveAt: new Date("2026-12-07T09:00:00Z") })] as never, now)).toBeNull();
    expect(keptFrom("2026-12-08T00:00:00.000Z", "2026-12-07", old, now)).toBeNull();
  });
});
