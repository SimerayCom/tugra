import { onIdleServer } from "../common/idle-server-fixture";
import { CleanupRunnerService } from "./cleanup-runner.service";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { NotificationsService } from "../notifications/notifications.service";

const server = { id: "s1", name: "node-1", teamId: "t1", cleanupVolumes: false };

function make(sendCommand: jest.Mock) {
  const update = jest.fn().mockResolvedValue({});
  const prisma = {
    server: { findUnique: jest.fn().mockResolvedValue(server), update },
  } as unknown as PrismaService;
  const fireForEvent = jest.fn().mockResolvedValue(undefined);
  const svc = new CleanupRunnerService(
    onIdleServer(prisma),
    { log: jest.fn() } as unknown as AuditService,
    { sendCommand, supportsOp: () => false } as unknown as AgentWsServer,
    { fireForEvent } as unknown as NotificationsService,
  );
  return { svc, update, fireForEvent };
}

describe("CleanupRunnerService.runCleanup", () => {
  it("fires docker_cleanup_success with the reclaimed figure on exit 0 and records lastCleanupAt", async () => {
    const { svc, update, fireForEvent } = make(
      jest.fn().mockResolvedValue({ exitCode: 0, output: "Deleted Images:\nx\nTotal reclaimed space: 1.2GB" }),
    );
    await svc.runCleanup("s1");
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { lastCleanupAt: expect.any(Date) } }));
    expect(fireForEvent).toHaveBeenCalledWith(
      "t1",
      "docker_cleanup_success",
      expect.objectContaining({ serverId: "s1", serverName: "node-1", reclaimed: "1.2GB", errorTail: "" }),
    );
  });

  it("sums reclaimed space across the multi-step prune (image `Total reclaimed space` + builder `Total:`)", async () => {
    const multi = "Deleted Images:\nsha256:x\nTotal reclaimed space: 0B\nDeleted build cache objects\nID\tRECLAIMABLE\nabc\ttrue\nTotal:\t3.2GB";
    const { svc, fireForEvent } = make(jest.fn().mockResolvedValue({ exitCode: 0, output: multi }));
    await svc.runCleanup("s1");
    expect(fireForEvent).toHaveBeenCalledWith(
      "t1",
      "docker_cleanup_success",
      expect.objectContaining({ reclaimed: "3.2GB" }),
    );
  });

  it("fires docker_cleanup_failed with a scrubbed error tail on a non-zero exit and does NOT advance lastCleanupAt", async () => {
    const { svc, update, fireForEvent } = make(jest.fn().mockResolvedValue({ exitCode: 1, output: "prune failed: no space left" }));
    await svc.runCleanup("s1");
    // A failed prune leaves the previous "Last cleanup" timestamp intact.
    expect(update).not.toHaveBeenCalled();
    expect(fireForEvent).toHaveBeenCalledWith(
      "t1",
      "docker_cleanup_failed",
      expect.objectContaining({ serverName: "node-1", reclaimed: "", errorTail: expect.stringContaining("no space left") }),
    );
  });

  it("fires docker_cleanup_failed when the agent command throws (transport error) and does NOT advance lastCleanupAt", async () => {
    const { svc, update, fireForEvent } = make(jest.fn().mockRejectedValue(new Error("agent offline")));
    await svc.runCleanup("s1");
    expect(update).not.toHaveBeenCalled();
    expect(fireForEvent).toHaveBeenCalledWith(
      "t1",
      "docker_cleanup_failed",
      expect.objectContaining({ errorTail: expect.stringContaining("agent offline") }),
    );
  });

  it("returns {ok,reclaimed,output} so Clean now can show success vs failure (not a bare string)", async () => {
    const good = await make(jest.fn().mockResolvedValue({ exitCode: 0, output: "Total reclaimed space: 1.2GB" })).svc.runCleanup("s1");
    expect(good).toEqual({ ok: true, reclaimed: "1.2GB", output: "Total reclaimed space: 1.2GB" });
    const bad = await make(jest.fn().mockResolvedValue({ exitCode: 1, output: "prune failed: no space left" })).svc.runCleanup("s1");
    expect(bad.ok).toBe(false);
    expect(bad.reclaimed).toBe("");
    expect(bad.output).toContain("no space left");
  });

  it("scheduled: SKIPS while a deploy is running on this server (as run OR build target)", async () => {
    const send = jest.fn().mockResolvedValue({ exitCode: 0, output: "Total reclaimed space: 1GB" });
    const update = jest.fn().mockResolvedValue({});
    const count = jest.fn().mockResolvedValue(1);
    const log = jest.fn();
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue(server), update },
      deployment: { count },
    } as unknown as PrismaService;
    const svc = new CleanupRunnerService(onIdleServer(prisma), { log } as unknown as AuditService, { sendCommand: send, supportsOp: () => false } as unknown as AgentWsServer, { fireForEvent: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService);
    const out = await svc.runCleanup("s1", "scheduler", { respectThreshold: true });
    expect(send).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(out).toEqual({ ok: true, reclaimed: "", output: expect.stringMatching(/skipped.*deploy/i), deferred: "busy" });
    expect(count).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "RUNNING" }) }));
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ skipped: true, reason: "deploy_running" }) }));
  });

  it("scheduled: RUNS when no deploy is active, and records the run in the audit meta", async () => {
    const send = jest.fn().mockResolvedValue({ exitCode: 0, output: "Total reclaimed space: 2GB" });
    const log = jest.fn();
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue(server), update: jest.fn().mockResolvedValue({}) },
      deployment: { count: jest.fn().mockResolvedValue(0) },
    } as unknown as PrismaService;
    const svc = new CleanupRunnerService(onIdleServer(prisma), { log } as unknown as AuditService, { sendCommand: send, supportsOp: () => false } as unknown as AgentWsServer, { fireForEvent: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService);
    await svc.runCleanup("s1", "scheduler");
    expect(send).toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ ok: true, skipped: false, reclaimed: "2.0GB" }) }));
  });

  // --- disk-usage threshold gate (scheduled runs only) ---
  function makeThreshold(thresholdPct: number | null, metric: { diskUsed: bigint; diskTotal: bigint } | null) {
    const send = jest.fn().mockResolvedValue({ exitCode: 0, output: "Total reclaimed space: 1GB" });
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue({ ...server, cleanupThresholdPct: thresholdPct }), update: jest.fn().mockResolvedValue({}) },
      metric: { findFirst: jest.fn().mockResolvedValue(metric) },
    } as unknown as PrismaService;
    const svc = new CleanupRunnerService(onIdleServer(prisma), { log: jest.fn() } as unknown as AuditService, { sendCommand: send, supportsOp: () => false } as unknown as AgentWsServer, { fireForEvent: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService);
    return { svc, send };
  }

  it("scheduled: SKIPS the prune when disk usage is below the threshold", async () => {
    const { svc, send } = makeThreshold(80, { diskUsed: 50n, diskTotal: 100n }); // 50%
    const out = await svc.runCleanup("s1", "scheduler", { respectThreshold: true });
    expect(send).not.toHaveBeenCalled();
    expect(out.output).toMatch(/skipped.*below threshold 80%/i);
  });

  it("scheduled: RUNS the prune when disk usage is at/above the threshold", async () => {
    const { svc, send } = makeThreshold(80, { diskUsed: 90n, diskTotal: 100n }); // 90%
    await svc.runCleanup("s1", "scheduler", { respectThreshold: true });
    expect(send).toHaveBeenCalled();
  });

  it("scheduled: RUNS when disk usage is unknown (no metric yet) — never skips on uncertainty", async () => {
    const { svc, send } = makeThreshold(80, null);
    await svc.runCleanup("s1", "scheduler", { respectThreshold: true });
    expect(send).toHaveBeenCalled();
  });

  it("manual (respectThreshold off): ignores the threshold and always prunes", async () => {
    const { svc, send } = makeThreshold(80, { diskUsed: 10n, diskTotal: 100n }); // 10%
    await svc.runCleanup("s1", "u1");
    expect(send).toHaveBeenCalled();
  });
});

