import { ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService, canAccessResource } from "../common/team-access.service";
import { loadProjectCtxMany } from "../common/resource-project";
import { buildHostOf } from "../applications/build-slots";

const DAYS = 30;
const LIMIT = 8;
/** What a server short of memory or disk does to a build. */
const SHORTAGES = ["build_oom", "disk_full"];

export const ServerEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("deploy"),
    at: z.string(),
    appId: z.string(),
    appName: z.string(),
    deploymentId: z.string(),
    /** `memory` or `disk`; `proven` false = the output only points at it. */
    shortage: z.enum(["memory", "disk"]),
    proven: z.boolean(),
  }),
  z.object({ kind: z.literal("cleanup"), at: z.string(), ok: z.boolean(), reclaimed: z.string() }),
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;

/** The recent disk and memory events of a server, newest first: deploys that ran out of either on it, and its cleanups. */
@Injectable()
export class ServerEventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
  ) {}

  async list(userId: string, serverId: string, now = new Date()): Promise<ServerEvent[]> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId }, select: { teamId: true } });
    if (!server) throw new NotFoundException("server not found");
    const member = await this.access.membershipAccess(userId, server.teamId);
    if (!member) throw new ForbiddenException("not a member of this team");
    const since = new Date(now.getTime() - DAYS * 86_400_000);
    const [deploys, cleanups] = await Promise.all([
      this.prisma.deployment.findMany({
        where: {
          status: "FAILED",
          createdAt: { gte: since },
          OR: [{ failureReason: { in: SHORTAGES } }, { failureReason: null, failureEvidence: { in: [...SHORTAGES, "oom_kill"] } }],
          application: { teamId: server.teamId, OR: [{ buildServerId: serverId }, { serverId }] },
          AND: { OR: [{ runServerId: null }, { runServerId: serverId }, { application: { buildServerId: serverId } }] }, // not a server the app has moved away from
        },
        orderBy: { createdAt: "desc" },
        take: 50, // more than are shown: some may be of apps this member does not see, or of the app's other server
        select: {
          id: true, createdAt: true, failureReason: true, failureEvidence: true, buildFinishedAt: true,
          application: { select: { id: true, name: true, environmentId: true, source: true, gitUrl: true, serverId: true, buildServerId: true, clusterId: true } },
        },
      }),
      this.prisma.auditLog.findMany({ where: { target: serverId, action: "server.cleanup", createdAt: { gte: since } }, orderBy: { createdAt: "desc" }, take: LIMIT, select: { createdAt: true, meta: true } }),
    ]);
    const projects = await loadProjectCtxMany(this.prisma, deploys.map((d) => d.application.environmentId));
    // an app with a build server runs out of room on that one until its image is built, and on its own one after that
    const ranOutHere = (d: (typeof deploys)[number]) => {
      const builder = buildHostOf(d.application);
      return !builder || builder === d.application.serverId || (builder === serverId) === !d.buildFinishedAt;
    };
    const events: ServerEvent[] = deploys
      .filter((d) => ranOutHere(d) && canAccessResource(member, d.application.id, projects.get(d.application.environmentId)?.projectId ?? null))
      .map((d) => ({
        kind: "deploy",
        at: d.createdAt.toISOString(),
        appId: d.application.id,
        appName: d.application.name,
        deploymentId: d.id,
        shortage: (d.failureReason ?? d.failureEvidence) === "disk_full" ? "disk" : "memory",
        proven: d.failureReason !== null,
      }));
    for (const c of cleanups) {
      const meta = (c.meta ?? {}) as { ok?: unknown; skipped?: unknown; reclaimed?: unknown };
      if (meta.skipped === true) continue;
      events.push({ kind: "cleanup", at: c.createdAt.toISOString(), ok: meta.ok === true, reclaimed: typeof meta.reclaimed === "string" ? meta.reclaimed : "" });
    }
    return events.sort((a, b) => b.at.localeCompare(a.at)).slice(0, LIMIT);
  }
}
