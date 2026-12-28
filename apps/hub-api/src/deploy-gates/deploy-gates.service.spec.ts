import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { ReportError } from "../git-sources/commit-status/git-reporter";
import { DeployGatesService } from "./deploy-gates.service";
import { NO_GATE } from "./settings";

const NOW = new Date("2026-12-28T12:00:00Z");
const sha = "a".repeat(40);
const app = (over: object = {}) => ({ id: "a1", teamId: "t1", environmentId: "e1", name: "shop", serverId: "s1", clusterId: null, source: "GIT", gitUrl: "https://github.com/a/b", isPreview: false, deployGate: { ...NO_GATE, approval: true }, ...over });
const wait = (...codes: string[]) => ({ code: "gate", waits: codes.map((code) => ({ code, until: null })) });
const gate = (over: object = {}) => ({ deploymentId: "d1", appId: "a1", target: "t", commitSha: sha, commitState: "known", lookups: 0, lookAt: null, approvedAt: null, forcedAt: null, stopped: null, toldAt: null, createdAt: NOW, ...over });

function make(o: { app?: object; dep?: object | null; newer?: number; waiting?: unknown[]; tell?: unknown[]; count?: number; scanning?: boolean } = {}) {
  const prisma = {
    application: { findUnique: jest.fn().mockResolvedValue(app(o.app)), update: jest.fn(async (a: { data: object }) => ({ ...app(o.app), ...a.data })) },
    environment: { findUnique: jest.fn().mockResolvedValue({ name: "production", project: { id: "pr1", name: "Shop" } }) },
    testProfile: { findMany: jest.fn().mockResolvedValue([{ id: "p1", name: "unit" }]) },
    testRun: { findFirst: jest.fn().mockResolvedValue(null) },
    deployment: { findFirst: jest.fn().mockResolvedValue(o.dep ?? null), findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(o.newer ?? 0), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    appMove: { findMany: jest.fn().mockResolvedValue([{ appId: "a7" }]) },
    deploymentGate: { findMany: jest.fn(async (a: { where: { toldAt?: null } }) => ("toldAt" in a.where ? (o.tell ?? []) : (o.waiting ?? []))), updateMany: jest.fn().mockResolvedValue({ count: o.count ?? 1 }) },
    cluster: { findMany: jest.fn().mockResolvedValue([{ swarmManagerId: "m1" }]) },
  };
  Object.assign(prisma, { $transaction: (run: (tx: unknown) => unknown) => run(prisma) });
  const access = { teamRole: jest.fn().mockResolvedValue("OWNER"), requirePermission: jest.fn().mockResolvedValue(undefined), requireResourceAccess: jest.fn().mockResolvedValue(undefined) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const apps = { redriveQueuedForServer: jest.fn().mockResolvedValue(undefined), redriveQueuedClusteredForServer: jest.fn().mockResolvedValue(undefined), deployPastGate: jest.fn().mockResolvedValue(undefined) };
  const repos = { commitOf: jest.fn().mockResolvedValue(sha) };
  const notifications = { fireForEvent: jest.fn().mockResolvedValue(undefined) };
  const svc = new DeployGatesService(prisma as never, access as never, audit as never, apps as never, repos as never, notifications as never, {} as never, { enabled: async () => o.scanning ?? true } as never);
  return { svc, prisma, access, audit, apps, repos, notifications };
}

describe("settings", () => {
  it("are saved whole, written down, and what was waiting is judged again", async () => {
    const w = make();
    await w.svc.set("u1", "a1", { ...NO_GATE, testProfileId: "p1" });
    expect(w.prisma.application.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { deployGate: { ...NO_GATE, testProfileId: "p1" } } });
    expect(w.audit.log).toHaveBeenCalledWith(expect.objectContaining({ actor: "u1", action: "app.deploy_gate.update", target: "a1" }));
    expect(w.apps.redriveQueuedForServer).toHaveBeenCalledWith("s1");
    await w.svc.set("u1", "a1", NO_GATE);
    expect(w.prisma.application.update).toHaveBeenLastCalledWith({ where: { id: "a1" }, data: { deployGate: Prisma.DbNull } });
  });

  it("what is asked for now is waited for from now on; what was asked for already keeps its time", async () => {
    const restarted = async (before: object | null, after: object) => {
      const w = make({ app: { deployGate: before && { ...NO_GATE, ...before } } });
      await w.svc.set("u1", "a1", { ...NO_GATE, ...after });
      return w.prisma.deploymentGate.updateMany.mock.calls as unknown as [{ where: object; data: { createdAt: Date } }][];
    };
    const freezes = [{ repeat: "once" as const, startsAt: "2026-12-20T00:00:00.000Z", endsAt: "2027-01-05T00:00:00.000Z" }];
    for (const more of [{ approval: true }, { testProfileId: "p1" }]) {
      const calls = await restarted({ freezes }, { freezes, ...more });
      expect(calls).toEqual([[{ where: { appId: "a1", deployment: { status: "QUEUED" } }, data: { createdAt: expect.any(Date) } }]]);
    }
    expect(await restarted({ approval: true }, { approval: true, freezes })).toEqual([]);
    expect(await restarted({ approval: true, testProfileId: "p1" }, { testProfileId: "p1" })).toEqual([]);
    expect(await restarted({ approval: true }, {})).toEqual([]);
  });

  it("a profile of somebody else, tests without a repository and a preview are refused", async () => {
    const input = { ...NO_GATE, testProfileId: "p9" };
    await expect(make().svc.set("u1", "a1", input)).rejects.toThrow(BadRequestException);
    await expect(make({ app: { source: "IMAGE", gitUrl: null } }).svc.set("u1", "a1", { ...input, testProfileId: "p1" })).rejects.toThrow(/git repository/);
    await expect(make({ app: { isPreview: true } }).svc.set("u1", "a1", { ...NO_GATE, approval: true })).rejects.toThrow(/preview/);
    const w = make();
    await w.svc.get("u1", "a1");
    expect(w.prisma.testProfile.findMany.mock.calls[0][0].where).toEqual({ teamId: "t1", OR: [{ projectId: null }, { projectId: "pr1" }] });
  });

  it("a look into the image needs scanning on this instance and one image; a rule that is there already may stay", async () => {
    const scan = { from: "high" as const, onlyFixable: true, whenUnknown: "stop" as const, ignore: [] };
    const input = { ...NO_GATE, scan };
    const w = make();
    await w.svc.set("u1", "a1", input);
    expect(w.prisma.application.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { deployGate: input } });
    await expect(make({ scanning: false }).svc.set("u1", "a1", input)).rejects.toMatchObject({ response: { code: "deploy_gate_scan_off" } });
    for (const over of [{ source: "COMPOSE" }, { clusterId: "c1" }]) await expect(make({ app: over }).svc.set("u1", "a1", input)).rejects.toMatchObject({ response: { code: "deploy_gate_scan_kind" } });
    await expect(make({ scanning: false, app: { deployGate: input } }).svc.set("u1", "a1", { ...input, approval: true })).resolves.toMatchObject({ scanUnavailable: "off" });
  });

  it("need the permission to configure the app", async () => {
    const w = make();
    w.access.requirePermission.mockRejectedValue(new ForbiddenException());
    await expect(w.svc.set("u1", "a1", NO_GATE)).rejects.toThrow(ForbiddenException);
    expect(w.prisma.application.update).not.toHaveBeenCalled();
  });
});

