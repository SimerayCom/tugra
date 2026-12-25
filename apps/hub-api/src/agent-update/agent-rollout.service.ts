import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { ServerStatus } from "@prisma/client";
import { appVersion, isNewer } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { InstanceSettingsService } from "../instance/instance-settings.service";
import { UpdateService } from "../update/update.service";
import { AgentUpdateService, outdatedAgents } from "./agent-update.service";
import { AGENT_UPDATE_ACTION, AGENT_UPDATE_FAILED_ACTION, InFlightService, failedAfter } from "../in-flight/in-flight.service";
import type { InFlightItem } from "../in-flight/in-flight.dto";
import { AuditService } from "../audit/audit.service";
import { NotificationsService } from "../notifications/notifications.service";

/** Whether the hub rolls agents out by itself: the agents' own switch when the owner set one, else the hub's. */
export function agentAutoUpdateOf(s: { autoUpdate: boolean; agentAutoUpdate?: boolean | null }): boolean {
  return s.agentAutoUpdate ?? s.autoUpdate;
}

/** The audit action that records that the automatic rollout stopped at a server (once per server and release). */
export const AGENT_ROLLOUT_HALTED_ACTION = "agent.rollout.halted";

/** How often the rollout looks at the fleet. */
const TICK_MS = 60_000;
/** An agent that was sent an update and still reports the old version after this long counts as a failed attempt. */
const SETTLE_MS = 10 * 60_000;
/** After this many update requests at one release within ATTEMPT_WINDOW_MS an agent is left alone (it stays in the notice). */
const MAX_ATTEMPTS = 3;
/** Requests older than this no longer count, so an agent that was unreachable for a day is tried again. */
const ATTEMPT_WINDOW_MS = 24 * 60 * 60_000;
/** A refused update (capability not granted) is retried after this long, so granting it later takes effect. */
const SKIP_RETRY_MS = 60 * 60_000;
/** An agent that went offline between the check and the send is retried after this long. */
const OFFLINE_RETRY_MS = 5 * 60_000;
/** A stuck agent stops the rollout for its own team; with this many teams stuck on one release it stops for everyone. */
const GLOBAL_HALT_TEAMS = 3;

export type RolloutOutcome =
  | { action: "off" } // "Apply updates automatically" is off
  | { action: "idle" } // nothing is behind the hub, or nothing can be updated right now
  | { action: "waiting-hub" } // the published release is newer than this hub: the hub updates first
  | { action: "waiting-agent"; serverId: string } // the previous agent has not come back on the new version yet
  | { action: "held"; held: { serverId: string; inFlight: InFlightItem[] }[] } // every server still to update has work in flight (migration, takeover, cutover, move, transfer)
  | { action: "sent"; serverId: string }
  // an agent sent this release did not take it (it reported a failure, or it is not back on it after the settle time): the automatic
  // rollout stops for that server's team and tells it (and the instance owner), until that agent is on the release or its server is
  // protected. Reported when nothing else is left to update, or when too many teams are stuck for the release to go on anywhere.
  | { action: "halted"; serverId: string; reason: "failed" | "not-back" }
  | { action: "unavailable" }; // no verified manifest right now

