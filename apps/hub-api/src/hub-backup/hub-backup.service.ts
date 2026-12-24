import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { HubBackup } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentUpdateRequiredException } from "../agent-gateway/agent-offline.exception";
import { BackupRunnerService } from "../backups/backup-runner.service";
import { buildDeleteBackupScript, buildDestinationTestScript, scrubRunOutput } from "../backups/backup-script";
import { destinationSecrets, isOffServerType } from "../backups/destination";
import { sftpTestScript } from "../backups/sftp-script";
import { HUB_NS } from "./hub-backup-script";
import { HubBackupRunnerService } from "./hub-backup-runner.service";
import { HubBackupSchedulerService } from "./hub-backup-scheduler.service";
import { HubRestoreDrillService, DRILL_OVERDUE_DAYS, type HubDrillItem } from "./hub-restore-drill.service";
import { HubDeadmanService, type HubDeadmanView } from "./hub-deadman.service";
import type { HubBackupConfigInput } from "./dto";

export interface HubBackupView {
  enabled: boolean;
  intervalHours: number;
  cron: string | null;
  retention: number;
  retentionDays: number | null;
  maxSizeGb: number | null;
  destinationId: string | null;
  /** The optional third copy's destination. */
  extraDestinationId: string | null;
  /** True when a backup destination is set that is not this server's own disk. */
  offBox: boolean;
  drillEnabled: boolean;
  /** The newest restore drill, and whether the monthly drill is overdue (never ran, or older than the schedule allows). */
  drill: { last: HubDrillItem | null; overdue: boolean };
  deadman: HubDeadmanView;
  last: { status: string; at: string | null; sizeBytes: string | null } | null;
  items: HubBackupItem[];
}
export interface HubBackupItem {
  id: string;
  status: string;
  filename: string;
  sizeBytes: string | null;
  errorTail: string | null;
  createdAt: string;
  completedAt: string | null;
}

