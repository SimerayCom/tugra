import { Injectable, NotFoundException, Optional } from "@nestjs/common";
import { Role } from "@prisma/client";
import {
  moveOffPhaseIsActive,
  moveOffStageOf,
  moveOffSteps,
  COOLIFY_SSH_TERMINAL_STATES,
  type CampaignView,
  type CleanupView,
  type RetireView,
  type CoolifyHostGrantView,
  type CoolifySshRunView,
  type EnvIntegrityCampaignReport,
  type EnvIntegrityReport,
  type MoveOffCampaignRow,
  type MoveOffGrantState,
  type MoveOffHub,
  type MoveOffLeft,
  type MoveOffMoves,
  type MoveOffServerRow,
  type MoveOffStatusView,
  type MoveOffSummary,
  type ProjectMovePhase,
  type ProjectMoveView,
  type TakeoverView,
} from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { CoolifyTakeoverService, type InventorySummary } from "../coolify-takeover/coolify-takeover.service";
import { CoolifyHostGrantService } from "../coolify-takeover/coolify-host-grant.service";
import { HostMatchService, linkOf } from "../coolify-takeover/host-match.service";
import { CoolifySshInstallService } from "../coolify-takeover/coolify-ssh-install.service";
import { CoolifyInPlaceService } from "../coolify-inplace/coolify-inplace.service";
import { MigrationCampaignsService } from "../migration-campaigns/migration-campaigns.service";
import { CoolifyCleanupService } from "../coolify-cleanup/coolify-cleanup.service";
import { CoolifyRetireService } from "../coolify-cleanup/coolify-retire.service";
import { ProjectMovesService } from "../project-moves/project-moves.service";

const READ_ROLES: Role[] = [Role.OWNER, Role.ADMIN];
/** How far back the rollups look. The team has a handful of Coolify hosts and a few hundred moves at most. */
const MOVE_SCAN = 500;
const CAMPAIGN_SCAN = 50;
const SESSION_SCAN = 50;

/** One target of an install run as a status tool shows it: names, states and fixed codes. The probe's host identifiers are left out. */
export interface SshTargetStatus {
  name: string;
  state: string;
  code: string | null;
  tugraServerId: string | null;
  manualCommand: boolean;
  canRemove: boolean;
}
export interface SshInstallStatus {
  runId: string;
  finished: boolean;
  expiresAt: string;
  targets: SshTargetStatus[];
}

/** The install run view reduced to what a status read needs. The full view carries probe facts (hashed host ids, fingerprints) a status never needs. */
export function slimSshRun(v: CoolifySshRunView): SshInstallStatus {
  return {
    runId: v.runId,
    finished: v.finished,
    expiresAt: v.expiresAt,
    targets: v.targets.map((t) => ({ name: t.name, state: t.state, code: t.code, tugraServerId: t.tugraServerId, manualCommand: t.manualCommand, canRemove: t.canRemove })),
  };
}

function linkedServerIds(links: unknown, teamId: string): string[] {
  if (!links || typeof links !== "object" || Array.isArray(links)) return [];
  const out: string[] = [];
  for (const l of Object.values(links as Record<string, unknown>)) {
    const o = l as { teamId?: unknown; serverId?: unknown } | null;
    if (o && o.teamId === teamId && typeof o.serverId === "string") out.push(o.serverId);
  }
  return out;
}

/** Coolify server ids that carry a stored link into this team (null: into any team). */
function linkedCoolifyIds(links: unknown, teamId: string | null): string[] {
  if (!links || typeof links !== "object" || Array.isArray(links)) return [];
  return Object.entries(links as Record<string, unknown>)
    .filter(([, l]) => (teamId === null || (l as { teamId?: unknown } | null)?.teamId === teamId) && typeof (l as { serverId?: unknown } | null)?.serverId === "string")
    .map(([k]) => k);
}

type HubInventory = { serverId: string; teamId: string; readAt: Date | null; counts: unknown; serverLinks: unknown; snapshot: unknown; server?: { name: string } | null };

/**
 * The Coolify host this team's move goes through: its own host that was read first, else the newest read of another team that knows
 * servers here, else its own host that was only opted in. The newest read wins within each kind.
 */
