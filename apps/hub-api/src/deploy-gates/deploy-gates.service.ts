import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnApplicationBootstrap } from "@nestjs/common";
import { Prisma, type Application, type DeploymentGate } from "@prisma/client";
import { z } from "zod";
import { ApplicationsService } from "../applications/applications.service";
import { isGitSourced } from "../applications/move-build";
import { APP_MOVE_TERMINAL } from "../common/app-move-guard";
import { AuditService } from "../audit/audit.service";
import { loadProjectCtx } from "../common/resource-project";
import { TeamAccessService } from "../common/team-access.service";
import { ReportError } from "../git-sources/commit-status/git-reporter";
import { RepoApiService } from "../git-sources/commit-status/repo-api.service";
import { ImageScanService } from "../image-scan/image-scan.service";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { TickSchedulerService } from "../scheduler/tick-scheduler.service";
import { asGateWait, GATE_KEY_PREFIX, runOf, STOP_CODES } from "./claim";
import { readStoredScan, ScanRuleSchema, StoredScanSchema } from "./scan/rule";
import { GateSettingsSchema, isOpenGate, NO_GATE, readSettings, type GateSettings } from "./settings";

const TICK_MS = 15_000;
const PER_TICK = 500;
const LOOKUPS_AT_ONCE = 8;
/** How often the repository is asked for a commit before the commit counts as unknown. */
const MAX_LOOKUPS = 5;
const STRANDED_MS = 6 * 60 * 60_000;

export const DeployGateViewSchema = z.object({
  /** The setting can be used on this app (a preview follows its pull request and has no gate). */
  available: z.boolean(),
  /** Tests can be asked for: the app is built from a repository, so its deployments have a commit. */
  testsAvailable: z.boolean(),
  /** Why the image cannot be looked at: scanning is off on this instance, or the app has no single image on one server. Null: it can. */
  scanUnavailable: z.enum(["off", "kind"]).nullable(),
  settings: GateSettingsSchema,
  /** The test profiles that can be chosen. */
  profiles: z.array(z.object({ id: z.string(), name: z.string() })),
  /** The deployments at the gate, oldest first, and the newest deployment when the gate stopped it. */
  deployments: z.array(
    z.object({
      deploymentId: z.string(),
      state: z.enum(["waiting", "stopped"]),
      since: z.string().datetime(),
      commit: z.string().nullable(),
      /** Stands for everything that would be deployed (image, repository, branch, compose file): an approval names it. */
      target: z.string(),
      /** `none`: there is no commit. `unknown`: it could not be read; the newest one at the start is built. */
      commitState: z.enum(["none", "looking", "known", "unknown"]),
      waits: z.array(z.object({ code: z.enum(["commit", "tests", "approval", "freeze"]), until: z.string().nullable() })),
      stopped: z.enum(STOP_CODES).nullable(),
      /** What was found in the image that was stopped, worst first and at most 50, and which parts could not be judged. */
      scan: StoredScanSchema.nullable(),
      approved: z.boolean(),
      /** The newest run of the chosen profile for this commit. */
      run: z.object({ id: z.string(), state: z.string(), result: z.string().nullable() }).nullable(),
    }),
  ),
});
export type DeployGateView = z.infer<typeof DeployGateViewSchema>;

export const SetDeployGateSchema = GateSettingsSchema.extend({ scan: ScanRuleSchema.strict().nullable().default(null) }).strict();
/** What the person saw, `target` and `commit` of the deployment as they were read, so that nobody approves something else than what is on the screen. */
export const ApproveSchema = z.object({ target: z.string().max(64), commit: z.string().max(64).nullable() }).strict();
export type Seen = z.infer<typeof ApproveSchema>;

/**
 * The gate a deployment passes before it starts: a passed test, an approval, no freeze (per app, off by default). The decision itself is made
 * where the queue hands out the next deployment (claim.ts); this service keeps the settings, takes approvals, reads the commit a branch points
 * at, and asks the queue again for what is waiting. All of it is in the database, so a restart of the hub changes nothing.
 */
