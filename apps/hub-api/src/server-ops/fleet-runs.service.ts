import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { planTargets } from "../bulk/bulk.service";
import { maskSecretAssignments } from "../applications/deployment-log-mask";
import { CleanupService } from "./cleanup.service";
import { FleetJobsService, type FleetJob } from "./fleet-jobs.service";
import { ServerScanService } from "./server-scan.service";

/** Each scan starts a short helper container on its host. */
const SCAN_CONCURRENCY = 2;

/** Server work that used to run inside the request (or be driven by the open page) as background jobs: see FleetJobsService. */
@Injectable()
export class FleetRunsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly scans: ServerScanService,
    private readonly cleanup: CleanupService,
    private readonly jobs: FleetJobsService,
  ) {}

  /** Scan many servers; the ones the caller may not operate are skipped. The reports land where a single scan puts them. */
  async startScan(userId: string, serverIds: string[]): Promise<FleetJob> {
    const ids = [...new Set(serverIds)];
    const servers = await this.prisma.server.findMany({ where: { id: { in: ids } }, select: { id: true, teamId: true } });
    const plan = planTargets(ids, servers, await this.access.permissionsByTeam(userId), "servers:ops");
    return this.jobs.start({
      kind: "server-scan",
      userId,
      targets: plan.filter((p) => p.run).map((p) => p.serverId),
      skipped: plan.filter((p) => !p.run).map((p) => p.serverId),
      limit: SCAN_CONCURRENCY,
      run: async (id) => ({ containers: (await this.scans.run(userId, id)).report?.containers.length ?? 0 }),
    });
  }

  /** Clean one server up; `preparedAt` approves the preview that waits. A refusal (rights, a changed preview) answers the request itself. */
  async startCleanup(userId: string, serverId: string, preparedAt?: string): Promise<FleetJob> {
    const run = await this.cleanup.prepareRun(userId, serverId, preparedAt);
    return this.jobs.start({
      kind: "cleanup",
      userId,
      targets: [serverId],
      skipped: [],
      limit: 1,
      run: async (_id, line): Promise<{ reclaimed: string; error?: string }> => {
        const r = await run(line.log);
        return { reclaimed: r.reclaimed, ...(r.ok ? {} : { error: maskSecretAssignments(r.output).slice(-500) || "the cleanup failed" }) };
      },
      failed: (r) => !!r.error,
    });
  }
}
