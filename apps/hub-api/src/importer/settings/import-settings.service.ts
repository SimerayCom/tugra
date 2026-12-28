import { randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { TeamAccessService } from "../../common/team-access.service";
import { AuditService } from "../../audit/audit.service";
import { ImporterService } from "../importer.service";
import { NotificationsService } from "../../notifications/notifications.service";
import { DestinationsService } from "../../destinations/destinations.service";
import { SharedVariablesService } from "../../shared-variables/shared-variables.service";
import { ScheduledTasksService } from "../../scheduled-tasks/scheduled-tasks.service";
import { CleanupService } from "../../server-ops/cleanup.service";
import { TeamsService } from "../../teams/teams.service";
import { ApplicationsService } from "../../applications/applications.service";
import { DatabasesService } from "../../databases/databases.service";
import { BackupsService } from "../../backups/backups.service";
import { channelName, providerConfig } from "./coolify-settings-map";
import { buildSettingsPlan, destinationKey, taskKey, type PlannedEntry, type SettingsPlan } from "./settings-plan";
import type { ImportSettingsApplyInput, ImportSettingsPreviewInput } from "./settings.dto";
import { SETTINGS_SECTIONS, type RawSettings, type SettingsPreview, type SettingsSection, type TargetContext } from "./settings-types";
import { RunProgressService, withProgress } from "../../run-progress/run-progress.service";

/** Outcome of one selected entry. Codes are fixed strings (the web translates them); no source text, no secret. */
export interface SettingsEntryResult {
  id: string;
  section: SettingsSection;
  status: "created" | "skipped" | "failed";
  code?: string;
  /** Tugra channels this entry created (so the review screen can offer "Send test message" per channel). */
  channels?: Array<{ id: string; name: string; skipped?: boolean }>;
  /** Shown ONCE: the data key of a new encrypted backup destination (it cannot be read again). */
  recoveryKey?: string;
  targetId?: string;
}

export interface SettingsApplyResult {
  results: SettingsEntryResult[];
  counts: { created: number; skipped: number; failed: number };
}

/** The sections a guided move carries on its own: they are held until the switch (tasks, backups) or change nothing that runs (tags). */
export const RUN_CARRIED_SECTIONS: readonly SettingsSection[] = ["backups", "scheduledTasks", "tags"];
/** Blocked codes that mean "not this run's resource" (another server's app, nothing imported yet): never counted against the run. */
const NOT_THIS_RUN = new Set(["needs_import", "app_not_imported", "database_not_imported", "no_imported_resources"]);

/** What a guided move carried of the settings, per section. Counts and fixed codes only. */
export interface RunSettingsReport {
  sections: Array<{
    section: SettingsSection;
    /** The source's entries for this run's resources. */
    source: number;
    /** Carried now or by an earlier run (already in Tugra). */
    carried: number;
    failed: number;
    /** Entries Tugra cannot carry as written (an invalid schedule, a second schedule of one database), by code. */
    notCarried: Record<string, number>;
    /** The section could not be read (`forbidden`: the consent does not cover it; `error`: the read failed). */
    unreadable?: "forbidden" | "error";
    /** Backups carried that keep their copies on the server until their S3 storage is carried. */
    localOnly?: number;
    /** Backups carried whose source ran them on another time zone than UTC (Tugra runs them on the hub's time): the zones, at most 20. */
    zones?: string[];
  }>;
  /** The sections the owner carries from the run page (they send mail, change every app, or show a one-time key). */
  ownerSections: Array<{ section: SettingsSection; entries: number }>;
}

/** What earlier entries of the same apply created that later ones use (a storage's destination, by entry id). */
interface AppliedSoFar {
  destinations: Map<string, string>;
}

interface ImportedRow {
  ref: string;
  kind: "application" | "database";
  id: string;
}

function failureCode(e: unknown): string {
  if (e instanceof ForbiddenException) return "forbidden";
  if (e instanceof ConflictException) return "conflict";
  if (e instanceof NotFoundException) return "not_found";
  if (e instanceof BadRequestException) return "invalid";
  if (e instanceof HttpException) return "failed";
  return "failed";
}

/**
 * Carry the SETTINGS of a connected source (Coolify) to the session's Tugra team. Everything goes through the same
 * services the product's own screens use, so each write enforces its own permission (`integrations`, `variables`,
 * `apps:config`, `servers:ops`, team admin) and its own validation; the session fixes the team. Secrets are read on the hub
 * at apply time and encrypted by those services; the preview and the result carry none (the one exception is a new
 * backup destination's recovery key, which Tugra shows exactly once by design).
 */
@Injectable()
export class ImportSettingsService {
  private readonly logger = new Logger(ImportSettingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly importer: ImporterService,
    private readonly notifications: NotificationsService,
    private readonly destinations: DestinationsService,
    private readonly sharedVars: SharedVariablesService,
    private readonly tasks: ScheduledTasksService,
    private readonly cleanup: CleanupService,
    private readonly teams: TeamsService,
    private readonly apps: ApplicationsService,
    private readonly databases: DatabasesService,
    private readonly access: TeamAccessService,
    private readonly backups: BackupsService,
    @Optional() private readonly runs?: RunProgressService,
  ) {}

  async preview(userId: string, input: ImportSettingsPreviewInput): Promise<SettingsPreview> {
    const { plan } = await this.load(userId, input);
    return plan ? { supported: true, sections: plan.sections } : { supported: false, sections: [] };
  }

  async apply(userId: string, input: ImportSettingsApplyInput): Promise<SettingsApplyResult> {
    // Only the sections that hold a selected entry are read from the source (the full read is a few hundred paced GETs).
    const only = new Set(input.select.map(sectionOf));
    const { plan, teamId } = await this.load(userId, input, only);
    if (!plan) throw new BadRequestException("this source carries no settings");
    const blockedById = new Map(plan.sections.flatMap((s) => s.entries.map((e) => [e.id, e.blocked] as const)));
    const results: SettingsEntryResult[] = [];
    const usedServers = new Set<string>();
    const made: AppliedSoFar = { destinations: new Map() };
    // in section order: a storage is created before the backup schedules that upload to it
    const order = (id: string): number => SETTINGS_SECTIONS.indexOf(sectionOf(id));
    const ids = [...new Set(input.select)].sort((a, b) => order(a) - order(b));
    const names = new Map(plan.sections.flatMap((s) => s.entries.map((e) => [e.id, e.name] as const)));
    const lines = ids.filter((id) => plan.planned.has(id)).map((id) => ({ id, name: names.get(id) || sectionOf(id) }));
    await withProgress(this.runs, { kind: "import.settings", userId, teamId, items: lines }, async (run) => {
      for (const id of ids) {
        const entry = plan.planned.get(id);
        if (!entry) {
          results.push({ id, section: sectionOf(id), status: "skipped", code: blockedById.get(id) ?? "unknown_entry" });
          continue;
        }
        run.start(id);
        try {
          const row = await this.applyOne(userId, teamId, id, entry, input, usedServers, made);
          results.push(row);
          run.end(id, row.status === "failed" ? (row.code ?? row.status) : null);
        } catch (e) {
          run.end(id, failureCode(e));
          this.logger.warn(`settings import: ${entry.section} entry failed (${failureCode(e)})`);
          results.push({ id, section: entry.section, status: "failed", code: failureCode(e) });
        }
      }
    });
    const counts = { created: 0, skipped: 0, failed: 0 };
    for (const r of results) counts[r.status] += 1;
    const bySection: Record<string, number> = {};
    for (const r of results) if (r.status === "created") bySection[r.section] = (bySection[r.section] ?? 0) + 1;
    await this.audit.log({ actor: userId, action: "import.settings.apply", target: input.sessionId, meta: { ...counts, bySection, ...(input.opId ? { opId: input.opId } : {}) } });
    return { results, counts };
  }

  /**
   * A guided move's own carry (once its import settled): every pre-selected entry of the sections it carries on its own, applied with the
   * run's import operation, so tasks and backups are held until the switch. Entries carried before (an earlier run of the same source) are
   * "exists" and counted as carried: a campaign carries a team's settings once and later runs only add what is new.
   */
  async carryForRun(userId: string, input: { sessionId: string; sourceKind?: ImportSettingsPreviewInput["sourceKind"]; opId: string }): Promise<RunSettingsReport> {
    const preview = await this.preview(userId, input);
    const report: RunSettingsReport = { sections: [], ownerSections: [] };
    if (!preview.supported) return report;
    const select: string[] = [];
    for (const s of preview.sections) {
      if (!RUN_CARRIED_SECTIONS.includes(s.section)) {
        const n = s.entries.filter((e) => e.selectable).length;
        if (n) report.ownerSections.push({ section: s.section, entries: n });
        continue;
      }
      const mine = s.entries.filter((e) => !e.blocked || !NOT_THIS_RUN.has(e.blocked));
      const notCarried: Record<string, number> = {};
      for (const e of mine) if (e.blocked && e.blocked !== "exists") notCarried[e.blocked] = (notCarried[e.blocked] ?? 0) + 1;
      report.sections.push({
        section: s.section,
        source: mine.length,
        carried: mine.filter((e) => e.blocked === "exists").length,
        failed: 0,
        notCarried,
        ...(!s.available && (s.reason === "forbidden" || s.reason === "error") ? { unreadable: s.reason } : {}),
      });
      for (const e of mine) if (e.selectable && e.defaultSelected) select.push(e.id);
      if (s.section === "backups") {
        const zones = [...new Set(mine.filter((e) => e.selectable || e.blocked === "exists").flatMap((e) => e.notes.filter((n) => n.code === "backup_timezone").map((n) => String(n.params?.timezone ?? ""))).filter(Boolean))];
        if (zones.length) report.sections[report.sections.length - 1].zones = zones.slice(0, 20);
      }
    }
    if (!select.length) return report;
    const out = await this.apply(userId, { sessionId: input.sessionId, ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}), opId: input.opId, select });
    for (const r of out.results) {
      const row = report.sections.find((x) => x.section === r.section);
      if (!row) continue;
      if (r.status === "created" || (r.status === "skipped" && r.code === "exists")) row.carried++;
      else row.failed++;
      if (r.section === "backups" && r.code === "s3_not_attached") row.localOnly = (row.localOnly ?? 0) + 1;
    }
    return report;
  }

  // ── reading ────────────────────────────────────────────────────────────────────────────────────

  /**
   * Open the session (ownership + `apps:config`), read the source's settings and plan them against the TARGET team: the team
   * the import landed in (taken from the operation's imported resources), else the `teamId` the caller names (checked for
   * `apps:config`), else the session's own team.
   */
  private async load(userId: string, input: ImportSettingsPreviewInput, only?: ReadonlySet<SettingsSection>): Promise<{ plan?: SettingsPlan; teamId: string }> {
    const { source, session } = await this.importer.openSession(userId, input.sessionId, input.sourceKind);
    try {
      if (!source.readSettings) return { teamId: session.teamId };
      const imp = input.opId ? await this.importedResources(userId, input.opId) : undefined;
      // The settings read belong to the Coolify team the owner picked at connect time: they go to the Tugra team that team was mapped
      // to (the client's team and the team of the first placed server are only a fallback where no mapping says). A team left out has none.
      const mapped = session.sourceTeamRef && session.teamMap ? session.teamMap[session.sourceTeamRef] : undefined;
      if (mapped === null) throw new BadRequestException({ statusCode: 400, code: "team_left_out", message: "that Coolify team was left out of the move, so its settings go nowhere" });
      const teamId = mapped ?? imp?.teamId ?? input.teamId ?? session.teamId;
      if (teamId !== session.teamId) await this.access.requirePermission(userId, teamId, "apps:config");
      const raw: RawSettings = await source.readSettings(only);
      // an operation of a guided move: what the source still runs (tasks, backups) is held off until Tugra takes over
      const holdUntilSwitch = !!input.opId && (await this.holdsUntilSwitch(input.opId));
      const ctx = await this.targetContext(userId, teamId, imp ? (imp.teamId === teamId ? imp.rows : []) : undefined, holdUntilSwitch);
      return { plan: buildSettingsPlan(raw, ctx), teamId };
    } finally {
      await source.close();
    }
  }

  /**
   * Whether a carried task or backup of this operation is still written switched off and held: only while its move has not switched the
   * held jobs on. Once it has (a held row was released, an in-place swap was verified and released, FINALIZE passed or the run completed)
   * nothing would ever switch a new hold on again, so the job is written as the source had it: Tugra already runs this op's resources.
   */
  private async holdsUntilSwitch(opId: string): Promise<boolean> {
    const run = await this.prisma.migrationRun.findUnique({ where: { opId }, select: { id: true, status: true, inPlace: true } });
    if (!run) return false;
    if (run.status === "COMPLETED") return false;
    if (await this.prisma.migrationHeldSetting.findFirst({ where: { opId, releasedAt: { not: null } }, select: { id: true } })) return false;
    const steps = await this.prisma.migrationRunStep.findMany({ where: { runId: run.id, key: { in: ["CUTOVER", "FINALIZE"] } }, select: { key: true, status: true, compensation: true } });
    if (steps.some((s) => s.key === "FINALIZE" && s.status === "PASSED")) return false;
    const cutover = steps.find((s) => s.key === "CUTOVER")?.compensation as Record<string, unknown> | null | undefined;
    if (run.inPlace && cutover?.inPlaceSettingsReleased === true) return false;
    return true;
  }

  /** What the session's team already has (names/keys only), and which source resources the operation imported. */
  private async targetContext(userId: string, teamId: string, importedRows?: ImportedRow[], holdUntilSwitch = false): Promise<TargetContext> {
    const [channels, vars, dests, members, invites, actor] = await Promise.all([
      this.prisma.notificationChannel.findMany({ where: { teamId }, select: { name: true } }),
      this.prisma.sharedVariable.findMany({ where: { teamId }, select: { key: true } }),
      this.prisma.backupDestination.findMany({ where: { teamId, type: "S3" }, select: { id: true, s3Endpoint: true, s3Bucket: true } }),
      this.prisma.membership.findMany({ where: { teamId }, select: { user: { select: { email: true } } } }),
      this.prisma.teamInvitation.findMany({ where: { teamId }, select: { email: true } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } }),
    ]);
    const imported = new Map((importedRows ?? []).map((r) => [r.ref, { kind: r.kind, id: r.id }] as const));
    const appIds = [...imported.values()].filter((v) => v.kind === "application").map((v) => v.id);
    const existingTasks = appIds.length ? await this.prisma.scheduledTask.findMany({ where: { appId: { in: appIds } }, select: { appId: true, name: true, command: true } }) : [];
    const dbIds = [...imported.values()].filter((v) => v.kind === "database").map((v) => v.id);
    const dbRows = dbIds.length ? await this.prisma.database.findMany({ where: { id: { in: dbIds } }, select: { id: true, backupCron: true, backupDestinationId: true } }) : [];
    const destIds = new Map<string, string>();
    for (const d of dests) if (d.s3Endpoint && d.s3Bucket) destIds.set(destinationKey(d.s3Endpoint, d.s3Bucket), d.id);
    return {
      channelNames: new Set(channels.map((c) => c.name)),
      sharedVarKeys: new Set(vars.map((v) => v.key)),
      destinationKeys: new Set(dests.filter((d) => d.s3Endpoint && d.s3Bucket).map((d) => destinationKey(d.s3Endpoint as string, d.s3Bucket as string))),
      memberEmails: new Set(members.map((m) => m.user.email.toLowerCase())),
      pendingInviteEmails: new Set(invites.map((i) => i.email.toLowerCase())),
      actorEmail: actor?.email,
      imported,
      hasOperation: !!importedRows,
      taskKeys: new Set(existingTasks.map((t) => taskKey(t.appId, t.name, t.command))),
      destinationIdsByKey: destIds,
      databaseBackups: new Map(dbRows.map((d) => [d.id, { cron: d.backupCron, destinationId: d.backupDestinationId }] as const)),
      holdUntilSwitch,
    };
  }

  /**
   * The Tugra apps/databases an import operation created, by source ref, and the team they sit in. The operation must be
   * the caller's own import. The team is the one most of those resources are in (an import lands in its target server's
   * team); only resources that really sit in that team are returned. `teamId` is undefined when nothing was created.
   */
  private async importedResources(userId: string, opId: string): Promise<{ teamId?: string; rows: ImportedRow[] }> {
    const op = await this.prisma.bulkOperation.findUnique({ where: { id: opId }, include: { tasks: { where: { status: "DONE", resourceType: { in: ["application", "database"] } }, select: { itemRef: true, resourceType: true, resourceId: true } } } });
    if (!op || op.kind !== "import") throw new NotFoundException("import operation not found");
    if (op.actorId !== userId) throw new ForbiddenException("not your operation");
    const rows: ImportedRow[] = [];
    for (const t of op.tasks) {
      const ref = (t.itemRef ?? "").split(":").slice(2).join(":");
      if (ref && t.resourceId && (t.resourceType === "application" || t.resourceType === "database")) rows.push({ ref, kind: t.resourceType, id: t.resourceId });
    }
    const [apps, dbs] = await Promise.all([
      this.prisma.application.findMany({ where: { id: { in: rows.filter((r) => r.kind === "application").map((r) => r.id) } }, select: { id: true, teamId: true } }),
      this.prisma.database.findMany({ where: { id: { in: rows.filter((r) => r.kind === "database").map((r) => r.id) } }, select: { id: true, teamId: true } }),
    ]);
    const teamOf = new Map([...apps, ...dbs].map((r) => [r.id, r.teamId] as const));
    const counts = new Map<string, number>();
    for (const tid of teamOf.values()) counts.set(tid, (counts.get(tid) ?? 0) + 1);
    const teamId = [...counts.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
    return { teamId, rows: rows.filter((r) => teamOf.get(r.id) === teamId) };
  }

  // ── applying ───────────────────────────────────────────────────────────────────────────────────

  /**
   * Record the hold BEFORE the switched-off job is written: a crash in between then leaves a row the release switches on (or skips when
   * the job never came), never a switched-off job no row knows about (a retry would count it as carried and it would never run).
   * Returns an undo for the row when it is new, for a write that failed.
   */
  private async hold(opId: string, kind: "task" | "backup", targetId: string, enabled: boolean): Promise<() => Promise<void>> {
    const had = await this.prisma.migrationHeldSetting.findUnique({ where: { opId_kind_targetId: { opId, kind, targetId } }, select: { id: true } });
    await this.prisma.migrationHeldSetting.upsert(holdRow(opId, kind, targetId, enabled));
    return async () => {
      if (!had) await this.prisma.migrationHeldSetting.deleteMany({ where: { opId, kind, targetId } }).catch(() => undefined);
    };
  }

  private async applyOne(userId: string, teamId: string, id: string, p: PlannedEntry, input: ImportSettingsApplyInput, usedServers: Set<string>, made: AppliedSoFar): Promise<SettingsEntryResult> {
    switch (p.section) {
      case "notifications": {
        const channels: NonNullable<SettingsEntryResult["channels"]> = [];
        const existing = new Set((await this.prisma.notificationChannel.findMany({ where: { teamId }, select: { name: true } })).map((c) => c.name));
        for (const g of p.groups) {
          const name = channelName(p.channel.kind, g);
          if (existing.has(name)) {
            channels.push({ id: "", name, skipped: true });
            continue;
          }
          try {
            const created = await this.notifications.create(userId, { name, type: p.channel.providerType, teamId, config: providerConfig(p.channel, g), eventTypes: g.tugraEvents });
            channels.push({ id: created.id, name });
            if (!p.channel.enabled) await this.notifications.update(userId, created.id, { enabled: false });
          } catch (e) {
            // Channels already created stay listed (with their test button): a retry then reports them as existing.
            if (channels.some((c) => !c.skipped)) return { id, section: "notifications", status: "failed", code: failureCode(e), channels };
            throw e;
          }
        }
        const made = channels.filter((c) => !c.skipped);
        return { id, section: "notifications", status: made.length ? "created" : "skipped", ...(made.length ? {} : { code: "exists" }), channels };
      }
      case "sharedVariables": {
        // Never overwrite: the plan already left out a key the team has, and this re-checks right before the write.
        if (await this.prisma.sharedVariable.findUnique({ where: { teamId_key: { teamId, key: p.variable.key } }, select: { id: true } })) return { id, section: "sharedVariables", status: "skipped", code: "exists" };
        const v = await this.sharedVars.upsert(userId, teamId, p.variable.key, p.variable.value as string);
        return { id, section: "sharedVariables", status: "created", targetId: v.id };
      }
      case "storages": {
        const s = p.storage;
        // what the owner typed wins; otherwise the key and secret the sealed read opened (never logged, encrypted by the destination service)
        const creds = input.s3Credentials?.[id] ?? (s.accessKey && s.secretKey ? { accessKey: s.accessKey, secretKey: s.secretKey } : undefined);
        if (!creds) return { id, section: "storages", status: "failed", code: "credentials_required" };
        const created = await this.destinations.create(userId, {
          teamId,
          name: s.name,
          type: "S3",
          s3Bucket: s.bucket,
          s3Endpoint: s.endpoint,
          ...(s.region ? { s3Region: s.region } : {}),
          s3AccessKey: creds.accessKey,
          s3SecretKey: creds.secretKey,
        });
        made.destinations.set(id, created.id);
        return { id, section: "storages", status: "created", targetId: created.id, ...(created.recoveryKey ? { recoveryKey: created.recoveryKey } : {}) };
      }
      case "backups": {
        const b = p.backup;
        const destinationId = p.destinationId ?? (p.storageEntryId ? made.destinations.get(p.storageEntryId) : undefined);
        // inside a move the schedule is written switched off and switched on when Tugra takes over (the source keeps backing up until then)
        const on = b.enabled && !p.hold;
        const undo = p.hold && input.opId ? await this.hold(input.opId, "backup", p.databaseId, b.enabled) : undefined;
        try {
          await this.backups.setSchedule(userId, p.databaseId, {
            enabled: on,
            cron: p.cron,
            ...(b.retention ? { retention: Math.max(1, Math.min(365, b.retention)) } : {}),
            ...(destinationId ? { destinationId } : {}),
          });
        } catch (e) {
          await undo?.();
          throw e;
        }
        // an upload target that is not in Tugra yet: the schedule is kept on the server and the entry says so (the storage can be carried next)
        const s3Missing = b.saveS3 && !destinationId;
        return { id, section: "backups", status: "created", targetId: p.databaseId, ...(s3Missing ? { code: "s3_not_attached" } : {}) };
      }
      case "scheduledTasks": {
        const t = p.task;
        // a held task's id is chosen first so its hold row is written before the task exists
        const taskId = p.hold && input.opId ? randomUUID() : undefined;
        const undo = taskId && input.opId ? await this.hold(input.opId, "task", taskId, t.enabled) : undefined;
        const dto = {
          name: t.name,
          schedule: p.cron,
          command: t.command,
          enabled: t.enabled && !p.hold,
          ...(t.timeoutSec ? { timeoutSec: t.timeoutSec } : {}),
          ...(p.timezone ? { timezone: p.timezone } : {}),
          ...(t.container ? { container: t.container } : {}),
        };
        let view: { id: string };
        try {
          view = taskId ? await this.tasks.create(userId, p.appId, dto, { id: taskId }) : await this.tasks.create(userId, p.appId, dto);
        } catch (e) {
          await undo?.();
          throw e;
        }
        return { id, section: "scheduledTasks", status: "created", targetId: view.id };
      }
      case "serverSettings": {
        const serverId = input.serverMap?.[p.cleanup.serverRef];
        if (!serverId) return { id, section: "serverSettings", status: "failed", code: "server_required" };
        // The cleanup is written to a server of the SESSION's team only (the service checks the caller's `servers:ops` there).
        const server = await this.prisma.server.findFirst({ where: { id: serverId, teamId }, select: { id: true } });
        if (!server) return { id, section: "serverSettings", status: "failed", code: "server_not_found" };
        // Each Tugra server holds ONE cleanup config: two source servers mapped onto it would overwrite each other.
        if (usedServers.has(server.id)) return { id, section: "serverSettings", status: "failed", code: "server_duplicate" };
        usedServers.add(server.id);
        await this.cleanup.setConfig(userId, server.id, { enabled: true, cron: p.cron, ...(p.cleanup.thresholdPct ? { thresholdPct: p.cleanup.thresholdPct } : {}), volumes: p.cleanup.deleteVolumes });
        return { id, section: "serverSettings", status: "created", targetId: server.id };
      }
      case "tags": {
        let changed = 0;
        for (const target of p.targets) {
          const row =
            target.kind === "application"
              ? await this.prisma.application.findFirst({ where: { id: target.id, teamId }, select: { tags: true } })
              : await this.prisma.database.findFirst({ where: { id: target.id, teamId }, select: { tags: true } });
          if (!row || row.tags.includes(p.tugraName)) continue;
          const next = [...row.tags, p.tugraName];
          if (target.kind === "application") await this.apps.setTags(userId, target.id, next);
          else await this.databases.setTags(userId, target.id, next);
          changed += 1;
        }
        return { id, section: "tags", status: changed ? "created" : "skipped", ...(changed ? {} : { code: "exists" }) };
      }
      case "members": {
        if (input.confirmInvites !== true) return { id, section: "members", status: "failed", code: "confirmation_required" };
        const role = input.memberRoles?.[id] ?? "VIEWER";
        try {
          const inv = await this.teams.invite(userId, teamId, p.member.email, role);
          return { id, section: "members", status: "created", targetId: inv.id };
        } catch (e) {
          if (e instanceof ConflictException) return { id, section: "members", status: "skipped", code: "exists" };
          throw e;
        }
      }
    }
  }
}

/** Record a carried setting that is held off until the move's switch (idempotent: one row per op, kind and target). */
function holdRow(opId: string, kind: "task" | "backup", targetId: string, enabled: boolean) {
  return { where: { opId_kind_targetId: { opId, kind, targetId } }, create: { opId, kind, targetId, enabled }, update: { enabled, releasedAt: null } };
}

function sectionOf(id: string): SettingsSection {
  const head = id.split(":")[0];
  switch (head) {
    case "notification":
      return "notifications";
    case "variable":
      return "sharedVariables";
    case "storage":
      return "storages";
    case "backup":
      return "backups";
    case "task":
      return "scheduledTasks";
    case "server":
      return "serverSettings";
    case "tag":
      return "tags";
    default:
      return "members";
  }
}
