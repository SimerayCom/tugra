import { BadRequestException, ConflictException } from "@nestjs/common";
import { HubBackupService } from "./hub-backup.service";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { BackupRunnerService } from "../backups/backup-runner.service";
import { HubBackupRunnerService } from "./hub-backup-runner.service";
import { HubBackupSchedulerService } from "./hub-backup-scheduler.service";

const LOCAL = { id: "s-local", teamId: "t1", capabilities: ["backup"] };

function make(over: { local?: unknown; dest?: unknown } = {}) {
  const upsert = jest.fn().mockResolvedValue({ id: "singleton", enabled: true, intervalHours: 24, retention: 7, destinationId: null });
  const prisma = {
    hubBackupConfig: { findUnique: jest.fn().mockResolvedValue(null), upsert },
    hubBackup: { findMany: jest.fn().mockResolvedValue([]) },
    backupDestination: { findUnique: jest.fn().mockResolvedValue("dest" in over ? over.dest : { id: "d1", teamId: "t1" }) },
  } as unknown as PrismaService;
  const audit = { log: jest.fn() } as unknown as AuditService;
  const agentWs = { sendCommand: jest.fn() } as unknown as AgentWsServer;
  const runner = { localServer: jest.fn().mockResolvedValue("local" in over ? over.local : LOCAL) } as unknown as HubBackupRunnerService;
  const apply = jest.fn().mockResolvedValue(undefined);
  const scheduler = { apply } as unknown as HubBackupSchedulerService;
  const backups = { destinationSpecById: jest.fn() } as unknown as BackupRunnerService;
  return { svc: new HubBackupService(prisma, audit, agentWs, runner, scheduler, backups, { list: jest.fn().mockResolvedValue([]) } as never, { get: jest.fn() } as never), upsert, apply, prisma, agentWs, backups };
}

describe("HubBackupService.get offBox", () => {
  const view = async (dest: unknown) => {
    const t = make({ dest });
    const prisma = (t.svc as unknown as { prisma: { hubBackupConfig: { findUnique: jest.Mock } } }).prisma;
    prisma.hubBackupConfig.findUnique.mockResolvedValue({ id: "singleton", destinationId: "d1" });
    (t.svc as unknown as { deadman: { get: jest.Mock } }).deadman.get.mockResolvedValue({});
    return t.svc.get();
  };
  it("is off-box only for an S3 destination, never for the same disk", async () => {
    expect((await view({ type: "S3" })).offBox).toBe(true);
    expect((await view({ type: "LOCAL" })).offBox).toBe(false);
    expect((await view(null)).offBox).toBe(false);
  });
});

describe("HubBackupService.update", () => {
  it("upserts the config and re-applies the schedule", async () => {
    const { svc, upsert, apply } = make();
    await svc.update("u1", { enabled: true, intervalHours: 12, retention: 5, destinationId: null });
    expect(upsert).toHaveBeenCalled();
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
  });

  it("409s when there is no local server", async () => {
    const { svc } = make({ local: null });
    await expect(svc.update("u1", { enabled: true, intervalHours: 24, retention: 7 })).rejects.toBeInstanceOf(ConflictException);
  });

  it("409s when the local agent lacks the backup capability", async () => {
    const { svc } = make({ local: { ...LOCAL, capabilities: ["deploy"] } });
    await expect(svc.update("u1", { enabled: true, intervalHours: 24, retention: 7 })).rejects.toBeInstanceOf(ConflictException);
  });

  it("400s when the destination belongs to another team", async () => {
    const { svc } = make({ dest: { id: "d1", teamId: "OTHER" } });
    await expect(svc.update("u1", { enabled: true, intervalHours: 24, retention: 7, destinationId: "d1" })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("400s when the destination does not exist", async () => {
    const { svc } = make({ dest: null });
    await expect(svc.update("u1", { enabled: true, intervalHours: 24, retention: 7, destinationId: "d1" })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe("HubBackupService.deleteItem", () => {
  const row = { id: "hb1", filename: "hub-1.tar.gz", destinationId: "d1" };
  function withRow() {
    const t = make();
    (t.prisma.hubBackup as unknown as Record<string, jest.Mock>).findUnique = jest.fn().mockResolvedValue(row);
    (t.prisma.hubBackup as unknown as Record<string, jest.Mock>).delete = jest.fn().mockResolvedValue({});
    (t.backups.destinationSpecById as jest.Mock).mockResolvedValue({ type: "S3", s3: { endpoint: "https://s3.example.test", bucket: "b", region: "r", accessKey: "a", secretKey: "s", prefix: "" }, encryption: { enabled: false, key: "" } });
    return t;
  }
  it("a refusal from an agent too old to carry the S3 credentials propagates and the catalog row stays", async () => {
    const { AgentUpdateRequiredException } = jest.requireActual("../agent-gateway/agent-offline.exception") as typeof import("../agent-gateway/agent-offline.exception");
    const t = withRow();
    (t.agentWs.sendCommand as jest.Mock).mockRejectedValue(new AgentUpdateRequiredException());
    await expect(t.svc.deleteItem("u1", "hb1")).rejects.toBeInstanceOf(AgentUpdateRequiredException);
    expect((t.prisma.hubBackup as unknown as Record<string, jest.Mock>).delete).not.toHaveBeenCalled();
  });
  it("an unreachable agent still lets the row go (best-effort, as before)", async () => {
    const t = withRow();
    (t.agentWs.sendCommand as jest.Mock).mockRejectedValue(new Error("agent offline"));
    await t.svc.deleteItem("u1", "hb1");
    expect((t.prisma.hubBackup as unknown as Record<string, jest.Mock>).delete).toHaveBeenCalledWith({ where: { id: "hb1" } });
  });
});
