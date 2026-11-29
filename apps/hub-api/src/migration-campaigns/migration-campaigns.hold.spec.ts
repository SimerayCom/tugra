import { ConflictException } from "@nestjs/common";
import { Prisma, Role } from "@prisma/client";
import type { CampaignRunPlan } from "@tugra/shared";
import { MigrationCampaignsService } from "./migration-campaigns.service";
import type { RunActor } from "../migration-runs/core/run-contract";

const actor: RunActor = { userId: "u1", scopes: ["*"], channel: "session" } as RunActor;
const plan: CampaignRunPlan[] = [
  { sourceServerRef: "a", kind: "in-place", targetServerId: "s1", topology: "swap-proxy", wave: 0 },
  { sourceServerRef: "b", kind: "in-place", targetServerId: "s2", topology: "swap-proxy", wave: 1 },
];

interface Run { id: string; status: string; targetServerId: string; inPlace: boolean; dryRun: boolean; createdAt: Date; sessionId: string | null; agentServerId?: string | null; sourceTeamRef?: string | null; sourceHost?: string | null; steps: Array<{ key: string; status: string; approval: unknown }> }
let n = 0;
const run = (id: string, target: string, over: Partial<Run> = {}): Run => ({ id, status: "QUEUED", targetServerId: target, inPlace: true, dryRun: false, createdAt: new Date(Date.UTC(2026, 10, 28, 8, 0, ++n)), sessionId: "sess-1", steps: [], ...over });

function build(runs: Run[], o: { campaign?: Record<string, unknown>; sessions?: Array<{ id: string; status: string; expiresAt: Date; createdAt: Date; scopeKey?: string }>; reconnectFails?: string[]; adoptFails?: string[] } = {}) {
  const campaign: Record<string, unknown> = { id: "c1", teamId: "t1", actorId: "u1", label: "move-1", sessionId: "sess-1", status: "running", driving: true, plan, createdAt: new Date("2026-11-28T08:00:00Z"), ...o.campaign };
  const prisma = {
    migrationCampaign: {
      findUnique: jest.fn(async () => campaign),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(campaign, data)),
    },
    migrationRun: { findMany: jest.fn(async () => runs) },
    importSession: { findMany: jest.fn(async () => o.sessions ?? []) },
  };
  const access = { teamRole: jest.fn(async () => Role.OWNER), requireRole: jest.fn(async () => undefined) };
  const audit = { log: jest.fn(async () => undefined) };
  const facade = {
    abort: jest.fn(async (_a: unknown, id: string) => {
      const r = runs.find((x) => x.id === id);
      if (r) r.status = "ABORTED";
      return {};
    }),
    recreate: jest.fn(async (_a: unknown, id: string) => {
      const from = runs.find((x) => x.id === id)!;
      const made = run(`${id}-again`, from.targetServerId);
      runs.push(made);
      return { id: made.id };
    }),
    sourceSession: jest.fn(async (_a: unknown, id: string, _b?: unknown, _c?: unknown) => {
      if (o.reconnectFails?.includes(id)) throw new ConflictException("plan-changed");
      return { sessionId: "sess-2", expiresAt: new Date().toISOString() };
    }),
    adoptSession: jest.fn(async (_a: unknown, id: string, sessionId: string) => {
      if (o.adoptFails?.includes(id)) throw new ConflictException("plan-changed");
      return { sessionId, expiresAt: new Date().toISOString() };
    }),
  };
  const svc = new MigrationCampaignsService(prisma as never, access as never, audit as never, {} as never, facade as never, {} as never);
  return { svc, campaign, facade, audit };
}

