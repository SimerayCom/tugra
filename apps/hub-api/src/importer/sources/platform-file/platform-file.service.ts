import { randomBytes } from "node:crypto";
import { BadRequestException, HttpException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { AppDatabaseLinksService } from "../../../applications/app-database-links.service";
import { ApplicationsService } from "../../../applications/applications.service";
import { AuditService } from "../../../audit/audit.service";
import { TeamAccessService } from "../../../common/team-access.service";
import { DatabasesService } from "../../../databases/databases.service";
import { stripHttpsUserinfo } from "../../../deploy/git-url";
import { PrismaService } from "../../../prisma/prisma.service";
import { ScheduledTasksService } from "../../../scheduled-tasks/scheduled-tasks.service";
import type { PlatformFileApplyInput, PlatformFilePreviewInput, PlatformFilePreviewView, PlatformFileResult } from "./dto";
import { PlatformFileError } from "./fields";
import { NOTE_LEVELS, type FileDatabase } from "./model";
import { readPlatformFiles, type PlatformRead } from "./read";
import type { SettledApp } from "./settle";
import { RunProgressService, withProgress } from "../../../run-progress/run-progress.service";

type AppResult = PlatformFileResult["apps"][number];

/**
 * Import from the project file of another platform. The file is read on every call and never stored; the preview and the result name variables but
 * hold no value of one. Every write goes through the service that owns it, so permissions, checks, encryption and the audit log are the usual
 * ones. Nothing is deployed.
 */
@Injectable()
export class PlatformFileService {
  private readonly logger = new Logger(PlatformFileService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly apps: ApplicationsService,
    private readonly databases: DatabasesService,
    private readonly links: AppDatabaseLinksService,
    private readonly tasks: ScheduledTasksService,
    @Optional() private readonly runs?: RunProgressService,
  ) {}

  async preview(userId: string, input: PlatformFilePreviewInput): Promise<PlatformFilePreviewView> {
    const teamId = await this.requireTarget(userId, input);
    const read = this.read(input);
    const existing = await this.existing(teamId, input.environmentId, read);
    return {
      format: read.format,
      apps: read.apps.map((a) => {
        const given = repositoryFor(input, a);
        const repository = a.create.source === "IMAGE" ? null : (a.repository ?? (given.url ? stripHttpsUserinfo(given.url).url : null));
        const names = [...a.variables];
        return {
          ref: a.ref,
          name: a.name,
          role: a.role,
          image: a.create.source === "IMAGE" && a.usable ? (a.create.image ?? null) : null,
          repository,
          branch: a.create.source === "IMAGE" ? null : (a.create.gitBranch ?? given.branch ?? null),
          buildType: a.create.buildType ?? null,
          port: a.create.containerPort ?? null,
          variables: names.filter(([, v]) => !v.secrets).map(([k]) => k),
          generated: names.filter(([, v]) => v.secrets).map(([k]) => k),
          missing: listOf(a.missing),
          databases: a.databases,
          volumes: a.volumes.map((v) => v.path),
          tasks: a.tasks.map((t) => ({ name: t.name, schedule: t.schedule })),
          domains: a.domains,
          exists: existing.apps.has(a.name),
          needsRepository: a.needsRepository && !given.url,
          usable: a.usable,
        };
      }),
      databases: read.databases.map((d) => ({ ref: d.ref, name: d.name, engine: d.engine, version: d.version ?? null, exists: existing.databases.has(d.name) })),
      notes: read.notes.map((n) => ({ ...n, level: NOTE_LEVELS[n.code] })),
    };
  }

  async apply(userId: string, input: PlatformFileApplyInput): Promise<PlatformFileResult> {
    const teamId = await this.requireTarget(userId, input);
    const read = this.read(input);
    const chosen = read.apps.filter((a) => input.apps.includes(a.ref) && a.usable);
    const wanted = read.databases.filter((d) => input.databases.includes(d.ref));
    if (!chosen.length && !wanted.length) throw new BadRequestException({ statusCode: 400, code: "nothing_chosen", message: "choose at least one app or database" });
    // refused before the first one is made, not half-way through
    if (chosen.some((a) => a.needsRepository && !repositoryFor(input, a).url)) throw new BadRequestException({ statusCode: 400, code: "repository_needed", message: "the file does not say which repository the apps are built from" });
    if (wanted.length || chosen.some((a) => a.databases.length)) await this.access.requirePermission(userId, teamId, "databases");
    const existing = await this.existing(teamId, input.environmentId, read);

    const lines = [...wanted.map((d) => ({ id: `database:${d.ref}`, name: d.name })), ...chosen.map((a) => ({ id: `app:${a.ref}`, name: a.name }))];
    return withProgress(this.runs, { kind: "import.platform_file", userId, teamId, items: lines }, async (run) => {
      const databases: PlatformFileResult["databases"] = [];
      const databaseIds = new Map<string, string>();
      for (const d of wanted) {
        run.start(`database:${d.ref}`);
        const row = await this.createDatabase(userId, input, d, existing.databases.get(d.name));
        run.end(`database:${d.ref}`, row.status === "failed" ? (row.error ?? row.status) : null);
        databases.push(row);
        if (row.id) databaseIds.set(d.ref, row.id);
      }
      // A value made for an app that exists already cannot be made again: whoever shares it has to be given the same one by hand.
      const spent = new Set(read.apps.filter((a) => existing.apps.has(a.name)).flatMap((a) => [...a.variables.values()].flatMap((v) => v.secrets ?? [])));
      const apps: AppResult[] = [];
      for (const a of chosen) {
        const had = existing.apps.get(a.name);
        if (had) apps.push({ ref: a.ref, name: a.name, status: "exists", id: had, missing: [], problems: [] });
        else {
          run.start(`app:${a.ref}`);
          const row = await this.createApp(userId, input, a, databaseIds, spent);
          apps.push(row);
          run.end(`app:${a.ref}`, row.status === "failed" ? (row.error ?? row.status) : row.problems.length ? row.problems[0]!.error : null);
        }
      }
      const made = (rows: { status: string }[]) => rows.filter((r) => r.status === "created").length;
      await this.audit.log({ actor: userId, action: "import.platform_file", target: teamId, meta: { format: read.format, apps: made(apps), databases: made(databases) } });
      return { apps, databases };
    });
  }

  private async createDatabase(userId: string, input: PlatformFileApplyInput, d: FileDatabase, had: string | undefined): Promise<PlatformFileResult["databases"][number]> {
    const row = { ref: d.ref, name: d.name };
    if (had) return { ...row, status: "exists", id: had };
    try {
      const version = d.version && /^\d{1,3}(\.\d{1,3}){0,2}$/.test(d.version) ? d.version : undefined;
      const made = await this.databases.create(userId, { name: d.name, serverId: input.serverId, environmentId: input.environmentId, engine: d.engine, ...(version ? { version } : {}) });
      return { ...row, status: "created", id: made.id };
    } catch (e) {
      return { ...row, status: "failed", error: this.reasonOf(e, d.name) };
    }
  }

  private async createApp(userId: string, input: PlatformFileApplyInput, a: SettledApp, databaseIds: Map<string, string>, spent: Set<string>): Promise<AppResult> {
    const missing = new Map(a.missing);
    const env: Record<string, string> = {};
    for (const [key, v] of a.variables) {
      if (v.secrets?.some((s) => spent.has(s))) missing.set(key, "generated_elsewhere");
      else env[key] = v.value;
    }
    const isImage = a.create.source === "IMAGE";
    const given = repositoryFor(input, a);
    const row = { ref: a.ref, name: a.name };
    // a line break in a value is allowed only on a variable that is marked for it
    const envFlags = Object.fromEntries(Object.entries(env).filter(([, v]) => /[\r\n]/.test(v)).map(([k]) => [k, { multiline: true }]));
    let id: string;
    try {
      const made = await this.apps.create(userId, {
        ...a.create,
        serverId: input.serverId,
        environmentId: input.environmentId,
        env,
        ...(Object.keys(envFlags).length ? { envFlags } : {}),
        ...(isImage ? {} : { gitUrl: a.create.gitUrl ?? given.url, gitBranch: a.create.gitBranch ?? given.branch, gitSourceId: input.gitSourceId }),
        tags: ["imported"],
        deploy: false,
      });
      id = made.id;
    } catch (e) {
      return { ...row, status: "failed", error: this.reasonOf(e, a.name), missing: [], problems: [] };
    }

    // The app exists from here on: a setting that is refused is reported and the others still go in.
    const problems: AppResult["problems"] = [];
    const set = async (field: string, run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (e) {
        problems.push({ field, error: this.reasonOf(e, a.name) });
      }
    };
    const { build, command, hooks, health, limits, deploy, restart } = a;
    if (build) await set("build", () => this.apps.setBuild(userId, id, build));
    if (command) await set("command", () => this.apps.setContainerCommand(userId, id, command));
    if (hooks) await set("releaseCommand", () => this.apps.setDeployHooks(userId, id, hooks.preDeployCommand, null));
    if (health) await set("healthCheck", () => this.apps.setHealthCheck(userId, id, health));
    if (limits) await set("limits", () => this.apps.setLimits(userId, id, limits));
    if (deploy) await set("deploySettings", () => this.apps.setDeploySettings(userId, id, deploy));
    if (restart) await set("restart", () => this.apps.setRestartPolicy(userId, id, restart.restartPolicy, restart.maxRetries));
    if (a.volumes.length) await set("volumes", () => this.apps.setVolumes(userId, id, a.volumes));
    if (a.watchPaths.length) await set("watchPaths", () => this.apps.setWatchPaths(userId, id, a.watchPaths));
    if (a.autoDeployOff) await set("autoDeploy", () => this.apps.setAutoDeploy(userId, id, false));
    for (const task of a.tasks) await set(`task ${task.name}`, () => this.tasks.create(userId, id, task));
    for (const link of a.databases) {
      const databaseId = databaseIds.get(link.ref);
      if (!databaseId) missing.set(link.key, "service_reference");
      else await set(link.key, () => this.links.create(userId, id, { databaseId, envVar: link.key }));
    }
    return { ...row, status: "created", id, missing: listOf(missing), problems };
  }

  /** The server and the environment are of one team, and the caller may create apps there. */
  private async requireTarget(userId: string, input: { serverId: string; environmentId: string }): Promise<string> {
    const server = await this.prisma.server.findUnique({ where: { id: input.serverId }, select: { teamId: true } });
    if (!server || !(await this.access.membershipAccess(userId, server.teamId))) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "apps:config");
    const environment = await this.prisma.environment.findUnique({ where: { id: input.environmentId }, select: { project: { select: { id: true, teamId: true } } } });
    if (!environment || environment.project.teamId !== server.teamId) throw new BadRequestException("environment not found in this team");
    await this.access.requireProjectAccess(userId, server.teamId, environment.project.id);
    return server.teamId;
  }

  private read(input: PlatformFilePreviewInput): PlatformRead {
    const made = new Map<string, string>();
    const secret = (id: string): string => {
      const value = made.get(id) ?? randomBytes(32).toString("base64url");
      made.set(id, value);
      return value;
    };
    try {
      return readPlatformFiles(input.files, secret);
    } catch (e) {
      if (e instanceof PlatformFileError) throw new BadRequestException({ statusCode: 400, code: e.code, message: e.message, file: e.file ?? null, line: e.line ?? null });
      throw e;
    }
  }

  /** What is in the environment under a name of the file. A second run after a failure goes on where the first one stopped. */
  private async existing(teamId: string, environmentId: string, read: PlatformRead): Promise<{ apps: Map<string, string>; databases: Map<string, string> }> {
    const [apps, databases] = await Promise.all([
      this.prisma.application.findMany({ where: { teamId, environmentId, isPreview: false, name: { in: read.apps.map((a) => a.name) } }, select: { id: true, name: true } }),
      this.prisma.database.findMany({ where: { teamId, environmentId, name: { in: read.databases.map((d) => d.name) } }, select: { id: true, name: true, engine: true } }),
    ]);
    const engineOf = new Map(read.databases.map((d) => [d.name, d.engine as string]));
    return { apps: new Map(apps.map((a) => [a.name, a.id])), databases: new Map(databases.filter((d) => engineOf.get(d.name) === d.engine).map((d) => [d.name, d.id])) };
  }

  /** What the service that refused said; an unexpected error stays in the hub's log, by its kind only. */
  private reasonOf(e: unknown, name: string): string {
    if (e instanceof HttpException && e.getStatus() < 500) return e.message.slice(0, 300);
    this.logger.warn(`import of "${name}" from a file: ${e instanceof Error ? e.name : "error"}`);
    return "internal error";
  }
}

const listOf = <R>(missing: Map<string, R>): Array<{ key: string; reason: R }> => [...missing].map(([key, reason]) => ({ key, reason }));

/** What the caller says about the repository of an app: its own entry, else the one for all of them. */
function repositoryFor(input: PlatformFilePreviewInput, app: SettledApp): { url?: string; branch?: string } {
  const own = input.repositories && Object.hasOwn(input.repositories, app.ref) ? input.repositories[app.ref] : undefined;
  return own ? { url: own.url, branch: own.branch ?? input.branch } : { url: input.repository, branch: input.branch };
}
