import type { PrismaService } from "../prisma/prisma.service";
import type { AuditService } from "../audit/audit.service";
import type { TeamAccessService } from "../common/team-access.service";
import type { GitSourcesService } from "../git-sources/git-sources.service";
import type { ApplicationsService } from "../applications/applications.service";
import { DeployChecksService } from "./deploy-checks.service";
import type { CommitChecks, CommitOrder } from "./deploy-checks";

const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40), D = "d".repeat(40);
const baseApp = {
  id: "app1", teamId: "t1", environmentId: null, source: "GIT", gitUrl: "https://github.com/Acme/Web.git", gitBranch: "main", gitCommit: null, gitSourceId: "s1", isPreview: false,
  inlineDockerfile: null, composePath: null, autoDeploy: true, deployAfterChecks: true, servingDeploymentId: null as string | null, checkedCommit: null as string | null,
};
const GREEN: CommitChecks = { suites: [{ name: "Actions", status: "completed", conclusion: "success", runs: 1, actions: true }], statuses: [] };
const RED: CommitChecks = { suites: [{ name: "Actions", status: "completed", conclusion: "failure", runs: 1, actions: true }], statuses: [] };
const RUNNING: CommitChecks = { suites: [{ name: "Actions", status: "in_progress", conclusion: null, runs: 1, actions: true }], statuses: [] };

type Row = { id: string; appId: string; repo: string; ref: string; sha: string; message: string | null; state: string; detail: string | null; since: Date; checkedAt: Date | null };

function world(over: Partial<typeof baseApp> = {}, o: { provider?: string; heldByRun?: boolean; open?: number; servingSha?: string } = {}) {
  const app = { ...baseApp, ...over };
  const w = { rows: [] as Row[], checks: GREEN as CommitChecks | "no_permission" | Error, during: null as (() => void | Promise<void>) | null, duringOrder: null as (() => void | Promise<void>) | null, history: [A, B, C], head: null as string | null, off: [] as string[], orderFails: false };
  const hit = (where: Partial<Row>) => w.rows.filter((r) => Object.entries(where).every(([k, v]) => r[k as keyof Row] === v));
  let seq = 0;
  const prisma = {
    application: { findUnique: jest.fn(async () => ({ ...app })), update: jest.fn(async ({ data }: { data: object }) => Object.assign(app, data)) },
    gitSource: { findUnique: jest.fn(async () => ({ provider: o.provider ?? "github" })) },
    appChecksWait: {
      findFirst: jest.fn(async () => w.rows.at(-1) ?? null),
      findMany: jest.fn(async ({ where }: { where: { appId?: string } }) => (where.appId ? hit({ appId: where.appId }) : w.rows).map((r) => ({ ...r }))),
      upsert: jest.fn(async ({ where, create, update }: { where: { appId_sha: { appId: string; sha: string } }; create: Row; update: Partial<Row> }) => {
        const [old] = hit(where.appId_sha);
        if (old) return Object.assign(old, update);
        w.rows.push({ ...create, id: `h${++seq}` });
        return w.rows.at(-1);
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Partial<Row>; data: Partial<Row> }) => {
        const rows = hit(where);
        for (const r of rows) Object.assign(r, data);
        return { count: rows.length };
      }),
      deleteMany: jest.fn(async ({ where }: { where: Partial<Row> }) => {
        const rows = hit(where);
        w.rows = w.rows.filter((r) => !rows.includes(r));
        return { count: rows.length };
      }),
    },
    deployment: { findFirst: jest.fn(async () => ({ commitSha: o.servingSha ?? null })), count: jest.fn(async () => o.open ?? 0) },
    migrationRun: { findMany: jest.fn(async () => (o.heldByRun ? [{ opId: "op1" }] : [])) },
    bulkTask: { count: jest.fn(async () => 1) },
  };
  const audit = { log: jest.fn(async () => undefined) };
  const access = { teamRole: jest.fn(async () => "OWNER"), requirePermission: jest.fn(async () => undefined), requireResourceAccess: jest.fn(async () => undefined) };
  const git = {
    commitChecks: jest.fn(async () => {
      await w.during?.();
      if (w.checks instanceof Error) throw w.checks;
      return w.checks;
    }),
    // One line of history, oldest first; the branch is at `head` (the newest one held when unset). A commit outside it is unknown; `off` ones
    // were on the branch before it was rewritten.
    commitOrder: jest.fn(async (_s: string, _u: string, base: string, head: string): Promise<CommitOrder> => {
      if (w.orderFails) throw new Error("HTTP 502");
      const told = w.head;
      await w.duringOrder?.();
      const tipAt = told ?? w.head;
      const at = (x: string) => w.history.indexOf(x);
      const tip = tipAt ?? w.history[Math.max(...w.rows.map((r) => at(r.sha)))];
      const [b, h] = [at(base), at(head === "main" ? tip : head)];
      if (head === "main" && w.off.includes(base)) return "diverged";
      return b < 0 || h < 0 ? null : b === h ? "identical" : h > b ? "ahead" : "behind";
    }),
    appPermissionsUrl: jest.fn(async () => "https://github.com/settings/apps/x/permissions"),
  };
  const deploy = jest.fn(async (_app: string, _key: string, _pin: { sha: string; message: string | null }) => undefined);
  const svc = new DeployChecksService(prisma as unknown as PrismaService, access as unknown as TeamAccessService, audit as unknown as AuditService, git as unknown as GitSourcesService, { deployCheckedCommit: deploy } as unknown as ApplicationsService);
  const push = (sha: string) => svc.hold(app as never, { commit: sha, tree: C }, "fix: it");
  const age = (ms: number) => { for (const r of w.rows) r.since = new Date(Date.now() - ms); };
  const held = () => w.rows.map((r) => r.sha);
  const reasons = () => audit.log.mock.calls.map((c) => (c as unknown as [{ meta?: { reason?: string } }])[0].meta?.reason).filter(Boolean);
  return { app, w, prisma, audit, access, git, deploy, svc, push, age, held, reasons };
}