describe("the campaign page says the truth about a held campaign", () => {
  it("a given-back server holds the campaign: the view names the hold, its run and its server", async () => {
    const t = build([run("r1", "s1", { status: "ABORTED" }), run("r2", "s2")]);
    const v = await t.svc.get("u1", "c1");
    expect(v.hold).toEqual({ code: "run-ended", runId: "r1", sourceServerRef: "a" });
    expect(v.standingRunIds).toEqual(["r1", "r2"]);
  });

  it("a stored start refusal is shown until the next start", async () => {
    const t = build([run("r1", "s1")], { campaign: { startRefusal: { runId: "r1", code: "consent-required", at: "2026-11-28T09:00:00.000Z", attempts: 3 } } });
    expect((await t.svc.get("u1", "c1")).startRefusal).toEqual({ runId: "r1", code: "consent-required", at: "2026-11-28T09:00:00.000Z", attempts: 3 });
  });

  it("a stored refusal is dropped once its run is no longer waiting: started or aborted by hand, or its server left on Coolify", async () => {
    const refusal = { runId: "r1", code: "server-has-live-run", at: "2026-11-28T09:00:00.000Z", attempts: 2 };
    const started = build([run("r1", "s1", { status: "RUNNING" }), run("r2", "s2")], { campaign: { startRefusal: refusal } });
    expect((await started.svc.get("u1", "c1")).startRefusal).toBeNull();
    expect(started.campaign.startRefusal).toBe(Prisma.DbNull);
    const aborted = build([run("r1", "s1", { status: "ABORTED" }), run("r2", "s2")], { campaign: { startRefusal: refusal } });
    expect((await aborted.svc.get("u1", "c1")).startRefusal).toBeNull();
    const left = build([run("r1", "s1"), run("r2", "s2")], { campaign: { startRefusal: refusal, plan: [{ ...plan[0], skipped: true }, plan[1]] } });
    expect((await left.svc.get("u1", "c1")).startRefusal).toBeNull();
  });

  it("a campaign that began with a dry run reads done once every real run completed (the promoted dry runs do not count)", async () => {
    const t = build([run("d1", "s1", { status: "DRY_RUN_DONE", dryRun: true }), run("d2", "s2", { status: "DRY_RUN_DONE", dryRun: true }), run("r1", "s1", { status: "COMPLETED" }), run("r2", "s2", { status: "COMPLETED" })]);
    const v = await t.svc.get("u1", "c1");
    expect(v.status).toBe("done");
    expect(v.standingRunIds).toEqual(["r1", "r2"]);
    expect(v.hold).toBeNull();
  });

  it("says when Tugra's read access ends, the earliest among the open runs", async () => {
    const created = new Date(Date.now() - 2 * 3_600_000);
    const t = build([run("r1", "s1", { status: "WAITING" }), run("r2", "s2")], { sessions: [{ id: "sess-1", status: "active", expiresAt: new Date(Date.now() + 3_600_000), createdAt: created }] });
    const v = await t.svc.get("u1", "c1");
    expect(v.sessionEndsAt).toBe(new Date(created.getTime() + 12 * 3_600_000).toISOString());
  });
});

