import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma, Role } from "@prisma/client";
import type { CampaignCreateResult, CampaignHoldCode, CampaignRunPlan, CampaignStatus, CampaignTeamPlan, CampaignView, SourcePlacement, SourceServerPlacementView } from "@tugra/shared";
import { bindsSecretStore } from "../importer/import-mapping";
import { sessionHardEnd } from "../importer/session-renewal";
import { activePlan, decideAdvance, runOfPlan, standingRuns, type AdvanceRun } from "./campaign-advance";
import { refusalCode, refusalOf } from "./campaign-refusal";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { MIGRATION_RUNS_FACADE, type MigrationRunsFacade, type RunActor } from "../migration-runs/core/run-contract";
import type { CreateMigrationRunInput } from "../migration-runs/core/dto";
import type { RunScope } from "../migration-runs/core/dto";
import { resolveScope } from "../migration-runs/core/run-scope";
import { CoolifyInPlaceService } from "../coolify-inplace/coolify-inplace.service";
import { CampaignFactsService, type CampaignFacts } from "./campaign-facts.service";
import { checkPlacements, crossServerLinks, deriveCampaignStatus, type CrossServerLink, newCampaignLabel, placementViews, planTeams, refsOfRun, scopesOfRuns, serverMapOfRun, serviceChoicesOfRun, type PlacementCheck } from "./campaign-plan";
import type { CampaignCreateInput, CampaignPlanInput } from "./dto";

const OWNER_ONLY: Role[] = [Role.OWNER];

export interface CampaignPreview {
  planHash: string;
  views: SourceServerPlacementView[];
  /** Set when the placement is accepted: the runs it becomes, every team's together. */
  runs: CampaignRunPlan[] | null;
  /** Set with `runs`: the same runs per Tugra team (one campaign each; the servers of one Coolify may sit in several teams). */
  teams: CampaignTeamPlan[] | null;
  /** Set when it is not: a stable code the screen names, the source server it is about and the reason a lock gives. */
  failure: PlacementFailure | null;
  /** Apps of one server that use a database or service of another server this campaign moves at another time (names and refs only). */
  links?: CrossServerLink[];
}

/** A refused placement: the stable code, the source server it is about (and the other one of a shared target), and the reason a lock gives. */
export interface PlacementFailure {
  code: string;
  ref?: string;
  withRef?: string;
  reason?: string;
}

/** What a placement turned into before anything is written: the runs per team, each run's scope, or why it was refused. */
type Resolved = { ok: true; planned: Extract<ReturnType<typeof planTeams>, { ok: true }>["teams"]; scopes: Map<CampaignRunPlan, RunScope>; inScope: ReadonlySet<string> | null } | { ok: false; failure: PlacementFailure };

/**
 * Campaigns of guided runs (Coolify hub takeover, lane E): one placement over the source servers of a Coolify session, turned into a
 * run per in-place server and one two-box run for the servers that move to another server. The campaign row only groups: every run is a
 * normal guided run created through the same facade (same checks, same owner-only rules), carrying the campaign label.
 * The target servers may sit in several Tugra teams: one campaign per team (same label, the label is unique per team), every team checked
 * for OWNER before anything is written, every row written in one transaction, and a run that fails to create undoes the whole lot.
 * Team OWNER only, audited; names, refs and ids only.
 */
