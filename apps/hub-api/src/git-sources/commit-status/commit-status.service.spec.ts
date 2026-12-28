import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { CommitStatusService } from "./commit-status.service";
import { ReportError, type GitReporter } from "./git-reporter";
import { RepoApiService } from "./repo-api.service";

const NOW = new Date("2026-12-28T12:00:00Z");
const at = (min: number) => new Date(NOW.getTime() + min * 60_000);
const sha = "a".repeat(40);
const parent = (over: object = {}) => ({ id: "a1", teamId: "t1", environmentId: "e1", name: "shop", isPreview: false, gitUrl: "https://gitlab.com/acme/shop", gitSourceId: null, gitTokenEnc: "enc", gitReportProvider: null, gitReportSince: at(-600), ...over });
const deployment = (over: object = {}) => ({ id: "d1", appId: "a1", status: "SUCCESS", commitSha: sha, createdAt: at(-5), report: null, application: { ...parent(), environment: { name: "production" }, parent: null }, ...over });

function make(o: { deployments?: unknown[]; newer?: { commitSha: string | null }[]; previews?: unknown[]; comment?: Record<string, unknown> | null; gone?: unknown[]; left?: unknown[]; app?: object } = {}) {
  const host = { setStatus: jest.fn().mockResolvedValue(undefined), createComment: jest.fn().mockResolvedValue("77"), updateComment: jest.fn().mockResolvedValue(undefined), findComment: jest.fn().mockResolvedValue(null) };
  let comment = o.comment ?? null;
  const prisma = {
    application: {
      findUnique: jest.fn().mockResolvedValue(parent(o.app)),
      update: jest.fn(async (a: { data: object }) => ({ ...parent(o.app), ...a.data })),
      findMany: jest.fn(async (a: { where: { isPreview?: boolean; id?: unknown } }): Promise<unknown[]> => (a.where.isPreview ? (o.previews ?? []) : a.where.id || parent(o.app).gitReportSince ? [parent(o.app)] : [])),
    },
    server: { findMany: jest.fn().mockResolvedValue([{ id: "s1", publicIp: null }]) },
    gitSource: { findUnique: jest.fn().mockResolvedValue({ provider: "github", apiUrl: null }) },
    deployment: { findMany: jest.fn(async (a: { where: Record<string, unknown> }): Promise<unknown[]> => (a.where.AND ? [...(o.deployments ?? [])] : (o.newer ?? []))) },
    deploymentReport: { upsert: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue(o.left ?? []), updateMany: jest.fn().mockResolvedValue({ count: 1 }), deleteMany: jest.fn(), count: jest.fn().mockResolvedValue(0), findFirst: jest.fn().mockResolvedValue(null) },
    previewComment: {
      findUnique: jest.fn(async () => comment),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue(o.gone ?? []),
      create: jest.fn(async (a: { data: object }) => (comment = { id: "c1", commentId: null, bodyHash: null, attempts: 0, nextAt: null, closed: false, createdAt: NOW, updatedAt: NOW, ...a.data })),
      update: jest.fn(async (a: { data: object }) => (comment = { ...comment, ...a.data })),
    },
  };
  const access = { teamRole: jest.fn().mockResolvedValue("OWNER"), requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const gitSources = { dropTokens: jest.fn(), appPermissionsUrl: jest.fn().mockResolvedValue("https://github.com/apps/x/permissions") };
  const config = { get: jest.fn().mockReturnValue("https://panel.example.com") };
  class Service extends CommitStatusService {
    protected override async reporter(): Promise<GitReporter> {
      return host;
    }
  }
  const repos = new RepoApiService(prisma as never, { decrypt: () => "tok" } as never, gitSources as never);
  const svc = new Service(prisma as never, access as never, audit as never, repos, gitSources as never, {} as never, config as never);
  const saved = () => (prisma.deploymentReport.upsert.mock.calls as { create: Record<string, unknown> }[][]).map((c) => c[0].create);
  return { host, prisma, access, audit, gitSources, svc, saved, comment: () => comment };
}

describe("commit statuses", () => {
  it("a finished deployment is reported once, with the state, the name and a link", async () => {
    const w = make({ deployments: [deployment()] });
    await w.svc.tick(NOW);
    expect(w.host.setStatus).toHaveBeenCalledTimes(1);
    expect(w.host.setStatus).toHaveBeenCalledWith({ sha, state: "success", context: "tugra/production/shop", description: "Deployed", url: "https://panel.example.com/apps/a1/deployments/d1" });
    expect(w.saved()).toEqual([expect.objectContaining({ deploymentId: "d1", appId: "a1", sha, state: "success", problem: null, settledAt: NOW })]);
  });

  it("a waiting one is pending, and is not sent again while nothing changes", async () => {
    const w = make({ deployments: [deployment({ status: "RUNNING" })] });
    await w.svc.tick(NOW);
    expect(w.saved()[0]).toMatchObject({ state: "pending", settledAt: null });
    const again = make({ deployments: [deployment({ status: "RUNNING", report: { state: "pending", sha, attempts: 0 } })] });
    await again.svc.tick(NOW);
    expect(again.host.setStatus).not.toHaveBeenCalled();
  });

  it("only the newest deployment of a commit speaks for it; one that ended without a commit is let go", async () => {
    const older = make({ deployments: [deployment({ status: "FAILED" })], newer: [{ commitSha: sha }] });
    await older.svc.tick(NOW);
    const none = make({ deployments: [deployment({ status: "FAILED", commitSha: null })] });
    await none.svc.tick(NOW);
    for (const w of [older, none]) {
      expect(w.host.setStatus).not.toHaveBeenCalled();
      expect(w.saved()[0]).toMatchObject({ settledAt: NOW });
    }
  });

  it("what was deployed before the setting was switched on is not reported, and rollbacks are never asked for", async () => {
    const w = make();
    await w.svc.tick(NOW);
    expect(w.prisma.deployment.findMany.mock.calls[0][0].where.AND).toEqual(expect.arrayContaining([expect.objectContaining({ kind: { not: "ROLLBACK" }, createdAt: { gte: at(-600) } })]));
    const off = make({ app: { gitReportSince: null } });
    await off.svc.tick(NOW);
    expect(off.prisma.deployment.findMany).not.toHaveBeenCalled();
  });

  it("a preview uses the pull request's commit and its app's setting", async () => {
    const w = make({ deployments: [deployment({ appId: "p1", status: "QUEUED", commitSha: null, application: { ...parent({ id: "p1", isPreview: true, prHeadSha: "b".repeat(40), gitReportSince: null }), environment: { name: "production" }, parent: parent() } })] });
    await w.svc.tick(NOW);
    expect(w.host.setStatus).toHaveBeenCalledWith(expect.objectContaining({ sha: "b".repeat(40), state: "pending", context: "tugra/preview/shop" }));
  });

  it("a missing permission is given up at once and gets a fresh token next time; a spent limit waits as long as it is told", async () => {
    const denied = make({ app: { gitSourceId: "g1" }, deployments: [deployment()] });
    denied.host.setStatus.mockRejectedValue(new ReportError("no_permission", 403));
    await denied.svc.tick(NOW);
    expect(denied.saved()[0]).toMatchObject({ problem: "no_permission", settledAt: NOW, nextAt: null });
    expect(denied.gitSources.dropTokens).toHaveBeenCalledWith("g1");

    const limited = make({ deployments: [deployment()] });
    limited.host.setStatus.mockRejectedValue(new ReportError("rate_limited", 429, 10 * 60_000));
    await limited.svc.tick(NOW);
    expect(limited.saved()[0]).toMatchObject({ problem: "rate_limited", attempts: 1, settledAt: null, nextAt: at(10) });
  });

  it("a host that does not answer is asked again, later each time, and given up in the end", async () => {
    for (const [before, nextAt, settledAt] of [[0, at(1), null], [2, at(4), null], [6, at(60), null], [7, null, NOW]] as const) {
      const w = make({ deployments: [deployment({ report: { state: null, attempts: before } })] });
      w.host.setStatus.mockRejectedValue(new Error("socket"));
      await w.svc.tick(NOW);
      expect(w.saved()[0]).toMatchObject({ problem: "unreachable", attempts: before + 1, nextAt, settledAt });
    }
  });
});

describe("a commit that was told to wait", () => {
  const X = "c".repeat(40);
  const said = { id: "r1", appId: "a1", state: "pending", sha: X, context: "tugra/preview/shop", attempts: 0, nextAt: null, updatedAt: at(-9) };
  const pr = (over: object = {}) => deployment({ appId: "p1", status: "CANCELLED", commitSha: null, report: said, application: { ...parent({ id: "p1", isPreview: true, prHeadSha: sha, gitReportSince: null }), environment: null }, ...over });
  const closed = { sha: X, state: "cancelled", context: "tugra/preview/shop", description: "Not deployed", url: null };

  it("is let go when a newer push replaced its deployment, and when that built another commit", async () => {
    const replaced = make({ deployments: [pr()], newer: [{ commitSha: null }] });
    await replaced.svc.tick(NOW);
    expect(replaced.host.setStatus.mock.calls).toEqual([[closed]]);
    expect(replaced.saved()[0]).toMatchObject({ state: "cancelled", settledAt: NOW });

    const moved = make({ deployments: [pr({ status: "SUCCESS", commitSha: sha })] });
    await moved.svc.tick(NOW);
    expect(moved.host.setStatus.mock.calls.map((c) => [c[0].sha, c[0].state])).toEqual([[X, "cancelled"], [sha, "success"]]);
  });

  it("is left to the newer deployment when that builds the same commit", async () => {
    const w = make({ deployments: [pr({ report: { ...said, sha } })], newer: [{ commitSha: null }] });
    await w.svc.tick(NOW);
    expect(w.host.setStatus).not.toHaveBeenCalled();
  });

  it("is let go when the preview was removed or the setting switched off meanwhile", async () => {
    const removed = make({ left: [{ ...said, deployment: null }] });
    const off = make({ app: { gitReportSince: null }, left: [{ ...said, deployment: { createdAt: at(-5) } }] });
    for (const w of [removed, off]) {
      await w.svc.tick(NOW);
      expect(w.host.setStatus.mock.calls).toEqual([[closed]]);
      expect(w.prisma.deploymentReport.updateMany).toHaveBeenCalledWith({ where: { id: "r1" }, data: expect.objectContaining({ state: "cancelled", settledAt: NOW }) });
    }
    const underWay = make({ left: [{ ...said, deployment: { createdAt: at(-5) } }] });
    await underWay.svc.tick(NOW);
    expect(underWay.host.setStatus).not.toHaveBeenCalled();
  });

  it("still gets the result days later: a gate can hold a deployment that long. Nothing else that old is looked for", async () => {
    const since = at(-9 * 24 * 60);
    const w = make({ app: { gitReportSince: since }, deployments: [deployment({ createdAt: at(-5 * 24 * 60), report: { state: "pending", sha, context: "tugra/production/shop", attempts: 0 } })] });
    await w.svc.tick(NOW);
    expect(w.host.setStatus).toHaveBeenCalledWith(expect.objectContaining({ sha, state: "success" }));
    expect(w.saved()[0]).toMatchObject({ state: "success", settledAt: NOW });
    const [due] = w.prisma.deployment.findMany.mock.calls[0][0].where.AND as [{ createdAt: object; OR: object[] }];
    const open = { settledAt: null, OR: [{ nextAt: null }, { nextAt: { lte: NOW } }] };
    expect(due.createdAt).toEqual({ gte: since });
    expect(due.OR).toEqual([{ createdAt: { gte: at(-24 * 60) }, OR: [{ report: null }, { report: open }] }, { report: { ...open, state: "pending" } }]);
  });

  it("a refused \"pending\" does not keep the result from being sent", async () => {
    const w = make({ deployments: [deployment({ status: "RUNNING" })] });
    w.host.setStatus.mockRejectedValue(new ReportError("refused", 422));
    await w.svc.tick(NOW);
    expect(w.saved()[0]).toMatchObject({ state: "pending", problem: "refused", nextAt: null });
    expect(w.saved()[0].settledAt).toBeUndefined();
  });
});

it("a server that does not answer is asked once per pass, and holds up nobody else's", async () => {
  const w = make();
  const apps = [parent(), parent({ id: "a2" }), parent({ id: "a3", gitUrl: "https://github.com/acme/web" })];
  w.prisma.application.findMany.mockImplementation(async (a) => (a.where.isPreview ? [] : apps));
  w.prisma.deployment.findMany.mockImplementation(async (a) => (a.where.AND ? [deployment({ application: { ...parent(), environment: null } })] : []));
  w.host.setStatus.mockRejectedValue(new ReportError("unreachable"));
  await w.svc.tick(NOW);
  expect(w.host.setStatus).toHaveBeenCalledTimes(2); // once for gitlab.com, once for github.com
});

describe("the comment on a pull request", () => {
  const preview = (over: object = {}) => ({ ...parent({ id: "p1", isPreview: true }), prNumber: 12, prHeadSha: sha, status: "NEW", domain: "pr-12.example.com", https: true, hostPort: null, serverId: "s1", parent: parent(), deployments: [{ id: "d1", status: "RUNNING", commitSha: null, createdAt: at(-5) }], ...over });

  it("is posted once, edited when something changes, and left alone when nothing does", async () => {
    const w = make({ previews: [preview()] });
    await w.svc.tick(NOW);
    expect(w.host.createComment).toHaveBeenCalledWith(12, expect.stringContaining("Deploying"));
    expect(w.host.findComment).not.toHaveBeenCalled();
    await w.svc.tick(NOW);
    expect(w.host.updateComment).not.toHaveBeenCalled();
    w.prisma.application.findMany.mockImplementation(async (a) => (a.where.isPreview ? [preview({ status: "RUNNING", deployments: [{ id: "d1", status: "SUCCESS", commitSha: sha, createdAt: at(-5) }] })] : [parent()]));
    await w.svc.tick(NOW);
    expect(w.host.updateComment).toHaveBeenCalledWith(12, "77", expect.stringContaining("https://pr-12.example.com"));
    expect(w.host.createComment).toHaveBeenCalledTimes(1);
  });

  it("is found again when the hub stopped between posting it and noting its id", async () => {
    const w = make({ previews: [preview()], comment: { id: "c1", commentId: null, bodyHash: null, attempts: 0, nextAt: null, createdAt: at(-3), updatedAt: at(-3) } });
    w.host.findComment.mockResolvedValue("55");
    await w.svc.tick(NOW);
    expect(w.host.createComment).not.toHaveBeenCalled();
    expect(w.host.updateComment).toHaveBeenCalledWith(12, "55", expect.any(String));
    expect(w.comment()).toMatchObject({ commentId: "55" });
    const now = make({ previews: [preview()], comment: { id: "c1", commentId: null, bodyHash: null, attempts: 0, nextAt: null, createdAt: NOW, updatedAt: NOW } });
    await now.svc.tick(NOW); // somebody else may be posting it at this moment
    expect(now.host.createComment).not.toHaveBeenCalled();
  });

  it("is posted anew when somebody deleted it; a preview that is gone only edits what is there", async () => {
    const w = make({ previews: [preview()], comment: { id: "c1", commentId: "55", bodyHash: "old", attempts: 0, nextAt: null } });
    w.host.updateComment.mockRejectedValue(new ReportError("not_found", 404));
    await w.svc.tick(NOW);
    expect(w.host.createComment).toHaveBeenCalledTimes(1);

    const row = { id: "c1", appId: "a1", prNumber: 12, commentId: "55", bodyHash: "old", attempts: 0, nextAt: null, closed: false };
    const gone = make({ comment: row, gone: [{ prNumber: 12 }] });
    await gone.svc.tick(NOW);
    expect(gone.host.updateComment).toHaveBeenCalledWith(12, "55", expect.stringContaining("Removed"));
    expect(gone.comment()).toMatchObject({ closed: true });
    const there = make({ comment: row, gone: [{ prNumber: 12 }], previews: [preview({ deployments: [] })] });
    await there.svc.tick(NOW);
    expect(there.host.updateComment).not.toHaveBeenCalled();
  });

  it("a refused text is not sent again until it changes", async () => {
    const w = make({ previews: [preview()] });
    w.host.createComment.mockRejectedValue(new ReportError("no_permission", 403));
    await w.svc.tick(NOW);
    await w.svc.tick(NOW);
    expect(w.host.createComment).toHaveBeenCalledTimes(1);
    expect(w.comment()).toMatchObject({ problem: "no_permission", commentId: null });
  });
});

describe("the setting", () => {
  it("is refused where there is nothing to report to, and can always be switched off", async () => {
    const w = make({ app: { gitTokenEnc: null, gitReportSince: null } });
    await expect(w.svc.set("u1", "a1", { enabled: true })).rejects.toThrow(BadRequestException);
    expect(w.prisma.application.update).not.toHaveBeenCalled();
    expect((await w.svc.set("u1", "a1", { enabled: false })).enabled).toBe(false);
  });

  it("starts now, keeps its start when saved again, and is written down", async () => {
    const off = make({ app: { gitReportSince: null } });
    await off.svc.set("u1", "a1", { enabled: true });
    expect(off.prisma.application.update.mock.calls[0][0].data).toMatchObject({ gitReportSince: expect.any(Date) });
    expect(off.audit.log).toHaveBeenCalledWith({ actor: "u1", action: "app.git_report.update", target: "a1", meta: { enabled: true } });
    const on = make();
    await on.svc.set("u1", "a1", { enabled: true });
    expect(on.prisma.application.update.mock.calls[0][0].data).toMatchObject({ gitReportSince: at(-600) });
  });

  it("asks what a server of one's own is, and says no to a preview", async () => {
    const own = make({ app: { gitUrl: "https://git.example.com/a/b", gitReportSince: null } });
    expect(await own.svc.get("u1", "a1")).toMatchObject({ available: false, reason: "choose_provider" });
    expect(await own.svc.set("u1", "a1", { enabled: true, provider: "gitlab" })).toMatchObject({ available: true, enabled: true, kind: "gitlab", provider: "gitlab" });
    expect(await make({ app: { isPreview: true, gitReportSince: null } }).svc.get("u1", "a1")).toMatchObject({ available: false, reason: "preview" });
  });

  it("needs the permission to configure the app, and access to it", async () => {
    const w = make();
    w.access.requirePermission.mockRejectedValue(new ForbiddenException());
    await expect(w.svc.set("u1", "a1", { enabled: false })).rejects.toThrow(ForbiddenException);
    const out = make();
    out.access.requireResourceAccess.mockRejectedValue(new ForbiddenException());
    await expect(out.svc.get("u1", "a1")).rejects.toThrow(ForbiddenException);
    const stranger = make();
    stranger.access.teamRole.mockResolvedValue(null);
    await expect(stranger.svc.get("u1", "a1")).rejects.toThrow(ForbiddenException);
  });

  it("shows why the last report did not arrive, with the page where a GitHub App gets the permission", async () => {
    const w = make({ app: { gitUrl: "https://github.com/a/b", gitSourceId: "g1" } });
    w.prisma.deploymentReport.findFirst.mockResolvedValue({ problem: "no_permission" });
    expect(await w.svc.get("u1", "a1")).toMatchObject({ kind: "github", problem: "no_permission", permissionsUrl: "https://github.com/apps/x/permissions" });
  });
});