@Injectable()
export class DeployGatesService implements OnApplicationBootstrap {
  private readonly logger = new Logger(DeployGatesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly apps: ApplicationsService,
    private readonly repos: RepoApiService,
    private readonly notifications: NotificationsService,
    private readonly ticks: TickSchedulerService,
    private readonly scans: ImageScanService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === "test") return;
    await this.ticks.register({ name: "deploy-gates", every: TICK_MS, run: () => this.tick() });
  }

  // ── the settings ──

  async get(userId: string, appId: string): Promise<DeployGateView> {
    const app = await this.app(appId);
    if (!(await this.access.teamRole(userId, app.teamId))) throw new ForbiddenException("not a member of this team");
    await this.resourceAccess(userId, app);
    return this.view(app);
  }

  async set(userId: string, appId: string, input: GateSettings): Promise<DeployGateView> {
    const app = await this.app(appId);
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    await this.resourceAccess(userId, app);
    const open = isOpenGate(input);
    if (!open && app.isPreview) throw new BadRequestException({ statusCode: 400, code: "deploy_gate_preview", message: "a preview follows its pull request; set this on the app itself" });
    if (input.testProfileId) {
      if (!isGitSourced(app)) throw new BadRequestException({ statusCode: 400, code: "deploy_gate_not_git", message: "only an app built from a git repository can wait for a test: its deployments have a commit" });
      if (!(await this.profilesOf(app)).some((p) => p.id === input.testProfileId)) throw new BadRequestException({ statusCode: 400, code: "deploy_gate_profile", message: "unknown test profile" });
    }
    // one that is set already may stay: what cannot be judged is answered by its own setting
    if (input.scan && !readSettings(app.deployGate)?.scan) {
      const why = await this.scanUnavailable(app);
      if (why === "kind") throw new BadRequestException({ statusCode: 400, code: "deploy_gate_scan_kind", message: "a compose stack and an app on a cluster have no single image that can be looked at before it starts" });
      if (why === "off") throw new BadRequestException({ statusCode: 400, code: "deploy_gate_scan_off", message: "image scanning is turned off on this instance; its owner can turn it on" });
    }
    const before = readSettings(app.deployGate);
    const asksMore = (input.approval && !before?.approval) || (!!input.testProfileId && input.testProfileId !== before?.testProfileId);
    const saved = await this.prisma.$transaction(async (tx) => {
      const after = await tx.application.update({ where: { id: appId }, data: { deployGate: open ? Prisma.DbNull : (input as unknown as Prisma.InputJsonValue) } });
      // the time for a test or an approval begins when it is asked for, not when the deployment began to wait for something else
      if (asksMore) await tx.deploymentGate.updateMany({ where: { appId, deployment: { status: "QUEUED" } }, data: { createdAt: new Date() } });
      return after;
    });
    await this.audit.log({ actor: userId, action: "app.deploy_gate.update", target: appId, meta: { approval: input.approval, tests: !!input.testProfileId, whenUnknown: input.whenUnknown, freezes: input.freezes.length, scan: input.scan ? { from: input.scan.from, onlyFixable: input.scan.onlyFixable, whenUnknown: input.scan.whenUnknown, ignored: input.scan.ignore.map((i) => i.id) } : null } });
    await this.askQueue([saved]); // what was waiting may go now
    return this.view(saved);
  }

  private async scanUnavailable(app: Application): Promise<"off" | "kind" | null> {
    if (app.source === "COMPOSE" || app.clusterId) return "kind";
    return (await this.imageScanOn()) ? null : "off";
  }

  /** Can a gate ask for a look into the image on this instance? */
  imageScanOn(): Promise<boolean> {
    return this.scans.enabled();
  }

  /** Test profiles of the team that belong to no project or to the app's own. */
  private async profilesOf(app: Application): Promise<Array<{ id: string; name: string }>> {
    const { projectId } = await loadProjectCtx(this.prisma, app.environmentId);
    return this.prisma.testProfile.findMany({ where: { teamId: app.teamId, OR: [{ projectId: null }, ...(projectId ? [{ projectId }] : [])] }, orderBy: { name: "asc" }, select: { id: true, name: true } });
  }

  private async view(app: Application): Promise<DeployGateView> {
    const settings = readSettings(app.deployGate) ?? NO_GATE;
    const testsAvailable = !app.isPreview && isGitSourced(app);
    const [profiles, newest, waiting, scanUnavailable] = await Promise.all([
      testsAvailable ? this.profilesOf(app) : [],
      this.prisma.deployment.findFirst({ where: { appId: app.id }, orderBy: { createdAt: "desc" }, include: { gate: true } }),
      this.prisma.deployment.findMany({ where: { appId: app.id, status: "QUEUED", gate: { isNot: null } }, orderBy: { createdAt: "asc" }, take: 20, include: { gate: true } }),
      this.scanUnavailable(app),
    ]);
    const stopped = newest?.status === "CANCELLED" && newest.gate?.stopped ? [newest] : [];
    const deployments: DeployGateView["deployments"] = [];
    for (const d of [...waiting, ...stopped]) {
      const waits = d.status === "QUEUED" ? (asGateWait(d.waitReason)?.waits ?? []) : [];
      if (!d.gate || (d.status === "QUEUED" && !waits.length)) continue; // it passed, and waits for its server
      const run = await runOf(this.prisma, app.teamId, settings, d.gate.commitSha);
      deployments.push({
        deploymentId: d.id,
        state: d.status === "QUEUED" ? "waiting" : "stopped",
        since: d.gate.createdAt.toISOString(),
        commit: d.gate.commitSha,
        target: d.gate.target,
        commitState: d.gate.commitState as DeployGateView["deployments"][number]["commitState"],
        waits,
        stopped: d.status === "QUEUED" ? null : (d.gate.stopped as DeployGateView["deployments"][number]["stopped"]),
        scan: d.status === "QUEUED" ? null : readStoredScan(d.gate.scan),
        approved: !!d.gate.approvedAt,
        run: run && { id: run.id, state: run.state, result: run.result },
      });
    }
    return { available: !app.isPreview, testsAvailable, scanUnavailable, settings, profiles, deployments };
  }

  // ── a person decides ──

  /** Approve one waiting deployment: exactly what the person saw. */
  async approve(userId: string, appId: string, deploymentId: string, { target, commit }: Seen): Promise<DeployGateView> {
    const app = await this.app(appId);
    await this.access.requirePermission(userId, app.teamId, "apps:deploy");
    await this.resourceAccess(userId, app);
    const { count } = await this.prisma.deploymentGate.updateMany({
      where: { deploymentId, appId, approvedAt: null, target, commitSha: commit, commitState: { not: "looking" }, deployment: { status: "QUEUED" } },
      data: { approvedBy: userId, approvedAt: new Date() },
    });
    if (count !== 1) throw new ConflictException({ statusCode: 409, code: "deploy_gate_changed", message: "this deployment does not wait for an approval any more, or it would deploy something else now; look again" });
    await this.audit.log({ actor: userId, action: "app.deploy.approve", target: appId, meta: { deploymentId, commit } });
    await this.askQueue([app]);
    return this.view(app);
  }

  /**
   * "Deploy anyway": past the gate, on somebody's word, and written down. A waiting deployment goes on; one that was stopped is started again as
   * a new deployment of the same commit. Whoever may do this could also switch the gate off, so it asks for the same permission as well.
   */
  async force(userId: string, appId: string, deploymentId: string): Promise<DeployGateView> {
    const app = await this.app(appId);
    await this.access.requirePermission(userId, app.teamId, "apps:deploy");
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    await this.resourceAccess(userId, app);
    const dep = await this.prisma.deployment.findFirst({ where: { id: deploymentId, appId }, include: { gate: true } });
    if (!dep?.gate) throw new NotFoundException("no deployment at the gate with this id");
    const note = { deploymentId, commit: dep.gate.commitSha, skipped: dep.gate.stopped ? [dep.gate.stopped] : (asGateWait(dep.waitReason)?.waits.map((w) => w.code) ?? []) };
    const moved = () => new ConflictException({ statusCode: 409, code: "deploy_gate_changed", message: "this deployment is not at the gate any more; look again" });
    if (dep.status === "QUEUED") {
      const { count } = await this.prisma.deploymentGate.updateMany({ where: { deploymentId, forcedAt: null, deployment: { status: "QUEUED" } }, data: { forcedBy: userId, forcedAt: new Date() } });
      if (count !== 1) throw moved();
      await this.audit.log({ actor: userId, action: "app.deploy.gate_skipped", target: appId, meta: note });
      await this.askQueue([app]);
      return this.view(app);
    }
    const newer = await this.prisma.deployment.count({ where: { appId, createdAt: { gt: dep.createdAt } } });
    if (dep.status !== "CANCELLED" || !dep.gate.stopped || newer) throw moved();
    await this.audit.log({ actor: userId, action: "app.deploy.gate_skipped", target: appId, meta: note });
    await this.apps.deployPastGate(appId, userId, `${GATE_KEY_PREFIX}${dep.id}`, dep.noCache, dep.gate.commitSha);
    return this.view(app);
  }

  // ── what waits ──

  async tick(now = new Date()): Promise<void> {
    const rows = await this.prisma.deploymentGate.findMany({
      where: { deployment: { status: "QUEUED" } },
      orderBy: { createdAt: "asc" },
      take: PER_TICK,
      include: { deployment: { select: { waitReason: true, application: true } } },
    });
    await this.askQueue(rows.map((r) => r.deployment.application));
    await this.dropStranded(rows, now);
    const due = rows.filter((r) => r.commitState === "looking" && (!r.lookAt || r.lookAt <= now));
    await Promise.all(
      Array.from({ length: Math.min(LOOKUPS_AT_ONCE, due.length) }, async () => {
        for (let r = due.shift(); r; r = due.shift()) {
          const app = r.deployment.application;
          await this.lookUp(r, app, now).catch((e) => this.logger.warn(`commit of deployment ${r!.deploymentId}: ${e instanceof Error ? e.name : "error"}`)); // the next pass asks again
        }
      }),
    );
    await this.tell();
  }

  /**
   * A deployment whose waits have all been over for hours was not judged again: its server is gone or stays offline. It ends here, like every
   * other queued deployment of such a server does (sweepStaleQueued), or it would wait for ever.
   */
  private async dropStranded(rows: Array<{ deploymentId: string; deployment: { waitReason: Prisma.JsonValue } }>, now: Date): Promise<void> {
    const over = now.getTime() - STRANDED_MS;
    const ids = rows.filter((r) => asGateWait(r.deployment.waitReason)?.waits.every((w) => (w.until ? Date.parse(w.until) < over : w.code === "commit"))).map((r) => r.deploymentId);
    if (!ids.length) return;
    // not one that waits for a running deployment or a move of its app: those end by themselves, and then it is its turn
    const moving = await this.prisma.appMove.findMany({ where: { phase: { notIn: APP_MOVE_TERMINAL } }, select: { appId: true } });
    await this.prisma.deployment.updateMany({
      where: { id: { in: ids }, status: "QUEUED", appId: { notIn: moving.map((m) => m.appId) }, application: { deployments: { none: { status: "RUNNING" } } } },
      data: { status: "CANCELLED", exitCode: -1, logs: "Cancelled: its server did not come back in time. Deploy again." },
    });
  }

  /** Read the commit the deployment would build, and keep it: this very commit is what is tested, approved and built. */
  private async lookUp(row: DeploymentGate, app: Application, now: Date): Promise<void> {
    const settings = readSettings(app.deployGate);
    if (!settings || (!settings.approval && !settings.testProfileId)) return; // nobody asks for it
    const where = { deploymentId: row.deploymentId, target: row.target, commitState: "looking" };
    try {
      const commitSha = await this.repos.commitOf(app);
      await this.prisma.deploymentGate.updateMany({ where, data: { commitSha, commitState: "known", lookAt: null } });
    } catch (e) {
      const err = e instanceof ReportError ? e : new ReportError("unreachable");
      const lookups = row.lookups + 1;
      const again = err.problem !== "refused" && lookups < MAX_LOOKUPS; // refused: there is no way to ask this server
      await this.prisma.deploymentGate.updateMany({ where, data: again ? { lookups, lookAt: new Date(now.getTime() + Math.max(lookups * 60_000, err.retryAfterMs ?? 0)) } : { lookups, commitState: "unknown", lookAt: null } });
      if (again) return;
    }
    await this.askQueue([app]);
  }

  /** Tell the team once that somebody has to look: a deployment waits for an approval, or was stopped. */
  private async tell(): Promise<void> {
    const rows = await this.prisma.deploymentGate.findMany({
      where: { toldAt: null, OR: [{ stopped: { not: null } }, { deployment: { status: "QUEUED" } }] },
      orderBy: { createdAt: "asc" },
      take: PER_TICK,
      include: { deployment: { select: { status: true, waitReason: true, application: true } } },
    });
    for (const r of rows) {
      const waits = asGateWait(r.deployment.waitReason)?.waits.map((w) => w.code) ?? [];
      const asks = r.deployment.status === "QUEUED" && waits.includes("approval") && !waits.includes("commit") && !r.approvedAt;
      if (!r.stopped && !asks) continue;
      if ((await this.prisma.deploymentGate.updateMany({ where: { deploymentId: r.deploymentId, toldAt: null }, data: { toldAt: new Date() } })).count !== 1) continue;
      const app = r.deployment.application;
      if (r.stopped) await this.audit.log({ actor: "system", action: "app.deploy.stopped", target: app.id, meta: { deploymentId: r.deploymentId, commit: r.commitSha, reason: r.stopped } });
      const { projectName, environmentName } = await loadProjectCtx(this.prisma, app.environmentId);
      await this.notifications
        .fireForEvent(app.teamId, r.stopped ? "deploy_stopped" : "deploy_waiting", { appId: app.id, appName: app.name, projectName, environmentName, deploymentId: r.deploymentId, ...(r.commitSha ? { commitSha: r.commitSha } : {}), ...(r.stopped ? { reason: r.stopped } : {}) })
        .catch(() => undefined);
    }
  }

  /** Let the queue judge the waiting deployments of these apps again. Nothing starts on a server that is offline. */
  private async askQueue(apps: Application[]): Promise<void> {
    const servers = new Set(apps.filter((a) => !a.clusterId).map((a) => a.serverId));
    const clusters = [...new Set(apps.flatMap((a) => (a.clusterId ? [a.clusterId] : [])))];
    for (const id of servers) await this.apps.redriveQueuedForServer(id).catch(() => undefined);
    if (!clusters.length) return;
    const rows = await this.prisma.cluster.findMany({ where: { id: { in: clusters } }, select: { swarmManagerId: true } });
    for (const c of rows) if (c.swarmManagerId) await this.apps.redriveQueuedClusteredForServer(c.swarmManagerId).catch(() => undefined);
  }

  private async app(id: string): Promise<Application> {
    const app = await this.prisma.application.findUnique({ where: { id } });
    if (!app) throw new NotFoundException("application not found");
    return app;
  }

  private async resourceAccess(userId: string, app: Application): Promise<void> {
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
  }
}