export function pickHub(inventories: readonly HubInventory[], teamId: string, knownBy: ReadonlyMap<string, readonly string[]>): HubInventory | null {
  const newest = (list: HubInventory[]) => [...list].sort((a, b) => (b.readAt?.getTime() ?? 0) - (a.readAt?.getTime() ?? 0))[0] ?? null;
  const own = inventories.filter((i) => i.teamId === teamId);
  return (
    newest(own.filter((i) => i.readAt !== null)) ??
    newest(inventories.filter((i) => i.teamId !== teamId && i.readAt !== null && (knownBy.get(i.serverId)?.length ?? 0) > 0)) ??
    newest(own)
  );
}

function grantState(g: { revokedAt: Date | null; expiresAt: Date } | undefined, now: Date): MoveOffGrantState {
  if (!g) return "none";
  if (g.revokedAt) return "revoked";
  return g.expiresAt.getTime() > now.getTime() ? "active" : "expired";
}

/** The states of an install run that are work in progress (a probe-only identity check, an agent already there, a probed target are not). */
const SSH_IN_PROGRESS = new Set(["PLANNED", "PROBING", "TOKEN_MINTED", "INSTALLING", "WAIT_ENROLL", "UNINSTALLING"]);

export function sshCounts(states: string[]): Omit<NonNullable<MoveOffHub["ssh"]>, "runId"> {
  const online = states.filter((s) => s === "ONLINE").length;
  const failed = states.filter((s) => s === "FAILED").length;
  const skipped = states.filter((s) => s.startsWith("SKIPPED") || s === "REMOVED" || s === "VERIFIED" || s === "READY").length;
  const finished = states.every((s) => (COOLIFY_SSH_TERMINAL_STATES as readonly string[]).includes(s));
  return { finished, online, failed, skipped, pending: states.filter((s) => SSH_IN_PROGRESS.has(s)).length, total: states.length };
}

/** The agents as they are: the Tugra servers matched to Coolify's servers (online or not), the Coolify servers with none yet, the ones installing now. */
export function agentCounts(matched: ReadonlyArray<Pick<MoveOffServerRow, "agentOnline">>, missing: number, sshStates: readonly string[]): NonNullable<MoveOffHub["agents"]> {
  const online = matched.filter((r) => r.agentOnline).length;
  return { total: matched.length + missing, online, offline: matched.length - online, missing, installing: sshStates.filter((s) => SSH_IN_PROGRESS.has(s)).length };
}

/**
 * Read-only progress and status of the move off Coolify. Every method is a read, secret-free, and limited to a team owner or admin (the
 * services it calls check again). The REST route, the MCP tools and the CLI all go through here, so they can never disagree.
 */
