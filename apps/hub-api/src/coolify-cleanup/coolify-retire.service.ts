import { ConflictException, ForbiddenException, BadRequestException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { destinationSecrets } from "../backups/destination";
import { ServerScanService } from "../server-ops/server-scan.service";
import { Prisma, Role, type CoolifyRetire, type Server } from "@prisma/client";
import type { RetireBackupFileView, RetireFailureCode, RetireKeyView, RetireStatus, RetireView } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { ServersService } from "../servers/servers.service";
import { CryptoService } from "../crypto/crypto.service";
import { onHostNamespaces } from "../common/host-exec";
import { resolveDestinationSpec } from "../backups/destination-resolver";
import { scrubRunOutput } from "../backups/backup-script";
import type { DestinationSpec } from "../backups/destination";
import type { CoolifyInventoryData } from "../coolify-takeover/coolify-inventory";
import { coolifyServerFor } from "./coolify-side";
import {
  RETIRE_ROOT,
  RT,
  buildRetireArchiveScript,
  buildRetireBackupScript,
  buildRetireReadScript,
  buildRetireUndoScript,
  parseRetireBackup,
  parseRetireRow,
  reachedMarker,
  retireStamp,
  type RetireRow,
} from "./retire-scripts";
import { KEY_BACKUP_DIR, buildKeyFingerprintScript, buildKeyProbeScript, buildKeyRemoveScript, isPublicKeyLine, parseFingerprint, parseKeyRemove, parseProbe } from "./retire-key-scripts";

/** The retire runs under the cleanup capability: it is the same lane (Coolify's side of a server Tugra took over), and the agent knows it. */
const CAPABILITY = "coolify_cleanup" as const;
const READ_TIMEOUT_MS = 60_000;
const BACKUP_TIMEOUT_MS = 15 * 60_000;
const BACKUP_DEADLINE_SEC = 15 * 60 - 10;
/** The completeness checklist the retire stands on must be this fresh (a CLEANED one stays valid: Coolify's side is gone already). */
const CHECK_MAX_AGE_MS = 30 * 60_000;
/** A BACKING_UP / ARCHIVING / UNDOING row nobody finished (hub restarted) stops blocking a new retire after this long. */
const STALE_MS = 30 * 60_000;

const conflict = (code: RetireFailureCode, message: string) => new ConflictException({ statusCode: 409, message, code });

const isInventory = (v: unknown): v is CoolifyInventoryData =>
  !!v && typeof v === "object" && (v as { v?: unknown }).v === 1 && Array.isArray((v as { servers?: unknown }).servers) && Array.isArray((v as { applications?: unknown }).applications);

class StepFailed extends Error {
  constructor(readonly code: RetireFailureCode) {
    super(code);
  }
}

export interface RetireKeyInput {
  confirm: string;
  /** The owner's own public key, added before Coolify's goes (needed when Coolify's is the only key on the server). */
  addPublicKey?: string | null;
  /** Turn password logins off too (only while a key still lets root in). */
  harden: boolean;
}

export interface RetireStartInput {
  confirm: string;
  destinationId: string;
}

/**
 * "Retire from Coolify" (Coolify hub takeover, lane G), see retire-scripts.ts for what runs on the Coolify host and why in this order.
 *
 * Who: the OWNER of the server's team AND of the team that owns the Coolify host (the backup holds every team's Coolify data, keys included).
 * When: only on a server whose completeness checklist is complete (a fresh READY check, or a finished cleanup): Coolify must no longer run
 * anything there that Tugra does not. Where to: an S3 destination of the Coolify host's team, encrypted, so the copy is neither on the
 * operator's machine nor readable at rest. Every step is audited with names and codes, never a value.
 */
@Injectable()
export class CoolifyRetireService {
  private readonly log = new Logger(CoolifyRetireService.name);
  private readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly servers: ServersService,
    private readonly crypto: CryptoService,
    // the server's stored scan is refreshed once Coolify no longer manages it
    @Optional() private readonly scans?: ServerScanService,
  ) {}

  private async requireOwner(userId: string, teamId: string): Promise<void> {
    if ((await this.access.teamRole(userId, teamId)) !== Role.OWNER) throw new ForbiddenException("only a team owner can retire a server from Coolify");
  }

  private async requireViewer(userId: string, teamId: string): Promise<void> {
    const role = await this.access.teamRole(userId, teamId);
    if (role !== Role.OWNER && role !== Role.ADMIN) throw new ForbiddenException("only a team owner or admin can see this");
  }

  async latest(userId: string, serverId: string): Promise<RetireView | null> {
    const server = await this.loadServer(serverId);
    await this.requireViewer(userId, server.teamId);
    const row = await this.prisma.coolifyRetire.findFirst({ where: { serverId, teamId: server.teamId }, orderBy: { createdAt: "desc" } });
    return row ? this.toView(row) : null;
  }

  async get(userId: string, id: string): Promise<RetireView> {
    const row = await this.loadRow(id);
    await this.requireViewer(userId, row.teamId);
    return this.toView(row);
  }

  /** POST: check everything, then back up and archive in the background (the view comes back as BACKING_UP). */
  async start(userId: string, serverId: string, input: RetireStartInput): Promise<RetireView> {
    const server = await this.loadServer(serverId);
    await this.requireOwner(userId, server.teamId);
    if (input.confirm !== server.name) throw new BadRequestException({ statusCode: 400, message: "type the server's exact name to confirm", code: "confirm_name_mismatch" });
    const found = await this.resolveCoolify(userId, server);
    await this.requireOwner(userId, found.hostTeamId);
    await this.assertChecked(server);
    await this.assertNoActive(server);
    const dest = await this.destination(input.destinationId, found.hostTeamId);
    if (!this.agentWs.isOnline(found.hostId)) throw new AgentOfflineException();

    const row = await this.prisma.coolifyRetire.create({
      data: { teamId: server.teamId, serverId, coolifyHostId: found.hostId, coolifyServerUuid: found.uuid, actorId: userId, destinationId: input.destinationId, status: "BACKING_UP" },
    });
    await this.audit.log({ actor: userId, action: "coolify.retire.start", target: serverId, meta: { retireId: row.id, coolifyHostId: found.hostId, destinationId: input.destinationId } });
    this.track(row.id, this.execute(row.id, userId, server, found, dest));
    return this.toView(row);
  }

  /** POST: put the Coolify row back as it was before the archive. The backup stays. */
  async undo(userId: string, id: string): Promise<RetireView> {
    const row = await this.loadRow(id);
    await this.requireOwner(userId, row.teamId);
    const server = await this.prisma.server.findUnique({ where: { id: row.serverId }, select: { teamId: true } });
    if (server && server.teamId !== row.teamId) throw new NotFoundException("retire not found"); // the server went to another team since
    const host = await this.loadServer(row.coolifyHostId);
    await this.requireOwner(userId, host.teamId);
    const before = this.beforeOf(row);
    if (row.status !== "RETIRED" || !before) throw conflict("retire_active", "only a retired server can be put back");
    if (row.keyState === "REMOVED") throw conflict("retire_active", "Coolify's key is already off the server: putting it back in Coolify would leave Coolify a server it cannot reach");
    if (!this.agentWs.isOnline(row.coolifyHostId)) throw new AgentOfflineException();
    const claimed = await this.prisma.coolifyRetire.updateMany({ where: { id, status: "RETIRED" }, data: { status: "UNDOING" } });
    if (claimed.count !== 1) throw conflict("retire_active", "only a retired server can be put back");
    await this.audit.log({ actor: userId, action: "coolify.retire.undo", target: row.serverId, meta: { retireId: id } });
    let ok = false;
    try {
      const out = await this.withCapability(row.coolifyHostId, () => this.send(row.coolifyHostId, buildRetireUndoScript(before), READ_TIMEOUT_MS, 55));
      ok = reachedMarker(out, RT.undone);
    } catch (e) {
      this.log.warn(`retire undo failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
    }
    const done = await this.prisma.coolifyRetire.update({
      where: { id },
      data: ok ? { status: "UNDONE", undoneAt: new Date(), failureCode: null } : { status: "RETIRED", failureCode: "undo_failed" },
    });
    await this.audit.log({ actor: userId, action: "coolify.retire.undone", target: row.serverId, meta: { retireId: id, ok } });
    return this.toView(done);
  }

  /**
   * POST: take Coolify's SSH key off the retired server. The fingerprint comes from the Coolify host, the removal runs on the server through
   * its own agent, and the Coolify host then checks that the server refuses the key. Synchronous: each step is short.
   */
  async removeKey(userId: string, id: string, input: RetireKeyInput): Promise<RetireView> {
    const row = await this.loadRow(id);
    await this.requireOwner(userId, row.teamId);
    const server = await this.loadServer(row.serverId);
    if (server.teamId !== row.teamId) throw new NotFoundException("retire not found"); // the server went to another team since
    if (input.confirm !== server.name) throw new BadRequestException({ statusCode: 400, message: "type the server's exact name to confirm", code: "confirm_name_mismatch" });
    const host = await this.loadServer(row.coolifyHostId);
    await this.requireOwner(userId, host.teamId);
    const before = this.beforeOf(row);
    if (row.status !== "RETIRED" || !before || !before.keyUuid) throw conflict("not_retired", "retire the server from Coolify first");
    if (row.keyState === "REMOVING" && Date.now() - row.updatedAt.getTime() < STALE_MS) throw conflict("retire_active", "the key is already being removed");
    const add = input.addPublicKey?.trim() || null;
    if (add && !isPublicKeyLine(add)) throw new BadRequestException({ statusCode: 400, message: "that is not a public key line", code: "invalid_public_key" });
    if (!this.agentWs.isOnline(row.coolifyHostId)) throw new AgentOfflineException();
    if (!this.agentWs.isOnline(row.serverId)) throw conflict("server_agent_offline", "the server's agent is offline");
    const claimed = await this.prisma.coolifyRetire.updateMany({ where: { id, status: "RETIRED", OR: [{ keyState: null }, { keyState: { in: ["REMOVED", "FAILED"] } }] }, data: { keyState: "REMOVING" } });
    if (claimed.count !== 1) throw conflict("retire_active", "the key is already being removed");
    await this.audit.log({ actor: userId, action: "coolify.retire.key", target: row.serverId, meta: { retireId: id, addKey: !!add, harden: input.harden } });

    const stamp = retireStamp(new Date());
    let key: RetireKeyView = { state: "FAILED", before: 0, removed: 0, after: 0, added: false, result: "unreadable", passwords: null, probe: null, backup: null };
    let code: RetireFailureCode | null = null;
    try {
      const fp = parseFingerprint(await this.withCapability(row.coolifyHostId, () => this.send(row.coolifyHostId, buildKeyFingerprintScript(before.keyUuid as string), READ_TIMEOUT_MS, 55)));
      if (fp === "missing" || fp === "unreadable") throw new StepFailed("key_unreadable");
      const removed = parseKeyRemove(await this.withCapability(row.serverId, () => this.send(row.serverId, buildKeyRemoveScript(fp, stamp, { addPublicKey: add, harden: input.harden }), READ_TIMEOUT_MS, 55)));
      key = { ...key, before: removed.before, removed: removed.removed, after: removed.after, added: removed.added, result: removed.state, passwords: removed.harden, backup: `${KEY_BACKUP_DIR}/authorized_keys-${stamp}` };
      if (removed.state === "last_key") throw new StepFailed("key_last");
      if (removed.state === "mismatch" || removed.state === "unreadable") throw new StepFailed("key_mismatch");
      // whatever the file held, the server must now refuse Coolify's key
      const probe = parseProbe(await this.withCapability(row.coolifyHostId, () => this.send(row.coolifyHostId, buildKeyProbeScript(before.keyUuid as string, before.ip, before.port ?? 22, before.user ?? "root"), READ_TIMEOUT_MS, 55)));
      key = { ...key, probe };
      if (probe === "accepted") throw new StepFailed("key_still_accepted");
      key = { ...key, state: "REMOVED" };
    } catch (e) {
      code = e instanceof StepFailed ? e.code : e instanceof AgentOfflineException ? "agent_offline" : "agent_error";
      if (!(e instanceof StepFailed)) this.log.warn(`retire key step failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
    }
    const done = await this.prisma.coolifyRetire.update({ where: { id }, data: { keyState: key.state, keyResult: key as unknown as Prisma.InputJsonValue, failureCode: code } });
    await this.audit.log({ actor: userId, action: "coolify.retire.key.done", target: row.serverId, meta: { retireId: id, ok: !code, code, removed: key.removed, after: key.after, probe: key.probe, passwords: key.passwords } });
    return this.toView(done);
  }

  /** Test hook: resolves when a retire started here has ended. */
  async settled(id: string): Promise<void> {
    await this.running.get(id);
  }

  // ───────────────────────────── the run ─────────────────────────────

  private track(id: string, job: Promise<void>): void {
    const p = job.catch((e: unknown) => this.log.error(`retire run failed: ${e instanceof Error ? e.constructor.name : "unknown"}`));
    this.running.set(id, p);
    void p.finally(() => this.running.delete(id));
  }

  private async execute(id: string, userId: string, server: Server, found: { hostId: string; uuid: string }, dest: DestinationSpec): Promise<void> {
    const secrets = destinationSecrets(dest);
    try {
      await this.withCapability(found.hostId, async () => {
        // 1. the row as it is now: kept before anything changes, so the archive can be undone
        const before = parseRetireRow(await this.send(found.hostId, buildRetireReadScript(found.uuid), READ_TIMEOUT_MS, 55));
        if (!before || before.deleted) throw new StepFailed("coolify_row_missing");
        const stamp = retireStamp(new Date());
        await this.prisma.coolifyRetire.update({ where: { id }, data: { before: before as unknown as Prisma.InputJsonValue, backupStamp: stamp } });

        // 2. the backup, read back from the destination before anything else happens
        const out = await this.send(found.hostId, buildRetireBackupScript(stamp, this.nsId(found.hostId), dest), BACKUP_TIMEOUT_MS, BACKUP_DEADLINE_SEC);
        const backup = parseRetireBackup(scrubRunOutput(out, secrets));
        await this.prisma.coolifyRetire.update({ where: { id }, data: { backup: backup.files as unknown as Prisma.InputJsonValue } });
        await this.audit.log({ actor: userId, action: "coolify.retire.backup", target: server.id, meta: { retireId: id, ok: backup.ok, files: backup.files.map((f) => `${f.file}:${f.bytes}:${f.verified ? "verified" : "unverified"}`) } });
        if (!backup.ok) throw new StepFailed("backup_unverified");

        // 3. the archive: one live row or nothing
        await this.prisma.coolifyRetire.update({ where: { id }, data: { status: "ARCHIVING" } });
        const archived = await this.send(found.hostId, buildRetireArchiveScript(found.uuid, server.id), READ_TIMEOUT_MS, 55);
        if (!reachedMarker(archived, RT.archived)) throw new StepFailed("archive_failed");
      });
      await this.prisma.coolifyRetire.update({ where: { id }, data: { status: "RETIRED", retiredAt: new Date(), failureCode: null } });
      await this.audit.log({ actor: userId, action: "coolify.retire.done", target: server.id, meta: { retireId: id, ok: true } });
      void this.scans?.refresh(server.id, "retire");
    } catch (e) {
      const code: RetireFailureCode = e instanceof StepFailed ? e.code : e instanceof AgentOfflineException ? "agent_offline" : "agent_error";
      if (!(e instanceof StepFailed)) this.log.warn(`retire step failed: ${e instanceof Error ? e.constructor.name : "unknown"}`);
      await this.prisma.coolifyRetire.update({ where: { id }, data: { status: "FAILED", failureCode: code } });
      await this.audit.log({ actor: userId, action: "coolify.retire.done", target: server.id, meta: { retireId: id, ok: false, code } });
    }
  }

  private async send(serverId: string, script: string, timeoutMs: number, deadlineSec: number): Promise<string> {
    const r = await this.agentWs.sendCommand(serverId, onHostNamespaces(script, { deadlineSec }), CAPABILITY, timeoutMs);
    return r.output ?? "";
  }

  /** Run `fn` with the capability granted, and take it away afterwards if (and only if) this call granted it. */
  private async withCapability<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
    const granted = await this.servers.setRunCapability(serverId, CAPABILITY, true);
    try {
      return await fn();
    } finally {
      if (granted) await this.servers.setRunCapability(serverId, CAPABILITY, false).catch(() => undefined);
    }
  }

  /** The storage namespace of the backup: one folder per Coolify host. */
  private nsId(hostId: string): string {
    return `coolify-retire/${hostId}`;
  }

  // ───────────────────────────── checks ─────────────────────────────

  /** The Coolify host and this server's row in Coolify, from a stored read the caller can see. */
  private async resolveCoolify(userId: string, server: Server): Promise<{ hostId: string; hostTeamId: string; uuid: string }> {
    const inventories = await this.prisma.coolifyInventory.findMany({ where: { teamId: { in: await this.access.teamIds(userId) } }, include: { server: { select: { teamId: true } } } });
    if (inventories.some((inv) => inv.serverId === server.id)) throw conflict("control_plane", "this server is the Coolify host: it is retired separately");
    for (const inv of inventories) {
      if (!isInventory(inv.snapshot) || inv.server.teamId !== inv.teamId) continue;
      const links = inv.serverLinks && typeof inv.serverLinks === "object" && !Array.isArray(inv.serverLinks) ? (inv.serverLinks as Record<string, { serverId: string }>) : {};
      const cs = coolifyServerFor(inv.snapshot, links, server);
      if (!cs) continue;
      if (cs.isLocal) throw conflict("control_plane", "this server is the Coolify host: it is retired separately");
      const uuid = inv.snapshot.servers.find((s) => s.id === cs.id)?.uuid;
      if (!uuid) continue;
      return { hostId: inv.serverId, hostTeamId: inv.teamId, uuid };
    }
    throw conflict("no_coolify_link", "read the Coolify first: no stored Coolify read knows this server");
  }

  /** The retire stands on a complete checklist: a fresh READY check, or a cleanup that already finished. */
  private async assertChecked(server: Server): Promise<void> {
    const c = await this.prisma.coolifyCleanup.findFirst({ where: { serverId: server.id, teamId: server.teamId }, orderBy: { createdAt: "desc" }, select: { status: true, updatedAt: true } });
    const fresh = !!c && Date.now() - c.updatedAt.getTime() <= CHECK_MAX_AGE_MS;
    if (!c || !(c.status === "CLEANED" || (c.status === "READY" && fresh))) throw conflict("check_first", "check the server first: its checklist must be complete");
  }

  private async assertNoActive(server: Server): Promise<void> {
    const since = new Date(Date.now() - STALE_MS);
    const active = await this.prisma.coolifyRetire.findFirst({
      where: { serverId: server.id, teamId: server.teamId, OR: [{ status: "RETIRED" }, { status: { in: ["BACKING_UP", "ARCHIVING", "UNDOING"] }, updatedAt: { gt: since } }] },
      select: { status: true },
    });
    if (active) throw conflict("retire_active", active.status === "RETIRED" ? "this server is already retired from Coolify" : "a retire is already running on this server");
  }

  /** An S3 destination of the Coolify host's team, with encryption on. */
  private async destination(id: string, hostTeamId: string): Promise<DestinationSpec> {
    const row = await this.prisma.backupDestination.findUnique({ where: { id }, select: { teamId: true, type: true, encryptionEnabled: true } });
    if (!row || row.teamId !== hostTeamId) throw conflict("destination_other_team", "choose a backup destination of the team the Coolify host belongs to");
    if (row.type !== "S3") throw conflict("destination_not_s3", "the backup must leave the Coolify host: choose an S3 destination");
    if (!row.encryptionEnabled) throw conflict("destination_not_encrypted", "the backup holds Coolify's keys: choose a destination with encryption on");
    return resolveDestinationSpec(this.prisma, this.crypto, id);
  }

  // ───────────────────────────── rows ─────────────────────────────

  private async loadServer(id: string): Promise<Server> {
    const s = await this.prisma.server.findUnique({ where: { id } });
    if (!s) throw new NotFoundException("server not found");
    return s;
  }

  private async loadRow(id: string): Promise<CoolifyRetire> {
    const row = await this.prisma.coolifyRetire.findUnique({ where: { id } });
    if (!row) throw new NotFoundException("retire not found");
    return row;
  }

  private beforeOf(row: CoolifyRetire): RetireRow | null {
    const b = row.before as unknown as RetireRow | null;
    return b && typeof b === "object" && typeof b.uuid === "string" && typeof b.id === "number" ? b : null;
  }

  toView(row: CoolifyRetire): RetireView {
    return {
      id: row.id,
      serverId: row.serverId,
      status: row.status as RetireStatus,
      destinationId: row.destinationId,
      backupStamp: row.backupStamp,
      backup: (Array.isArray(row.backup) ? row.backup : []) as unknown as RetireBackupFileView[],
      hostCopy: row.backupStamp ? `${RETIRE_ROOT}/${row.backupStamp}` : null,
      failureCode: (row.failureCode as RetireFailureCode | null) ?? null,
      // once Coolify's key is off the server, putting the row back would give Coolify a server it cannot reach: the undo goes away
      undoable: row.status === "RETIRED" && !!this.beforeOf(row) && row.keyState !== "REMOVED",
      key: row.keyState ? ((row.keyResult as unknown as RetireKeyView | null) ?? { state: row.keyState as RetireKeyView["state"], before: 0, removed: 0, after: 0, added: false, result: "unreadable", passwords: null, probe: null, backup: null }) : null,
      retiredAt: row.retiredAt?.toISOString() ?? null,
      undoneAt: row.undoneAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