describe("CleanupRunnerService: a protected server", () => {
  it("is not cleaned by the scheduler, but a manual Clean now still runs", async () => {
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "Total reclaimed space: 1GB" });
    const { svc } = make(sendCommand);
    (svc as unknown as { prisma: { server: { findUnique: jest.Mock } } }).prisma.server.findUnique.mockResolvedValue({ ...server, bulkProtected: true });
    const auto = await svc.runCleanup("s1");
    expect(auto).toMatchObject({ ok: true, output: "skipped: this server is protected from automatic cleanup" });
    expect(await svc.runCleanup("s1", "threshold")).toMatchObject({ output: "skipped: this server is protected from automatic cleanup" });
    expect(sendCommand).not.toHaveBeenCalled();
    await svc.runCleanup("s1", "u1");
    expect(sendCommand).toHaveBeenCalled();
  });
});

describe("CleanupRunnerService: a server's own limits", () => {
  it("prunes the build cache down to the server's limit and trims its journal to its own size", async () => {
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "Total reclaimed space: 1GB" });
    const { svc } = make(sendCommand);
    (svc as unknown as { prisma: { server: { findUnique: jest.Mock } } }).prisma.server.findUnique.mockResolvedValue({ ...server, cleanupCacheKeepGb: 40, cleanupJournalKeepMb: 1500 });
    await svc.runCleanup("s1", "u1");
    const sent = sendCommand.mock.calls.map((c) => String(c[1])).join("\n");
    expect(sent).toContain("--keep-storage 40GB");
  });
});

