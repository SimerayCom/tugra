import { BadRequestException, ConflictException, HttpException, Injectable, Logger, Optional } from "@nestjs/common";
import { assertScopes } from "../../api-tokens/scopes.guard";
import { AppDatabaseLinksService } from "../../applications/app-database-links.service";
import { ApplicationsService } from "../../applications/applications.service";
import { AuditService } from "../../audit/audit.service";
import { BackupsService } from "../../backups/backups.service";
import { CryptoService } from "../../crypto/crypto.service";
import { DatabasesService } from "../../databases/databases.service";
import { DeployGatesService } from "../../deploy-gates/deploy-gates.service";
import { CommitStatusService } from "../../git-sources/commit-status/commit-status.service";
import { gitSourcesUsableBy } from "../../git-sources/source-scope";
import { PrismaService } from "../../prisma/prisma.service";
import { ProjectsService } from "../../projects/projects.service";
import { ScheduledTasksService } from "../../scheduled-tasks/scheduled-tasks.service";
import { VolumeBackupsService } from "../../volume-backups/volume-backups.service";
import { DeployChecksService } from "../../webhooks/deploy-checks.service";
import { nodesOf, type ExportInput } from "../export/blueprint";
import { ProjectExportService } from "../export/export.service";
import { placeOf, planOf, type OnlyHere, type Plan, type Planned, type TeamNames } from "../plan/plan";
import { BlueprintFileError, readBlueprint, type BlueprintFile } from "../plan/read";
import { PlanProblem, type Made, type Services } from "../plan/settle";
import type { ProjectFileApplyInput, ProjectFilePlan, ProjectFilePlanInput, ProjectFileResult } from "./dto";
import { RunProgressService, withProgress, type RunTracker } from "../../run-progress/run-progress.service";

type ResultItem = ProjectFileResult["items"][number];
type Deleted = ProjectFileResult["deleted"][number];

/** What a setting is not written for although the comparison listed it. */
const REASONS: Partial<Record<PlanProblem["code"], string>> = {
  by_hand: "this cannot be changed from a file; change it on its page",
  name_not_found: "nothing of this name was found",
};

/**
 * Brings a project to the settings of a file. The file is read on every call and never stored. What it does not name stays, what is only here is
 * deleted only when it is asked for by its ref, and the data on the volumes is kept even then. Every write goes through the service that owns the
 * setting, so permissions, checks and the audit log are the usual ones. Nothing is deployed.
 */
/** The line of the live progress an item has: what is new has no reference yet. */
const lineOf = (i: Planned): string => i.ref ?? `new:${i.kind}:${i.environment ?? ""}:${i.name}`;