const mark = (sha: string) => `acme/web refs/heads/main ${sha}`;

describe("DeployChecksService: a held push", () => {
  it("is deployed at its own commit once the checks pass, exactly once", async () => {
    const t = world();
    expect(await t.push(A)).toMatch(/waiting for its checks/);
    const id = t.w.rows[0].id;
    await t.svc.judge("app1");
    expect(t.deploy).not.toHaveBeenCalled(); // too early to be final
    t.age(60_000);
    await t.svc.judge("app1");
    expect(t.git.commitChecks).toHaveBeenLastCalledWith("s1", baseApp.gitUrl, A);
    expect(t.deploy.mock.calls).toEqual([["app1", `checks:${id}`, { sha: A, message: "fix: it" }]]);
    expect(t.held()).toEqual([]);
    await t.svc.judge("app1");
    expect(t.deploy).toHaveBeenCalledTimes(1);
  });

  it("stays held while a check runs, says which failed, and is deployed when a re-run turns green", async () => {
    const t = world();
    await t.push(A);
    t.age(60_000);
    t.w.checks = RUNNING;
    await t.svc.judge("app1");
    expect(t.w.rows[0]).toMatchObject({ state: "waiting", detail: "Actions" });
    t.w.checks = RED;
    await t.svc.judge("app1");
    await t.svc.judge("app1");
    expect(t.w.rows[0]).toMatchObject({ state: "failed", detail: "Actions" });
    expect(t.reasons()).toEqual(["checks failed"]); // once, not at every look
    expect(t.deploy).not.toHaveBeenCalled();
    t.w.checks = GREEN;
    await t.svc.judge("app1");
    expect(t.deploy).toHaveBeenCalledTimes(1);
  });

  it("never deploys on doubt: no checks, no permission, GitHub unreachable", async () => {
    const t = world();
    await t.push(A);
    t.age(11 * 60_000);
    t.w.checks = { suites: [], statuses: [] };
    await t.svc.judge("app1");
    expect(t.w.rows[0].state).toBe("none");
    t.w.checks = "no_permission";
    await t.svc.judge("app1");
    expect(t.w.rows[0].state).toBe("no_permission");
    t.w.checks = new Error("HTTP 502");
    await expect(t.svc.judge("app1")).resolves.toBeUndefined();
    expect(t.held()).toEqual([A]);
    expect(t.deploy).not.toHaveBeenCalled();
  });

  it("the newest push of the branch wins, in whatever order the deliveries arrive", async () => {
    for (const order of [[A, B, C], [C, A, B], [B, C, A], [C, B, A]]) {
      const t = world();
      t.w.head = C;
      for (const sha of order) await t.push(sha);
      t.age(60_000);
      await t.svc.judge("app1");
      expect(t.deploy.mock.calls.map((c) => c[2].sha)).toEqual([C]);
      expect(t.held()).toEqual([]);
    }
  });

  it("without a push for the branch's head ([skip ci], unwatched paths) the newest held one is deployed", async () => {
    for (const order of [[A, B], [B, A]]) {
      const t = world();
      t.w.head = C;
      for (const sha of order) await t.push(sha);
      t.age(60_000);
      await t.svc.judge("app1");
      expect(t.deploy.mock.calls.map((c) => c[2].sha)).toEqual([B]);
    }
  });

  it("nothing is dropped or deployed while GitHub cannot say which push is newer", async () => {
    const t = world();
    t.w.head = C;
    await t.push(A);
    await t.push(C);
    await t.push(B);
    t.age(60_000);
    t.w.orderFails = true;
    await t.svc.judge("app1");
    expect(t.held()).toEqual([A, C, B]);
    expect(t.deploy).not.toHaveBeenCalled();
    t.w.orderFails = false;
    await t.svc.judge("app1");
    expect(t.deploy.mock.calls.map((c) => c[2].sha)).toEqual([C]);
  });

  it("an old push that GitHub delivers again never rolls the app back", async () => {
    const t = world();
    t.w.head = C;
    await t.push(C);
    t.age(60_000);
    await t.svc.judge("app1");
    expect(t.app.checkedCommit).toBe(mark(C));
    await t.push(A);
    t.age(60_000);
    await t.svc.judge("app1");
    expect(t.held()).toEqual([]);
    expect(t.reasons()).toEqual(["a newer commit of the branch already had its turn"]);
    expect(t.deploy).toHaveBeenCalledTimes(1);
    const live = world({ servingDeploymentId: "d1" }, { servingSha: B }); // what serves counts too
    live.w.head = C;
    await live.push(A);
    live.age(60_000);
    await live.svc.judge("app1");
    expect(live.deploy).not.toHaveBeenCalled();
    expect(live.held()).toEqual([]);
  });

  it("an old push whose checks failed is not shown as the app's held push for long", async () => {
    const t = world({ checkedCommit: mark(C) });
    t.w.head = C;
    t.w.checks = RED;
    await t.push(A);
    await t.svc.judge("app1");
    expect(t.held()).toEqual([]);
  });

  it("a branch moved back to an older commit is deployed, and the commit it left is dropped", async () => {
    const t = world({ checkedCommit: mark(B) });
    t.w.head = A;
    await t.push(C);
    await t.push(A);
    t.age(60_000);
    await t.svc.judge("app1");
    expect(t.deploy.mock.calls.map((c) => c[2].sha)).toEqual([A]);
    expect(t.reasons()).toEqual(["the commit is no longer on the branch"]);
  });

  it("after a force push a redelivered commit of the old history is dropped, whichever came last", async () => {
    for (const order of [[C, A], [A, C]]) {
      const t = world();
      t.w.off = [A];
      t.w.head = C;
      for (const sha of order) await t.push(sha);
      t.age(60_000);
      await t.svc.judge("app1");
      expect(t.deploy.mock.calls.map((c) => c[2].sha)).toEqual([C]);
    }
  });

  it("right after a push GitHub may still show the old branch: nothing is dropped then", async () => {
    const t = world();
    t.w.head = A;
    await t.push(A);
    await t.push(B);
    await t.svc.judge("app1");
    expect(t.held()).toEqual([A, B]);
    const failed = world();
    failed.w.head = A;
    failed.w.checks = RED;
    await failed.push(B);
    await failed.svc.judge("app1");
    expect(failed.w.rows[0]).toMatchObject({ sha: B, state: "failed" });
  });

  it("an app switched to another branch starts afresh", async () => {
    const t = world({ checkedCommit: `acme/web refs/heads/next ${C}` });
    t.w.head = B;
    await t.push(A);
    t.age(60_000);
    await t.svc.judge("app1");
    expect(t.deploy).toHaveBeenCalledTimes(1);
  });

  it("stays held when GitHub does not know the commit or the branch", async () => {
    const t = world();
    t.w.head = "d".repeat(40);
    await t.push(A);
    t.age(60_000);
    await t.svc.judge("app1");
    expect(t.deploy).not.toHaveBeenCalled();
    expect(t.held()).toEqual([A]);
  });

  it("a push that arrives while the older one is judged is not lost and the older one is not deployed", async () => {
    const t = world();
    await t.push(A);
    t.age(60_000);
    t.w.during = async () => { t.w.during = null; await t.push(B); };
    await t.svc.judge("app1");
    expect(t.deploy).not.toHaveBeenCalled();
    expect(t.held()).toEqual([B]);
  });

  it("the same commit pushed again while GitHub is being asked is a new push, not the one that is dropped", async () => {
    const t = world();
    t.w.head = B;
    await t.push(A);
    await t.push(B);
    t.age(60_000);
    let asked = 0;
    // The branch is moved back to A after GitHub said B is its head.
    t.w.duringOrder = async () => {
      if (++asked !== 2) return;
      t.w.head = A;
      await new Promise((r) => setTimeout(r, 2));
      await t.push(A);
    };
    await t.svc.judge("app1");
    expect(t.held()).toContain(A);
    t.w.duringOrder = null;
    t.age(60_000);
    await t.svc.judge("app1");
    expect(t.deploy.mock.calls.map((c) => c[2].sha)).toEqual([A]);
  });

  it("a push that arrives while the turn of the held one is decided stops its deploy", async () => {
    const t = world();
    t.w.head = A;
    await t.push(A);
    t.age(60_000);
    t.w.duringOrder = async () => { t.w.duringOrder = null; t.w.head = B; await t.push(B); };
    await t.svc.judge("app1");
    expect(t.deploy).not.toHaveBeenCalled();
    expect(t.held()).toContain(B);
  });

  it("a later commit the branch was moved back from does not block the older one", async () => {
    const t = world({ checkedCommit: mark(D) });
    t.w.history = [A, B, C, D];
    t.w.off = [D];
    t.w.head = C; // B, then a [skip ci] commit C that no delivery reported
    await t.push(B);
    t.age(60_000);
    await t.svc.judge("app1");
    expect(t.deploy.mock.calls.map((c) => c[2].sha)).toEqual([B]);
  });

  it("a commit that is delivered again keeps one row and starts its wait afresh", async () => {
    const t = world();
    await t.push(A);
    t.age(25 * 60 * 60_000);
    await t.push(A);
    expect(t.held()).toEqual([A]);
    expect(Date.now() - t.w.rows[0].since.getTime()).toBeLessThan(5_000);
  });

  it.each([
    ["push-to-deploy was turned off", { autoDeploy: false }],
    ["the setting was turned off", { deployAfterChecks: false }],
    ["another branch is tracked", { gitBranch: "release" }],
    ["another repository is tracked", { gitUrl: "https://github.com/acme/other.git" }],
    ["the app was pinned to a commit", { gitCommit: C }],
    ["the GitHub App was removed from it", { gitSourceId: null as unknown as string }],
  ])("is dropped, not deployed, when %s while GitHub was asked", async (_n, change) => {
    const t = world();
    await t.push(A);
    t.age(60_000);
    t.w.during = () => { Object.assign(t.app, change); };
    await t.svc.judge("app1");
    expect(t.deploy).not.toHaveBeenCalled();
    expect(t.held()).toEqual([]);
    expect(t.reasons()[0]).toMatch(/settings changed/);
  });

  it("stays held when the deploy cannot be queued, and under a guided migration", async () => {
    const t = world();
    await t.push(A);
    t.age(60_000);
    t.deploy.mockRejectedValueOnce(new Error("deploy queue is full"));
    await t.svc.judge("app1");
    expect(t.held()).toEqual([A]);
    const m = world({}, { heldByRun: true });
    await m.push(A);
    m.age(60_000);
    await m.svc.judge("app1");
    expect(m.git.commitChecks).not.toHaveBeenCalled();
    expect(m.held()).toEqual([A]);
    expect(m.w.rows[0].checkedAt).not.toBeNull(); // it does not keep the others from their turn
  });

  it("is not deployed again when Deploy already put that commit live; a deploy on its way does not count", async () => {
    const live = world({ servingDeploymentId: "d1" }, { servingSha: A });
    await live.push(A);
    live.age(60_000);
    await live.svc.judge("app1");
    expect(live.deploy).not.toHaveBeenCalled();
    expect(live.held()).toEqual([]);
    const busy = world({ servingDeploymentId: "d1" }, { servingSha: A, open: 1 });
    await busy.push(A);
    busy.age(60_000);
    await busy.svc.judge("app1");
    expect(busy.deploy).toHaveBeenCalledTimes(1);
  });

  it("two events at once judge one after the other and deploy once", async () => {
    const t = world();
    await t.push(A);
    t.age(60_000);
    await Promise.all([t.svc.judge("app1"), t.svc.judge("app1"), t.svc.onChecksEvent("s1", "acme/web", A)]);
    expect(t.deploy).toHaveBeenCalledTimes(1);
  });

  it("a push that GitHub did not sign for this branch, or an app without a GitHub App, is not held and not deployed", async () => {
    const t = world();
    expect(await t.svc.hold(t.app as never, null, null)).toMatch(/not one GitHub signed/);
    const g = world({}, { provider: "gitea" });
    expect(await g.push(A)).toMatch(/no GitHub App/);
    expect([...t.held(), ...g.held()]).toEqual([]);
  });

  it("the pass asks for the held pushes and survives a failing one", async () => {
    const t = world();
    await t.push(A);
    t.age(60_000);
    await t.svc.tick();
    expect(t.deploy).toHaveBeenCalledTimes(1);
    t.prisma.appChecksWait.findMany.mockRejectedValueOnce(new Error("db"));
    await expect(t.svc.tick()).resolves.toBeUndefined();
    await expect(t.svc.tick()).resolves.toBeUndefined();
  });
});

