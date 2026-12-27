import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { isIP } from "node:net";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { DnsLookupService } from "../dns/dns-lookup.service";
import { isDockerBridgeV4, isLoopbackIp, normalizeIp } from "../common/observed-ip";
import { isPrivateAddress } from "../importer/server-match";
import { sendFixed, type FixedOp } from "./fixed-ops";
import { parseHostExec } from "./patch-script";
import { PQ_KEX, parseSshKexKeep, parseSshKexRead, parseSshKexTrial, parseSshKexUndo, type SshKexRead, type SshKexTrialCode } from "./ssh-kex-script";
import type { SshKexView } from "./dto";

const TIMEOUT_MS = 75_000;

const REFUSED: Record<Exclude<SshKexTrialCode, "trial" | "already">, string> = {
  no_sshd: "this server has no OpenSSH server",
  no_systemd: "this server has no systemd, so the trial could not be undone by the server itself — nothing was changed",
  no_include: "this server's sshd_config does not read /etc/ssh/sshd_config.d — nothing was changed",
  unsupported: "this server's OpenSSH knows no post-quantum key exchange (it needs 8.9 or newer) — nothing was changed",
  check_failed: "sshd did not take the setting, so it was taken back",
  timer_failed: "the server could not arm the timer that ends the trial, so the setting was taken back",
  overridden: "another line of the server's sshd configuration sets the key exchanges first, so the setting was taken back",
  probe_failed: "a test connection did not get through with the new setting, so it was taken back",
};
const SFTP_REFUSED = "a Tugra SFTP backup destination uses this server's SSH, and its client cannot do these key exchanges — move the destination first";

interface ServerRow {
  id: string;
  teamId: string;
  publicIp: string | null;
  publicIpv6: string | null;
  reportedIps: string[];
}

/**
 * Post-quantum SSH only (ssh-kex-script.ts says what runs and why it cannot lock anybody out for longer than a trial). Off everywhere until
 * somebody who may operate the server starts a trial; an update never touches a server's sshd. The state lives on the server, so there is no
 * row to disagree with it.
 */
