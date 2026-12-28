import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { onIdleServer } from "../common/idle-server-fixture";
import { CleanupRunnerService } from "./cleanup-runner.service";
import { CleanupService } from "./cleanup.service";

const AT = "2026-12-24T10:00:00.000Z";
const pending = { preparedAt: AT, items: [{ kind: "images", count: 1, bytes: 10 }], totalBytes: 10, cacheKeepGb: 10, journalKeepMb: 500 };

function make(over: Record<string, unknown> = {}) {
  const server = { id: "s1", name: "node-1", teamId: "t1", cleanupVolumes: false, cleanupAskFirst: true, cleanupPending: null, bulkProtected: false, ...over };
  const prisma = {
    server: { findUnique: jest.fn().mockResolvedValue(server), update: jest.fn().mockResolvedValue(server), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    deployment: { count: jest.fn().mockResolvedValue(0) },
  };
  const audit = { log: jest.fn() };
  const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
  const agentWs = { sendCommand, supportsOp: () => false, isOnline: jest.fn().mockReturnValue(true) };
  const fireForEvent = jest.fn().mockResolvedValue(undefined);
  const runner = new CleanupRunnerService(onIdleServer(prisma) as never, audit as never, agentWs as never, { fireForEvent } as never);
  const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue("MEMBER") };
  const service = new CleanupService(prisma as never, access as never, audit as never, runner, {} as never, agentWs as never);
  const removing = () => sendCommand.mock.calls.filter((c) => /prune|vacuum/.test(String(c[1])));
  return { runner, service, prisma, sendCommand, removing, access, agentWs, audit, fireForEvent };
}