describe("DeployChecksService: the setting", () => {
  it("is turned on only when the App may read the checks, and needs apps:config", async () => {
    const t = world({ deployAfterChecks: false });
    await expect(t.svc.set("u1", "app1", true)).resolves.toMatchObject({ available: true, enabled: true, held: null });
    expect(t.access.requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:config");
    const no = world({ deployAfterChecks: false });
    no.w.checks = "no_permission";
    await expect(no.svc.set("u1", "app1", true)).rejects.toMatchObject({ status: 409, response: { code: "github_app_no_checks_permission", permissionsUrl: "https://github.com/settings/apps/x/permissions" } });
    expect(no.app.deployAfterChecks).toBe(false);
    const denied = world({ deployAfterChecks: false });
    denied.access.requirePermission.mockRejectedValueOnce(new Error("forbidden"));
    await expect(denied.svc.set("u1", "app1", true)).rejects.toThrow("forbidden");
    expect(denied.git.commitChecks).not.toHaveBeenCalled();
  });

  it.each([
    ["not_git", { source: "IMAGE", gitUrl: null as unknown as string }],
    ["pinned_commit", { gitCommit: C as unknown as null }],
    ["no_github_app", { gitSourceId: null as unknown as string }],
    ["no_github_app", { gitUrl: "https://gitlab.com/acme/web.git" }],
    ["preview", { isPreview: true }],
  ])("says why it is not available: %s", async (reason, over) => {
    const t = world({ ...over, deployAfterChecks: false });
    await expect(t.svc.get("u1", "app1")).resolves.toMatchObject({ available: false, reason });
    await expect(t.svc.set("u1", "app1", true)).rejects.toMatchObject({ status: 400 });
  });

  it("turning it off drops the held push without deploying it", async () => {
    const t = world();
    await t.push(A);
    await expect(t.svc.set("u1", "app1", false)).resolves.toMatchObject({ enabled: false, held: null });
    expect(t.deploy).not.toHaveBeenCalled();
  });

  it("shows the held push, and that Tugra stopped asking after a day", async () => {
    const t = world();
    await t.push(A);
    await expect(t.svc.get("u1", "app1")).resolves.toMatchObject({ held: { commit: A, message: "fix: it", state: "waiting" } });
    t.age(25 * 60 * 60_000);
    await expect(t.svc.get("u1", "app1")).resolves.toMatchObject({ held: { state: "expired" } });
  });

  it("is not shown to someone outside the team", async () => {
    const t = world();
    t.access.teamRole.mockResolvedValueOnce(null as unknown as string);
    await expect(t.svc.get("u9", "app1")).rejects.toMatchObject({ status: 403 });
  });
});