@Injectable()
export class CoolifyMoveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly takeover: CoolifyTakeoverService,
    private readonly grants: CoolifyHostGrantService,
    private readonly ssh: CoolifySshInstallService,
    private readonly inplace: CoolifyInPlaceService,
    private readonly campaigns: MigrationCampaignsService,
    private readonly cleanup: CoolifyCleanupService,
    private readonly moves: ProjectMovesService,
    private readonly hostMatch: HostMatchService,
    @Optional() private readonly retire?: CoolifyRetireService,
  ) {}

  /** Where every server of the team stands on the four steps. Stored data only; nothing is run on any server. */
  async status(userId: string, teamId: string, now: Date = new Date()): Promise<MoveOffStatusView> {
    await this.access.requireRole(userId, teamId, READ_ROLES);
    // A campaign over servers of several teams is one campaign per team: the ones the user made from an import session of THIS team show here too.
    const ownSessions = await this.prisma.importSession.findMany({ where: { teamId, actorId: userId }, select: { id: true }, orderBy: { createdAt: "desc" }, take: SESSION_SCAN });
    const [servers, inventories, takeovers, cleanups, campaignRows, moveRows] = await Promise.all([
      this.prisma.server.findMany({ where: { teamId }, select: { id: true, name: true, status: true }, orderBy: { name: "asc" } }),
      this.readableInventories(userId),
      this.prisma.coolifyTakeover.findMany({ where: { teamId }, select: { serverId: true, status: true }, orderBy: { createdAt: "desc" }, distinct: ["serverId"] }),
      this.prisma.coolifyCleanup.findMany({ where: { teamId }, select: { serverId: true, status: true, failureCode: true, remnants: true }, orderBy: { createdAt: "desc" }, distinct: ["serverId"] }),
      this.prisma.migrationCampaign.findMany({ where: ownSessions.length > 0 ? { OR: [{ teamId }, { actorId: userId, sessionId: { in: ownSessions.map((x) => x.id) } }] } : { teamId }, select: { id: true, teamId: true, label: true, status: true, plan: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: CAMPAIGN_SCAN }),
      this.prisma.projectMove.findMany({ where: { teamId }, select: { phase: true }, orderBy: { createdAt: "desc" }, take: MOVE_SCAN }),
    ]);

    // A Coolify host often sits in another team than the servers it manages (one Coolify, many teams here). Every read the user may
    // see counts: its links and matches into THIS team make those servers known here. A host row is only ever its own team's.
    const knownBy = new Map<string, string[]>();
    const unlinked = new Map<string, number | null>();
    for (const inv of inventories) {
      const ids = new Set(linkedServerIds(inv.serverLinks, teamId));
      // Servers added by hand were never linked by the checklist: match the Coolify servers to them by address, read-only (nothing is stored).
      const m = await this.matchInventory(userId, teamId, inv);
      for (const id of m.matched) ids.add(id);
      knownBy.set(inv.serverId, [...ids]);
      unlinked.set(inv.serverId, m.unlinked);
    }
    const hubInv = pickHub(inventories, teamId, knownBy);
    // Own hosts that were read, and the chosen one; an opt-in on a server with no Coolify that was never read is not a host.
    const hubIds = new Set(inventories.filter((i) => i.teamId === teamId && (i.readAt !== null || i.serverId === hubInv?.serverId)).map((i) => i.serverId));
    const known = new Set<string>([...hubIds, ...takeovers.map((t) => t.serverId), ...cleanups.map((c) => c.serverId)]);
    for (const ids of knownBy.values()) for (const id of ids) known.add(id);
    const takeoverOf = new Map(takeovers.map((t) => [t.serverId, t.status]));
    const cleanupOf = new Map(cleanups.map((c) => [c.serverId, c.status]));
    const cleanupFailureOf = new Map(cleanups.map((c) => [c.serverId, c.status === "FAILED" ? (c.failureCode ?? null) : null]));

    const nothingLeft = new Set(cleanups.filter((c) => c.status === "READY" && Array.isArray(c.remnants) && c.remnants.length === 0).map((c) => c.serverId));

    const rows: MoveOffServerRow[] = servers.map((s) => {
      const base = {
        serverId: s.id,
        name: s.name,
        agentOnline: s.status === "ONLINE",
        coolify: known.has(s.id),
        isCoolifyHub: hubIds.has(s.id),
        takeover: (takeoverOf.get(s.id) ?? "none") as MoveOffServerRow["takeover"],
        cleanup: (cleanupOf.get(s.id) ?? "none") as MoveOffServerRow["cleanup"],
        ...(nothingLeft.has(s.id) && { nothingLeft: true }),
      };
      return { ...base, cleanupFailure: cleanupFailureOf.get(s.id) ?? null, stage: moveOffStageOf(base) };
    });

    const phases = moveRows.map((m) => m.phase);
    const projectMoves: MoveOffMoves = {
      total: phases.length,
      active: phases.filter(moveOffPhaseIsActive).length,
      completed: phases.filter((p) => p === "COMPLETED").length,
      failed: phases.filter((p) => p === "FAILED" || p === "ROLLED_BACK").length,
      latestPhase: (phases[0] as ProjectMovePhase | undefined) ?? null,
    };
    const campaignsOut: MoveOffCampaignRow[] = campaignRows.map((c) => ({
      id: c.id,
      teamId: c.teamId,
      label: c.label,
      status: c.status as MoveOffCampaignRow["status"],
      runs: Array.isArray(c.plan) ? c.plan.length : 0,
      createdAt: c.createdAt.toISOString(),
    }));

    const hub = hubInv ? await this.hubOf(hubInv, rows, unlinked, now, knownBy) : null;
    const left: MoveOffLeft = { host: hubInv ? await this.hostLeft(hubInv) : null, runs: await this.runsLeft(campaignRows), unlinked: hub?.unlinkedServers || undefined };
    const movers = rows.filter((r) => r.coolify && !r.isCoolifyHub);
    const removed = hubInv ? null : await this.hostRemovedAt(userId, teamId);
    const hostRemovedAt = removed?.at ?? null;
    // every step done: the servers are cleaned and the host is gone (consolidating projects is optional)
    const summary = removed && movers.every((r) => r.stage === "done") ? await this.summaryOf(userId, teamId, movers.length, removed) : null;
    return { teamId, hub, servers: rows, campaigns: campaignsOut, projectMoves, left, hostRemovedAt, summary, steps: moveOffSteps(rows, projectMoves, hub?.readAt ?? null, left, !!hostRemovedAt) };
  }

  /**
   * When the Coolify host of THIS team's move was removed from Tugra: a server whose Coolify was read (audit) no longer exists, its deletion
   * is on record, and it is tied to the team (read in it, or the source of one of its imports or takeovers). Positive evidence only: a host
   * some other readable team removed says nothing about this one.
   */
  private async hostRemovedAt(userId: string, teamId: string): Promise<{ at: string; hosts: string[] } | null> {
    const readable = await this.readableTeamIds(userId);
    const reads = await this.prisma.auditLog.findMany({ where: { action: "coolify.takeover.read", teamId: { in: readable }, target: { not: null } }, select: { target: true, teamId: true } });
    const read = [...new Set(reads.flatMap((r) => (r.target ? [r.target] : [])))];
    if (read.length === 0) return null;
    const still = new Set((await this.prisma.server.findMany({ where: { id: { in: read } }, select: { id: true } })).map((s) => s.id));
    const gone = read.filter((h) => !still.has(h));
    if (gone.length === 0) return null;
    const takeovers = await this.prisma.coolifyTakeover.findMany({ where: { teamId, sessionId: { not: null } }, select: { sessionId: true } });
    const sessionIds = takeovers.flatMap((t) => (t.sessionId ? [t.sessionId] : []));
    const sessions = await this.prisma.importSession.findMany({ where: { transport: "agent", agentServerId: { in: gone }, OR: [{ teamId }, { id: { in: sessionIds } }] }, select: { agentServerId: true } });
    const tied = new Set([...reads.flatMap((r) => (r.teamId === teamId && r.target ? [r.target] : [])), ...sessions.flatMap((s) => (s.agentServerId ? [s.agentServerId] : []))]);
    const hosts = gone.filter((h) => tied.has(h));
    if (hosts.length === 0) return null;
    const deleted = await this.prisma.auditLog.findFirst({ where: { action: "server.delete", target: { in: hosts } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
    return deleted ? { at: deleted.createdAt.toISOString(), hosts } : null;
  }

  private async readableTeamIds(userId: string): Promise<string[]> {
    const roles = await this.access.roleByTeam(userId);
    return [...roles].filter(([, r]) => READ_ROLES.includes(r)).map(([id]) => id);
  }

  /**
   * "Moved off Coolify": what a Coolify import made and is still here. Null when nothing shows that anything moved, or when the removed host
   * linked a server (audit) that was never taken over: deleting the host removed its list, not those servers. An audit row written before the
   * servers were named in it only gives a number to compare.
   */
  private async summaryOf(userId: string, teamId: string, servers: number, removed: { at: string; hosts: string[] }): Promise<MoveOffSummary | null> {
    const generated = await this.prisma.auditLog.findMany({ where: { action: "coolify.takeover.servers_generate", target: { in: removed.hosts } }, select: { meta: true } });
    let linked = 0;
    const named = new Set<string>();
    for (const g of generated) {
      const m = g.meta as { created?: unknown; adopted?: unknown; serverIds?: unknown } | null;
      if (Array.isArray(m?.serverIds)) for (const id of m.serverIds) named.add(String(id));
      else linked += (typeof m?.created === "number" ? m.created : 0) + (typeof m?.adopted === "number" ? m.adopted : 0);
    }
    if (linked > 0 || named.size > 0) {
      const takeovers = await this.prisma.coolifyTakeover.findMany({ where: { teamId: { in: await this.readableTeamIds(userId) } }, select: { serverId: true, status: true }, orderBy: { createdAt: "desc" }, distinct: ["serverId"] });
      const verified = new Set(takeovers.filter((t) => t.status === "VERIFIED").map((t) => t.serverId));
      // a linked server that was itself removed from Tugra since has nothing left to take over
      const present = named.size ? (await this.prisma.server.findMany({ where: { id: { in: [...named] } }, select: { id: true } })).map((s) => s.id) : [];
      if (present.some((id) => !verified.has(id)) || verified.size < linked) return null;
    }
    const [apps, dbs] = await Promise.all([
      this.prisma.application.findMany({ where: { teamId, isPreview: false }, select: { id: true } }),
      this.prisma.database.findMany({ where: { teamId }, select: { id: true } }),
    ]);
    const ids = [...apps, ...dbs].map((r) => r.id);
    const tasks = ids.length
      ? await this.prisma.bulkTask.findMany({ where: { status: "DONE", resourceId: { in: ids }, operation: { kind: "import", meta: { path: ["sourceKind"], equals: "coolify" } } }, select: { resourceId: true } })
      : [];
    const moved = new Set(tasks.map((t) => t.resourceId));
    const movedApps = apps.filter((a) => moved.has(a.id)).length;
    const databases = dbs.filter((d) => moved.has(d.id)).length;
    // a Coolify that managed no other server: only an imported app or database shows that anything moved
    if (servers === 0 && movedApps + databases === 0) return null;
    return { servers, apps: movedApps, databases, finishedAt: removed.at };
  }

  /**
   * How many apps, databases and services of the Coolify host's OWN machine (the server Coolify marks local) have no Tugra counterpart on
   * another server yet, from the last Coolify read and the importer's records of what it created. The host cannot be taken over in place, so
   * these are copied to another server first (a campaign) and only then is Coolify shut down. Null when the read cannot be used: nobody can
   * say none is left.
   */
  private async hostLeft(inv: HubInventory): Promise<number | null> {
    const snap = inv.snapshot as { v?: unknown; servers?: unknown; applications?: unknown; databases?: unknown; services?: unknown } | null;
    if (!snap || snap.v !== 1 || !Array.isArray(snap.servers) || !Array.isArray(snap.applications) || !Array.isArray(snap.databases) || !Array.isArray(snap.services)) return null;
    const local = new Set((snap.servers as Array<{ id?: unknown; isLocal?: unknown }>).filter((s) => s.isLocal === true && typeof s.id === "string").map((s) => s.id as string));
    const onHost = [...(snap.applications as Array<{ serverId?: unknown; uuid?: unknown }>), ...(snap.databases as Array<{ serverId?: unknown; uuid?: unknown }>), ...(snap.services as Array<{ serverId?: unknown; uuid?: unknown }>)].filter((x) => typeof x.serverId === "string" && local.has(x.serverId) && typeof x.uuid === "string") as Array<{ uuid: string }>;
    if (onHost.length === 0) return 0;
    const uuids = [...new Set(onHost.map((x) => x.uuid))];
    // the importer records every Coolify resource it created a Tugra resource for as `<kind>:<server ref>:<uuid>`
    const tasks = await this.prisma.bulkTask.findMany({
      where: { status: "DONE", resourceId: { not: null }, OR: uuids.map((u) => ({ itemRef: { endsWith: `:${u}` } })) },
      select: { itemRef: true, resourceId: true, resourceType: true },
    });
    const apps = await this.prisma.application.findMany({ where: { id: { in: tasks.filter((t) => t.resourceType === "application").map((t) => t.resourceId as string) } }, select: { id: true, serverId: true } });
    const dbs = await this.prisma.database.findMany({ where: { id: { in: tasks.filter((t) => t.resourceType === "database").map((t) => t.resourceId as string) } }, select: { id: true, serverId: true } });
    // a counterpart on the Coolify host's own machine is still on the machine that is shut down
    const away = new Set([...apps, ...dbs].filter((r) => r.serverId !== inv.serverId).map((r) => r.id));
    const moved = new Set(tasks.filter((t) => away.has(t.resourceId as string)).map((t) => (t.itemRef ?? "").split(":").slice(2).join(":")));
    return uuids.filter((u) => !moved.has(u)).length;
  }

  /** Campaign runs that are not COMPLETED: planned runs that never started count too. A cancelled campaign no longer plans anything. */
  private async runsLeft(campaigns: ReadonlyArray<{ teamId: string; label: string; status: string; plan: unknown }>): Promise<number> {
    const open = campaigns.filter((c) => c.status !== "cancelled" && Array.isArray(c.plan) && c.plan.length > 0);
    if (open.length === 0) return 0;
    const done = await this.prisma.migrationRun.findMany({ where: { dryRun: false, status: "COMPLETED", OR: open.map((c) => ({ teamId: c.teamId, campaign: c.label })) }, select: { teamId: true, campaign: true } });
    const completed = new Map<string, number>();
    for (const r of done) completed.set(`${r.teamId}\u0000${r.campaign}`, (completed.get(`${r.teamId}\u0000${r.campaign}`) ?? 0) + 1);
    return open.reduce((n, c) => n + Math.max((c.plan as unknown[]).length - (completed.get(`${c.teamId}\u0000${c.label}`) ?? 0), 0), 0);
  }

  /**
   * The Tugra servers of this team that are the same machine as a Coolify server of one read, by the evidence ladder (certain or probable
   * only, the same rule the checklist links by), plus how many of Coolify's own servers are neither linked nor matched. Null unlinked =
   * no read yet, so nothing to say. The Coolify host row is this machine and never counted.
   */
  private async matchInventory(
    userId: string,
    teamId: string,
    inv: { serverId: string; serverLinks: unknown; snapshot: unknown },
  ): Promise<{ matched: string[]; unlinked: number | null }> {
    const snap = inv.snapshot as { v?: unknown; servers?: unknown } | null;
    if (!snap || snap.v !== 1 || !Array.isArray(snap.servers)) return { matched: [], unlinked: null };
    // A server linked into any team is not "unlinked": the host's servers spread over many teams here.
    const linked = new Set(linkedCoolifyIds(inv.serverLinks, null));
    const open = (snap.servers as Array<{ id?: unknown; ip?: unknown; isLocal?: unknown }>).filter((s) => typeof s.id === "string" && s.isLocal !== true && !linked.has(s.id));
    if (open.length === 0) return { matched: [], unlinked: 0 };
    const verdicts = await this.hostMatch.verdicts(
      userId,
      open.map((s) => ({ uuid: s.id as string, address: typeof s.ip === "string" ? s.ip : null, isLocal: false })),
      { localServerId: inv.serverId },
    );
    const matched: string[] = [];
    let anywhere = 0;
    for (const v of verdicts) {
      const l = linkOf(v);
      if (!l) continue;
      anywhere++;
      if (l.teamId === teamId) matched.push(l.serverId);
    }
    return { matched, unlinked: open.length - anywhere };
  }

  /** Every Coolify read in a team where the user is an owner or admin (the role the move needs), oldest first. */
  private async readableInventories(userId: string): Promise<HubInventory[]> {
    const roles = await this.access.roleByTeam(userId);
    const teamIds = [...roles].filter(([, r]) => READ_ROLES.includes(r)).map(([id]) => id);
    if (teamIds.length === 0) return [];
    return this.prisma.coolifyInventory.findMany({
      where: { teamId: { in: teamIds } },
      select: { serverId: true, teamId: true, readAt: true, counts: true, serverLinks: true, snapshot: true, server: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    });
  }

  private async hubOf(inv: HubInventory, rows: MoveOffServerRow[], unlinked: ReadonlyMap<string, number | null>, now: Date, knownBy: ReadonlyMap<string, readonly string[]> = new Map()): Promise<MoveOffHub> {
    const teamId = inv.teamId;
    const name = rows.find((r) => r.serverId === inv.serverId)?.name ?? inv.server?.name ?? "";
    const counts = inv.counts as { servers?: unknown } | null;
    const [grant, lastSsh] = await Promise.all([
      this.prisma.coolifyHostGrant.findFirst({ where: { teamId, serverId: inv.serverId, kind: "secrets" }, orderBy: { createdAt: "desc" }, select: { revokedAt: true, expiresAt: true } }),
      this.prisma.coolifyHostGrant.findFirst({ where: { teamId, serverId: inv.serverId, kind: "ssh", runId: { not: null } }, orderBy: { createdAt: "desc" }, select: { runId: true } }),
    ]);
    const state = grantState(grant ?? undefined, now);
    let ssh: MoveOffHub["ssh"] = null;
    let sshStates: string[] = [];
    if (lastSsh?.runId) {
      const targets = await this.prisma.coolifySshTarget.findMany({ where: { teamId, serverId: inv.serverId, runId: lastSsh.runId }, select: { state: true } });
      sshStates = targets.map((t) => t.state);
      ssh = { runId: lastSsh.runId, ...sshCounts(sshStates) };
    }
    // the agents as they are now: the Tugra servers matched to Coolify's (the Coolify host itself included), never the last install run's words
    const ids = new Set([...(knownBy.get(inv.serverId) ?? []), inv.serverId]);
    const agents = agentCounts(rows.filter((r) => ids.has(r.serverId)), unlinked.get(inv.serverId) ?? 0, sshStates);
    return {
      serverId: inv.serverId,
      teamId,
      name,
      readAt: inv.readAt ? inv.readAt.toISOString() : null,
      knownServers: typeof counts?.servers === "number" ? counts.servers : null,
      unlinkedServers: unlinked.get(inv.serverId) ?? null,
      secrets: state,
      secretsExpiresAt: state === "active" && grant ? grant.expiresAt.toISOString() : null,
      ssh,
      agents,
    };
  }

  // ---- status reads for the MCP tools and the CLI (each delegates, so the same role checks and views apply) ------------------

  private async teamOfServer(serverId: string): Promise<string> {
    const s = await this.prisma.server.findUnique({ where: { id: serverId }, select: { teamId: true } });
    if (!s) throw new NotFoundException("server-not-found");
    return s.teamId;
  }

  /** Inventory counts, the consent state and the in-place takeovers of one server. No inventory body, no values. */
  async takeoverStatus(userId: string, serverId: string): Promise<{ serverId: string; inventory: InventorySummary | null; secretsGrants: CoolifyHostGrantView[]; takeovers: TakeoverView[] }> {
    const teamId = await this.teamOfServer(serverId);
    const [inventories, grants, takeovers] = await Promise.all([this.takeover.list(userId, teamId), this.grants.list(userId, teamId), this.inplace.list(userId, serverId)]);
    return {
      serverId,
      inventory: inventories.find((i) => i.serverId === serverId) ?? null,
      secretsGrants: grants.filter((g) => g.serverId === serverId && g.kind === "secrets"),
      takeovers,
    };
  }

  async campaignStatus(userId: string, teamId: string, id?: string): Promise<{ campaigns: CampaignView[] } | { campaign: CampaignView }> {
    if (id) return { campaign: await this.campaigns.get(userId, id) };
    return { campaigns: await this.campaigns.list(userId, teamId) };
  }

  /**
   * The environment integrity of one server's imported apps, or of every in-place server of a campaign: each app's variables against its own Coolify
   * container, classified. Read-only on the boxes; a team owner or admin; names and classes only.
   */
  async envIntegrity(userId: string, q: { serverId?: string; campaignId?: string }): Promise<EnvIntegrityReport | EnvIntegrityCampaignReport> {
    if (q.serverId) {
      await this.access.requireRole(userId, await this.teamOfServer(q.serverId), READ_ROLES);
      return this.inplace.envIntegrity(userId, q.serverId);
    }
    const campaign = await this.campaigns.get(userId, q.campaignId as string);
    const serverIds = [...new Set(campaign.plan.filter((p) => p.kind === "in-place" && !p.skipped).map((p) => p.targetServerId))];
    const servers: EnvIntegrityReport[] = [];
    for (const serverId of serverIds) servers.push(await this.inplace.envIntegrity(userId, serverId));
    return {
      campaignId: campaign.id,
      servers,
      foreign: servers.reduce((n, s) => n + s.foreign, 0),
      empty: servers.reduce((n, s) => n + s.empty, 0),
      other: servers.reduce((n, s) => n + s.other, 0),
      unreadable: servers.reduce((n, s) => n + s.unreadable, 0),
    };
  }

  async cleanupStatus(userId: string, serverId: string): Promise<{ serverId: string; cleanup: CleanupView | null }> {
    return { serverId, cleanup: await this.cleanup.latest(userId, serverId) };
  }

  async retireStatus(userId: string, serverId: string): Promise<{ serverId: string; retire: RetireView | null }> {
    return { serverId, retire: this.retire ? await this.retire.latest(userId, serverId) : null };
  }

  async sshInstallStatus(userId: string, serverId: string, runId?: string): Promise<{ serverId: string; run: SshInstallStatus | null }> {
    const v = runId ? await this.ssh.getRun(userId, serverId, runId) : await this.ssh.latestRun(userId, serverId);
    return { serverId, run: v ? slimSshRun(v) : null };
  }

  async projectMoveStatus(userId: string, projectId: string, moveId?: string): Promise<{ moves: ProjectMoveView[] } | { move: ProjectMoveView }> {
    if (moveId) {
      const move = await this.moves.get(userId, moveId);
      // A move id of another project answers as unknown, so an id cannot be used to read around the project check.
      if (move.projectId !== projectId) throw new NotFoundException("move-not-found");
      return { move };
    }
    return { moves: await this.moves.list(userId, projectId) };
  }
}
