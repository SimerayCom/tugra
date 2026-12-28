import { createHash } from "node:crypto";
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnApplicationBootstrap } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Application, DeploymentReport, PreviewComment, Prisma } from "@prisma/client";
import { z } from "zod";
import { AuditService } from "../../audit/audit.service";
import { appUrl } from "../../common/app-url";
import { loadProjectCtx } from "../../common/resource-project";
import { TeamAccessService } from "../../common/team-access.service";
import { PrismaService } from "../../prisma/prisma.service";
import { TickSchedulerService } from "../../scheduler/tick-scheduler.service";
import { GitSourcesService } from "../git-sources.service";
import { ReportError, giteaReporter, githubReporter, gitlabReporter, type GitReporter, type ReportProblem } from "./git-reporter";
import { RepoApiService, type RepoFields } from "./repo-api.service";
import { commentBody, commentMark, describe, panelBase, reportState, statusContext } from "./report-text";

const TICK_MS = 20_000;
/** Older deployments are left alone, their commit has moved on; not those whose commit was told to wait, which can take days at a gate. */
const WINDOW_MS = 24 * 60 * 60_000;
const PER_TICK = 200;
const AT_ONCE = 8;
/** A first post that was begun this recently may still be under way, in this process or in another one. */
const POSTING_MS = 2 * 60_000;
const NOT_FINISHED = "Not deployed";
const MAX_ATTEMPTS = 8;
const MAX_WAIT_MS = 60 * 60_000;

export const GitReportViewSchema = z.object({
  /** The setting can be used on this app. */
  available: z.boolean(),
  /** Why it cannot (null when it can). `choose_provider`: say with `provider` what the repository server is. */
  reason: z.enum(["not_git", "preview", "no_credential", "choose_provider"]).nullable(),
  enabled: z.boolean(),
  kind: z.enum(["github", "gitlab", "gitea"]).nullable(),
  /** The chosen kind of a self-hosted server; null when its address or the git source says it. */
  provider: z.enum(["gitlab", "gitea"]).nullable(),
  /** The newest report that did not arrive (null when the newest one did). */
  problem: z.enum(["no_permission", "not_found", "rate_limited", "refused", "unreachable"]).nullable(),
  /** Where a GitHub App gets the missing permission. */
  permissionsUrl: z.string().nullable(),
});
export type GitReportView = z.infer<typeof GitReportViewSchema>;

export const SetGitReportSchema = z.object({ enabled: z.boolean(), provider: z.enum(["gitlab", "gitea"]).nullable().optional() }).strict();
export type SetGitReportInput = z.infer<typeof SetGitReportSchema>;

const REASONS: Record<NonNullable<GitReportView["reason"]>, string> = {
  not_git: "this app is not built from a git repository",
  preview: "a preview follows the setting of its app",
  no_credential: "connect the repository through a git source, or give the app an access token for it: a deploy key can only clone",
  choose_provider: "say whether the repository server is GitLab or Gitea",
};

type Attempt = Pick<DeploymentReport, "attempts">;

/**
 * Tells the repository's host how a deployment went: a status on the commit, and for a preview one comment on the pull request that is kept up
 * to date. Per app and off by default.
 *
 * It only reads what the deploy path wrote and runs on its own tick, so nothing here can hold or fail a deploy, and a report that was due when
 * the hub stopped is sent after the restart. A status is safe to send twice. The first comment is preceded by a row whose id is also hidden in
 * the comment: after an interruption the comment is found again instead of posted twice.
 */
