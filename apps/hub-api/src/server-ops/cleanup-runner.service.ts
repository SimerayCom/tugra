import { Injectable } from "@nestjs/common";
import { Prisma, type Server } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { NotificationsService } from "../notifications/notifications.service";
import { scrubRestoreOutput } from "../backups/backup-script";
import { buildCleanupScript, cleanupPruneArgs, buildJournalVacuumScript, journalVacuumArgs } from "./cleanup-script";
import { onHostNamespaces } from "../common/host-exec";
import { sendFixed } from "./fixed-ops";
import { toCleanupPreview, waitingPreview, type CleanupPreview } from "./cleanup-preview";
import { parseCleanupVolumes, type CleanupVolume } from "./cleanup-volumes";
import { CleanupBlocked, cleanupRefusal, takeCleanupHold, whileHeld, type CleanupBlock, type CleanupHold } from "../common/cleanup-hold";
import { TEMPLATE_OPS, carriesTemplate } from "./template-ops";
import { parseVolumeRemove } from "./volume-script";

const CLEANUP_TIMEOUT_MS = 300_000;

export interface CleanupRun {
  ok: boolean;
  reclaimed: string;
  output: string;
  /** What became of the approved volumes. Absent when none were approved. */
  volumes?: { removed: number; left: number };
  /** An automatic run that was put off: nothing was removed. */
  deferred?: CleanupBlock;
}

type CleanupOpts = { respectThreshold?: boolean; /** Docker's output as it comes in. */ onOutput?: (chunk: string) => void; approvedVolumes?: CleanupVolume[]; /** The server, when the caller has taken it already. */ hold?: CleanupHold };

