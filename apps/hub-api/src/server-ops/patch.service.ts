import { InFlightRegistry } from "../in-flight/in-flight.registry";
import { FleetJobsService, type FleetJob } from "./fleet-jobs.service";
import { randomBytes } from "node:crypto";
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from "@nestjs/common";
import { RebootService } from "./reboot.service";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentCommandTimeoutException, AgentDisconnectedException, AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { DeployLogHub } from "../agent-gateway/deploy-log.hub";
import { planTargets } from "../bulk/bulk.service";
import { sendFixed } from "./fixed-ops";
import { buildCheckScript, CHECK_HOST, parsePatchRun, type PatchScope, wrapHostExec, parseHostExec, parseUpgradable, type PatchInfo, type HostExecStatus } from "./patch-script";
import { opVersionFeature, patchApplyArgs, patchApplyInner, patchApplyOpFits, patchApplyScript, patchApplyVersion, shortSha, type PatchApplySpec } from "./patch-apply-op";

const CHECK_TIMEOUT_MS = 120_000;
/** A server's last OS update check is refreshed by the scheduled pass once it is older than this. */
export const CHECK_STALE_HOURS = 24;
/** Servers one scheduled pass checks at most (the pass runs every half hour). */
export const CHECK_STALE_BATCH = 5;
/** Due servers one pass reads to find those with a live agent. */
export const CHECK_STALE_SCAN = 200;
/** A nightly window installs at most once per this many hours (the pass runs every half hour, so the hour matches twice). */
export const AUTO_APPLY_GAP_HOURS = 20;
/** The last check must be this fresh for the window to trust its count. */
export const AUTO_APPLY_CHECK_MAX_AGE_HOURS = 26;
/** The window's reboot starts this long after it is scheduled: time to see it and cancel it. */
export const AUTO_REBOOT_LEAD_MS = 5 * 60_000;
/** The window restarts a server at most once in this many hours. */
export const AUTO_REBOOT_GAP_HOURS = 7 * 24;

/** The hour (0-23) of `now` in the IANA time zone `tz` (UTC when absent or unknown). */
export function localHour(now: Date, tz: string | null | undefined): number {
  try {
    return Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: tz || "UTC" }).format(now));
  } catch {
    return now.getUTCHours();
  }
}

/** Is a server's nightly window due now? Its hour in its own time zone, a fresh check that found updates, not installed in the last hours. */
export function autoApplyDue(
  s: { patchAutoApply: boolean; patchAutoHour: number; patchAutoAppliedAt: Date | null; patchCheckedAt: Date | null; patchCount: number | null; patchError: string | null; timezone: string | null },
  now: Date,
): boolean {
  if (!s.patchAutoApply || localHour(now, s.timezone) !== s.patchAutoHour) return false;
  if (s.patchAutoAppliedAt && now.getTime() - s.patchAutoAppliedAt.getTime() < AUTO_APPLY_GAP_HOURS * 3600_000) return false;
  if (!s.patchCheckedAt || now.getTime() - s.patchCheckedAt.getTime() > AUTO_APPLY_CHECK_MAX_AGE_HOURS * 3600_000) return false;
  return !s.patchError && (s.patchCount ?? 0) > 0;
}
// In-container `timeout` backstop for the CHECK helper: BELOW the hub timeout so a slow check is killed cleanly
// in-container (clean marker, not a hub-side timeout).
// APPLY: the package manager runs as a host-side systemd unit capped at `unitSec`; the helper (and the hub call)
// only FOLLOW it. The whole apply may take unitSec + a margin for the unit's kill grace and the final read; within
// that the hub re-attaches as often as the engine restart makes it necessary.
const UPGRADE_ALL_UNIT_SEC = 1800;
const UPGRADE_ONE_UNIT_SEC = 900;
const APPLY_MARGIN_SEC = 150;
const ATTACH_KILL_SEC = 10;
/** How many containers run on the server (the engine gate after an update). */
export const RUNNING_COUNT_SCRIPT = "docker ps -q | wc -l";
const ATTACH_HUB_SLACK_MS = 30_000;