@Injectable()
export class SshKexService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly dns: DnsLookupService,
  ) {}

  async read(userId: string, serverId: string): Promise<SshKexView> {
    return this.view(await this.requireServer(userId, serverId));
  }

  /** Start a trial. Refused before anything is sent when SFTP backups of the server's team would stop; destinations of other teams are only said. */
  async trial(userId: string, serverId: string): Promise<SshKexView> {
    const server = await this.requireServer(userId, serverId);
    const before = await this.view(server);
    if (before.state !== "off") return before;
    if (before.blocker) throw new ConflictException(before.blocker === "tugra_sftp" ? SFTP_REFUSED : REFUSED[before.blocker]);
    await this.audit.log({ actor: userId, action: "server.ssh_kex.trial", target: serverId, meta: { keeps: before.keeps, drops: before.drops } });
    const code = parseSshKexTrial(await this.run(serverId, "ssh.kex-trial"));
    if (!code) throw new ServiceUnavailableException("the server did not say how the trial start ended — check again; a started trial ends by itself");
    if (code !== "trial" && code !== "already") throw new ConflictException(REFUSED[code]);
    return this.view(server);
  }

  async keep(userId: string, serverId: string): Promise<SshKexView> {
    const server = await this.requireServer(userId, serverId);
    await this.audit.log({ actor: userId, action: "server.ssh_kex.keep", target: serverId });
    const res = parseSshKexKeep(await this.run(serverId, "ssh.kex-keep"));
    if (res === "gone") throw new ConflictException("the trial has already ended and the server is back to its old setting — start it again");
    if (res === "failed") throw new ConflictException("the setting was not kept: sshd does not reload with the server's configuration, or the file could not be written. The trial goes on and still ends by itself");
    if (res === "not_loaded") throw new ConflictException("the setting is kept, but sshd did not reload — run `sshd -t` on the server, correct what it names and check again");
    if (!res) throw new ServiceUnavailableException("the server did not say how it ended — check again: the setting may be kept");
    return this.view(server);
  }

  async undo(userId: string, serverId: string): Promise<SshKexView> {
    const server = await this.requireServer(userId, serverId);
    await this.audit.log({ actor: userId, action: "server.ssh_kex.undo", target: serverId });
    const res = parseSshKexUndo(await this.run(serverId, "ssh.kex-undo"));
    if (res === "reload_failed") throw new ConflictException("Tugra's setting was removed, but sshd refuses the rest of the server's configuration, so it was not reloaded — run `sshd -t` on the server, correct what it names and undo again");
    if (!res) throw new ServiceUnavailableException("the server did not say how it ended — check again");
    return this.view(server);
  }

  private async view(server: ServerRow): Promise<SshKexView> {
    const r = parseSshKexRead(await this.run(server.id, "ssh.kex-read"));
    if (!r) throw new ServiceUnavailableException("the server's SSH settings could not be read");
    const sftpDestinations = await this.sftpOn(server, r.ports);
    return { ...describeSshKex(r, sftpDestinations.names.length > 0), logins: r.logins?.map(({ user, address, count }) => ({ user, address, count })) ?? null, sftpDestinations };
  }

  private async run(serverId: string, op: FixedOp): Promise<string> {
    const r = await sendFixed(this.agentWs, serverId, op, TIMEOUT_MS);
    const host = parseHostExec(r.output);
    if (!host.entered) {
      if (host.busy) throw new ConflictException("other work on this server's system is running — try again in a moment");
      throw new ServiceUnavailableException(`the server's host could not be reached: ${host.unavailableReason ?? "the agent could not run on the host"}`);
    }
    return r.output;
  }

  /**
   * SFTP destinations of any team whose host is this server and whose port is its sshd's (an SFTP container on another port is not concerned).
   * Only the server's own team's block a trial; other teams' are counted, never named. A private address says which server only within
   * the team. A name that cannot be looked up is counted, not taken for another server.
   */
  private async sftpOn(server: ServerRow, ports: number[]): Promise<SshKexView["sftpDestinations"]> {
    const known = [server.publicIp ?? "", server.publicIpv6 ?? "", ...server.reportedIps].map(normalizeIp);
    const mine = new Set(known.filter((ip) => isIP(ip) !== 0 && !isLoopbackIp(ip) && !isDockerBridgeV4(ip)).map((ip) => ip.toLowerCase()));
    const rows = await this.prisma.backupDestination.findMany({ where: { type: "SFTP" }, select: { name: true, teamId: true, sftpHost: true, sftpPort: true } });
    const onPort = rows.filter((d) => !!d.sftpHost && (ports.length === 0 || ports.includes(d.sftpPort ?? 22)));
    const hosts = [...new Set(onPort.map((d) => d.sftpHost as string))];
    const looked = new Map(await Promise.all(hosts.map(async (h) => [h, await this.addresses(h)] as const)));
    const out: SshKexView["sftpDestinations"] = { names: [], others: 0, unknown: 0 };
    for (const d of onPort) {
      const own = d.teamId === server.teamId;
      const { ips, failed } = looked.get(d.sftpHost as string) ?? { ips: [], failed: true };
      if (ips.some((ip) => mine.has(ip) && (own || !isPrivateAddress(ip)))) {
        if (own) out.names.push(d.name);
        else out.others++;
      } else if (failed) out.unknown++;
    }
    out.names.sort();
    return out;
  }

  private async addresses(host: string): Promise<{ ips: string[]; failed: boolean }> {
    const h = host.replace(/^\[|\]$/g, "");
    if (isIP(h)) return { ips: [normalizeIp(h).toLowerCase()], failed: false };
    const all = await Promise.allSettled([this.dns.resolve4(h), this.dns.resolve6(h)]);
    return {
      ips: all.flatMap((r) => (r.status === "fulfilled" ? r.value.map((ip) => normalizeIp(ip).toLowerCase()) : [])),
      failed: all.some((r) => r.status === "rejected"),
    };
  }

  private async requireServer(userId: string, serverId: string): Promise<ServerRow> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId }, select: { id: true, teamId: true, publicIp: true, publicIpv6: true, reportedIps: true } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "servers:ops");
    return server;
  }
}

/** What the server said, as the panel shows it. */
export function describeSshKex(r: SshKexRead, sftpHere: boolean): Omit<SshKexView, "logins" | "sftpDestinations"> {
  const pq: readonly string[] = PQ_KEX;
  const drops = r.now.filter((k) => !pq.includes(k));
  const native = r.file === "none" && r.now.length > 0 && drops.length === 0;
  const state = r.file === "trial" ? "trial" : r.file === "kept" ? "on" : native ? "native" : "off";
  const blocker = !r.sshd ? "no_sshd" : !r.systemd ? "no_systemd" : !r.include ? "no_include" : r.want.length === 0 ? "unsupported" : sftpHere ? "tugra_sftp" : null;
  return {
    state,
    version: r.version,
    keeps: r.want,
    drops,
    trialEndsAt: state === "trial" && r.timer && r.trialUntil !== null ? new Date(r.trialUntil * 1000).toISOString() : null,
    blocker: state === "off" ? blocker : null,
  };
}
