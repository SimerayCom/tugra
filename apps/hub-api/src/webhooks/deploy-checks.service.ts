import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { z } from "zod";
import type { Application, AppChecksWait } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { loadProjectCtx } from "../common/resource-project";
import { ApplicationsService } from "../applications/applications.service";
import { isGitSourced } from "../applications/move-build";
import { GitSourcesService } from "../git-sources/git-sources.service";
import { heldByMigrationRun } from "./held-by-run";
import { isGithubUrl, repoFullName, type VerifiedPush } from "./webhook-verify";
import { GIVE_UP_AFTER_MS, judgeChecks, SETTLE_MS, type ChecksState, type CommitOrder } from "./deploy-checks";

const TICK_MS = 60_000;
/** A push whose checks failed, or that has none, is asked about less often: a re-run on GitHub can still turn it green. */
const SETTLED_RECHECK_MS = 5 * 60_000;
const PER_TICK = 100;

export const DeployChecksViewSchema = z.object({
  /** The setting can be used on this app: it is built from a github.com repository through a connected GitHub App. */
  available: z.boolean(),
  /** Why it cannot (null when it can). */
  reason: z.enum(["not_git", "no_github_app", "pinned_commit", "preview"]).nullable(),
  enabled: z.boolean(),
  /** The push that is held until its checks pass (null when there is none). */
  held: z
    .object({
      commit: z.string(),
      message: z.string().nullable(),
      state: z.enum(["waiting", "failed", "none", "no_permission", "expired"]),
      /** The names of the checks behind the state: the failed ones, or the ones still running. */
      detail: z.string().nullable(),
      since: z.string().datetime(),
      checkedAt: z.string().datetime().nullable(),
    })
    .nullable(),
});
export type DeployChecksView = z.infer<typeof DeployChecksViewSchema>;

type Gate = Pick<Application, "source" | "gitUrl" | "gitBranch" | "gitCommit" | "gitSourceId" | "isPreview" | "inlineDockerfile" | "composePath" | "deployAfterChecks" | "autoDeploy">;

/**
 * "Deploy only when the checks pass" (per app, off by default). A push is held (the newest of the branch wins) until every check GitHub
 * reports for that commit has passed; then exactly that commit is deployed. GitHub's check events wake it up at once, and a pass every minute
 * asks for the held pushes, so an App that does not send those events works too. Nothing is deployed on doubt: failed or missing checks, or a
 * missing permission, keep the push held and say why on the app.
 */