@Injectable()
export class AgentRolloutService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AgentRolloutService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  /** serverId -> epoch ms before which the agent is not tried again (refused or went offline just now). */
  private readonly retryAfter = new Map<string, number>();
  /** The held set last logged, so a long migration logs once and not every minute. */
  private heldLogged = "";

  constructor(
    private readonly prisma: PrismaService,
    private readonly update: UpdateService,
    private readonly agentUpdate: AgentUpdateService,
    private readonly settings: InstanceSettingsService,
    private readonly inFlightSvc: InFlightService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return; // schedulers disabled in tests
    this.timer = setInterval(() => void this.safeTick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async safeTick(): Promise<void> {
    if (this.running) return; // never overlap two passes
    this.running = true;
    try {
      const r = await this.tick();
      if (r.action === "sent") this.logger.log(`agent rollout: update sent to ${r.serverId}`);
    } catch (e) {
      this.logger.warn(`agent rollout pass failed: ${String((e as Error)?.message ?? e)}`);
    } finally {
      this.running = false;
    }
  }

  private logHeld(busy: Map<string, InFlightItem[]>): void {
    const key = [...busy].map(([id, items]) => `${id}:${items.map((i) => i.id).sort().join("+")}`).sort().join(",");
    if (key === this.heldLogged) return;
    this.heldLogged = key;
    if (key) this.logger.log(`agent rollout: skipping ${busy.size} server(s) with work in flight (${[...busy].map(([id, items]) => `${id}: ${items.map((i) => `${i.kind}:${i.id}`).join(" ")}`).join("; ")})`);
  }

  /** One pass: at most one agent is started. Exposed for tests. */
  async tick(now: number = Date.now()): Promise<RolloutOutcome> {
    let autoUpdate = false;
    try {
      autoUpdate = agentAutoUpdateOf(await this.settings.get());
    } catch {
      return { action: "off" }; // a transient DB error just skips this round
    }
    if (!autoUpdate) return { action: "off" };
    const hub = appVersion();
    const servers = await this.prisma.server.findMany({
      where: { isLocal: false, status: { not: ServerStatus.PENDING } },
      select: { id: true, name: true, teamId: true, arch: true, agentVersion: true, status: true, bulkProtected: true },
    });
    // a protected server's agent is updated only from its own page
    const behind = outdatedAgents(servers.filter((s) => !s.bulkProtected), hub);
    if (behind.length === 0) return { action: "idle" };

    // Never restart an agent in the middle of a migration, takeover, cutover, move or transfer on its server: those servers sit out
    // (the fleet status lists them with the reason), the others carry on. If the work cannot be read, nobody is updated this pass.
    let busy: Map<string, InFlightItem[]>;
    try {
      busy = InFlightService.byServer(await this.inFlightSvc.list(), behind.map((s) => s.id));
    } catch {
      return { action: "unavailable" };
    }
    this.logHeld(busy);

    // What was already sent, from the audit trail (survives a hub restart and also counts manual updates).
    const rows = await this.prisma.auditLog.findMany({
      where: {
        action: { in: [AGENT_UPDATE_ACTION, AGENT_UPDATE_FAILED_ACTION, AGENT_ROLLOUT_HALTED_ACTION] },
        target: { in: behind.map((s) => s.id) },
        createdAt: { gte: new Date(now - ATTEMPT_WINDOW_MS) },
      },
      select: { action: true, target: true, createdAt: true, meta: true },
    });
    const requests = rows.filter((r) => r.action === AGENT_UPDATE_ACTION);
    // One at a time: wait for an agent that was sent an update a moment ago and has not come back on the new version, unless it
    // already said the update failed (that try counts, and the next agent goes).
    const inFlight = requests.find((r) => r.target && now - r.createdAt.getTime() < SETTLE_MS && !failedAfter(r, rows));
    if (inFlight?.target) return { action: "waiting-agent", serverId: inFlight.target };

    // The canary gate, per team: an agent this release was sent to that did not take it stops the automatic rollout for its team (the
    // team's next agents would most likely fail the same way). It goes on by itself once that agent is on the release (updated by hand)
    // or its server is protected. Many teams stuck at once points at the release itself, so then nobody is updated.
    const stuck = this.stuckByTeam(requests, rows, behind, hub, now);
    for (const s of stuck.values()) await this.notifyHalt(s, rows, servers, hub);
    const open = stuck.size >= GLOBAL_HALT_TEAMS ? [] : behind.filter((s) => !stuck.has(s.teamId));
    const first = stuck.values().next().value;
    if (first && open.length === 0) return { action: "halted", serverId: first.serverId, reason: first.reason };

    // Agents never run ahead of the hub: while the published release (cached, no network) is newer, the hub goes first.
    if ((await this.update.getStatus()).updateAvailable) return { action: "waiting-hub" };

    // Fewest requests first: an agent that did not come back goes to the back of the line instead of holding up the rest.
    const tries = (id: string) =>
      requests.filter((r) => r.target === id && (r.meta as { to?: string } | null)?.to === hub).length;
    const candidate = open
      .filter((s) => !busy.has(s.id) && s.status === ServerStatus.ONLINE && tries(s.id) < MAX_ATTEMPTS && (this.retryAfter.get(s.id) ?? 0) <= now)
      .sort((x, y) => tries(x.id) - tries(y.id))[0];
    if (!candidate) {
      const held = [...busy].filter(([id]) => open.some((s) => s.id === id)).map(([serverId, inFlight]) => ({ serverId, inFlight }));
      // Nobody to update now; when the only ones left are held, say so (the manifest is not fetched either way).
      return held.length > 0 && !open.some((s) => !busy.has(s.id) && s.status === ServerStatus.ONLINE && tries(s.id) < MAX_ATTEMPTS) ? { action: "held", held } : { action: "idle" };
    }

    const verified = await this.update.verifyLatestEntry();
    if (verified.status !== "ok") return { action: "unavailable" };
    if (isNewer(verified.entry.version, hub)) return { action: "waiting-hub" };

    const res = await this.agentUpdate.applyAuto(candidate, verified.entry);
    if (res.status === "sent") {
      this.retryAfter.delete(candidate.id);
      return { action: "sent", serverId: candidate.id };
    }
    // Skipped or offline: back off so this agent cannot stall the loop; the next pass tries the next one.
    this.retryAfter.set(candidate.id, now + (res.status === "skipped" ? SKIP_RETRY_MS : OFFLINE_RETRY_MS));
    return { action: "idle" };
  }

  /** Per team, the first agent still behind that was sent `release` and did not take it: it reported a failure, or the settle time is over. */
  private stuckByTeam(
    requests: readonly { target: string | null; createdAt: Date; meta: unknown }[],
    rows: readonly { action: string; target: string | null; createdAt: Date; meta: unknown }[],
    behind: readonly { id: string; teamId: string }[],
    release: string,
    now: number,
  ): Map<string, { serverId: string; reason: "failed" | "not-back" }> {
    const teamOf = new Map(behind.map((s) => [s.id, s.teamId]));
    const sent = requests
      .filter((r) => r.target && teamOf.has(r.target) && (r.meta as { to?: string } | null)?.to === release)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const stuck = new Map<string, { serverId: string; reason: "failed" | "not-back" }>();
    for (const r of sent) {
      const teamId = teamOf.get(r.target!)!;
      if (stuck.has(teamId)) continue;
      if (failedAfter(r, rows)) stuck.set(teamId, { serverId: r.target!, reason: "failed" });
      else if (now - r.createdAt.getTime() >= SETTLE_MS) stuck.set(teamId, { serverId: r.target!, reason: "not-back" });
    }
    return stuck;
  }

  /** The team whose channels reach the instance owner: the one holding the hub's own server when they own it, else one they own. */
  private async ownerTeamId(): Promise<string | null> {
    const owned = await this.prisma.membership.findMany({ where: { role: "OWNER", user: { isInstanceOwner: true } }, select: { teamId: true } });
    if (owned.length === 0) return null;
    const local = await this.prisma.server.findFirst({ where: { isLocal: true }, select: { teamId: true } });
    return owned.find((m) => m.teamId === local?.teamId)?.teamId ?? owned[0].teamId;
  }

  /** Tell the server's team and the instance owner once per server and release (recorded in the audit trail, so a hub restart does not repeat it). */
  private async notifyHalt(
    stuck: { serverId: string; reason: "failed" | "not-back" },
    rows: readonly { action: string; target: string | null; createdAt: Date; meta: unknown }[],
    servers: readonly { id: string; teamId: string; name?: string | null }[],
    release: string,
  ): Promise<void> {
    const told = rows.some((r) => r.action === AGENT_ROLLOUT_HALTED_ACTION && r.target === stuck.serverId && (r.meta as { to?: string } | null)?.to === release);
    if (told) return;
    const server = servers.find((s) => s.id === stuck.serverId);
    const failure = [...rows]
      .filter((r) => r.action === AGENT_UPDATE_FAILED_ACTION && r.target === stuck.serverId && (r.meta as { to?: string } | null)?.to === release)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    const fm = (failure?.meta ?? {}) as { phase?: string; error?: string };
    await this.audit.log({ actor: "auto-update", action: AGENT_ROLLOUT_HALTED_ACTION, target: stuck.serverId, meta: { to: release, reason: stuck.reason } });
    this.logger.warn(`agent rollout: stopped at ${stuck.serverId} (${stuck.reason}); the next agents wait until it is on ${release} or protected`);
    if (!server) return;
    const note = { serverId: server.id, serverName: server.name ?? server.id, version: release, reason: stuck.reason };
    await this.notifications
      .fireForEvent(server.teamId, "agent_rollout_halted", { ...note, ...(fm.phase ? { phase: fm.phase } : {}), ...(fm.error ? { error: fm.error } : {}) })
      .catch(() => undefined);
    // the owner's copy leaves out the failure text: it is output from another team's server
    const ownerTeam = await this.ownerTeamId().catch(() => null);
    if (ownerTeam && ownerTeam !== server.teamId) await this.notifications.fireForEvent(ownerTeam, "agent_rollout_halted", note).catch(() => undefined);
  }
}