@Injectable()
export class CommitStatusService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CommitStatusService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly repos: RepoApiService,
    private readonly gitSources: GitSourcesService,
    private readonly ticks: TickSchedulerService,
    private readonly config: ConfigService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === "test") return;
    await this.ticks.register({ name: "git-reports", every: TICK_MS, run: () => this.tick() });
  }

  // ── the setting ──

  async get(userId: string, appId: string): Promise<GitReportView> {
    const app = await this.app(appId);
    if (!(await this.access.teamRole(userId, app.teamId))) throw new ForbiddenException("not a member of this team");
    await this.resourceAccess(userId, app);
    return this.view(app);
  }

  async set(userId: string, appId: string, input: SetGitReportInput): Promise<GitReportView> {
    const app = await this.app(appId);
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    await this.resourceAccess(userId, app);
    const gitReportProvider = input.provider === undefined ? app.gitReportProvider : input.provider;
    if (input.enabled) {
      const reason = await this.unavailable({ ...app, gitReportProvider });
      if (reason) throw new BadRequestException({ statusCode: 400, code: `git_report_${reason}`, message: REASONS[reason] });
    }
    // switched on: from now on, never a report about what was deployed before
    const gitReportSince = input.enabled ? (app.gitReportSince ?? new Date()) : null;
    const saved = await this.prisma.application.update({ where: { id: appId }, data: { gitReportSince, gitReportProvider } });
    await this.audit.log({ actor: userId, action: "app.git_report.update", target: appId, meta: { enabled: input.enabled } });
    return this.view(saved);
  }

  private async view(app: Application): Promise<GitReportView> {
    const target = app.isPreview ? null : await this.repos.targetOf(app);
    const reason = app.isPreview ? "preview" : typeof target === "string" ? target : null;
    const problem = app.gitReportSince ? await this.lastProblem(app.id) : null;
    const viaSource = typeof target === "object" && target?.kind === "github" && target.via === "source";
    return {
      available: !reason,
      reason,
      enabled: app.gitReportSince !== null,
      kind: typeof target === "object" ? (target?.kind ?? null) : null,
      provider: app.gitReportProvider === "gitlab" || app.gitReportProvider === "gitea" ? app.gitReportProvider : null,
      problem,
      permissionsUrl: problem === "no_permission" && viaSource && app.gitSourceId ? await this.gitSources.appPermissionsUrl(app.gitSourceId) : null,
    };
  }

  private async lastProblem(appId: string): Promise<ReportProblem | null> {
    const [status, comment] = await Promise.all([
      this.prisma.deploymentReport.findFirst({ where: { appId, OR: [{ state: { not: null } }, { problem: { not: null } }] }, orderBy: { updatedAt: "desc" }, select: { problem: true } }),
      this.prisma.previewComment.findFirst({ where: { appId }, orderBy: { updatedAt: "desc" }, select: { problem: true } }),
    ]);
    return (status?.problem ?? comment?.problem ?? null) as ReportProblem | null;
  }

  private async unavailable(app: Application): Promise<GitReportView["reason"]> {
    if (app.isPreview) return "preview";
    const target = await this.repos.targetOf(app);
    return typeof target === "string" ? target : null;
  }

  private async app(id: string): Promise<Application> {
    const app = await this.prisma.application.findUnique({ where: { id } });
    if (!app) throw new NotFoundException("application not found");
    return app;
  }

  private async resourceAccess(userId: string, app: Application): Promise<void> {
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
  }

  // ── the host ──

  /** The repository of an app, ready to be written to. Protected so that a spec can put a fake host in its place. */
  protected async reporter(app: RepoFields): Promise<GitReporter> {
    const { target, send } = await this.repos.open(app);
    if (target.kind === "github") return githubReporter(send);
    return target.kind === "gitlab" ? gitlabReporter(send, target.project) : giteaReporter(send, target.owner, target.repo);
  }

  // ── the reports ──

  async tick(now = new Date()): Promise<void> {
    const apps = await this.prisma.application.findMany({ where: { isPreview: false, gitReportSince: { not: null } }, orderBy: { id: "asc" } });
    const open = await this.openReports(new Map(apps.map((a) => [a.id, a])));
    // One queue per repository server, side by side: a server that does not answer holds up its own reports only, and only once per pass.
    const hosts = new Map<string, Application[]>();
    for (const app of [...apps, ...open.apps]) {
      const host = hostOf(app.gitUrl);
      hosts.set(host, [...(hosts.get(host) ?? []), app]);
    }
    const queues = [...hosts.values()];
    await Promise.all(
      Array.from({ length: Math.min(AT_ONCE, queues.length) }, async () => {
        for (let queue = queues.shift(); queue; queue = queues.shift()) {
          for (const app of queue) {
            try {
              if (!(await this.reportApp(app, open.rows.get(app.id) ?? [], now))) break;
            } catch (e) {
              this.logger.warn(`git reports of app ${app.id}: ${e instanceof Error ? e.name : "error"}`); // one app never holds up the others
            }
          }
        }
      }),
    );
  }

  /**
   * "Pending" was written to a commit, and nothing will ever follow: the preview was removed with its deployments, or the setting was switched
   * off (and perhaps on again) meanwhile. Such a commit must not wait for ever, so these are closed.
   */
  private async openReports(on: Map<string, Application>): Promise<{ rows: Map<string, DeploymentReport[]>; apps: Application[] }> {
    // nothing is left to say about a deployment that was deleted, except where a commit still waits for it
    await this.prisma.deploymentReport.deleteMany({ where: { deploymentId: null, OR: [{ settledAt: { not: null } }, { state: null }, { state: { not: "pending" } }] } });
    const pending = await this.prisma.deploymentReport.findMany({ where: { state: "pending", settledAt: null }, orderBy: { updatedAt: "asc" }, take: PER_TICK, include: { deployment: { select: { createdAt: true } } } });
    const left = pending.filter((r) => {
      const since = on.get(r.appId)?.gitReportSince;
      return !r.deployment || !since || r.deployment.createdAt < since;
    });
    const missing = [...new Set(left.map((r) => r.appId).filter((id) => !on.has(id)))];
    const apps = missing.length ? await this.prisma.application.findMany({ where: { id: { in: missing } } }) : [];
    const rows = new Map<string, DeploymentReport[]>();
    for (const r of left) rows.set(r.appId, [...(rows.get(r.appId) ?? []), r]);
    const known = new Set([...on.keys(), ...apps.map((a) => a.id)]);
    const orphans = missing.filter((id) => !known.has(id));
    if (orphans.length) await this.prisma.deploymentReport.deleteMany({ where: { appId: { in: orphans } } }); // the app is gone, and the way to its repository with it
    return { rows, apps };
  }

  /** Everything there is to say about one app and its previews. False when its server cannot be reached now: the rest waits for the next pass. */
  private async reportApp(app: Application, left: DeploymentReport[], now: Date): Promise<boolean> {
    let host: Promise<GitReporter> | null = null;
    const reporter = () => (host ??= this.reporter(app));
    for (const row of left) {
      if (row.nextAt && row.nextAt > now) continue;
      if (!(await this.closeReport(app, row, now, reporter))) return false;
    }
    if (!app.gitReportSince) return true;
    const open = { settledAt: null, OR: [{ nextAt: null }, { nextAt: { lte: now } }] } satisfies Prisma.DeploymentReportWhereInput;
    const due = {
      kind: { not: "ROLLBACK" },
      createdAt: { gte: app.gitReportSince },
      OR: [{ createdAt: { gte: new Date(now.getTime() - WINDOW_MS) }, OR: [{ report: null }, { report: open }] }, { report: { ...open, state: "pending" } }],
    } satisfies Prisma.DeploymentWhereInput; // a rollback says nothing about the newest commit
    const rows = await this.prisma.deployment.findMany({
      where: { AND: [due, { OR: [{ appId: app.id }, { application: { isPreview: true, parentAppId: app.id } }] }] },
      orderBy: { createdAt: "desc" },
      take: PER_TICK,
      select: { id: true, appId: true, status: true, commitSha: true, createdAt: true, report: true, application: { include: { environment: { select: { name: true } } } } },
    });
    // the oldest first: when two of them are about one commit, the newer one has the last word
    for (const dep of rows.reverse()) if (!(await this.sendStatus(dep, app, now, reporter))) return false;
    return this.syncComments(app, now);
  }

  private async closeReport(app: Application, row: DeploymentReport, now: Date, reporter: () => Promise<GitReporter>): Promise<boolean> {
    const save = (data: Prisma.DeploymentReportUpdateManyMutationInput) => this.prisma.deploymentReport.updateMany({ where: { id: row.id }, data });
    const later = row.sha && row.context ? await this.prisma.deploymentReport.count({ where: { id: { not: row.id }, appId: row.appId, sha: row.sha, context: row.context, updatedAt: { gt: row.updatedAt } } }) : 0;
    if (!row.sha || !row.context || later) {
      await save({ settledAt: now }); // somebody else has spoken about that commit since
      return true;
    }
    try {
      await (await reporter()).setStatus({ sha: row.sha, state: "cancelled", context: row.context, description: NOT_FINISHED, url: null });
      await save({ state: "cancelled", problem: null, attempts: 0, nextAt: null, settledAt: now });
      return true;
    } catch (e) {
      const { problem, attempts, nextAt } = this.failed(e, row, app, now);
      await save({ problem, attempts, nextAt, settledAt: nextAt ? null : now });
      return nextAt === null;
    }
  }

  private async sendStatus(
    dep: { id: string; appId: string; status: string; commitSha: string | null; createdAt: Date; report: DeploymentReport | null; application: Application & { environment: { name: string } | null } },
    app: Application,
    now: Date,
    reporter: () => Promise<GitReporter>,
  ): Promise<boolean> {
    const state = reportState(dep.status);
    const final = state !== "pending";
    const newer = await this.prisma.deployment.findMany({ where: { appId: dep.appId, kind: { not: "ROLLBACK" }, createdAt: { gt: dep.createdAt } }, orderBy: { createdAt: "asc" }, take: PER_TICK, select: { commitSha: true } });
    // the pull request's head is what its newest deployment builds, whatever that deployment has recorded so far
    const head = dep.application.isPreview ? dep.application.prHeadSha : null;
    const spokenFor = (commit: string) => newer.some((n, i) => (n.commitSha ?? (i === newer.length - 1 ? head : null)) === commit); // a newer deployment of the same commit speaks for it
    const sha = dep.commitSha ?? (newer.length ? null : head);
    const context = statusContext(app.name, dep.application.isPreview ? "preview" : (dep.application.environment?.name ?? null));
    const said = dep.report?.state === "pending" ? dep.report.sha : null; // the commit that was told to wait for this deployment
    if (said && said === sha && !final) return true;
    const save = (data: Partial<Pick<DeploymentReport, "sha" | "context" | "state" | "problem" | "attempts" | "nextAt" | "settledAt">>) =>
      this.prisma.deploymentReport.upsert({ where: { deploymentId: dep.id }, create: { deploymentId: dep.id, appId: app.id, ...data }, update: data });
    try {
      if (said && said !== sha && !spokenFor(said)) {
        // the branch moved on, and this deployment builds another commit after all
        await (await reporter()).setStatus({ sha: said, state: "cancelled", context: dep.report?.context ?? context, description: NOT_FINISHED, url: null });
      }
      if (!sha || spokenFor(sha)) {
        if (final || said) await save({ state: said ? "cancelled" : null, problem: null, attempts: 0, nextAt: null, settledAt: final ? now : null }); // or it ended before the commit was known
        return true;
      }
      await (await reporter()).setStatus({ sha, state, context, description: describe(dep.status), url: this.deploymentUrl(dep.appId, dep.id) });
      await save({ sha, context, state, problem: null, attempts: 0, nextAt: null, settledAt: final ? now : null });
      return true;
    } catch (e) {
      const { problem, attempts, nextAt } = this.failed(e, dep.report, app, now);
      // given up: for good when it was the result, else only for "pending", so that the result is still sent
      await save(nextAt ? { problem, attempts, nextAt, settledAt: null } : final ? { problem, attempts, nextAt, settledAt: now } : { sha: said ?? sha, context, state: "pending", problem, attempts: 0, nextAt });
      return nextAt === null;
    }
  }

  private async syncComments(app: Application, now: Date): Promise<boolean> {
    const since = app.gitReportSince!;
    const previews = await this.prisma.application.findMany({
      where: { isPreview: true, prNumber: { not: null }, parentAppId: app.id },
      include: { deployments: { where: { kind: { not: "ROLLBACK" } }, orderBy: { createdAt: "desc" }, take: 1, select: { id: true, status: true, commitSha: true, createdAt: true } } },
    });
    const comments = await this.prisma.previewComment.findMany({ where: { appId: app.id, closed: false, commentId: { not: null } }, select: { prNumber: true } });
    const servers = previews.length ? await this.prisma.server.findMany({ where: { id: { in: [...new Set(previews.map((p) => p.serverId))] } }, select: { id: true, publicIp: true } }) : [];
    for (const p of previews) {
      const dep = p.deployments[0];
      if (p.prNumber === null || !dep || dep.createdAt < since) continue;
      const about = { status: dep.status as string, sha: dep.commitSha ?? p.prHeadSha, url: dep.status === "SUCCESS" || p.status === "RUNNING" ? appUrl(p, servers.find((s) => s.id === p.serverId)?.publicIp) : null, panelUrl: this.deploymentUrl(p.id, dep.id) };
      if (!(await this.syncComment(app, p.prNumber, about, now))) return false;
    }
    // the pull request was closed, or the preview expired: its app is gone
    for (const { prNumber } of comments) {
      if (previews.some((p) => p.prNumber === prNumber)) continue;
      if (!(await this.syncComment(app, prNumber, { status: null, sha: null, url: null, panelUrl: null }, now))) return false;
    }
    return true;
  }

  private async syncComment(app: Application, prNumber: number, about: { status: string | null; sha: string | null; url: string | null; panelUrl: string | null }, now: Date): Promise<boolean> {
    let row: PreviewComment | null = null;
    try {
      const where = { appId_prNumber: { appId: app.id, prNumber } };
      row = await this.prisma.previewComment.findUnique({ where });
      if (row?.nextAt && row.nextAt > now) return true;
      const interrupted = !!row && !row.commentId;
      row ??= await this.prisma.previewComment.create({ data: { appId: app.id, prNumber } });
      const body = commentBody({ id: row.id, appName: app.name, ...about });
      const bodyHash = createHash("sha256").update(body).digest("hex");
      if (row.bodyHash === bodyHash) return true;
      if (interrupted && !row.attempts && now.getTime() - row.updatedAt.getTime() < POSTING_MS) return true;
      const closed = about.status === null;
      const save = (data: Partial<PreviewComment>) => this.prisma.previewComment.update({ where: { id: row!.id }, data });
      try {
        const host = await this.reporter(app);
        let commentId = row.commentId ?? (interrupted ? await host.findComment(prNumber, commentMark(row.id), row.createdAt) : null);
        if (commentId) {
          try {
            await host.updateComment(prNumber, commentId, body);
          } catch (e) {
            if (!(e instanceof ReportError && e.problem === "not_found")) throw e;
            commentId = null; // somebody deleted it: a new one is posted, but not to say that there is nothing any more
          }
        }
        if (!commentId && !closed) commentId = await host.createComment(prNumber, body);
        await save({ commentId, bodyHash, closed, problem: null, attempts: 0, nextAt: null });
        return true;
      } catch (e) {
        const { problem, attempts, nextAt } = this.failed(e, row, app, now);
        // given up for this text; the next change of the preview tries again
        await save({ problem, attempts: nextAt ? attempts : 0, nextAt, ...(nextAt ? {} : { bodyHash, closed }) });
        return nextAt === null;
      }
    } catch (e) {
      this.logger.warn(`comment on pull request ${prNumber} for app ${app.id}: ${e instanceof Error ? e.name : "error"}`);
      return true;
    }
  }

  /** What becomes of a report the host did not take: `nextAt` null means it is given up. */
  private failed(e: unknown, before: Attempt | null, app: Application, now: Date): { problem: ReportProblem; attempts: number; nextAt: Date | null } {
    const err = e instanceof ReportError ? e : new ReportError("unreachable");
    const attempts = (before?.attempts ?? 0) + 1;
    if (err.problem === "no_permission" && app.gitSourceId) this.gitSources.dropTokens(app.gitSourceId); // a token keeps the permissions it was made with
    this.logger.warn(`git report for app ${app.id}: ${err.message}`);
    const again = (err.problem === "rate_limited" || err.problem === "unreachable") && attempts < MAX_ATTEMPTS;
    const wait = Math.min(MAX_WAIT_MS, Math.max(err.retryAfterMs ?? 0, 60_000 * 2 ** (attempts - 1)));
    return { problem: err.problem, attempts, nextAt: again ? new Date(now.getTime() + wait) : null };
  }

  private deploymentUrl(appId: string, deploymentId: string): string | null {
    const base = panelBase(this.config.get<string>("WEB_PUBLIC_URL"));
    return base ? `${base}/apps/${appId}/deployments/${deploymentId}` : null;
  }
}

function hostOf(gitUrl: string | null): string {
  return (/^(?:[a-z]+:\/\/)?(?:[^/@\s]*@)?([^/:\s]+)/i.exec(gitUrl ?? "")?.[1] ?? "").toLowerCase();
}
