import { ServerEventsService } from "./server-events.service";

const at = (day: number) => new Date(Date.UTC(2026, 11, day));
const deploy = (id: string, day: number, over: object = {}) => ({
  id,
  createdAt: at(day),
  failureReason: "build_oom",
  failureEvidence: null,
  buildFinishedAt: null,
  application: { id: `app-${id}`, name: `App ${id}`, environmentId: `env-${id}`, source: "GIT", gitUrl: "https://g/x.git", serverId: "s1", buildServerId: null, clusterId: null },
  ...over,
});

function make(member: object | null, deploys: object[], cleanups: object[] = []) {
  const prisma = {
    server: { findUnique: jest.fn().mockResolvedValue({ teamId: "t1" }) },
    deployment: { findMany: jest.fn().mockResolvedValue(deploys) },
    auditLog: { findMany: jest.fn().mockResolvedValue(cleanups) },
    environment: { findMany: jest.fn().mockResolvedValue([{ id: "env-1", name: "production", project: { id: "p1", name: "P1" } }, { id: "env-2", name: "production", project: { id: "p2", name: "P2" } }]) },
  };
  return { prisma, svc: new ServerEventsService(prisma as never, { membershipAccess: jest.fn().mockResolvedValue(member) } as never) };
}
const owner = { role: "OWNER", restrictedAccess: false, accessedProjects: [], accessedResources: [] };

describe("ServerEventsService", () => {
  it("lists what ran out of memory or disk and the cleanups, newest first, and says when a cause is not proven", async () => {
    const { svc } = make(
      owner,
      [deploy("1", 20), deploy("2", 24, { failureReason: null, failureEvidence: "disk_full" })],
      [
        { createdAt: at(22), meta: { ok: true, skipped: false, reclaimed: "2.1GB" } },
        { createdAt: at(23), meta: { ok: false, skipped: false, reclaimed: "", error: "a line of the server's own output" } },
        { createdAt: at(25), meta: { ok: true, skipped: true } },
      ],
    );
    expect(await svc.list("u1", "s1", at(26))).toEqual([
      { kind: "deploy", at: at(24).toISOString(), appId: "app-2", appName: "App 2", deploymentId: "2", shortage: "disk", proven: false },
      { kind: "cleanup", at: at(23).toISOString(), ok: false, reclaimed: "" },
      { kind: "cleanup", at: at(22).toISOString(), ok: true, reclaimed: "2.1GB" },
      { kind: "deploy", at: at(20).toISOString(), appId: "app-1", appName: "App 1", deploymentId: "1", shortage: "memory", proven: true },
    ]);
  });

  it("an app with a build server is listed where it ran out: there while it builds, on its own server after that", async () => {
    const app = { ...deploy("1", 20).application, buildServerId: "s2" };
    const rows = [deploy("built", 20, { failureReason: "disk_full", application: app }), deploy("ran", 21, { failureReason: "disk_full", buildFinishedAt: at(21), application: app })];
    const on = async (id: string) => (await make(owner, rows).svc.list("u1", id, at(26))).map((e) => (e.kind === "deploy" ? e.deploymentId : ""));
    expect([await on("s1"), await on("s2")]).toEqual([["ran"], ["built"]]);
  });

  it("a member limited to some projects does not learn the names of other apps", async () => {
    const { svc } = make({ role: "VIEWER", restrictedAccess: true, accessedProjects: ["p1"], accessedResources: [] }, [deploy("1", 20), deploy("2", 24)]);
    expect((await svc.list("u1", "s1", at(26))).map((e) => (e.kind === "deploy" ? e.appId : ""))).toEqual(["app-1"]);
  });

  it("refuses someone who is not in the server's team", async () => {
    const { svc, prisma } = make(null, []);
    await expect(svc.list("u1", "s1")).rejects.toThrow("not a member");
    expect(prisma.deployment.findMany).not.toHaveBeenCalled();
  });
});