/** Pauses of the apply loop. A mutable object so tests can shrink it. */
export const patchTiming = {
  /** Pause before re-attaching after the helper ended or the agent was unreachable. */
  retryPauseMs: 5_000,
  /** Poll interval while waiting for the agent to reconnect (e.g. after the update restarted Docker). */
  onlinePollMs: 3_000,
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The agent went away mid-attach (typically the update restarted Docker, taking the agent with it). The host-side
 *  unit is unaffected, so the hub re-attaches instead of reporting a failure. */
function isAgentDrop(e: unknown): boolean {
  return e instanceof AgentDisconnectedException || e instanceof AgentOfflineException || e instanceof AgentCommandTimeoutException;
}

/** Complete lines only: the part of a streamed log that can no longer change (a trailing partial line, or a
 *  half-arrived marker, is held back until its newline lands or the attach ends). */
function completeLines(text: string): string {
  const i = text.lastIndexOf("\n");
  return i < 0 ? "" : text.slice(0, i + 1);
}

/** Newline count = the resume point the host-side follower understands (immune to how the text was decoded). */
function countLines(text: string): number {
  let n = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

/** The agent caps a command's final Result.Output (64 KiB, then a truncation note) but not its live chunks. Prefer
 *  the accumulated chunks whenever they hold at least as much as the final output; fall back to it when none came. */
function fullerOutput(streamed: string, final: string): string {
  return streamed.length >= final.length ? streamed : final;
}

const applySpec = (scope: PatchScope): PatchApplySpec => (scope === "except-engine" ? { kind: "except-engine" } : { kind: "all" });

/** A host-exec patch that could not enter the host → a clear message, never a silent mis-parse. */
function hostFailMessage(host: HostExecStatus): string {
  if (host.busy) return "a patch is already running on this server — wait for it to finish";
  return `host patching unavailable: ${host.unavailableReason ?? "the agent could not run the patch on the host"}`;
}
/** Inline (no-systemd) hosts must not upgrade the container engine from inside a container the engine runs. */
function engineBlockedMessage(names: string[]): string {
  return (
    `this server has no systemd, so the update would run inside the agent's helper container and ${names.join(", ")} ` +
    "(the container engine) cannot be upgraded from there — the engine restart would kill the update mid-way and leave dpkg half-configured. " +
    "Upgrade the engine packages from a shell on the server."
  );
}
// Fan-out caps for fleet ops: checks are cheap (parallel more), applies are heavy (fewer at once).
const FLEET_CHECK_CONCURRENCY = 8;
const FLEET_APPLY_CONCURRENCY = 3;
/** Servers per stage of an engine update after the canary. */
const ENGINE_STAGE_SIZE = 3;
/** How long a stage may take to come back healthy (agent reconnected, containers running again) after its engine update. */
const ENGINE_GATE_WAIT_MS = 5 * 60_000;
const ENGINE_GATE_POLL_MS = 15_000;

/**
 * Stages for an engine update (pure, see PatchService.planEngineStages): canary (fewest projects, never the hub's own server)
 * first and alone, then groups of `size` where no two servers share a project, then every hub server alone at the end.
 */
export function planEngineStages(ids: string[], local: Set<string>, projects: Map<string, Set<string>>, size: number): string[][] {
  const rest = ids.filter((id) => !local.has(id));
  const weight = (id: string) => projects.get(id)?.size ?? 0;
  const ordered = [...rest].sort((a, b) => weight(a) - weight(b) || ids.indexOf(a) - ids.indexOf(b));
  const stages: string[][] = [];
  if (ordered.length > 0) stages.push([ordered.shift()!]);
  const pending = [...ordered];
  while (pending.length > 0) {
    const group: string[] = [];
    const used = new Set<string>();
    for (let i = 0; i < pending.length && group.length < size; ) {
      const p = projects.get(pending[i]) ?? new Set<string>();
      if ([...p].some((x) => used.has(x))) {
        i++;
        continue;
      }
      p.forEach((x) => used.add(x));
      group.push(pending.splice(i, 1)[0]);
    }
    stages.push(group);
  }
  for (const id of ids) if (local.has(id)) stages.push([id]);
  return stages;
}

/** Per-server outcome of a fleet update check. `online=false` means the agent wasn't connected. */
export interface FleetPatchCheck {
  serverId: string;
  online: boolean;
  updates?: PatchInfo;
  error?: string;
}

/** Per-server outcome of a fleet update apply. */
export interface FleetPatchApply {
  serverId: string;
  online: boolean;
  exitCode?: number;
  error?: string;
  /** Host services that were running before the update, stopped after it, and were started again. */
  servicesRestarted?: string[];
  /** Host services that were running before the update and are still down after one start attempt. */
  servicesDown?: string[];
}

/** Host services worth guarding through an OS update: databases, web servers, PHP, caches, and pm2 process managers. */
export const GUARDED_SERVICE_RE = /^(mariadb|mysql|postgresql(@[\w.-]+)?|nginx|apache2|httpd|php[\d.]*-fpm|redis(-server)?|varnish|memcached|pm2-[\w.-]+|cloudflared|docker|containerd)\.service$/;

/** Start each listed unit that is not active, once, and print `TUGRA_SVC <unit> <started|down>` (host side). Units are re-validated. */
export function buildServiceRecoverScript(units: string[]): string {
  const safe = units.filter((u) => GUARDED_SERVICE_RE.test(u));
  return safe
    .map((u) => `if ! systemctl is-active --quiet '${u}'; then systemctl start '${u}' >/dev/null 2>&1; sleep 3; if systemctl is-active --quiet '${u}'; then echo "TUGRA_SVC ${u} started"; else echo "TUGRA_SVC ${u} down"; fi; fi`)
    .join("\n") || "true";
}

/** The guarded units of a running-services listing (buildRunningServicesScript). */
export function parseGuardedServices(output: string): string[] {
  return (output ?? "").split("\n").map((l) => l.trim()).filter((u) => GUARDED_SERVICE_RE.test(u));
}

/** Run `fn` over `items` with at most `limit` in flight, preserving input order in the results. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

@Injectable()
export class PatchService {
  private readonly logger = new Logger(PatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly deployLogs: DeployLogHub,
    private readonly inFlight: InFlightRegistry,
    private readonly jobs: FleetJobsService,
    // the optional reboot right after an update (the reboot flow itself: typed name, deploy and busy-host checks, verification)
    @Optional() private readonly reboots?: RebootService,
  ) {}

  async checkUpdates(userId: string, serverId: string): Promise<PatchInfo> {
    await this.requireWrite(userId, serverId);
    // Fail fast (before signing + audit) when the agent is offline, mirroring the bulk path's graceful
    // gate (checkUpdatesBulk) — a clean 503, never a masked 500. sendCommand's own guard is the backstop
    // for an agent that flaps offline mid-call.
    if (!this.agentWs.isOnline(serverId)) throw new AgentOfflineException();
    const r = await this.runCheck(serverId);
    await this.audit.log({ actor: userId, action: "server.patch.check", target: serverId });
    // If the wrapper could not reach the host, surface that clearly — NOT a mis-parsed "unsupported OS".
    const host = parseHostExec(r.output);
    if (!host.entered) {
      await this.recordCheck(serverId, { error: "host_unreachable" });
      throw new ServiceUnavailableException(hostFailMessage(host));
    }
    const info = parseUpgradable(r.output);
    await this.recordCheck(serverId, { updates: info });
    return info;
  }

  /**
   * Keeps the last OS update check on the server (manual, fleet or scheduled): when, how many updates, how many security updates and
   * whether a reboot is pending, or a short code when it could not tell. Best effort: a check never fails because its record could not
   * be written.
   */
  /** The OS update check on the host: from the agent's operation catalog (`patch.check`, protocol v3) when it has it, else the signed script (the same bytes). */
  private runCheck(serverId: string): Promise<{ exitCode: number; output: string }> {
    const script = wrapHostExec(buildCheckScript(), CHECK_HOST);
    // the agent's embedded check must be exactly this script (its version is advertised); else the signed script goes
    return this.agentWs.supportsOp(serverId, "patch.check") && this.agentWs.agentSupports(serverId, opVersionFeature("patch.check", shortSha(script)))
      ? this.agentWs.sendOp(serverId, "patch.check", {}, "patch", CHECK_TIMEOUT_MS)
      : this.agentWs.sendCommand(serverId, script, "patch", CHECK_TIMEOUT_MS);
  }

  /** The owner's nightly window of one server (off, or on at an hour of the server's own time zone). */
  async setWindow(userId: string, serverId: string, cfg: { enabled: boolean; hour: number; reboot?: boolean; confirmName?: string }): Promise<void> {
    const server = await this.requireWrite(userId, serverId);
    // Turning the window off takes the reboot consent with it: turning it on again must ask again.
    const reboot = cfg.enabled ? cfg.reboot : false;
    let consent: { patchAutoReboot?: boolean; patchAutoRebootBy?: string | null } = {};
    if (reboot === false) consent = { patchAutoReboot: false, patchAutoRebootBy: null };
    else if (reboot && (cfg.confirmName !== undefined || !server.patchAutoReboot)) {
      if (cfg.confirmName !== server.name) throw new BadRequestException("confirmation name does not match the server name");
      consent = { patchAutoReboot: true, patchAutoRebootBy: userId };
    }
    await this.prisma.server.update({ where: { id: serverId }, data: { patchAutoApply: cfg.enabled, patchAutoHour: cfg.hour, ...consent } });
    await this.audit.log({ actor: userId, action: "server.patch.window.update", target: serverId, meta: { enabled: cfg.enabled, hour: cfg.hour, ...("patchAutoReboot" in consent ? { reboot: consent.patchAutoReboot } : {}) } });
    if (consent.patchAutoReboot === false) await this.reboots?.cancelWindowReboot(serverId);
  }

  /**
   * The same nightly window on many servers. The caller needs `servers:ops` in each server's own team; other ids (unknown ones too) are
   * skipped, and a protected server is left out: its window would not run. Turning the window on or moving its hour leaves the consent to
   * restart as each server has it; turning it off ends that consent, as on the server's own page.
   */
  async setWindowBulk(userId: string, serverIds: string[], cfg: { enabled: boolean; hour?: number }): Promise<{ applied: string[]; skipped: string[]; protected: string[] }> {
    const ids = [...new Set(serverIds)];
    const servers = await this.prisma.server.findMany({ where: { id: { in: ids } }, select: { id: true, teamId: true, bulkProtected: true } });
    const plan = planTargets(ids, servers, await this.access.permissionsByTeam(userId), "servers:ops", { skipProtected: true });
    const applied = plan.filter((p) => p.run).map((p) => p.serverId);
    if (applied.length) {
      await this.prisma.server.updateMany({
        where: { id: { in: applied } },
        data: {
          patchAutoApply: cfg.enabled,
          ...(cfg.hour !== undefined ? { patchAutoHour: cfg.hour } : {}),
          ...(cfg.enabled ? {} : { patchAutoReboot: false, patchAutoRebootBy: null }),
        },
      });
    }
    // One entry per server: the change belongs to each server's own history.
    for (const id of applied) {
      await this.audit.log({ actor: userId, action: "server.patch.window.update", target: id, meta: { enabled: cfg.enabled, ...(cfg.hour !== undefined ? { hour: cfg.hour } : {}), servers: applied.length, ...(cfg.enabled ? {} : { reboot: false }) } });
      if (!cfg.enabled) await this.reboots?.cancelWindowReboot(id);
    }
    return {
      applied,
      skipped: plan.filter((p) => !p.run && !p.protected).map((p) => p.serverId),
      protected: plan.filter((p) => p.protected).map((p) => p.serverId),
    };
  }

  private async recordCheck(serverId: string, r: { updates?: PatchInfo; error?: string }): Promise<void> {
    const u = r.updates;
    // a check taken while an update runs sees a half-applied list: the last complete result stands
    if (u?.applyRunning) return;
    const error = r.error ?? (!u ? "failed" : !u.supported ? "unsupported" : u.checkFailed ? "check_failed" : null);
    const data = error
      ? { patchCheckedAt: new Date(), patchError: error }
      : { patchCheckedAt: new Date(), patchError: null, patchCount: u!.count, patchSecurity: u!.securityCount, patchReboot: u!.rebootRequired };
    try {
      await this.prisma.server.update({ where: { id: serverId }, data });
    } catch {
      // the check's answer stands; only its record is missing
    }
  }

  /**
   * The owners' nightly windows: an online, unprotected server whose window is due (autoApplyDue) gets its pending updates installed
   * with the apps kept running ("except-engine": the container engine is left out), the host services that stopped started again as in
   * a fleet update, and a reboot only where its owner allowed one (rebootAfterWindow). Stamped before it runs (a slow update never runs twice), checked again after, audited as the system.
   */
  async applyWindows(now = new Date()): Promise<number> {
    const rows = await this.prisma.server.findMany({
      where: { status: "ONLINE", bulkProtected: false, patchAutoApply: true },
      select: { id: true, patchAutoApply: true, patchAutoHour: true, patchAutoAppliedAt: true, patchCheckedAt: true, patchCount: true, patchError: true, timezone: true },
      take: 500,
    });
    const due = rows.filter((s) => autoApplyDue(s, now) && this.agentWs.isOnline(s.id)).map((s) => s.id);
    for (const id of due) await this.prisma.server.update({ where: { id }, data: { patchAutoAppliedAt: now } });
    await mapPool(due, 2, async (id) => {
      const r = await this.applyOne(id, "except-engine");
      await this.audit.log({ actor: "system", action: "server.patch.window", target: id, meta: { exitCode: "exitCode" in r ? r.exitCode : null } });
      const checked = await this.checkOne(id);
      // Only after an update that went well and a check that could tell: anything else is for its owner to look at, not to reboot into.
      const wants = !checked.error && checked.updates?.supported === true && !checked.updates.checkFailed && !checked.updates.applyRunning && checked.updates.rebootRequired;
      if (r.exitCode === 0 && !r.error && !r.servicesDown?.length && wants) {
        await this.rebootAfterWindow(id).catch((e) => this.logger.warn(`nightly reboot of ${id} could not be scheduled: ${String(e)}`));
      }
    });
    return due.length;
  }

  /**
   * The window's second opt-in: tonight's update went well and the check after it says the system wants a reboot, so schedule one. It goes
   * through the reboot flow, in the name of whoever turned this on: it can be cancelled, waits for running work, is verified and notifies,
   * and it is dropped if the consent ends before it starts. At most one a week, whatever became of it: a mark that never clears must not
   * restart a server every night.
   */
  private async rebootAfterWindow(serverId: string): Promise<void> {
    const s = await this.prisma.server.findUnique({ where: { id: serverId }, select: { name: true, bulkProtected: true, patchAutoApply: true, patchAutoReboot: true, patchAutoRebootBy: true } });
    if (!s?.patchAutoApply || !s.patchAutoReboot || !s.patchAutoRebootBy || s.bulkProtected || !this.reboots) return;
    const recent = await this.prisma.serverReboot.findFirst({
      where: { serverId, byWindow: true, createdAt: { gte: new Date(Date.now() - AUTO_REBOOT_GAP_HOURS * 3600_000) } },
      select: { id: true },
    });
    if (recent) return;
    try {
      const at = new Date(Date.now() + AUTO_REBOOT_LEAD_MS).toISOString();
      await this.reboots.request(s.patchAutoRebootBy, serverId, { mode: "scheduled", at, confirmName: s.name }, { byWindow: true });
    } catch (e) {
      // Whoever allowed it no longer may: the consent is over, and the panel shows it off.
      const revoked = e instanceof ForbiddenException;
      if (revoked) await this.prisma.server.updateMany({ where: { id: serverId, patchAutoRebootBy: s.patchAutoRebootBy }, data: { patchAutoReboot: false, patchAutoRebootBy: null } });
      await this.audit.log({ actor: "system", action: "server.patch.window.reboot_skipped", target: serverId, meta: { reason: revoked ? "unauthorized" : e instanceof HttpException ? e.message : "failed" } });
    }
  }

  /**
   * The daily scheduled check (read-only, nothing is installed): the online servers whose last check is older than CHECK_STALE_HOURS (or
   * that were never checked), oldest first, a few per pass. A protected server is left alone, like every fleet-wide operation.
   */
  async checkStale(now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - CHECK_STALE_HOURS * 3600_000);
    const due = await this.prisma.server.findMany({
      where: { status: "ONLINE", bulkProtected: false, OR: [{ patchCheckedAt: null }, { patchCheckedAt: { lt: before } }] },
      orderBy: { patchCheckedAt: { sort: "asc", nulls: "first" } },
      // read a wider slice and keep the first ones with a live agent: servers whose agent is away never answer (and so are never
      // stamped), and taking only the first few would let them hold every other server back
      take: CHECK_STALE_SCAN,
      select: { id: true },
    });
    const targets = due.map((s) => s.id).filter((id) => this.agentWs.isOnline(id)).slice(0, CHECK_STALE_BATCH);
    await mapPool(targets, FLEET_CHECK_CONCURRENCY, (id) => this.checkOne(id));
    if (targets.length > 0) await this.audit.log({ actor: "system", action: "server.patch.check.scheduled", target: targets.join(","), meta: { count: targets.length } });
    return targets.length;
  }

  /**
   * `scope` "all" upgrades everything (the container engine too: Docker restarts and so does every app);
   * "except-engine" keeps the engine packages out of the run so the apps keep running.
   */
  async upgradeAll(
    userId: string,
    serverId: string,
    scope: PatchScope = "all",
    // `rebootAfter`: reboot in the same window, once the update succeeded (the server's name typed back, checked BEFORE anything runs)
    rebootAfter?: { confirmName: string },
  ): Promise<{ output: string; exitCode: number; reboot?: unknown; rebootError?: string }> {
    const server = await this.requireWrite(userId, serverId);
    if (rebootAfter) {
      if (!this.reboots) throw new BadRequestException("this hub cannot reboot a server after an update");
      if (rebootAfter.confirmName !== server.name) throw new BadRequestException("confirmation name does not match the server name");
    }
    // Audited BEFORE it runs: an engine upgrade can take the hub itself down with Docker (the hub is a container on
    // the managed host in a single-server install), and an entry written only on completion would never exist.
    await this.audit.log({ actor: userId, action: "server.patch.apply", target: serverId, meta: { scope, ...(rebootAfter ? { rebootAfter: true } : {}) } });
    const r = await this.runApply(serverId, applySpec(scope), UPGRADE_ALL_UNIT_SEC, true);
    if (!rebootAfter || r.exitCode !== 0) return r;
    // the reboot flow refuses on its own terms (a deploy running, the host busy): the update result stands either way
    try {
      return { ...r, reboot: await this.reboots!.request(userId, serverId, { mode: "now", confirmName: rebootAfter.confirmName }) };
    } catch (e) {
      return { ...r, rebootError: e instanceof Error ? e.message : String(e) };
    }
  }

  async upgradeOne(userId: string, serverId: string, pkg: string): Promise<{ output: string; exitCode: number }> {
    await this.requireWrite(userId, serverId);
    patchApplyInner({ kind: "one", pkg }); // validates the name before anything is audited or sent
    await this.audit.log({ actor: userId, action: "server.patch.apply", target: serverId, meta: { pkg } });
    return this.runApply(serverId, { kind: "one", pkg }, UPGRADE_ONE_UNIT_SEC, true);
  }

  /** Install ONE phased package now (apt), ahead of Ubuntu's gradual rollout reaching this server. Same host-side unit. */
  async upgradePhased(userId: string, serverId: string, pkg: string): Promise<{ output: string; exitCode: number }> {
    await this.requireWrite(userId, serverId);
    patchApplyInner({ kind: "phased", pkg }); // validates the name before anything is audited or sent
    await this.audit.log({ actor: userId, action: "server.patch.apply", target: serverId, meta: { pkg, phased: true } });
    return this.runApply(serverId, { kind: "phased", pkg }, UPGRADE_ONE_UNIT_SEC, true);
  }

  /** Live build-log stream for the server's active patch run (replay + live). */
  async streamLogs(userId: string, serverId: string) {
    await this.requireWrite(userId, serverId);
    return this.deployLogs.subscribe(serverId);
  }

  /**
   * Check OS updates across many servers at once (fleet op). Each server is role-gated in its own
   * team via planTargets — non-writable / cross-team / unknown ids are SKIPPED (not an error), so
   * partial coverage is reported cleanly. An offline agent yields `online=false`; a per-server
   * failure is captured as `error` rather than failing the whole batch. Bounded fan-out.
   */
  async checkUpdatesBulk(userId: string, serverIds: string[]): Promise<{ results: FleetPatchCheck[]; skipped: string[] }> {
    const { targets, skipped } = await this.planFleet(userId, serverIds);
    const results = await mapPool(targets, FLEET_CHECK_CONCURRENCY, (serverId) => this.checkOne(serverId));
    if (targets.length > 0) {
      await this.audit.log({ actor: userId, action: "server.patch.check.bulk", target: targets.join(","), meta: { count: targets.length } });
    }
    return { results, skipped };
  }

  /**
   * Apply all OS updates across many servers at once (fleet op). Same role-gating/skip semantics as
   * checkUpdatesBulk; heavier, so a smaller fan-out. Reboots are never triggered here (the agent's
   * upgrade script never reboots), matching the single-server path.
   */
  async upgradeAllBulk(userId: string, serverIds: string[], scope: PatchScope = "all"): Promise<{ results: FleetPatchApply[]; skipped: string[] }> {
    const { targets, skipped } = await this.planFleet(userId, serverIds);
    if (targets.length > 0) {
      // Before the run, like the single-server apply: an engine upgrade can take the hub down with Docker.
      await this.audit.log({ actor: userId, action: "server.patch.apply.bulk", target: targets.join(","), meta: { count: targets.length, scope } });
    }
    const results = await mapPool(targets, FLEET_APPLY_CONCURRENCY, (serverId) => this.applyOne(serverId, scope));
    return { results, skipped };
  }

  /** One server of a fleet check (never throws: an error is the line's result). */
  private async checkOne(serverId: string): Promise<FleetPatchCheck> {
    if (!this.agentWs.isOnline(serverId)) return { serverId, online: false };
    try {
      const r = await this.runCheck(serverId);
      const host = parseHostExec(r.output);
      if (!host.entered) {
        await this.recordCheck(serverId, { error: "host_unreachable" });
        return { serverId, online: true, error: hostFailMessage(host) };
      }
      const updates = parseUpgradable(r.output);
      await this.recordCheck(serverId, { updates });
      return { serverId, online: true, updates };
    } catch (e) {
      await this.recordCheck(serverId, { error: "failed" });
      return { serverId, online: true, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * One server of a fleet apply (never throws: an error is the line's result). The host services that were running before
   * (databases, web servers, PHP, caches, pm2) are checked after it: a package script that restarted one and left it stopped
   * (CloudPanel's MariaDB, 4 Dec 2026) is started once, and one that stays down is reported on the line.
   */
  private async applyOne(serverId: string, scope: PatchScope): Promise<FleetPatchApply> {
    if (!this.agentWs.isOnline(serverId)) return { serverId, online: false };
    const before = await this.guardedServices(serverId);
    try {
      const r = await this.runApply(serverId, applySpec(scope), UPGRADE_ALL_UNIT_SEC, false);
      const services = before.length > 0 ? await this.recoverServices(serverId, before) : {};
      return { serverId, online: true, exitCode: r.exitCode, ...services };
    } catch (e) {
      return { serverId, online: true, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** The guarded host services running right now (empty when they cannot be read: the check is best effort). */
  private async guardedServices(serverId: string): Promise<string[]> {
    try {
      const r = await sendFixed(this.agentWs, serverId, "patch.running-services", CHECK_TIMEOUT_MS);
      return parseGuardedServices(r.output ?? "");
    } catch {
      return [];
    }
  }

  /** Start, once, each of `units` that is no longer active; report what came back and what did not. */
  private async recoverServices(serverId: string, units: string[]): Promise<{ servicesRestarted?: string[]; servicesDown?: string[] }> {
    // the engine restart drops the agent for a moment: wait for it before looking
    for (let i = 0; i < 30 && !this.agentWs.isOnline(serverId); i++) await new Promise((r) => setTimeout(r, 5_000));
    try {
      const r = await this.agentWs.sendCommand(serverId, wrapHostExec(buildServiceRecoverScript(units), CHECK_HOST), "patch", CHECK_TIMEOUT_MS);
      const lines = (r.output ?? "").split("\n");
      const pick = (word: string) => lines.map((l) => /^TUGRA_SVC (\S+) (\w+)$/.exec(l.trim())).filter((m) => m && m[2] === word).map((m) => m![1]);
      const restarted = pick("started");
      const down = pick("down");
      return { ...(restarted.length ? { servicesRestarted: restarted } : {}), ...(down.length ? { servicesDown: down } : {}) };
    } catch {
      return {};
    }
  }

  /**
   * The fleet check as a background job: returns at once with the job (every server pending) and runs in the hub, so a long
   * fleet never hits a proxy timeout; the panel follows GET /fleet/jobs/:id.
   */
  async startCheckJob(userId: string, serverIds: string[]): Promise<FleetJob> {
    const { targets, skipped } = await this.planFleet(userId, serverIds);
    if (targets.length > 0) {
      await this.audit.log({ actor: userId, action: "server.patch.check.bulk", target: targets.join(","), meta: { count: targets.length } });
    }
    return this.jobs.start({ kind: "patch-check", userId, targets, skipped, limit: FLEET_CHECK_CONCURRENCY, run: (id) => this.checkOne(id), failed: (r) => !r.online || !!r.error });
  }

  /**
   * The fleet apply as a background job (see startCheckJob). Reboots are never triggered.
   * With the container engine in scope ("all") Docker restarts on every server, so it never runs all at once: a staged run (see
   * planEngineStages) with a health gate after every stage, and the first problem stops it.
   */
  async startApplyJob(userId: string, serverIds: string[], scope: PatchScope = "all"): Promise<FleetJob> {
    const { targets, skipped } = await this.planFleet(userId, serverIds);
    if (targets.length > 0) {
      await this.audit.log({ actor: userId, action: "server.patch.apply.bulk", target: targets.join(","), meta: { count: targets.length, scope } });
    }
    const failed = (r: FleetPatchApply) => !r.online || !!r.error || (r.exitCode ?? 0) !== 0 || (r.servicesDown?.length ?? 0) > 0;
    if (scope !== "all") {
      return this.jobs.start({ kind: "patch-apply", userId, targets, skipped, limit: FLEET_APPLY_CONCURRENCY, run: (id) => this.applyOne(id, scope), failed });
    }
    const stages = await this.planEngineStages(targets);
    const before = new Map<string, number>();
    await Promise.all(targets.map(async (id) => before.set(id, (await this.containerCount(id)) ?? 0)));
    return this.jobs.startStaged({ kind: "patch-apply", userId, stages, skipped, run: (id) => this.applyOne(id, scope), failed, gate: (ids) => this.engineGate(ids, before) });
  }

  /**
   * Order servers for an engine update: one canary first (the server with the fewest containers that is not the hub's own),
   * then groups of up to ENGINE_STAGE_SIZE where no two servers share a project (an app and the database it uses never go down
   * together), and the hub's own server last and alone (its engine restart takes the panel away for a moment).
   */
  async planEngineStages(serverIds: string[]): Promise<string[][]> {
    const servers = await this.prisma.server.findMany({ where: { id: { in: serverIds } }, select: { id: true, isLocal: true } });
    const local = new Set(servers.filter((s) => s.isLocal).map((s) => s.id));
    const [apps, dbs] = await Promise.all([
      this.prisma.application.findMany({ where: { serverId: { in: serverIds } }, select: { serverId: true, environment: { select: { projectId: true } } } }),
      this.prisma.database.findMany({ where: { serverId: { in: serverIds } }, select: { serverId: true, environment: { select: { projectId: true } } } }),
    ]);
    const projects = new Map<string, Set<string>>();
    for (const r of [...apps, ...dbs]) {
      const set = projects.get(r.serverId) ?? new Set<string>();
      if (r.environment?.projectId) set.add(r.environment.projectId);
      projects.set(r.serverId, set);
    }
    return planEngineStages(serverIds, local, projects, ENGINE_STAGE_SIZE);
  }

  /** Running containers on a server right now, or null when it cannot be read. */
  private async containerCount(serverId: string): Promise<number | null> {
    if (!this.agentWs.isOnline(serverId)) return null;
    try {
      // from the agent's operation catalog when it has it (the same command, packages/shared/fixtures/op-misc.json), else the signed script
      const r = this.agentWs.supportsOp(serverId, "docker.running-count")
        ? await this.agentWs.sendOp(serverId, "docker.running-count", {}, "patch", 30_000)
        : await this.agentWs.sendCommand(serverId, RUNNING_COUNT_SCRIPT, "patch", 30_000);
      const n = parseInt((r.output ?? "").trim().split(/\s+/).pop() ?? "", 10);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  }

  /**
   * After a stage: every server's agent is back and it runs at least as many containers as before the update. The engine restart
   * drops the agent and stops containers for a moment, so this waits up to ENGINE_GATE_WAIT_MS before it calls a stage unhealthy.
   */
  private async engineGate(serverIds: string[], before: Map<string, number>): Promise<string | null> {
    const deadline = Date.now() + ENGINE_GATE_WAIT_MS;
    let last = "";
    while (Date.now() < deadline) {
      const short: string[] = [];
      for (const id of serverIds) {
        const n = await this.containerCount(id);
        const want = before.get(id) ?? 0;
        if (n === null) short.push(`${id}: agent not back`);
        else if (n < want) short.push(`${id}: ${n} of ${want} containers running`);
      }
      if (short.length === 0) return null;
      last = short.join("; ");
      await new Promise((r) => setTimeout(r, ENGINE_GATE_POLL_MS));
    }
    return `health check failed after the update: ${last}`;
  }

  /** Resolve which of the requested servers the caller may operate on (servers:ops per team). */
  private async planFleet(userId: string, serverIds: string[]): Promise<{ targets: string[]; skipped: string[] }> {
    const servers = await this.prisma.server.findMany({ where: { id: { in: serverIds } }, select: { id: true, teamId: true, bulkProtected: true } });
    const permsByTeam = await this.access.permissionsByTeam(userId);
    // a protected server is checked and updated only from its own page
    const plan = planTargets(serverIds, servers, permsByTeam, "servers:ops", { skipProtected: true });
    return {
      targets: plan.filter((p) => p.run).map((p) => p.serverId),
      skipped: plan.filter((p) => !p.run).map((p) => p.serverId),
    };
  }

  /**
   * Run an apply on the server: the package manager runs as a transient systemd unit on the HOST (see
   * buildPatchRunScript), this method follows it. An engine upgrade that restarts Docker drops the agent mid-way;
   * the unit does not care, so on a drop (or an attach that ended before the unit did) we wait for the agent and
   * re-send the SAME run id, which re-attaches after the log lines already received — never a second unit. Output
   * goes live to DeployLogHub when `stream` is set. Resolves with the package manager's own exit code.
   */
  private async runApply(
    serverId: string,
    spec: PatchApplySpec,
    unitSec: number,
    stream: boolean,
  ): Promise<{ output: string; exitCode: number }> {
    // Registered so a hub or agent update waits for it (the host-side unit survives a restart, the hub's attach and live log do not).
    return this.inFlight.track({ kind: "patch", id: serverId, label: serverId, serverIds: [serverId] }, () => this.runApplyNow(serverId, spec, unitSec, stream));
  }

  private async runApplyNow(
    serverId: string,
    spec: PatchApplySpec,
    unitSec: number,
    stream: boolean,
  ): Promise<{ output: string; exitCode: number }> {
    const id = randomBytes(8).toString("hex");
    const deadlineAt = Date.now() + (unitSec + APPLY_MARGIN_SEC) * 1000;
    let log = ""; // the package manager's output we hold (the hub's view of the host log, complete lines only; its line count is the resume point)
    let pushed = 0; // chars of `log` already sent to the live stream
    let inline = false; // saw TUGRA_PATCH_MODE=inline: not resumable, a re-run would start the upgrade again
    const live = (text: string) => {
      if (stream && text.length > pushed) {
        this.deployLogs.push(serverId, text.slice(pushed));
        pushed = text.length;
      }
    };
    if (stream) this.deployLogs.begin(serverId);
    try {
      for (let attempt = 0; ; attempt++) {
        const remainingSec = Math.ceil((deadlineAt - Date.now()) / 1000);
        if (remainingSec < 30) {
          throw new ServiceUnavailableException("lost contact with the server during the update — it keeps running on the server; run a check to see where it ended up");
        }
        const run = { id, unitSec, lines: countLines(log), remainSec: remainingSec, killSec: ATTACH_KILL_SEC };
        // from the agent's operation catalog (protocol v3) when it has it and the numbers are in its ranges, else the signed script: the same bytes
        // ...and only while the agent carries exactly the templates these builders make now (an older agent gets the signed script)
        const asOp = this.agentWs.supportsOp(serverId, "patch.apply") && this.agentWs.agentSupports(serverId, opVersionFeature("patch.apply", patchApplyVersion())) && patchApplyOpFits(run);
        const script = asOp ? null : patchApplyScript(spec, run);
        let acc = "";
        const base = log;
        let r: { exitCode: number; output: string };
        try {
          const onChunk = (c: string) => {
            acc += c;
            const st = parsePatchRun(acc);
            if (st.mode === "inline") inline = true;
            if (st.begun) live(base + completeLines(st.log));
          };
          const timeoutMs = remainingSec * 1000 + ATTACH_HUB_SLACK_MS;
          r = script === null
            ? await this.agentWs.sendOp(serverId, "patch.apply", patchApplyArgs(spec, run), "patch", timeoutMs, onChunk)
            : await this.agentWs.sendCommand(serverId, script, "patch", timeoutMs, onChunk);
        } catch (e) {
          if (!isAgentDrop(e) || inline) throw e;
          // Keep what arrived (complete lines), then wait for the agent and re-attach.
          log = base + completeLines(parsePatchRun(acc).log);
          while (!this.agentWs.isOnline(serverId)) {
            if (Date.now() >= deadlineAt) throw e;
            await sleep(patchTiming.onlinePollMs);
          }
          continue;
        }
        // The agent caps the FINAL output at 64 KiB (the live chunks are not capped): a long upgrade would lose the
        // exit-code marker from r.output, so read the chunks we accumulated and keep r.output as the fallback.
        const out = fullerOutput(acc, r.output);
        const host = parseHostExec(out);
        const st = parsePatchRun(out);
        if (st.mode === "inline") inline = true;
        if (!host.entered) {
          // A leftover helper from before the restart may still hold the name for a moment: wait it out.
          if (host.busy && attempt > 0 && !inline) {
            await sleep(patchTiming.retryPauseMs);
            continue;
          }
          throw new ServiceUnavailableException(hostFailMessage(host));
        }
        if (st.busy) throw new ServiceUnavailableException(hostFailMessage({ ...host, busy: true }));
        if (st.engineBlocked) throw new ConflictException(engineBlockedMessage(st.engineBlocked));
        if (st.startFailed) throw new ServiceUnavailableException("could not start the update on the server (systemd-run failed)");
        log = base + (st.rc !== null ? st.log : completeLines(st.log));
        live(log);
        if (st.rc !== null) {
          const exitCode = st.rc < 0 ? 1 : st.rc;
          if (stream) this.deployLogs.finish(serverId, { status: exitCode === 0 ? "SUCCESS" : "FAILED", exitCode, deploymentId: serverId });
          const note = st.rc < 0 ? "\nthe update unit ended without reporting an exit code\n" : "";
          return { output: (log + note).slice(-65536), exitCode };
        }
        // The attach ended before the update did (the helper was removed, its own backstop fired): the unit is
        // still ours — attach again unless this was an inline run, which dies with its helper.
        if (inline) throw new ServiceUnavailableException("the update was interrupted before it finished");
        await sleep(patchTiming.retryPauseMs);
      }
    } catch (e) {
      // Any failure (refusal, lost agent, unexpected throw) ends the live stream as FAILED.
      if (stream) this.deployLogs.finish(serverId, { status: "FAILED", exitCode: -1, deploymentId: serverId });
      throw e;
    }
  }

  private async requireWrite(userId: string, serverId: string): Promise<{ name: string; patchAutoReboot?: boolean }> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "servers:ops");
    return server;
  }
}