describe("CleanupRunnerService: an agent with the operation catalog (protocol v3)", () => {
  it("asks it for cleanup.prune with the server's choices instead of sending the script; an older agent still gets the signed script", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue({ ...server, cleanupVolumes: true, cleanupCacheKeepGb: 25 }), update } } as unknown as PrismaService;
    const sendOp = jest.fn().mockResolvedValue({ exitCode: 0, output: "Total reclaimed space: 2GB" });
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
    const svc = new CleanupRunnerService(
      onIdleServer(prisma),
      { log: jest.fn() } as unknown as AuditService,
      { sendCommand, sendOp, supportsOp: (_s: string, op: string) => op === "cleanup.prune" } as unknown as AgentWsServer,
      { fireForEvent: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
    );
    const r = await svc.runCleanup("s1", "u1");
    expect(r.ok).toBe(true);
    expect(sendOp).toHaveBeenCalledWith("s1", "cleanup.prune", { volumes: "false", retentionHours: "168", cacheKeepGb: "25" }, "cleanup", expect.any(Number));
    // the prune itself never went as a script (only the journal trim, which stays a host command)
    expect(sendCommand.mock.calls.every((c) => !String(c[1]).includes("docker builder prune"))).toBe(true);
  });
});

describe("CleanupRunnerService: the journal trim through the catalog", () => {
  it("an agent with host.journal-vacuum is asked by name with the server's limit; no script goes", async () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = { server: { findUnique: jest.fn().mockResolvedValue({ ...server, cleanupJournalKeepMb: 800 }), update } } as unknown as PrismaService;
    const sendOp = jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
    const sendCommand = jest.fn();
    const svc = new CleanupRunnerService(
      onIdleServer(prisma),
      { log: jest.fn() } as unknown as AuditService,
      { sendCommand, sendOp, supportsOp: () => true } as unknown as AgentWsServer,
      { fireForEvent: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
    );
    await svc.runCleanup("s1", "u1");
    expect(sendOp).toHaveBeenCalledWith("s1", "host.journal-vacuum", { keepMb: "800" }, "cleanup", 60_000);
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it("the preview asks an agent that carries both reads by name; its volumes are asked for where they may go, and no script goes", async () => {
    const sendOp = jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
    const sendCommand = jest.fn();
    const svc = new CleanupRunnerService(
      {} as unknown as PrismaService,
      { log: jest.fn() } as unknown as AuditService,
      { sendCommand, sendOp, supportsOp: () => true, agentSupports: () => true } as unknown as AgentWsServer,
      { fireForEvent: jest.fn() } as unknown as NotificationsService,
    );
    const limits = { id: "s1", cleanupCacheKeepGb: null, cleanupJournalKeepMb: null };
    await svc.preview({ ...limits, cleanupVolumes: true });
    await svc.preview({ ...limits, cleanupVolumes: false });
    expect(sendOp.mock.calls.map((c) => c[1])).toEqual(["cleanup.preview", "cleanup.journal-usage", "cleanup.volumes", "cleanup.preview", "cleanup.journal-usage"]);
    expect(sendCommand).not.toHaveBeenCalled();
  });
});

describe("CleanupRunnerService: a server where something runs, or that cannot be read", () => {
  const setup = (o: { count?: jest.Mock; warm?: object[]; moves?: object[]; projects?: object[]; held?: boolean; stored?: Record<string, unknown> } = {}) => {
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "Total reclaimed space: 1GB" });
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const update = jest.fn().mockResolvedValue({});
    const log = jest.fn();
    const sql: string[] = [];
    const prisma = onIdleServer({
      server: { findUnique: jest.fn().mockResolvedValue({ ...server, ...o.stored }), update, updateMany },
      deployment: { count: o.count ?? jest.fn().mockResolvedValue(0) },
      appMove: { findMany: jest.fn(async (q: { where: { phase?: string } }) => (q.where.phase === "PRECHECK" ? o.moves : o.warm) ?? []) },
      projectMove: { findMany: jest.fn(async () => o.projects ?? []) },
      $queryRaw: async () => [{ held: o.held ?? null }],
      $executeRaw: async (q: TemplateStringsArray) => (sql.push(q.join("?")), 1),
    });
    const svc = new CleanupRunnerService(prisma as never, { log } as unknown as AuditService, { sendCommand, supportsOp: () => false } as unknown as AgentWsServer, { fireForEvent: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService);
    return { svc, sendCommand, updateMany, update, log, sql, prisma };
  };
  const move = (plan: object = {}, hoursAgo = 0) => ({ plan, heartbeatAt: new Date(Date.now() - hoursAgo * 3_600_000) });
  const running = { warmBuild: { state: "running", at: new Date().toISOString() } };
  const cases: [string, Parameters<typeof setup>[0], "busy" | "unknown", number][] = [
    ["a deploy runs or builds there", { count: jest.fn().mockResolvedValue(1) }, "busy", 409],
    ["the build after a move runs there", { warm: [running] }, "busy", 409],
    ["a move makes the app's image there before the app stops", { moves: [move({ cheap: false })] }, "busy", 409],
    ["a project move makes the images of its apps there", { projects: [move()] }, "busy", 409],
    ["another cleanup holds it", { held: true }, "busy", 409],
    ["the running deploys cannot be counted", { count: jest.fn().mockRejectedValue(new Error("db")) }, "unknown", 503],
  ];

  it.each(cases)("%s: the schedule and the disk trigger put it off, a person is told; nothing is removed", async (_n, o, block, status) => {
    for (const actor of ["scheduler", "threshold"]) {
      const t = setup(o);
      expect(await t.svc.runCleanup("s1", actor)).toMatchObject({ ok: true, deferred: block });
      expect(t.sendCommand).not.toHaveBeenCalled();
      expect(t.updateMany).toHaveBeenCalledWith({ where: { id: "s1" }, data: { cleanupDeferredAt: expect.any(Date), cleanupDeferredReason: block } });
    }
    const manual = setup(o);
    await expect(manual.svc.runCleanup("s1", "u1")).rejects.toMatchObject({ status });
    expect(manual.sendCommand).not.toHaveBeenCalled();
  });

  it("a build after a move that says it runs since yesterday was left behind and holds up nothing", async () => {
    const t = setup({ warm: [{ warmBuild: { state: "running", at: new Date(Date.now() - 24 * 3_600_000).toISOString() } }] });
    expect(await t.svc.runCleanup("s1")).toMatchObject({ ok: true, reclaimed: "1.0GB" });
  });

  it("a move holds up nothing once its image is there, when it has none to make, or when its hub went away", async () => {
    const done = [{ moves: [move({ imageReadyAt: new Date().toISOString() })] }, { moves: [move({ cheap: true })] }, { moves: [move({}, 24)] }, { moves: [{ plan: {}, heartbeatAt: null }] }, { projects: [move({ prebuilt: true })] }, { projects: [move({}, 24)] }];
    for (const o of done) expect(await setup(o).svc.runCleanup("s1")).toMatchObject({ ok: true, reclaimed: "1.0GB" });
  });

  it("the moves that count: to the server, and from it, since a small new server has the old one build", async () => {
    const t = setup();
    await t.svc.runCleanup("s1");
    const OR = [{ sourceServerId: "s1" }, { targetServerId: "s1" }];
    const p = t.prisma as unknown as { appMove: { findMany: jest.Mock }; projectMove: { findMany: jest.Mock } };
    expect(p.appMove.findMany.mock.calls.map((c) => c[0].where)).toContainEqual({ phase: "PRECHECK", OR });
    expect(p.projectMove.findMany.mock.calls[0][0].where).toEqual({ phase: "MOVING", OR });
  });

  it("the deploys that count: run there, build there, or are built by a swarm manager there", async () => {
    const count = jest.fn().mockResolvedValue(0);
    await setup({ count }).svc.runCleanup("s1");
    expect(count.mock.calls[0][0].where.application.OR).toEqual([{ serverId: "s1" }, { buildServerId: "s1" }, { cluster: { servers: { some: { id: "s1", swarmRole: "MANAGER" } } } }]);
  });

  it("the server is held before anything is sent and let go at the end, also of a cleanup that fails; one put off before is forgotten", async () => {
    const t = setup({ stored: { cleanupDeferredAt: new Date(), cleanupDeferredReason: "busy" } });
    t.sendCommand.mockImplementationOnce(async () => {
      expect(t.sql.at(-1)).toContain('"cleanupHoldUntil" =');
      return { exitCode: 0, output: "Total reclaimed space: 1GB" };
    });
    await t.svc.runCleanup("s1");
    expect(t.sql.at(-1)).toContain('"cleanupHoldBy" = NULL');
    expect(t.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ cleanupDeferredAt: null }) }));
    const bad = setup();
    bad.sendCommand.mockRejectedValue(new Error("offline"));
    await bad.svc.runCleanup("s1");
    expect(bad.sql.at(-1)).toContain('"cleanupHoldBy" = NULL');
  });

  it("a cleanup that is put off again and again is recorded once", async () => {
    const t = setup({ held: true, stored: { cleanupDeferredAt: new Date(), cleanupDeferredReason: "busy" } });
    await t.svc.runCleanup("s1", "threshold");
    expect(t.log).not.toHaveBeenCalled();
  });
});