@Injectable()
export class MigrationCampaignsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly facts: CampaignFactsService,
    @Inject(MIGRATION_RUNS_FACADE) private readonly runs: MigrationRunsFacade,
    private readonly inplace: CoolifyInPlaceService,
  ) {}

  /** What each source server offers (locks, suggestion) and, for a given placement, the runs it would create. Writes nothing. */
  async preview(userId: string, input: CampaignPlanInput): Promise<CampaignPreview> {
    const placements = normalise(input.placements);
    const facts = await this.readFacts(userId, input, placements);
    const check = checkPlacements(placements, facts.hosts, facts.targets);
    const views = placementViews(facts.hosts);
    if (!check.ok) return { planHash: facts.planHash, views, runs: null, teams: null, failure: failureOf(check) };
    const resolved = await this.resolve(userId, input, check, facts);
    if (!resolved.ok) return { planHash: facts.planHash, views, runs: null, teams: null, failure: resolved.failure };
    const runs = resolved.planned.flatMap((t) => t.runs);
    return { planHash: facts.planHash, views, runs, teams: resolved.planned, failure: null, links: crossServerLinks(facts.plan, runs, resolved.inScope) };
  }

  /** The placement screen's rows for a session, with no choice made yet. */
  async views(userId: string, input: { sessionId: string; planHash: string; dbDataModes?: Record<string, "volume"> }): Promise<{ planHash: string; views: SourceServerPlacementView[] }> {
    const facts = await this.facts.read(userId, { sessionId: input.sessionId, planHash: input.planHash, serverIds: [], ...(input.dbDataModes ? { dbDataModes: input.dbDataModes } : {}) });
    return { planHash: facts.planHash, views: placementViews(facts.hosts) };
  }

  async create(actor: RunActor, input: CampaignCreateInput): Promise<CampaignCreateResult> {
    const placements = normalise(input.placements);
    if (input.confirm !== placements.length) throw new BadRequestException("bad-confirmation");
    // a guided run cannot read a secret store (every run would refuse it later): said before anything is written
    if (bindsSecretStore(input)) throw new UnprocessableEntityException({ statusCode: 422, message: "mapping-secret-bindings", code: "mapping-secret-bindings" });
    const facts = await this.readFacts(actor.userId, input, placements);
    const check = checkPlacements(placements, facts.hosts, facts.targets);
    if (!check.ok) throw refusal(failureOf(check));
    // owner of EVERY team the servers belong to: a campaign moves whole servers, so a lesser role in any one of them refuses the lot before anything is written
    for (const t of check.teams) await this.access.requireRole(actor.userId, t.teamId, OWNER_ONLY);

    // the owner's rebuild choices go to the in-place run of their own server; one that belongs nowhere is refused before anything is written
    if (input.options.rebuild !== undefined) throw new BadRequestException("rebuild-not-in-options");
    // an environment is a place inside ONE team: it cannot stand for the servers of several
    if (input.environmentId && check.teams.length > 1) throw new UnprocessableEntityException({ statusCode: 422, message: "environment-single-team-only", code: "environment-single-team-only" });
    const resolved = await this.resolve(actor.userId, input, check, facts);
    if (!resolved.ok) throw refusal(resolved.failure);
    const planned = { teams: resolved.planned };
    const multiTeam = planned.teams.length > 1;
    // one label for every campaign (the unique index is per team), so the reports of the one move group together
    const label = input.label ?? newCampaignLabel(new Date());

    let rows: CampaignRow[];
    try {
      // all or nothing: a label already taken in any one team leaves no campaign row behind in the others
      rows = await this.prisma.$transaction(async (tx) => {
        const made: CampaignRow[] = [];
        for (const t of planned.teams) made.push(await tx.migrationCampaign.create({ data: { teamId: t.teamId, actorId: actor.userId, label, sessionId: input.sessionId, status: "draft", plan: t.runs as unknown as Prisma.InputJsonValue } }));
        return made;
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new ConflictException("campaign-label-taken");
      throw e;
    }
    for (const [i, t] of planned.teams.entries()) {
      await this.audit.log({ actor: actor.userId, action: "migration.campaign.create", target: rows[i].id, meta: { teamId: t.teamId, label, runs: t.runs.length, servers: t.servers, inPlace: t.runs.filter((r) => r.kind === "in-place").length, rebuild: t.runs.reduce((n, r) => n + (r.rebuild?.length ?? 0), 0), ...(multiTeam ? { teams: planned.teams.length } : {}) } });
    }

    const created: string[][] = planned.teams.map(() => []);
    try {
      for (const [i, t] of planned.teams.entries()) {
        for (const run of t.runs) {
          // across teams a run carries the service choices of its own servers only: a choice naming another team's server would fail there
          const body = runBody(input, run, check.placements, label, multiTeam ? (serviceChoicesOfRun(input.serviceChoices, run) ?? null) : input.serviceChoices, resolved.scopes.get(run) as RunScope);
          // an in-place wave is taken over in place (no data copy, no build): only the campaign may set that, never the request body
          // the plan hash was checked against a fresh read at the top of this request: the runs are not each read from the source again
          const view = run.kind === "in-place" ? await this.runs.create(actor, body, { inPlace: true, planVerified: true }) : await this.runs.create(actor, body, { planVerified: true });
          created[i].push(view.id);
        }
      }
    } catch (e) {
      // nothing of a half-made campaign is left to start by accident: the runs made so far (in every team) are aborted and every campaign is cancelled
      await this.abortQueued(actor, created.flat());
      for (const [i, row] of rows.entries()) {
        await this.prisma.migrationCampaign.update({ where: { id: row.id }, data: { status: "cancelled" } });
        await this.audit.log({ actor: actor.userId, action: "migration.campaign.cancel", target: row.id, meta: { reason: "create-failed", created: created[i].length } });
      }
      throw e;
    }
    const views = rows.map((row, i) => this.view(row, created[i]));
    return { ...views[0], campaigns: views };
  }

  /**
   * Start the first run of a campaign this call just made (a dry run: the hub's advancer holds behind it, so it is started once, here). The campaign's
   * runs come back in plan order, which is how the first planned run is found. A run that cannot start stays queued and is started from its page.
   */
  async startFirstRun(actor: RunActor, view: CampaignView): Promise<void> {
    const first = view.plan.reduce((best, p, i) => (p.wave < view.plan[best].wave ? i : best), 0);
    const id = view.runIds[first];
    if (id) await this.runs.start(actor, id, {});
  }

  async list(userId: string, teamId: string): Promise<CampaignView[]> {
    await this.access.requireRole(userId, teamId, [Role.OWNER, Role.ADMIN]);
    const rows = await this.prisma.migrationCampaign.findMany({ where: { teamId }, orderBy: { createdAt: "desc" }, take: 100 });
    return Promise.all(rows.map((r) => this.hydrate(r)));
  }

  async get(userId: string, id: string): Promise<CampaignView> {
    const row = await this.prisma.migrationCampaign.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("campaign-not-found");
    const role = await this.access.teamRole(userId, row.teamId);
    if (role !== Role.OWNER && role !== Role.ADMIN) throw new NotFoundException("campaign-not-found"); // another team's campaign is indistinguishable from an unknown one
    return this.hydrate(row);
  }

  /**
   * Cancel what has not started: queued runs are aborted, a run already moving is left to its own abort. The campaign is then cancelled, and a
   * finished dry run of it can no longer be promoted into a real run (the run core refuses a start for a cancelled campaign). A dry run has
   * nothing to abort: it wrote nothing outside its own rows.
   */
  async cancel(actor: RunActor, id: string): Promise<CampaignView> {
    const row = await this.prisma.migrationCampaign.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("campaign-not-found");
    const role = await this.access.teamRole(actor.userId, row.teamId);
    if (!role) throw new NotFoundException("campaign-not-found");
    if (role !== Role.OWNER) throw new ForbiddenException("insufficient role for this team");
    const runs = await this.runsOf(row);
    const queued = runs.filter((r) => r.status === "QUEUED").map((r) => r.id);
    await this.abortQueued(actor, queued);
    const updated = await this.prisma.migrationCampaign.update({ where: { id }, data: { status: "cancelled", driving: false } });
    await this.audit.log({ actor: actor.userId, action: "migration.campaign.cancel", target: id, meta: { aborted: queued.length, dryRuns: runs.filter((r) => r.status === "DRY_RUN_DONE").length } });
    return this.hydrate(updated);
  }

  // ───────────────────────────── helpers ─────────────────────────────

  /** The plan, read with the data modes the owner reviewed it with, and the readiness of the servers the placement names. */
  private readFacts(userId: string, input: CampaignPlanInput, placements: readonly SourcePlacement[]): Promise<CampaignFacts> {
    return this.facts.read(userId, { sessionId: input.sessionId, planHash: input.planHash, serverIds: placements.flatMap((p) => (p.targetServerId ? [p.targetServerId] : [])), ...(input.dbDataModes ? { dbDataModes: input.dbDataModes } : {}) });
  }

  /**
   * An accepted placement turned into runs: the rebuild choices handed to their own run, the first-step selection resolved against the plan
   * into the scope of each run, and every same-machine wave asked whether its takeover would be refused when it starts. Reads only.
   */
  private async resolve(userId: string, input: CampaignPlanInput, check: Extract<PlacementCheck, { ok: true }>, facts: CampaignFacts): Promise<Resolved> {
    const planned = planTeams(check.teams, input.rebuild ?? [], facts.appRefs);
    if (!planned.ok) return { ok: false, failure: { code: planned.code, ref: planned.ref } };
    const runs = planned.teams.flatMap((t) => t.runs);
    let inScope: ReadonlySet<string> | null = null;
    if (input.scope) {
      const r = resolveScope(facts.plan, input.scope);
      if ("fail" in r) return { ok: false, failure: { code: "placement_scope_invalid" } };
      inScope = r.inScope;
    }
    const scoped = scopesOfRuns(runs, facts.plan, inScope);
    if (!scoped.ok) return { ok: false, failure: { code: scoped.code, ref: scoped.ref } };
    // a takeover that would be refused when it starts is said now: after the click the import has already made its records on the machine
    for (const run of runs) {
      if (run.kind !== "in-place") continue;
      const refused = await this.inplace.startRefusal(userId, run.targetServerId);
      if (refused) return { ok: false, failure: { code: refused === "takeover_server_busy" ? "placement_takeover_busy" : "placement_tugra_proxy_in_use", ref: run.sourceServerRef } };
    }
    return { ok: true, planned: planned.teams, scopes: scoped.scopes, inScope };
  }

  private async runsOf(row: { teamId: string; label: string }): Promise<CampaignRunRow[]> {
    const rows = await this.prisma.migrationRun.findMany({
      where: { teamId: row.teamId, campaign: row.label },
      select: { id: true, status: true, targetServerId: true, inPlace: true, dryRun: true, createdAt: true, sessionId: true, agentServerId: true, sourceTeamRef: true, steps: { select: { key: true, status: true, approval: true } } },
      orderBy: { createdAt: "asc" },
    });
    return rows.map((r) => ({ ...r, createdAt: r.createdAt ?? new Date(0), steps: (r.steps ?? []).map((s) => ({ key: s.key, status: s.status, approved: s.approval != null })) }));
  }

  /**
   * The campaign as the page reads it. Its status comes from the run that stands for each server still taking part (a promoted dry run, a run
   * made again and a server left on Coolify do not count), the hold says why the hub does not start the next server, and the earliest end of
   * Tugra's read access among the open runs says when to reconnect.
   */
  private async hydrate(row: CampaignRow): Promise<CampaignView> {
    const runs = await this.runsOf(row);
    const plan = planOf(row);
    const standing = plan.map((p) => (p.skipped ? null : (runOfPlan(p, runs) ?? null)));
    const allMade = activePlan(plan).every((p) => runOfPlan(p, runs));
    const counted = allMade && plan.length > 0 ? standingRuns(plan, runs) : runs;
    const status = deriveCampaignStatus(row.status as CampaignStatus, counted.map((r) => r.status), row.driving === true);
    if (status !== row.status) await this.prisma.migrationCampaign.update({ where: { id: row.id }, data: { status } }).catch(() => undefined);
    const decision = status === "cancelled" || status === "done" ? null : decideAdvance(plan, runs);
    const hold = decision?.hold && decision.hold.code !== "runs-pending" ? decision.hold : null;
    const holdRef = hold?.runId ? plan[standing.findIndex((r) => r?.id === hold.runId)]?.sourceServerRef : undefined;
    const open = standing.filter((r): r is CampaignRunRow => !!r && !r.dryRun && OPEN.has(r.status));
    // a refusal stands only while its run still waits to be started: the owner starting or aborting it by hand, or leaving that server on
    // Coolify, ends it (the hub clears it at its own next start, which can be hours away at an approval)
    let refusal = status === "cancelled" || status === "done" ? null : refusalOf(row.startRefusal);
    const refusedId = refusal?.runId;
    if (refusal && !standing.some((r) => !!r && r.id === refusedId && r.status === "QUEUED")) {
      refusal = null;
      await this.prisma.migrationCampaign.update({ where: { id: row.id }, data: { startRefusal: Prisma.DbNull } }).catch(() => undefined);
    }
    return {
      ...this.view({ ...row, status }, runs.map((r) => r.id)),
      hold: hold ? { code: hold.code as CampaignHoldCode, runId: hold.runId, ...(holdRef ? { sourceServerRef: holdRef } : {}) } : null,
      startRefusal: refusal,
      standingRunIds: standing.map((r) => r?.id ?? null),
      sessionEndsAt: await this.sessionEnd(open),
    };
  }

  /** The earliest hard end of the import sessions the open runs read through (an ended session counts as now: it needs a reconnect). */
  private async sessionEnd(open: readonly CampaignRunRow[]): Promise<string | null> {
    const ids = [...new Set(open.map((r) => r.sessionId).filter((x): x is string => !!x))];
    if (ids.length === 0) return null;
    const rows = await this.prisma.importSession.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, expiresAt: true, createdAt: true } }).catch(() => []);
    const now = Date.now();
    const ends = ids.map((id) => {
      const s = rows.find((r) => r.id === id);
      if (!s || s.status !== "active" || s.expiresAt.getTime() <= now) return now;
      return sessionHardEnd(s.createdAt);
    });
    return new Date(Math.min(...ends)).toISOString();
  }

  /**
   * "Leave <server> on Coolify and go on": the server takes no part any more and the hub starts the next one. Only a server whose run ended
   * without moving it (aborted, rolled back, given back), or that never started (its queued run is aborted), can be left; a server whose
   * run is still open is given back or finished first. Owner only, audited.
   */
  async leaveServer(actor: RunActor, id: string, sourceServerRef: string): Promise<CampaignView> {
    const { row, plan, index, run } = await this.entry(actor, id, sourceServerRef);
    if (run && run.status === "QUEUED") await this.abortQueued(actor, [run.id]);
    else if (run && !ENDED_UNMOVED.has(run.status)) throw new ConflictException("campaign-server-open");
    const next = plan.map((p, i) => (i === index ? { ...p, skipped: true as const } : p));
    const updated = await this.prisma.migrationCampaign.update({ where: { id }, data: { plan: next as unknown as Prisma.InputJsonValue } });
    await this.audit.log({ actor: actor.userId, action: "migration.campaign.leave-server", target: id, meta: { teamId: row.teamId, sourceServerRef, ...(run ? { runId: run.id, runStatus: run.status } : {}) } });
    return this.hydrate(updated);
  }

  /** "Make a new run for <server>": a run that was aborted, rolled back or given back is made again (same frozen inputs), queued for its turn. Owner only. */
  async remakeServer(actor: RunActor, id: string, sourceServerRef: string): Promise<CampaignView> {
    const { row, run } = await this.entry(actor, id, sourceServerRef);
    if (!run || !ENDED_UNMOVED.has(run.status)) throw new ConflictException("run-not-recreatable");
    const made = await this.runs.recreate(actor, run.id);
    await this.audit.log({ actor: actor.userId, action: "migration.campaign.remake-server", target: id, meta: { teamId: row.teamId, sourceServerRef, fromRunId: run.id, runId: made.id } });
    return this.hydrate(row);
  }

  /**
   * "Reconnect all servers": every open run of the campaign whose read access to Coolify ended is bound to a new session through the same agent.
   * A Coolify host keeps one secrets grant at a time, so the open runs of one host (same agent server and Coolify team) share ONE new session:
   * the first run connects it, the others adopt it (each run is still checked against its own items, see the run core), and the campaign row
   * carries it. Returns how many were reconnected and, for the others, the stable refusal code (a refused run keeps the session it had).
   */
  async reconnect(actor: RunActor, id: string): Promise<CampaignView & { reconnected: number; failed: Array<{ runId: string; code: string }> }> {
    const row = await this.prisma.migrationCampaign.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("campaign-not-found");
    const role = await this.access.teamRole(actor.userId, row.teamId);
    if (!role) throw new NotFoundException("campaign-not-found");
    if (role !== Role.OWNER) throw new ForbiddenException("insufficient role for this team");
    const runs = await this.runsOf(row);
    const plan = planOf(row);
    const open = standingRuns(plan, runs).filter((r) => !r.dryRun && OPEN.has(r.status));
    const ids = [...new Set([...open.map((r) => r.sessionId), row.sessionId].filter((x): x is string => !!x))];
    const sessions = ids.length ? await this.prisma.importSession.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, expiresAt: true, scopeKey: true } }) : [];
    const now = Date.now();
    const live = new Set(sessions.filter((s) => s.status === "active" && s.expiresAt.getTime() > now).map((s) => s.id));
    // the first reconnect purges the ended session rows: the scope labels are read now, while they are still there
    const labelOf = new Map(sessions.map((s) => [s.id, s.scopeKey]));
    let reconnected = 0;
    const failed: Array<{ runId: string; code: string }> = [];
    let carried: string | null = null;
    const groups = this.hostGroups(open);
    for (const group of groups) {
      const dead = group.filter((r) => !(r.sessionId && live.has(r.sessionId)));
      if (dead.length === 0) continue;
      // the label of THIS host's own sessions; the campaign row's session names it only when the campaign reads from one host
      const scopeLabel = group.map((r) => (r.sessionId ? labelOf.get(r.sessionId) : undefined)).find((l) => !!l) || (groups.length === 1 && row.sessionId ? labelOf.get(row.sessionId) : undefined) || undefined;
      // a session of this host that still lives is the one the dead runs join: a second one would split the host's one grant again
      let shared: string | null = group.find((r) => r.sessionId && live.has(r.sessionId))?.sessionId ?? null;
      for (const r of dead) {
        try {
          if (shared) await this.runs.adoptSession(actor, r.id, shared);
          else shared = (await this.runs.sourceSession(actor, r.id, { agent: true }, scopeLabel ? { scopeLabel } : {})).sessionId;
          reconnected++;
        } catch (e) {
          failed.push({ runId: r.id, code: refusalCode(e) });
        }
      }
      carried ??= shared;
    }
    const current = carried ? await this.prisma.migrationCampaign.update({ where: { id }, data: { sessionId: carried } }) : row;
    await this.audit.log({ actor: actor.userId, action: "migration.campaign.reconnect", target: id, meta: { teamId: row.teamId, reconnected, failed: failed.length } });
    return { ...(await this.hydrate(current)), reconnected, failed };
  }

  /** The runs that read through one grant: same agent server and Coolify team (a run that does not say where it reads from stands alone), in run order. */
  private hostGroups(runs: readonly CampaignRunRow[]): CampaignRunRow[][] {
    const groups = new Map<string, CampaignRunRow[]>();
    for (const r of runs) {
      const key = r.agentServerId ? `${r.agentServerId}|${r.sourceTeamRef ?? ""}` : r.id;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    return [...groups.values()];
  }

  /** The plan entry of a source server, the run that stands for it, and the campaign row (owner only; a cancelled campaign has nothing to change). */
  private async entry(actor: RunActor, id: string, sourceServerRef: string) {
    const row = await this.prisma.migrationCampaign.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("campaign-not-found");
    const role = await this.access.teamRole(actor.userId, row.teamId);
    if (!role) throw new NotFoundException("campaign-not-found");
    if (role !== Role.OWNER) throw new ForbiddenException("insufficient role for this team");
    if (row.status === "cancelled") throw new ConflictException("campaign-cancelled");
    const plan = planOf(row);
    const index = plan.findIndex((p) => p.sourceServerRef === sourceServerRef || (p.sourceServerRefs ?? []).includes(sourceServerRef));
    if (index < 0 || plan[index].skipped) throw new NotFoundException("campaign-server-not-found");
    const run = runOfPlan(plan[index], await this.runsOf(row)) ?? null;
    return { row, plan, index, run };
  }

  private view(row: CampaignRow, runIds: string[]): CampaignView {
    return { id: row.id, teamId: row.teamId, label: row.label, sessionId: row.sessionId, status: row.status as CampaignStatus, plan: planOf(row), runIds, driving: row.driving === true, createdAt: row.createdAt.toISOString() };
  }

  private async abortQueued(actor: RunActor, ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      try {
        await this.runs.abort(actor, id, { confirmName: id });
      } catch {
        // a run that cannot be aborted (already past its first step) is shown as it is; the campaign still reads cancelled
      }
    }
  }
}