@Injectable()
export class DeployChecksService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DeployChecksService.name);
  private timer?: NodeJS.Timeout;
  private busy = false;
  /** Apps being judged now; true = an event arrived meanwhile, so judge once more. */
  private readonly running = new Map<string, boolean>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly gitSources: GitSourcesService,
    private readonly apps: ApplicationsService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // ── settings ──

  async get(userId: string, appId: string): Promise<DeployChecksView> {
    const app = await this.app(appId);
    if (!(await this.access.teamRole(userId, app.teamId))) throw new ForbiddenException("not a member of this team");
    await this.resourceAccess(userId, app);
    return this.view(app);
  }

  async set(userId: string, appId: string, enabled: boolean): Promise<DeployChecksView> {
    const app = await this.app(appId);
    await this.access.requirePermission(userId, app.teamId, "apps:config");
    await this.resourceAccess(userId, app);
    if (enabled) {
      const reason = await this.unavailable(app);
      if (reason) throw new BadRequestException(REASONS[reason]);
      if ((await this.gitSources.commitChecks(app.gitSourceId!, app.gitUrl!, app.gitBranch!)) === "no_permission") {
        const permissionsUrl = await this.gitSources.appPermissionsUrl(app.gitSourceId!);
        throw new ConflictException({
          statusCode: 409,
          code: "github_app_no_checks_permission",
          message: "the GitHub App may not read checks: give it Checks (read-only) and Commit statuses (read-only) under Repository permissions, accept the new permissions where the App is installed, then try again",
          permissionsUrl,
        });
      }
    }
    await this.prisma.application.update({ where: { id: appId }, data: { deployAfterChecks: enabled } });
    if (!enabled) await this.prisma.appChecksWait.deleteMany({ where: { appId } });
    await this.audit.log({ actor: userId, action: "app.deploy_after_checks.update", target: appId, meta: { enabled } });
    return this.view({ ...app, deployAfterChecks: enabled });
  }

  private async view(app: Application): Promise<DeployChecksView> {
    const [reason, w] = await Promise.all([this.unavailable(app), this.prisma.appChecksWait.findFirst({ where: { appId: app.id }, orderBy: { since: "desc" } })]);
    const expired = !!w && w.state === "waiting" && Date.now() - w.since.getTime() > GIVE_UP_AFTER_MS;
    return {
      available: !reason,
      reason,
      enabled: app.deployAfterChecks,
      held: w
        ? { commit: w.sha, message: w.message, state: expired ? "expired" : (w.state as ChecksState), detail: w.detail, since: w.since.toISOString(), checkedAt: w.checkedAt?.toISOString() ?? null }
        : null,
    };
  }

  private async unavailable(app: Gate): Promise<DeployChecksView["reason"]> {
    if (app.isPreview) return "preview";
    if (!isGitSourced(app) || !app.gitBranch) return "not_git";
    if (app.gitCommit) return "pinned_commit";
    if (!app.gitSourceId || !isGithubUrl(app.gitUrl)) return "no_github_app";
    const s = await this.prisma.gitSource.findUnique({ where: { id: app.gitSourceId }, select: { provider: true } });
    return s?.provider === "github" ? null : "no_github_app";
  }

  private async app(id: string): Promise<Application> {
    const app = await this.prisma.application.findUnique({ where: { id } });
    if (!app) throw new NotFoundException("application not found");
    return app;
  }

  private async resourceAccess(userId: string, app: Application): Promise<void> {
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: () => loadProjectCtx(this.prisma, app.environmentId).then((c) => c.projectId) });
  }

  // ── a push ──

  /** Hold a push of an app that has the setting on. Returns why it is not deployed now (the webhook's answer). */
  async hold(app: Application, push: VerifiedPush | null, message: string | null): Promise<string> {
    if (!push) return "deploys wait for GitHub checks, and this push is not one GitHub signed for the app's branch";
    if (await this.unavailable(app)) return "deploys wait for GitHub checks, and the app has no GitHub App to read them with";
    // A commit delivered again starts its wait afresh. Nothing is decided about the other held pushes here: see newest().
    const row = { repo: repoFullName(app.gitUrl)!, ref: `refs/heads/${app.gitBranch}`, message, state: "waiting", detail: null, since: new Date(), checkedAt: null };
    await this.prisma.appChecksWait.upsert({ where: { appId_sha: { appId: app.id, sha: push.commit } }, create: { appId: app.id, sha: push.commit, ...row }, update: row });
    return "waiting for its checks to pass";
  }

  /**
   * The newest of several held pushes, read from the branch: its head, else the one the others lead up to. The older ones, and the commits the
   * branch no longer has, are dropped. Null = nothing to judge now.
   */
  private async newest(app: Application, rows: AppChecksWait[]): Promise<AppChecksWait | null> {
    const places: (readonly [AppChecksWait, CommitOrder])[] = [];
    for (const r of rows) places.push([r, await this.gitSources.commitOrder(app.gitSourceId!, app.gitUrl!, r.sha, app.gitBranch!)]);
    if (places.every(([, p]) => p === null)) throw new Error("GitHub does not know these commits or the branch"); // they stay held, and are asked about again
    const off = places.filter(([, p]) => p !== "identical" && p !== "ahead").map(([r]) => r);
    if (off.some((r) => Date.now() - r.since.getTime() < SETTLE_MS)) return null; // GitHub may still show the branch as it was before that push
    for (const r of off) await this.drop(r, GONE);
    const on = places.filter(([, p]) => p === "identical" || p === "ahead");
    let best = on.find(([, p]) => p === "identical")?.[0] ?? null;
    if (!best) {
      for (const [r] of on) {
        const order = best && (await this.gitSources.commitOrder(app.gitSourceId!, app.gitUrl!, best.sha, r.sha));
        if (!best || order === "ahead" || (order === "diverged" && r.since > best.since)) best = r;
      }
    }
    for (const [r] of on) if (r !== best) await this.drop(r, "a newer push of the branch replaced it");
    return best;
  }

  /**
   * Why a held commit has no turn any more (null = it has one): the branch no longer has it, or a later commit was already deployed after its
   * checks passed, or serves. GitHub redelivers old pushes on request, and one of them must not roll the app back. The head of the branch
   * always has its turn, also when the branch was moved back to an older commit.
   */
  private async outOfTurn(app: Application, { sha, since }: AppChecksWait): Promise<string | null> {
    const place = await this.gitSources.commitOrder(app.gitSourceId!, app.gitUrl!, sha, app.gitBranch!);
    if (place === "identical") return null;
    if (place === null) throw new Error("GitHub does not know the commit or the branch"); // it stays held, and is asked about again
    if (place !== "ahead") return Date.now() - since.getTime() < SETTLE_MS ? null : GONE; // GitHub may still show the branch as it was before the push
    const serving = app.servingDeploymentId ? await this.prisma.deployment.findFirst({ where: { id: app.servingDeploymentId, appId: app.id }, select: { commitSha: true } }) : null;
    const checked = app.checkedCommit?.startsWith(markOf(app, "")) ? app.checkedCommit.split(" ")[2] : null;
    for (const done of new Set([checked, serving?.commitSha?.toLowerCase()])) {
      if (!done || done === sha || (await this.gitSources.commitOrder(app.gitSourceId!, app.gitUrl!, done, sha)) !== "behind") continue;
      // A later commit the branch was moved back from does not count.
      const still = await this.gitSources.commitOrder(app.gitSourceId!, app.gitUrl!, done, app.gitBranch!);
      if (still === "identical" || still === "ahead") return "a newer commit of the branch already had its turn";
    }
    return null;
  }

  /** GitHub reported something about a commit: judge the held pushes of that commit now. Not awaited by the webhook. */
  async onChecksEvent(sourceId: string, repo: string, sha: string): Promise<void> {
    const rows = await this.prisma.appChecksWait.findMany({ where: { sha, repo, app: { gitSourceId: sourceId } }, select: { appId: true } });
    for (const appId of new Set(rows.map((r) => r.appId))) await this.judge(appId);
  }

  async tick(): Promise<void> {
    if (this.busy) return; // a slow GitHub must not stack passes
    this.busy = true;
    try {
      const now = Date.now();
      const rows = await this.prisma.appChecksWait.findMany({
        where: { since: { gt: new Date(now - GIVE_UP_AFTER_MS) }, OR: [{ state: "waiting" }, { checkedAt: null }, { checkedAt: { lt: new Date(now - SETTLED_RECHECK_MS) } }] },
        orderBy: { checkedAt: { sort: "asc", nulls: "first" } },
        take: PER_TICK,
        select: { appId: true },
      });
      for (const appId of new Set(rows.map((r) => r.appId))) await this.judge(appId);
    } catch (e) {
      this.logger.warn(`checking the held pushes failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      this.busy = false;
    }
  }

  /** Judge one app's held push. One at a time per app; a call that arrives meanwhile makes the running one look again. Never throws. */
  async judge(appId: string): Promise<void> {
    if (this.running.has(appId)) {
      this.running.set(appId, true);
      return;
    }
    try {
      do {
        this.running.set(appId, false);
        await this.judgeOnce(appId);
      } while (this.running.get(appId));
    } catch (e) {
      // so one push that keeps failing never blocks the others' turn
      await this.prisma.appChecksWait.updateMany({ where: { appId }, data: { checkedAt: new Date() } }).catch(() => undefined);
      this.logger.warn(`the held push of app ${appId} could not be judged: ${e instanceof Error ? e.message : e}`); // it stays held; the next pass asks again
    } finally {
      this.running.delete(appId);
    }
  }

  private async judgeOnce(appId: string): Promise<void> {
    const held = await this.load(appId);
    if (!held.rows.length) return;
    const { app } = held;
    if (await heldByMigrationRun(this.prisma, appId)) {
      await this.prisma.appChecksWait.updateMany({ where: { appId }, data: { checkedAt: new Date() } }); // its turn is over: the others get theirs
      return;
    }
    const w = held.rows.length === 1 ? held.rows[0] : await this.newest(app, held.rows);
    if (!w) return;
    const checkedAt = new Date();
    const checks = await this.gitSources.commitChecks(app.gitSourceId!, app.gitUrl!, w.sha);
    const verdict = checks === "no_permission" ? { state: "no_permission" as const, detail: null } : judgeChecks(checks, checkedAt.getTime() - w.since.getTime());
    if (verdict.state === "waiting") {
      await this.prisma.appChecksWait.updateMany({ where: { id: w.id }, data: { state: "waiting", detail: verdict.detail, checkedAt } });
      return;
    }
    // Asking GitHub takes time: the app's settings, or the held pushes, may have changed meanwhile.
    if ((await this.load(appId)).rows.length !== 1) return this.judgeOnce(appId);
    const late = await this.outOfTurn(app, w);
    if (late) return this.drop(w, late);
    if (verdict.state !== "passed") {
      const { count } = await this.prisma.appChecksWait.updateMany({ where: { id: w.id }, data: { state: verdict.state, detail: verdict.detail, checkedAt } });
      if (count && verdict.state !== w.state) await this.skipped(appId, w, AUDIT_WHY[verdict.state], verdict.detail);
      return;
    }
    const now = await this.load(appId);
    if (now.rows.length !== 1 || now.rows[0].id !== w.id) return this.judgeOnce(appId);
    if (await this.alreadyRuns(now.app, w.sha)) return this.drop(w, "that commit already runs");
    // The key makes this at most one deploy per held push; the row goes only after the deploy is on the queue, so a restart in between loses nothing.
    await this.apps.deployCheckedCommit(appId, `checks:${w.id}`, { sha: w.sha, message: w.message });
    await this.prisma.application.update({ where: { id: appId }, data: { checkedCommit: markOf(app, w.sha) } });
    await this.prisma.appChecksWait.deleteMany({ where: { id: w.id, since: w.since } });
    await this.audit.log({ actor: "webhook", action: "app.deploy", target: appId, meta: { trigger: "checks-passed", ref: w.ref, commit: w.sha } });
  }

  /** The app and its held pushes. Those it no longer waits for (another branch or repository, the setting turned off) are removed. */
  private async load(appId: string): Promise<{ app: Application; rows: AppChecksWait[] }> {
    const [app, rows] = await Promise.all([this.app(appId), this.prisma.appChecksWait.findMany({ where: { appId }, orderBy: { since: "asc" } })]);
    if (!rows.length) return { app, rows };
    const on = app.deployAfterChecks && app.autoDeploy && !(await this.unavailable(app));
    const wanted = rows.filter((r) => on && r.ref === `refs/heads/${app.gitBranch}` && r.repo === repoFullName(app.gitUrl));
    for (const r of rows) if (!wanted.includes(r)) await this.drop(r, "the app's deploy settings changed while the push was waiting for its checks");
    return { app, rows: wanted };
  }

  private async drop(w: AppChecksWait, reason: string): Promise<void> {
    // `since` too: the same commit may have been pushed again meanwhile, and that push is a new one.
    if ((await this.prisma.appChecksWait.deleteMany({ where: { id: w.id, since: w.since } })).count) await this.skipped(w.appId, w, reason, null);
  }

  /** The commit is what serves now and no deploy is on its way (someone used Deploy while the push was held). */
  private async alreadyRuns(app: Application, sha: string): Promise<boolean> {
    if (!app.servingDeploymentId) return false;
    const [serving, open] = await Promise.all([
      this.prisma.deployment.findFirst({ where: { id: app.servingDeploymentId, appId: app.id }, select: { commitSha: true } }),
      this.prisma.deployment.count({ where: { appId: app.id, status: { in: ["QUEUED", "RUNNING"] } } }),
    ]);
    return open === 0 && serving?.commitSha?.toLowerCase() === sha;
  }

  private async skipped(appId: string, w: { ref: string; sha: string }, reason: string, checks: string | null): Promise<void> {
    await this.audit.log({ actor: "webhook", action: "app.deploy.skipped", target: appId, meta: { trigger: "git-push", ref: w.ref, commit: w.sha, reason, ...(checks ? { checks } : {}) } });
  }
}

/** Application.checkedCommit: the commit with the repository and branch it is about, so a switch to another branch starts afresh. */
const markOf = (app: Pick<Application, "gitUrl" | "gitBranch">, sha: string): string => `${repoFullName(app.gitUrl)} refs/heads/${app.gitBranch} ${sha}`;

const GONE = "the commit is no longer on the branch";

const AUDIT_WHY: Record<Exclude<ChecksState, "waiting">, string> = {
  failed: "checks failed",
  none: "GitHub reports no check for this commit",
  no_permission: "the GitHub App may not read checks",
};

const REASONS: Record<NonNullable<DeployChecksView["reason"]>, string> = {
  preview: "a preview follows its pull request; set this on the app itself",
  not_git: "only an app built from a git branch can wait for checks",
  pinned_commit: "the app is pinned to a commit, so a push does not change what it deploys",
  no_github_app: "waiting for checks needs a github.com repository connected through a GitHub App (Git sources)",
};