@Injectable()
export class CleanupRunnerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly notifications: NotificationsService,
  ) {}

  /** Current disk usage % from the server's latest metric sample, or null when none has been reported. */
  private async currentDiskPct(serverId: string): Promise<number | null> {
    const m = await this.prisma.metric
      .findFirst({ where: { serverId }, orderBy: { ts: "desc" }, select: { diskUsed: true, diskTotal: true } })
      .catch(() => null);
    if (!m || m.diskTotal <= 0n) return null;
    return (Number(m.diskUsed) / Number(m.diskTotal)) * 100;
  }

  /** What a cleanup of this server would remove now. Read-only; throws when docker cannot be asked. */
  async preview(server: Pick<Server, "id" | "cleanupVolumes" | "cleanupCacheKeepGb" | "cleanupJournalKeepMb">, now: Date = new Date()): Promise<CleanupPreview> {
    const r = await sendFixed(this.agentWs, server.id, "cleanup.preview", 60_000);
    if (r.exitCode !== 0) throw new Error("could not read what a cleanup would remove");
    // the journal lives on the host; when it cannot be read its estimate is left unknown
    const journal = await sendFixed(this.agentWs, server.id, "cleanup.journal-usage", 60_000)
      .then((j) => (j.exitCode === 0 ? j.output : null))
      .catch(() => null);
    const volumes = server.cleanupVolumes ? await this.volumesToRemove(server.id) : null;
    return toCleanupPreview({ output: r.output, journalOutput: journal, volumes, cacheKeepGb: server.cleanupCacheKeepGb, journalKeepMb: server.cleanupJournalKeepMb, now });
  }

  /** The unused volumes by name and time. Not asked of an agent that could not hold a removal to them. */
  private async volumesToRemove(serverId: string): Promise<{ state: "listed"; total: number; candidates: CleanupVolume[] } | { state: "agent_outdated" | "unreadable" }> {
    if (!carriesTemplate(this.agentWs, serverId, "cleanup.volume-remove")) return { state: "agent_outdated" };
    const r = await sendFixed(this.agentWs, serverId, "cleanup.volumes", 60_000).catch(() => null);
    const listed = r?.exitCode === 0 ? parseCleanupVolumes(r.output) : null;
    return listed ? { state: "listed", ...listed } : { state: "unreadable" };
  }

  /** Remove the approved volumes one by one. The agent looks at each again: one that is used by now, or is another volume by now, stays. */
  private async removeVolumes(serverId: string, approved: CleanupVolume[], onOutput?: (chunk: string) => void): Promise<{ removed: number; left: number }> {
    const until = Date.now() + CLEANUP_TIMEOUT_MS;
    let removed = 0;
    if (carriesTemplate(this.agentWs, serverId, "cleanup.volume-remove")) {
      for (const v of approved) {
        if (Date.now() > until) break;
        try {
          const r = await this.agentWs.sendOp(serverId, "cleanup.volume-remove", { name: v.name, created: v.createdAt }, TEMPLATE_OPS["cleanup.volume-remove"].capability, 60_000);
          const result = parseVolumeRemove(r.output);
          if (result === "removed") removed++;
          onOutput?.(`volume ${v.name}: ${result}\n`);
        } catch {
          break; // the agent went away: what is left waits for the next look
        }
      }
    }
    return { removed, left: approved.length - removed };
  }

  private async prepareApproval(server: Server, actor: string): Promise<CleanupRun> {
    let preview: CleanupPreview;
    try {
      preview = await this.preview(server);
    } catch {
      // told like a cleanup that failed: a disk that fills up must not go unnoticed because the server asks first
      const output = "could not prepare the cleanup for approval; nothing was removed";
      await this.audit.log({ actor, action: "server.cleanup", target: server.id, meta: { ok: false, skipped: false, reclaimed: "", error: output } });
      await this.notifications
        .fireForEvent(server.teamId, "docker_cleanup_failed", { serverId: server.id, serverName: server.name, reclaimed: "", errorTail: output })
        .catch(() => undefined);
      return { ok: false, reclaimed: "", output };
    }
    // only while the server is still in "ask first"
    await this.prisma.server.updateMany({ where: { id: server.id, cleanupAskFirst: true }, data: { cleanupPending: preview } });
    // recorded once, not at every tick that refreshes the figures
    if (!waitingPreview(server)) await this.audit.log({ actor, action: "server.cleanup.waiting", target: server.id });
    return { ok: true, reclaimed: "", output: "skipped: waiting for approval" };
  }

  /**
   * Run a scoped Docker cleanup on a server (dangling-image + build-cache prune — see buildCleanupScript;
   * never `docker system prune` / container / network / tagged-image prune, so stopped managed containers,
   * their networks and the hub-managed rollback images all survive); records lastCleanupAt. Returns the
   * agent output.
   * `respectThreshold` (opt-in gate; the scheduler no longer sets it — the threshold is a separate disk trigger): when the server has a cleanupThresholdPct, skip the prune
   * unless the latest reported disk usage is at/above it. A manual "Clean now" passes false → always runs.
   * Unknown disk usage (no metric yet) never skips — better to prune than let a filling disk slip through.
   * Every run takes the server first (common/cleanup-hold.ts), so it never meets a build. When something runs there, or the hub cannot
   * find out, an automatic run is put off (`deferred`) and one a person asked for is refused (409, 503).
   * `approvedVolumes`: the volumes on the list a person approved. A run someone asks for removes these and no others; without a list it
   * leaves every volume. Only the automatic runs of a server that does not ask first remove whatever is unused.
   */
  async runCleanup(
    serverId: string,
    actor = "scheduler",
    opts: CleanupOpts = {},
  ): Promise<CleanupRun> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId } });
    if (!server) throw new Error("server not found");
    // A protected server is cleaned only when someone asks for it on its page.
    const automatic = actor === "scheduler" || actor === "threshold";
    if (automatic && server.bulkProtected) return { ok: true, reclaimed: "", output: "skipped: this server is protected from automatic cleanup" };
    // "Ask first": the schedule and the disk trigger remove nothing, they prepare what a person then approves or dismisses.
    if (automatic && server.cleanupAskFirst) return this.prepareApproval(server, actor);
    if (opts.respectThreshold && server.cleanupThresholdPct != null) {
      const pct = await this.currentDiskPct(serverId);
      if (pct != null && pct < server.cleanupThresholdPct) {
        return { ok: true, reclaimed: "", output: `skipped: disk ${pct.toFixed(0)}% below threshold ${server.cleanupThresholdPct}%` };
      }
    }
    try {
      const hold = opts.hold ?? (await takeCleanupHold(this.prisma, serverId));
      return await whileHeld(hold, () => this.prune(server, actor, automatic, opts));
    } catch (e) {
      if (!(e instanceof CleanupBlocked)) throw e;
      if (!automatic) throw cleanupRefusal(e.block);
      return this.putOff(server, actor, e);
    }
  }

  /** An automatic run that could not have the server. Kept on the server until one runs; recorded once, not at every try. */
  private async putOff(server: Server, actor: string, why: CleanupBlocked): Promise<CleanupRun> {
    await this.prisma.server.updateMany({ where: { id: server.id }, data: { cleanupDeferredAt: new Date(), cleanupDeferredReason: why.block } }).catch(() => undefined);
    if (server.cleanupDeferredReason !== why.block) {
      await this.audit.log({ actor, action: "server.cleanup", target: server.id, meta: { ok: true, skipped: true, reason: why.block === "busy" ? "deploy_running" : "state_unknown" } });
    }
    return { ok: true, reclaimed: "", output: `skipped: ${why.message}`, deferred: why.block };
  }

  /** The cleanup itself, on a server it holds. */
  private async prune(server: Server, actor: string, automatic: boolean, opts: CleanupOpts): Promise<CleanupRun> {
    const serverId = server.id;
    let output = "";
    let reclaimed = "";
    let ok = false;
    let volumes: CleanupRun["volumes"];
    const approved = !automatic && server.cleanupVolumes ? (opts.approvedVolumes ?? []) : [];
    try {
      // an agent with the closed operation catalog (protocol v3) builds the very same script itself from the arguments; an older one gets it signed
      const choice = { volumes: automatic && server.cleanupVolumes, cacheKeepGb: server.cleanupCacheKeepGb };
      const live: [((chunk: string) => void)?] = opts.onOutput ? [opts.onOutput] : [];
      const r = this.agentWs.supportsOp(serverId, "cleanup.prune")
        ? await this.agentWs.sendOp(serverId, "cleanup.prune", cleanupPruneArgs(choice), "cleanup", CLEANUP_TIMEOUT_MS, ...live)
        : await this.agentWs.sendCommand(serverId, buildCleanupScript(choice), "cleanup", CLEANUP_TIMEOUT_MS, ...live);
      ok = r.exitCode === 0;

      // Parse the FULL output first: each step prints its "Total reclaimed space:" / "Total:" at the END, so
      // a long "Deleted:" list could push the totals past the tail window below and under-report the sum.
      reclaimed = parseReclaimed(r.output);
      // the journal lives on the host: trimmed there, best effort (a failure never fails the cleanup; its line is not docker's
      // reclaimed figure, so it is counted after the parse)
      try {
        if (this.agentWs.supportsOp(serverId, "host.journal-vacuum")) await this.agentWs.sendOp(serverId, "host.journal-vacuum", journalVacuumArgs(server.cleanupJournalKeepMb), "cleanup", 60_000);
        else await this.agentWs.sendCommand(serverId, onHostNamespaces(buildJournalVacuumScript(server.cleanupJournalKeepMb), { deadlineSec: 55 }), "cleanup", 60_000);
      } catch {
        /* the journal waits for the next run */
      }
      // Keep the TAIL (the totals live at the end); a huge deleted-objects list is the least useful part.
      output = r.output.length > 65536 ? `…(truncated)\n${r.output.slice(-65536)}` : r.output;
      if (approved.length > 0) {
        volumes = await this.removeVolumes(serverId, approved, opts.onOutput);
        output += `\nvolumes: ${volumes.removed} removed, ${volumes.left} left`;
      } else if (!automatic && server.cleanupVolumes) {
        output += "\nvolumes: none removed, only volumes on an approved list are";
      }
    } catch (e) {
      output = e instanceof Error ? e.message : "cleanup failed";
    }
    // Only a SUCCESSFUL prune advances lastCleanupAt, so the UI's "Last cleanup" reflects the last run that
    // actually ran — a failed or errored attempt leaves the previous timestamp intact.
    if (ok) {
      await this.prisma.server
        // a cleanup that ran leaves nothing to approve
        .update({ where: { id: serverId }, data: { lastCleanupAt: new Date(), ...(server.cleanupPending ? { cleanupPending: Prisma.DbNull } : {}), ...(server.cleanupDeferredAt ? { cleanupDeferredAt: null, cleanupDeferredReason: null } : {}) } })
        .catch(() => undefined);
    }
    // Record every real attempt with its outcome, so there is a per-run history (ok / reclaimed / error tail).
    await this.audit.log({
      actor,
      action: "server.cleanup",
      target: serverId,
      meta: { ok, skipped: false, reclaimed, ...(volumes ? { volumes } : {}), ...(ok ? {} : { error: scrubRestoreOutput(output).slice(-500) }) },
    });
    // Maintenance event — never critical. Scrub the error tail (agent output can echo host detail).
    await this.notifications
      .fireForEvent(server.teamId, ok ? "docker_cleanup_success" : "docker_cleanup_failed", {
        serverId: server.id,
        serverName: server.name,
        reclaimed: ok ? reclaimed : "",
        errorTail: ok ? "" : scrubRestoreOutput(output),
      })
      .catch(() => undefined);
    // Surface the outcome to the caller so "Clean now" can show success vs failure (a failed/timed-out prune
    // used to return only a string and look successful). Scrub the agent output tail on failure.
    return { ok, reclaimed, output: ok ? output : scrubRestoreOutput(output), ...(volumes ? { volumes } : {}) };
  }
}

/** Sum every reclaimed-space figure the multi-step cleanup prints — `docker image/volume prune` emit
 *  "Total reclaimed space: X" and `docker builder prune` emits "Total: X" (a different label) — and
 *  humanize the sum; "" when nothing parseable → dropped from the notification. */
function parseReclaimed(output: string): string {
  const unit: Record<string, number> = {
    B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15,
    KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4, PIB: 1024 ** 5,
  };
  let bytes = 0;
  let found = false;
  for (const m of output.matchAll(/Total(?: reclaimed space)?:\s*([\d.]+)\s*([KMGTP]?i?B)\b/gi)) {
    const mult = unit[m[2].toUpperCase()];
    if (mult == null) continue;
    bytes += parseFloat(m[1]) * mult;
    found = true;
  }
  return found ? humanizeBytes(bytes) : "";
}

/** Short SI-style byte size for a notification (e.g. "1.2GB", "0B") — mirrors docker's own prune output. */
function humanizeBytes(n: number): string {
  if (!(n > 0)) return "0B";
  const units = ["B", "kB", "MB", "GB", "TB", "PB"];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)}${units[i]}`;
}