@Injectable()
export class HubBackupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly runner: HubBackupRunnerService,
    private readonly scheduler: HubBackupSchedulerService,
    private readonly backups: BackupRunnerService,
    private readonly drills: HubRestoreDrillService,
    private readonly deadman: HubDeadmanService,
  ) {}

  /** Resolve the local server, asserting it exists AND has the backup capability. */
  private async requireLocal() {
    const local = await this.runner.localServer();
    if (!local) throw new ConflictException("no local agent: the hub backup needs the 'This machine' server");
    if (!local.capabilities.includes("backup")) throw new ConflictException("the local agent is not granted the 'backup' capability");
    return local;
  }

  async get(): Promise<HubBackupView> {
    const cfg = await this.prisma.hubBackupConfig.findUnique({ where: { id: "singleton" } });
    const items = await this.prisma.hubBackup.findMany({ orderBy: { createdAt: "desc" }, take: 50 });
    const latest = items[0] ?? null;
    const [lastDrill] = await this.drills.list();
    const dest = cfg?.destinationId ? await this.prisma.backupDestination.findUnique({ where: { id: cfg.destinationId }, select: { type: true } }) : null;
    const drillEnabled = cfg?.drillEnabled ?? true;
    const overdue = drillEnabled && !!latest && (!lastDrill || Date.now() - new Date(lastDrill.createdAt).getTime() > DRILL_OVERDUE_DAYS * 86_400_000);
    return {
      enabled: cfg?.enabled ?? false,
      intervalHours: cfg?.intervalHours ?? 24,
      cron: cfg?.cron ?? null,
      retention: cfg?.retention ?? 7,
      retentionDays: cfg?.retentionDays ?? null,
      maxSizeGb: cfg?.maxSizeGb ?? null,
      destinationId: cfg?.destinationId ?? null,
      extraDestinationId: cfg?.extraDestinationId ?? null,
      // off-box = an S3-compatible or SFTP destination; a LOCAL destination is the same disk
      offBox: isOffServerType(dest?.type),
      drillEnabled,
      drill: { last: lastDrill ?? null, overdue },
      deadman: await this.deadman.get(),
      last: latest ? { status: latest.status, at: (latest.completedAt ?? latest.createdAt).toISOString(), sizeBytes: latest.sizeBytes != null ? latest.sizeBytes.toString() : null } : null,
      items: items.map((b) => this.item(b)),
    };
  }

  async update(userId: string, input: HubBackupConfigInput): Promise<HubBackupView> {
    const local = await this.requireLocal();
    if (input.destinationId) {
      const dest = await this.prisma.backupDestination.findUnique({ where: { id: input.destinationId } });
      if (!dest || dest.teamId !== local.teamId) throw new BadRequestException("backup destination not found in this team");
    }
    if (input.extraDestinationId) {
      const dest = await this.prisma.backupDestination.findUnique({ where: { id: input.extraDestinationId } });
      if (!dest || dest.teamId !== local.teamId) throw new BadRequestException("backup destination not found in this team");
      if (input.extraDestinationId === input.destinationId) throw new BadRequestException("the third copy must go somewhere else");
    }
    const data = {
      enabled: input.enabled,
      intervalHours: input.intervalHours,
      retention: input.retention,
      destinationId: input.destinationId ?? null,
      // absent leaves the stored value, null clears it
      ...(input.extraDestinationId !== undefined ? { extraDestinationId: input.extraDestinationId } : {}),
      ...(input.drillEnabled !== undefined ? { drillEnabled: input.drillEnabled } : {}),
      ...(input.cron !== undefined ? { cron: input.cron } : {}),
      ...(input.retentionDays !== undefined ? { retentionDays: input.retentionDays } : {}),
      ...(input.maxSizeGb !== undefined ? { maxSizeGb: input.maxSizeGb } : {}),
    };
    const cfg = await this.prisma.hubBackupConfig.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
    await this.scheduler.apply(cfg);
    await this.audit.log({ actor: userId, action: "hub.backup.config", target: "hub" });
    return this.get();
  }

  async run(userId: string): Promise<HubBackupItem> {
    await this.requireLocal();
    return this.item(await this.runner.runBackup(userId));
  }

  async items(): Promise<HubBackupItem[]> {
    return (await this.prisma.hubBackup.findMany({ orderBy: { createdAt: "desc" }, take: 100 })).map((b) => this.item(b));
  }

  /** Test the configured (or a given) S3 destination's reachability from the local agent. */
  async testDestination(destinationId: string | null): Promise<{ ok: boolean; output: string }> {
    const local = await this.requireLocal();
    const spec = await this.backups.destinationSpecById(destinationId);
    if (spec.type === "SFTP" && spec.sftp) {
      const t = await this.agentWs.sendCommand(local.id, sftpTestScript(spec.sftp, randomBytes(6).toString("hex")), "backup", 90_000, undefined, undefined, { sensitive: true });
      return { ok: t.exitCode === 0, output: scrubRunOutput(t.output, destinationSecrets(spec)).slice(-2000) };
    }
    if (spec.type !== "S3" || !spec.s3) return { ok: true, output: "LOCAL destination — nothing to test" };
    const r = await this.agentWs.sendCommand(local.id, buildDestinationTestScript(spec.s3), "backup", 60_000);
    return { ok: r.exitCode === 0, output: r.output.slice(-2000) };
  }

  async deleteItem(userId: string, id: string): Promise<void> {
    const local = await this.requireLocal();
    const row = await this.prisma.hubBackup.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("backup not found");
    const spec = await this.backups.destinationSpecById(row.destinationId);
    // a refusal (the local agent is too old to carry the S3 keys, nothing was sent) propagates and the row stays; an unreachable agent stays best-effort
    await this.agentWs.sendCommand(local.id, buildDeleteBackupScript(HUB_NS, row.filename, spec), "backup").catch((e: unknown) => {
      if (e instanceof AgentUpdateRequiredException) throw e;
    });
    await this.prisma.hubBackup.delete({ where: { id } });
    await this.audit.log({ actor: userId, action: "hub.backup.delete", target: "hub" });
  }

  private item(b: HubBackup): HubBackupItem {
    return {
      id: b.id,
      status: b.status,
      filename: b.filename,
      sizeBytes: b.sizeBytes != null ? b.sizeBytes.toString() : null,
      errorTail: b.errorTail,
      createdAt: b.createdAt.toISOString(),
      completedAt: b.completedAt ? b.completedAt.toISOString() : null,
    };
  }
}