describe("a person decides", () => {
  it("approves the commit on the screen, once", async () => {
    const w = make();
    await w.svc.approve("u1", "a1", "d1", { target: "t", commit: sha });
    expect(w.access.requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:deploy");
    expect(w.prisma.deploymentGate.updateMany).toHaveBeenCalledWith({
      where: { deploymentId: "d1", appId: "a1", approvedAt: null, target: "t", commitSha: sha, commitState: { not: "looking" }, deployment: { status: "QUEUED" } },
      data: { approvedBy: "u1", approvedAt: expect.any(Date) },
    });
    expect(w.audit.log).toHaveBeenCalledWith({ actor: "u1", action: "app.deploy.approve", target: "a1", meta: { deploymentId: "d1", commit: sha } });
    expect(w.apps.redriveQueuedForServer).toHaveBeenCalledWith("s1");

    const late = make({ count: 0 });
    await expect(late.svc.approve("u1", "a1", "d1", { target: "t", commit: sha })).rejects.toThrow(ConflictException);
    expect(late.audit.log).not.toHaveBeenCalled();
  });

  it("deploy anyway: a waiting one goes on, and what was skipped is written down", async () => {
    const w = make({ dep: { id: "d1", status: "QUEUED", waitReason: wait("tests", "freeze"), gate: gate() } });
    await w.svc.force("u1", "a1", "d1");
    expect(w.access.requirePermission.mock.calls.map((c) => c[2])).toEqual(["apps:deploy", "apps:config"]);
    expect(w.audit.log).toHaveBeenCalledWith({ actor: "u1", action: "app.deploy.gate_skipped", target: "a1", meta: { deploymentId: "d1", commit: sha, skipped: ["tests", "freeze"] } });
    expect(w.apps.deployPastGate).not.toHaveBeenCalled();
  });

  it("deploy anyway: a stopped one starts again on its commit, unless something newer was deployed", async () => {
    const dep = { id: "d1", status: "CANCELLED", noCache: true, waitReason: null, createdAt: NOW, gate: gate({ stopped: "tests_failed" }) };
    const w = make({ dep });
    await w.svc.force("u1", "a1", "d1");
    expect(w.apps.deployPastGate).toHaveBeenCalledWith("a1", "u1", "gate:d1", true, sha);
    expect(w.audit.log.mock.calls[0][0].meta.skipped).toEqual(["tests_failed"]);
    for (const over of [{ dep, newer: 1 }, { dep: { ...dep, gate: gate() } }, { dep: { ...dep, status: "SUCCESS" } }]) {
      const no = make(over);
      await expect(no.svc.force("u1", "a1", "d1")).rejects.toThrow(ConflictException);
      expect(no.apps.deployPastGate).not.toHaveBeenCalled();
    }
  });
});

describe("the tick", () => {
  const looking = (over: object = {}, a: object = {}) => ({ ...gate({ commitSha: null, commitState: "looking", ...over }), deployment: { waitReason: wait("commit", "approval"), application: app(a) } });

  it("reads the commit, keeps it for this target only, and asks the queue again", async () => {
    const w = make({ waiting: [looking()] });
    await w.svc.tick(NOW);
    expect(w.prisma.deploymentGate.updateMany).toHaveBeenCalledWith({ where: { deploymentId: "d1", target: "t", commitState: "looking" }, data: { commitSha: sha, commitState: "known", lookAt: null } });
    expect(w.apps.redriveQueuedForServer).toHaveBeenCalledTimes(2);
  });

  it("asks a server that does not answer again later, and gives up in the end; no way to ask is known at once", async () => {
    for (const [lookups, error, data] of [
      [0, new ReportError("unreachable"), { lookups: 1, lookAt: new Date(NOW.getTime() + 60_000) }],
      [1, new ReportError("rate_limited", 429, 600_000), { lookups: 2, lookAt: new Date(NOW.getTime() + 600_000) }],
      [4, new Error("socket"), { lookups: 5, commitState: "unknown", lookAt: null }],
      [0, new ReportError("refused"), { lookups: 1, commitState: "unknown", lookAt: null }],
    ] as const) {
      const w = make({ waiting: [looking({ lookups })] });
      w.repos.commitOf.mockRejectedValue(error);
      await w.svc.tick(NOW);
      expect(w.prisma.deploymentGate.updateMany.mock.calls[0][0].data).toEqual(data);
    }
  });

  it("asks nobody before its time, and not for a freeze alone", async () => {
    const w = make({ waiting: [looking({ lookAt: new Date(NOW.getTime() + 1) }), looking({}, { deployGate: { ...NO_GATE, freezes: [{ repeat: "once", startsAt: "2026-12-28T00:00:00.000Z", endsAt: "2026-12-29T00:00:00.000Z" }] } })] });
    await w.svc.tick(NOW);
    expect(w.repos.commitOf).not.toHaveBeenCalled();
  });

  it("ends a deployment whose waits were over hours ago: its server does not come back", async () => {
    const until = (h: number) => ({ code: "gate", waits: [{ code: "freeze", until: new Date(NOW.getTime() - h * 3_600_000).toISOString() }] });
    const row = (id: string, waitReason: object) => ({ ...gate({ deploymentId: id }), deployment: { waitReason, application: app() } });
    const w = make({ waiting: [row("old", until(7)), row("fresh", until(1)), row("open", until(-24))] });
    await w.svc.tick(NOW);
    expect(w.prisma.deployment.updateMany).toHaveBeenCalledTimes(1);
    expect(w.prisma.deployment.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: { in: ["old"] }, status: "QUEUED", appId: { notIn: ["a7"] } }, data: { status: "CANCELLED" } });
  });

  it("a clustered app is asked for through its manager", async () => {
    const w = make({ waiting: [looking({ commitState: "known" }, { clusterId: "c1" })] });
    await w.svc.tick(NOW);
    expect(w.apps.redriveQueuedClusteredForServer).toHaveBeenCalledWith("m1");
    expect(w.apps.redriveQueuedForServer).not.toHaveBeenCalled();
  });

  it("tells the team once: when somebody has to approve, and when a deployment was stopped", async () => {
    const row = (g: object, d: object) => ({ ...gate(g), deployment: { status: "QUEUED", waitReason: null, application: app(), ...d } });
    const w = make({ tell: [row({}, { waitReason: wait("approval") }), row({}, { waitReason: wait("commit", "approval") }), row({}, { waitReason: wait("freeze") }), row({ stopped: "tests_failed" }, { status: "CANCELLED" })] });
    await w.svc.tick(NOW);
    expect(w.notifications.fireForEvent.mock.calls.map((c) => [c[0], c[1], c[2].reason])).toEqual([["t1", "deploy_waiting", undefined], ["t1", "deploy_stopped", "tests_failed"]]);
    expect(w.audit.log).toHaveBeenCalledWith(expect.objectContaining({ actor: "system", action: "app.deploy.stopped" }));
    const other = make({ tell: [row({}, { waitReason: wait("approval") })], count: 0 });
    await other.svc.tick(NOW); // another process told them
    expect(other.notifications.fireForEvent).not.toHaveBeenCalled();
  });
});