describe("a held server does not stall the campaign", () => {
  it("leave <server> on Coolify: the server takes no part, the hold is gone and the next server is offered", async () => {
    const t = build([run("r1", "s1", { status: "REVERSED" }), run("r2", "s2")]);
    const v = await t.svc.leaveServer(actor, "c1", "a");
    expect(v.plan[0].skipped).toBe(true);
    expect(v.hold).toBeNull();
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "migration.campaign.leave-server", meta: expect.objectContaining({ sourceServerRef: "a", runId: "r1" }) }));
  });

  it("a server whose run is still open (failed half way) is given back first, never left behind silently", async () => {
    const t = build([run("r1", "s1", { status: "FAILED" }), run("r2", "s2")]);
    await expect(t.svc.leaveServer(actor, "c1", "a")).rejects.toThrow(/campaign-server-open/);
  });

  it("make a new run for <server>: the new run stands for the server and the campaign goes on with it", async () => {
    const t = build([run("r1", "s1", { status: "ROLLED_BACK" }), run("r2", "s2")]);
    const v = await t.svc.remakeServer(actor, "c1", "a");
    expect(t.facade.recreate).toHaveBeenCalledWith(actor, "r1");
    expect(v.standingRunIds?.[0]).toBe("r1-again");
    expect(v.hold).toBeNull();
    await expect(build([run("r1", "s1", { status: "WAITING" })]).svc.remakeServer(actor, "c1", "a")).rejects.toThrow(/run-not-recreatable/);
  });

  it("reconnect all servers rebinds every open run whose session ended, and names the ones that could not", async () => {
    const t = build([run("r1", "s1", { status: "WAITING" }), run("r2", "s2", { status: "QUEUED", sessionId: "sess-old" })], {
      sessions: [{ id: "sess-1", status: "active", expiresAt: new Date(Date.now() - 1000), createdAt: new Date() }],
      reconnectFails: ["r2"],
    });
    const r = await t.svc.reconnect(actor, "c1");
    expect(t.facade.sourceSession).toHaveBeenCalledTimes(2);
    expect(r.reconnected).toBe(1);
    expect(r.failed).toEqual([{ runId: "r2", code: "plan-changed" }]);
  });

  describe("a Coolify host keeps one secrets grant at a time, so the open runs of one host read through one shared session", () => {
    const threeOnOneHost = () => [
      run("r1", "s1", { status: "WAITING", agentServerId: "srv-x", sourceTeamRef: "tm" }),
      run("r2", "s2", { agentServerId: "srv-x", sourceTeamRef: "tm" }),
      run("r3", "s3", { agentServerId: "srv-x", sourceTeamRef: "tm" }),
    ];
    const plan3: CampaignRunPlan[] = [...plan, { sourceServerRef: "c", kind: "in-place", targetServerId: "s3", topology: "swap-proxy", wave: 2 }];
    const ended = [{ id: "sess-1", status: "active", expiresAt: new Date(Date.now() - 1000), createdAt: new Date(), scopeKey: "coolify-main" }];

    it("three open runs of one host: one new session, all three runs on it, and the campaign row carries it", async () => {
      const t = build(threeOnOneHost(), { campaign: { plan: plan3 }, sessions: ended });
      const r = await t.svc.reconnect(actor, "c1");
      expect(t.facade.sourceSession).toHaveBeenCalledTimes(1);
      expect(t.facade.sourceSession).toHaveBeenCalledWith(actor, "r1", { agent: true }, { scopeLabel: "coolify-main" });
      expect(t.facade.adoptSession.mock.calls.map((c) => [c[1], c[2]])).toEqual([["r2", "sess-2"], ["r3", "sess-2"]]);
      expect(r.reconnected).toBe(3);
      expect(r.failed).toEqual([]);
      expect(t.campaign.sessionId).toBe("sess-2");
      expect(r.sessionId).toBe("sess-2");
    });

    it("a run whose freshness check refuses keeps its old session and is named with its code; the others still move", async () => {
      const t = build(threeOnOneHost(), { campaign: { plan: plan3 }, sessions: ended, adoptFails: ["r2"] });
      const r = await t.svc.reconnect(actor, "c1");
      expect(t.facade.adoptSession).toHaveBeenCalledTimes(2);
      expect(r.reconnected).toBe(2);
      expect(r.failed).toEqual([{ runId: "r2", code: "plan-changed" }]);
    });

    it("when the first run is refused the next one connects for the group instead (nothing is left without a session)", async () => {
      const t = build(threeOnOneHost(), { campaign: { plan: plan3 }, sessions: ended, reconnectFails: ["r1"] });
      const r = await t.svc.reconnect(actor, "c1");
      expect(t.facade.sourceSession.mock.calls.map((c) => c[1])).toEqual(["r1", "r2"]);
      expect(t.facade.adoptSession.mock.calls.map((c) => [c[1], c[2]])).toEqual([["r3", "sess-2"]]);
      expect(r.reconnected).toBe(2);
      expect(r.failed).toEqual([{ runId: "r1", code: "plan-changed" }]);
    });

    it("runs of another host or another Coolify team do not share the session", async () => {
      const t = build([run("r1", "s1", { agentServerId: "srv-x", sourceTeamRef: "tm" }), run("r2", "s2", { agentServerId: "srv-y", sourceTeamRef: "tm" }), run("r3", "s3", { agentServerId: "srv-x", sourceTeamRef: "other" })], { campaign: { plan: plan3 }, sessions: ended });
      await t.svc.reconnect(actor, "c1");
      expect(t.facade.sourceSession).toHaveBeenCalledTimes(3);
      expect(t.facade.adoptSession).not.toHaveBeenCalled();
    });

    it("each host keeps the scope label of its own sessions: one host's label is never handed to another's", async () => {
      const gone = new Date(Date.now() - 1000);
      const sessions = [
        { id: "sess-a", status: "active", expiresAt: gone, createdAt: new Date(), scopeKey: "label-x" },
        { id: "sess-b", status: "active", expiresAt: gone, createdAt: new Date(), scopeKey: "label-y" },
      ];
      const t = build([run("r1", "s1", { sessionId: "sess-a", agentServerId: "srv-x", sourceTeamRef: "tm" }), run("r2", "s2", { sessionId: "sess-b", agentServerId: "srv-y", sourceTeamRef: "tm" })], { campaign: { sessionId: "sess-a" }, sessions });
      await t.svc.reconnect(actor, "c1");
      expect(t.facade.sourceSession.mock.calls.map((c) => [c[1], c[3]])).toEqual([["r1", { scopeLabel: "label-x" }], ["r2", { scopeLabel: "label-y" }]]);
    });

    it("a host that already has a live shared session: its runs whose session ended join that one, nothing new is connected (a second session would split the consent again)", async () => {
      const live = [...ended, { id: "sess-live", status: "active", expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date() }];
      const t = build([run("r1", "s1", { status: "WAITING", sessionId: "sess-live", agentServerId: "srv-x", sourceTeamRef: "tm" }), run("r2", "s2", { agentServerId: "srv-x", sourceTeamRef: "tm" }), run("r3", "s3", { agentServerId: "srv-x", sourceTeamRef: "tm" })], { campaign: { plan: plan3, sessionId: "sess-live" }, sessions: live });
      const r = await t.svc.reconnect(actor, "c1");
      expect(t.facade.sourceSession).not.toHaveBeenCalled();
      expect(t.facade.adoptSession.mock.calls.map((c) => [c[1], c[2]])).toEqual([["r2", "sess-live"], ["r3", "sess-live"]]);
      expect(r.reconnected).toBe(2);
    });

    it("runs whose sessions all live are left alone", async () => {
      const live = [{ id: "sess-live", status: "active", expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date() }];
      const t = build([run("r1", "s1", { status: "WAITING", sessionId: "sess-live", agentServerId: "srv-x", sourceTeamRef: "tm" }), run("r2", "s2", { sessionId: "sess-live", agentServerId: "srv-x", sourceTeamRef: "tm" })], { sessions: live });
      const r = await t.svc.reconnect(actor, "c1");
      expect(t.facade.sourceSession).not.toHaveBeenCalled();
      expect(t.facade.adoptSession).not.toHaveBeenCalled();
      expect(r.reconnected).toBe(0);
    });
  });
});