@Injectable()
export class ProjectFileService {
  private readonly logger = new Logger(ProjectFileService.name);
  /** Projects a file is being applied to now. */
  private readonly busy = new Set<string>();
  private readonly services: Services;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
    private readonly exports: ProjectExportService,
    private readonly projects: ProjectsService,
    private readonly apps: ApplicationsService,
    private readonly databases: DatabasesService,
    backups: BackupsService,
    volumeBackups: VolumeBackupsService,
    gates: DeployGatesService,
    checks: DeployChecksService,
    reports: CommitStatusService,
    private readonly tasks: ScheduledTasksService,
    links: AppDatabaseLinksService,
    @Optional() private readonly runs?: RunProgressService,
  ) {
    this.services = { apps, databases, backups, volumeBackups, gates, checks, reports, tasks, links };
  }

  async plan(userId: string, input: ProjectFilePlanInput): Promise<ProjectFilePlan> {
    const { plan, file, fingerprint } = await this.compare(userId, input);
    return {
      fingerprint,
      changes: plan.items.some((i) => i.action === "create" || i.action === "change"),
      fileProject: typeof file.project.name === "string" ? file.project.name.slice(0, 200) : null,
      items: plan.items.map(({ kind, ref, environment, name, action, changes, notes, kept, needs }) => ({ kind, ref, environment, name, action, changes, notes, kept, needs })),
      onlyHere: plan.onlyHere,
    };
  }

  async apply(user: { userId: string; scopes: readonly string[] }, input: ProjectFileApplyInput): Promise<ProjectFileResult> {
    if (input.delete.length) assertScopes(user.scopes, ["delete"]); // as for deleting each of them
    const { userId } = user;
    // who may not open the project learns nothing about it, not even that a file is being applied
    const first = await this.compare(userId, input);
    if (this.busy.has(input.projectId)) throw new ConflictException({ statusCode: 409, code: "already_applying", message: "a file is being applied to this project already" });
    this.busy.add(input.projectId);
    try {
      this.assertSame(first.fingerprint, input.fingerprint);
      // read again now that no other file can be applied in between
      const { plan, fingerprint, teamId } = await this.compare(userId, input);
      this.assertSame(fingerprint, input.fingerprint);
      const chosen = this.toDelete(plan, input.delete);
      const lines = [
        ...plan.items.filter((i) => i.action === "create" || i.action === "change").map((i) => ({ id: lineOf(i), name: i.name })),
        ...chosen.map((o) => ({ id: `delete:${o.ref}`, name: o.name })),
      ];
      const result = await withProgress(this.runs, { kind: "project.file", userId, teamId, items: lines }, (run) => this.write(userId, input.projectId, plan, chosen, run));
      const count = (status: ResultItem["status"]) => result.items.filter((i) => i.status === status).length;
      await this.audit.log({
        actor: userId,
        action: "project.file.apply",
        target: input.projectId,
        meta: { created: count("created"), changed: count("changed"), failed: count("failed"), deleted: result.deleted.filter((d) => d.status === "deleted").length, complete: result.complete },
      });
      return result;
    } finally {
      this.busy.delete(input.projectId);
    }
  }

  private assertSame(now: string, confirmed: string): void {
    if (now !== confirmed) throw new ConflictException({ statusCode: 409, code: "changed_since_plan", message: "the project or the file changed since the comparison: compare again" });
  }

  private toDelete(plan: Plan, refs: readonly string[]): OnlyHere[] {
    const chosen = plan.onlyHere.filter((o) => refs.includes(o.ref));
    if (chosen.length !== new Set(refs).size) throw new BadRequestException({ statusCode: 400, code: "not_deletable", message: "only what the comparison lists as missing in the file can be deleted" });
    // a task goes with its app
    const apps = new Set(chosen.filter((o) => o.kind === "app").map((o) => o.ref));
    return chosen.filter((o) => o.kind !== "task" || !apps.has(`app:${plan.taskApps.get(o.ref)}`));
  }

  private async compare(userId: string, input: ProjectFilePlanInput): Promise<{ plan: Plan; file: BlueprintFile; fingerprint: string; teamId: string }> {
    const now = await this.exports.read(userId, input.projectId); // asks for every permission first
    const names = await this.namesOf(now.project.teamId, now.project.id);
    const imageScanOff = !(await this.services.gates.imageScanOn());
    if (input.serverId && !names.server.some((s) => s.id === input.serverId)) throw new BadRequestException({ statusCode: 400, code: "server_not_found", message: "server not found in this team" });
    let file: BlueprintFile;
    try {
      file = readBlueprint(input.file);
    } catch (e) {
      if (e instanceof BlueprintFileError) throw new BadRequestException({ statusCode: 400, code: e.code, message: e.message, line: e.line ?? null });
      throw e;
    }
    return this.exports.readable(() => ({ file, plan: planOf(file, now, names, { serverId: input.serverId, imageScanOff }), fingerprint: this.fingerprint(now, names, imageScanOff, input), teamId: now.project.teamId }));
  }

  /** Changes with everything the comparison looks at. It is keyed: the settings can hold secrets, and a bare hash of them could be guessed at. */
  private fingerprint(now: ExportInput, names: TeamNames, imageScanOff: boolean, input: ProjectFilePlanInput): string {
    const state = [...nodesOf(now).byId].map(([id, n]) => [id, n.stored] as const).sort(([a], [b]) => (a < b ? -1 : 1));
    const environments = now.project.environments.map((e) => [e.id, e.name, e.isDefault, e.variables.map((v) => v.key).sort(), e.applications.flatMap((a) => a.scheduledTasks.map((t) => t.id)).sort()]).sort();
    return this.crypto.hmac(JSON.stringify(["project-file", now.project.id, state, environments, now.project.variables.map((v) => v.key).sort(), names, imageScanOff, input.serverId ?? null, input.file]));
  }

  private async namesOf(teamId: string, projectId: string): Promise<TeamNames> {
    const q = { where: { teamId }, select: { id: true, name: true }, orderBy: { id: "asc" } } as const;
    const [server, cluster, gitSource, registry, destination, secretStore, testProfile] = await Promise.all([
      this.prisma.server.findMany(q),
      this.prisma.cluster.findMany(q),
      this.prisma.gitSource.findMany({ ...q, where: gitSourcesUsableBy(teamId) }),
      this.prisma.registry.findMany(q),
      this.prisma.backupDestination.findMany(q),
      this.prisma.secretProvider.findMany(q),
      this.prisma.testProfile.findMany({ ...q, where: { teamId, OR: [{ projectId: null }, { projectId }] } }),
    ]);
    return { server, cluster, gitSource, registry, destination, secretStore, testProfile };
  }

  private async write(userId: string, projectId: string, plan: Plan, chosen: readonly OnlyHere[], run: RunTracker): Promise<ProjectFileResult> {
    const items: ResultItem[] = [];
    /** One line of the live progress: a part that went in with a refused setting counts as failed, as in the result. */
    const tell = async (i: Planned, work: () => Promise<ResultItem>): Promise<ResultItem> => {
      run.start(lineOf(i));
      const row = await work();
      const bad = row.status === "failed" || row.status === "blocked" || row.problems.length > 0;
      run.end(lineOf(i), bad ? (row.problems[0]?.error ?? row.status) : null);
      return row;
    };
    const environments = new Map<string, string>();
    const databaseIds = new Map(plan.databaseIds);
    const made: Made = { databaseId: (environment, name) => databaseIds.get(placeOf(environment, name)) };

    const heads = plan.items.filter((i) => i.kind === "project" || i.kind === "environment");
    for (const i of heads) items.push(await tell(i, () => this.head(userId, projectId, i, environments)));
    // every database is there before the first app is linked to one
    const resources = [...plan.items.filter((i) => i.kind === "database"), ...plan.items.filter((i) => i.kind === "app")];
    for (const i of resources) {
      const row = await tell(i, () => this.resource(userId, i, environments.get(i.environment ?? ""), made));
      if (i.kind === "database" && row.id && row.status === "created") databaseIds.set(placeOf(i.environment ?? "", i.name), row.id);
      items.push(row);
    }

    const failed = items.some((i) => i.status === "failed" || i.status === "blocked" || i.problems.length > 0);
    const deleted: Deleted[] = [];
    // apps before the databases they are linked to; and nothing goes while its replacement may not be there
    const order = { task: 0, app: 1, database: 2 } as const;
    for (const o of [...chosen].sort((a, b) => order[a.kind] - order[b.kind])) {
      if (failed) {
        run.end(`delete:${o.ref}`, "left alone: something above it failed");
        deleted.push({ ref: o.ref, kind: o.kind, name: o.name, status: "skipped" });
        continue;
      }
      run.start(`delete:${o.ref}`);
      const gone = await this.remove(userId, plan, o);
      run.end(`delete:${o.ref}`, gone.status === "deleted" ? null : (gone.error ?? gone.status));
      deleted.push(gone);
    }
    return { items, deleted, complete: !failed && deleted.every((d) => d.status === "deleted") };
  }

  private row(i: Planned, over: Partial<ResultItem>): ResultItem {
    return { kind: i.kind, environment: i.environment, name: i.name, id: i.id ?? null, status: i.action === "blocked" ? "blocked" : "unchanged", written: [], problems: [], warnings: [], ...over };
  }

  private async head(userId: string, projectId: string, i: Planned, environments: Map<string, string>): Promise<ResultItem> {
    if (i.kind === "environment" && i.id) environments.set(i.name, i.id);
    if (i.action !== "create") return this.row(i, {});
    try {
      const project = await this.projects.addEnvironment(userId, projectId, i.name);
      const id = project.environments.find((e) => e.name === i.name)?.id;
      if (id) environments.set(i.name, id);
      return this.row(i, { id: id ?? null, status: id ? "created" : "failed" });
    } catch (e) {
      return this.row(i, { status: "failed", problems: [{ paths: ["name"], error: this.reasonOf(e, i.name) }] });
    }
  }

  private async resource(userId: string, i: Planned, environmentId: string | undefined, made: Made): Promise<ResultItem> {
    if (i.action === "none" || i.action === "blocked") return this.row(i, {});
    let id = i.id;
    if (!id) {
      if (!environmentId) return this.row(i, { status: "failed", problems: [{ paths: [], error: "its environment could not be made" }] });
      try {
        id = await this.create(userId, i, environmentId);
      } catch (e) {
        return this.row(i, { status: "failed", problems: [{ paths: [], error: this.reasonOf(e, i.name) }] });
      }
    }
    // It exists from here on: a setting that is refused is reported and the others still go in.
    const out = this.row(i, { id, status: i.id ? "changed" : "created" });
    for (const work of i.work) {
      try {
        const answer = await work.run(this.services, userId, id, made);
        out.written.push(...work.paths);
        const warnings = (answer as { warnings?: unknown } | undefined)?.warnings;
        if (Array.isArray(warnings)) out.warnings.push(...warnings.filter((w): w is string => typeof w === "string"));
      } catch (e) {
        out.problems.push({ paths: work.paths, error: this.reasonOf(e, i.name) });
      }
    }
    if (i.id && !out.written.length) out.status = "failed";
    return out;
  }

  private async create(userId: string, i: Planned, environmentId: string): Promise<string> {
    if (i.make?.kind === "app") return (await this.apps.create(userId, { ...i.make.input, environmentId, deploy: false })).id;
    if (i.make?.kind === "database") return (await this.databases.createPinned(userId, { ...i.make.input, environmentId }, { database: i.make.database })).id;
    throw new BadRequestException("nothing to create");
  }

  private async remove(userId: string, plan: Plan, o: OnlyHere): Promise<Deleted> {
    const id = o.ref.slice(o.ref.indexOf(":") + 1);
    const row = { ref: o.ref, kind: o.kind, name: o.name };
    try {
      if (o.kind === "task") await this.tasks.remove(userId, plan.taskApps.get(o.ref)!, id);
      else if (o.kind === "app") await this.apps.remove(userId, id, { keepVolumes: true });
      else await this.databases.remove(userId, id, { keepVolume: true });
      return { ...row, status: "deleted" };
    } catch (e) {
      return { ...row, status: "failed", error: this.reasonOf(e, o.name) };
    }
  }

  /** What the service that refused said; an unexpected error stays in the hub's log, by its kind only. */
  private reasonOf(e: unknown, name: string): string {
    if (e instanceof PlanProblem) return REASONS[e.code] ?? "this cannot be written";
    if (e instanceof HttpException && e.getStatus() < 500) return e.message.slice(0, 300);
    this.logger.warn(`applying a file to "${name}": ${e instanceof Error ? e.name : "error"}`);
    return "internal error";
  }
}