interface CampaignRow {
  id: string;
  teamId: string;
  label: string;
  sessionId: string | null;
  status: string;
  plan: Prisma.JsonValue;
  driving?: boolean;
  startRefusal?: Prisma.JsonValue | null;
  createdAt: Date;
}

type CampaignRunRow = AdvanceRun & { sessionId: string | null; agentServerId?: string | null; sourceTeamRef?: string | null };

const planOf = (row: { plan: Prisma.JsonValue }): CampaignRunPlan[] => (Array.isArray(row.plan) ? (row.plan as unknown as CampaignRunPlan[]) : []);
const OPEN = new Set(["QUEUED", "RUNNING", "WAITING", "PAUSED", "FAILED"]);
/** A run that ended without moving its server: the server can get a new run, or be left on Coolify. */
const ENDED_UNMOVED = new Set(["ABORTED", "ROLLED_BACK", "REVERSED"]);

const normalise = (xs: CampaignPlanInput["placements"]): SourcePlacement[] => xs.map((p) => ({ sourceServerRef: p.sourceServerRef, kind: p.kind, targetServerId: p.targetServerId ?? null }));

const failureOf = (c: Extract<PlacementCheck, { ok: false }>): PlacementFailure => ({ code: c.code, ...(c.ref ? { ref: c.ref } : {}), ...(c.withRef ? { withRef: c.withRef } : {}), ...(c.reason ? { reason: c.reason } : {}) });