describe('cleanup in "ask first" mode', () => {
  it.each(["scheduler", "threshold"])("the %s run removes nothing and leaves a preview to approve", async (actor) => {
    const { runner, prisma, removing, sendCommand } = make();
    const r = await runner.runCleanup("s1", actor);
    expect(r).toEqual({ ok: true, reclaimed: "", output: "skipped: waiting for approval" });
    expect(sendCommand).toHaveBeenCalled();
    expect(removing()).toEqual([]);
    expect(prisma.server.updateMany).toHaveBeenCalledWith({ where: { id: "s1", cleanupAskFirst: true }, data: { cleanupPending: expect.objectContaining({ items: expect.any(Array) }) } });
    expect(prisma.server.update).not.toHaveBeenCalled();
  });

  it("a protected server gets no preview, and an unreadable server removes nothing", async () => {
    const guarded = make({ bulkProtected: true });
    await guarded.runner.runCleanup("s1", "scheduler");
    expect(guarded.sendCommand).not.toHaveBeenCalled();
    const broken = make();
    broken.sendCommand.mockRejectedValue(new Error("offline"));
    expect((await broken.runner.runCleanup("s1", "scheduler")).ok).toBe(false);
    expect(broken.prisma.server.updateMany).not.toHaveBeenCalled();
    expect(broken.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "server.cleanup", meta: expect.objectContaining({ ok: false }) }));
    expect(broken.fireForEvent).toHaveBeenCalledWith("t1", "docker_cleanup_failed", expect.objectContaining({ serverId: "s1" }));
  });

  it("automatic mode and a manual cleanup still remove", async () => {
    for (const [askFirst, actor] of [[false, "scheduler"], [true, "u1"]] as const) {
      const { runner, removing } = make({ cleanupAskFirst: askFirst });
      await runner.runCleanup("s1", actor);
      expect(removing().length).toBeGreaterThan(0);
    }
  });

  it("says when the last automatic cleanup was put off, and why", async () => {
    const at = new Date("2026-12-28T03:00:00.000Z");
    expect(await make({ cleanupDeferredAt: at, cleanupDeferredReason: "busy" }).service.state("u1", "s1")).toMatchObject({ deferred: { at: at.toISOString(), reason: "busy" } });
  });

  it("an approval on a server where a deploy runs is refused and still waits", async () => {
    for (const [count, error] of [[async () => 1, ConflictException], [async () => Promise.reject(new Error("db")), ServiceUnavailableException]] as const) {
      const { service, prisma, removing } = make({ cleanupPending: pending });
      prisma.deployment.count.mockImplementation(count as never);
      await expect(service.approve("u1", "s1", AT)).rejects.toBeInstanceOf(error);
      await expect(service.prepareRun("u1", "s1", AT)).rejects.toBeInstanceOf(error);
      expect(prisma.server.updateMany).not.toHaveBeenCalled(); // the approval was not used up
      expect(removing()).toEqual([]);
    }
  });

  it("approval runs the cleanup once, only for the preview that was seen", async () => {
    const { service, prisma, removing } = make({ cleanupPending: pending });
    await service.approve("u1", "s1", AT);
    expect(prisma.server.updateMany).toHaveBeenCalledWith({
      where: { id: "s1", cleanupAskFirst: true, bulkProtected: false, cleanupPending: { path: ["preparedAt"], equals: AT } },
      data: { cleanupPending: Prisma.DbNull },
    });
    expect(removing().length).toBeGreaterThan(0);

    const stale = make({ cleanupPending: pending });
    stale.prisma.server.updateMany.mockResolvedValue({ count: 0 });
    await expect(stale.service.approve("u1", "s1", AT)).rejects.toThrow(ConflictException);
    expect(stale.sendCommand).not.toHaveBeenCalled();
  });

  it("approval and dismissal need the permission; an offline agent keeps the preview", async () => {
    const denied = make({ cleanupPending: pending });
    denied.access.requirePermission.mockRejectedValue(new ForbiddenException("no"));
    await expect(denied.service.approve("u2", "s1", AT)).rejects.toThrow(ForbiddenException);
    await expect(denied.service.dismiss("u2", "s1")).rejects.toThrow(ForbiddenException);
    expect(denied.prisma.server.updateMany).not.toHaveBeenCalled();
    const offline = make({ cleanupPending: pending });
    offline.agentWs.isOnline.mockReturnValue(false);
    await expect(offline.service.approve("u1", "s1", AT)).rejects.toThrow(ServiceUnavailableException);
    expect(offline.prisma.server.updateMany).not.toHaveBeenCalled();
  });

  it("dismissing drops the preview and removes nothing; the state shows what waits", async () => {
    const { service, prisma, sendCommand } = make({ cleanupPending: pending });
    expect(await service.state("u1", "s1")).toEqual({ askFirst: true, waiting: pending, deferred: null });
    await service.dismiss("u1", "s1");
    expect(prisma.server.update).toHaveBeenCalledWith({ where: { id: "s1" }, data: { cleanupPending: Prisma.DbNull } });
    expect(sendCommand).not.toHaveBeenCalled();
    expect(await make({ cleanupPending: pending, bulkProtected: true }).service.state("u1", "s1")).toEqual({ askFirst: true, waiting: null, deferred: null });
  });

  it("a run prepared for the background removes nothing until it is started, then passes docker's output on", async () => {
    const { service, removing, sendCommand } = make({ cleanupPending: pending });
    const run = await service.prepareRun("u1", "s1", AT);
    expect(removing()).toEqual([]);
    sendCommand.mockImplementation(async (...args: unknown[]) => {
      (args[4] as ((c: string) => void) | undefined)?.("Total reclaimed space: 1GB\n");
      return { exitCode: 0, output: "Total reclaimed space: 1GB\n" };
    });
    const out = jest.fn();
    await expect(run(out)).resolves.toMatchObject({ ok: true, reclaimed: "1.0GB" });
    expect(out).toHaveBeenCalledWith("Total reclaimed space: 1GB\n");
  });

  it("a background run is refused for the same reasons as a direct one, before it starts", async () => {
    const stale = make();
    stale.prisma.server.updateMany.mockResolvedValue({ count: 0 });
    await expect(stale.service.prepareRun("u1", "s1", AT)).rejects.toThrow(ConflictException);
    const denied = make();
    denied.access.requirePermission.mockRejectedValue(new ForbiddenException("no"));
    await expect(denied.service.prepareRun("u2", "s1")).rejects.toThrow(ForbiddenException);
    expect(denied.sendCommand).not.toHaveBeenCalled();
  });
});