const refusal = (f: PlacementFailure): UnprocessableEntityException => new UnprocessableEntityException({ statusCode: 422, message: f.code, code: f.code, ...(f.ref ? { ref: f.ref } : {}), ...(f.withRef ? { withRef: f.withRef } : {}), ...(f.reason ? { reason: f.reason } : {}) });

/** The create body of one run: the shared fields, the placement's target and topology, and the scope of this run (its own source servers, narrowed to what the owner kept). */
export function runBody(input: CampaignCreateInput, run: CampaignRunPlan, placements: readonly SourcePlacement[], label: string, serviceChoices: CampaignCreateInput["serviceChoices"] | null = input.serviceChoices, scope: RunScope = { sourceServers: refsOfRun(run) }): CreateMigrationRunInput {
  const serverMap = serverMapOfRun(run, placements);
  return {
    sessionId: input.sessionId,
    sourceKind: "coolify",
    targetServerId: run.targetServerId,
    planHash: input.planHash,
    ...(input.environmentId ? { environmentId: input.environmentId } : {}),
    ...(input.acks ? { acks: input.acks } : {}),
    ...(serviceChoices ? { serviceChoices } : {}),
    ...(input.reconcile !== undefined ? { reconcile: input.reconcile } : {}),
    ...(input.dbDataModes ? { dbDataModes: input.dbDataModes } : {}),
    mode: input.mode,
    topology: run.topology,
    dryRun: input.dryRun,
    // the options are shared by the whole campaign; the rebuild list is the run's own (only an in-place run builds anything)
    options: run.rebuild && run.rebuild.length > 0 ? { ...input.options, rebuild: run.rebuild } : input.options,
    inputs: input.inputs,
    ...(serverMap ? { serverMap } : {}),
    campaign: label,
    scope,
  } as CreateMigrationRunInput;
}
