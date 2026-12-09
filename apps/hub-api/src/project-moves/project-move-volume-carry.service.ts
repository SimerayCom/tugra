import { Injectable } from "@nestjs/common";
import { DEFAULT_PART_BYTES } from "../app-moves/part-size";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { PartTransferService } from "../app-moves/part-transfer.service";
import { transferPartResilient } from "../app-moves/part-retry";
import {
  MOVE_TIMEOUTS,
  buildMoveApplyScript,
  buildMoveCleanupScript,
  buildMovePackScript,
  buildMoveSnapshotReleaseScript,
  buildMovePartStatScript,
  buildMoveSourcePartDropScript,
  parseMoveApplyOk,
  parseMovePacked,
  parseMovePart,
} from "../app-moves/app-move-scripts";

const GIB = 1024 ** 3;
const PART_BYTES = DEFAULT_PART_BYTES; // under Cloudflare's 100 MB request limit (part-size.ts)
/** A command that would have less than this left before the deadline is not started. */
const MIN_COMMAND_MS = 20_000;
const BUSY_WAIT_MS = 2000;
const RETRY_BACKOFF_MS = 2000;
const RETRY_BACKOFF_MAX_MS = 60_000;
/** The size the timeouts are budgeted for when the volume's own size is not known (a database's extra volumes are small next to its data). */
const TIMEOUT_BYTES = 20 * GIB;

/** Why a volume could not be carried. Fixed words, never the scripts' output. */
export class VolumeCarryError extends Error {
  constructor(
    readonly reason:
      | "agent_offline"
      | "pack_failed"
      | "part_failed"
      | "transfer_failed"
      | "transfer_stalled"
      | "apply_failed"
      | "entry_mismatch"
      /** The apply was sent and what came back says nothing (a timeout, a command error): the target volume may be wiped, partly or whole. NEVER replayed blind. */
      | "apply_unknown"
      /** An earlier run of this same apply is still working on the target. */
      | "apply_busy"
      /** The writers' freeze deadline came before the copy finished. */
      | "deadline",
  ) {
    super(reason);
  }
}

export interface CarryInput {
  /** The project move's id (a cuid: it names the staging directory on both hosts, so it can never meet another move's). */
  moveId: string;
  /** Distinct per volume inside the move (0..999). */
  idx: number;
  srcServerId: string;
  dstServerId: string;
  srcVolume: string;
  dstVolume: string;
  /**
   * The operation's own id, persisted by the caller BEFORE the first call and reused by every replay of this carry: it names the apply's
   * snapshot, so a replay reuses the ORIGINAL snapshot and recognises an apply that already took effect, and a later carry of the same volume
   * (a new operation) can never meet a stale one. Absent = `<moveId>_<idx>`.
   */
  opId?: string;
  /**
   * Awaited once the apply is verified, BEFORE its snapshot is released: the caller makes its durable record here. If it throws, the
   * snapshot is kept (the carry is then replayed from the record the caller has).
   */
  onApplied?: () => Promise<void>;
  /** The absolute moment (epoch ms) the writers' freeze must be over: no part attempt may run past it. */
  deadlineMs?: number;
}

/**
 * Copy one docker volume from one Tugra server to another with the same machinery an app move uses for its volumes: pack on the source
 * (gzip, fixed-size parts, checksums), every part through the hub's memory-only relay with its size and sha256 checked at both ends, apply on
 * the target (verify, then replace the volume's content, with the apply's own rollback, entry count compared). Nothing is staged on the hub.
 *
 * The caller has stopped the database that uses the volume on both sides: the pack reads it read-only, but only a quiet volume gives a
 * matching entry count. The staging directory is removed on both hosts afterwards, whatever happened (best effort).
 */
@Injectable()
export class ProjectMoveVolumeCarryService {
  /** Back-off between busy relay seats; tests set it to 0. */
  busyWaitMs = BUSY_WAIT_MS;
  /** Back-off after a failed attempt of a part (doubles, up to the max); tests set it to 0. */
  retryBackoffMs = RETRY_BACKOFF_MS;
  retryBackoffMaxMs = RETRY_BACKOFF_MAX_MS;

  constructor(
    private readonly agentWs: AgentWsServer,
    private readonly transfers: PartTransferService,
  ) {}

  private sleep(ms: number): Promise<void> {
    return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
  }

  /** A command's time limit, cut to what is left before the writers' freeze deadline (none left: the carry stops before sending anything). */
  private within(i: CarryInput, limitMs: number): number {
    if (i.deadlineMs === undefined) return limitMs;
    const left = i.deadlineMs - Date.now();
    if (left < MIN_COMMAND_MS) throw new VolumeCarryError("deadline");
    return Math.min(limitMs, left);
  }

  private static offline(e: unknown): boolean {
    return /offline|disconnect|not connected/i.test(e instanceof Error ? e.message : String(e));
  }

  /** A command that failed to deliver is an agent failure; any OTHER error (a timeout, a rejected command) is `other`, never "the agent is offline". */
  private async cmd(serverId: string, script: string, timeoutMs: number, other: "pack_failed" | "part_failed" = "pack_failed"): Promise<{ exitCode: number; output: string }> {
    try {
      return await this.agentWs.sendCommand(serverId, script, "backup", timeoutMs);
    } catch (e) {
      throw new VolumeCarryError(ProjectMoveVolumeCarryService.offline(e) ? "agent_offline" : other);
    }
  }

  async carry(i: CarryInput): Promise<void> {
    // built first: a move id that is not a plain id throws here, before anything is sent anywhere
    const cleanup = buildMoveCleanupScript(i.moveId, { honorApplyLock: true });
    const state = { applySent: false, applied: false };
    try {
      await this.run(i, state);
    } catch (e) {
      // An apply that may have taken effect keeps its staging (the parts and the "applied" record) on the target: the replay needs both to
      // tell "already applied" from "never applied" and to re-extract from the very same bytes. The source's staging always goes.
      if (state.applySent && !state.applied && e instanceof VolumeCarryError && (e.reason === "agent_offline" || e.reason === "apply_unknown" || e.reason === "apply_busy")) {
        await Promise.allSettled([this.agentWs.sendCommand(i.srcServerId, cleanup, "backup", MOVE_TIMEOUTS.drop)]);
        throw e;
      }
      await this.cleanBoth(i, cleanup);
      throw e;
    }
    await this.cleanBoth(i, cleanup);
  }

  /** The staging directory only; the volumes this call wrote are the caller's, never removed here. */
  private async cleanBoth(i: CarryInput, cleanup: string): Promise<void> {
    await Promise.allSettled([this.agentWs.sendCommand(i.srcServerId, cleanup, "backup", MOVE_TIMEOUTS.drop), this.agentWs.sendCommand(i.dstServerId, cleanup, "backup", MOVE_TIMEOUTS.drop)]);
  }

  private async run(i: CarryInput, state: { applySent: boolean; applied: boolean }): Promise<void> {
    const restoreId = i.opId ? `${i.moveId}_${i.idx}_${i.opId}` : `${i.moveId}_${i.idx}`;
    const packed = await this.cmd(i.srcServerId, buildMovePackScript({ moveId: i.moveId, idx: i.idx, dockerVolume: i.srcVolume, partBytes: PART_BYTES }), this.within(i, MOVE_TIMEOUTS.pack(TIMEOUT_BYTES)));
    const pk = packed.exitCode === 0 ? parseMovePacked(packed.output) : null;
    if (!pk) throw new VolumeCarryError("pack_failed");

    const manifest: Array<{ size: number; sha256: string }> = [];
    for (let p = 0; p < pk.parts; p++) {
      const st = await this.cmd(i.srcServerId, buildMovePartStatScript(i.moveId, i.idx, p), MOVE_TIMEOUTS.stat, "part_failed");
      const info = st.exitCode === 0 ? parseMovePart(st.output) : null;
      if (!info) throw new VolumeCarryError("part_failed");
      await this.part(i, p, info);
      manifest[p] = { size: info.size, sha256: info.sha256 };
      // freed only after both ends succeeded; a failed drop is harmless (the cleanup removes the staging directory)
      await this.agentWs.sendCommand(i.srcServerId, buildMoveSourcePartDropScript(i.moveId, i.idx, p), "backup", MOVE_TIMEOUTS.drop).catch(() => undefined);
    }

    // The apply holds the destination's previous content as a snapshot until it is verified AND the caller has recorded it; the exact
    // parts are checked before the wipe. Once it is sent its outcome is only known from what comes back.
    const script = buildMoveApplyScript({ moveId: i.moveId, idx: i.idx, dockerVolume: i.dstVolume, restoreId, expectedEntries: pk.entries, parts: manifest, hold: true });
    const limit = this.within(i, MOVE_TIMEOUTS.apply(TIMEOUT_BYTES)); // nothing is sent when no time is left
    state.applySent = true;
    let applied: { exitCode: number; output: string };
    try {
      // cut to the time left: an apply killed at the deadline is an unknown outcome that the held snapshot and the replay protocol cover;
      // one that runs on past it keeps the writers frozen
      applied = await this.agentWs.sendCommand(i.dstServerId, script, "backup", limit);
    } catch (e) {
      throw new VolumeCarryError(ProjectMoveVolumeCarryService.offline(e) ? "agent_offline" : "apply_unknown");
    }
    if (applied.exitCode === 73) throw new VolumeCarryError("apply_busy");
    if (applied.exitCode !== 0) throw new VolumeCarryError(applied.exitCode === 68 ? "entry_mismatch" : applied.exitCode === 72 || applied.exitCode === 71 ? "apply_failed" : "apply_unknown"); // only 72 (before the wipe) and 71 (put back) are known-clean
    if (parseMoveApplyOk(applied.output) !== pk.entries) throw new VolumeCarryError("entry_mismatch");
    state.applied = true;
    // verified: the caller records it, and only THEN is the previous content let go
    await i.onApplied?.();
    await this.agentWs.sendCommand(i.dstServerId, buildMoveSnapshotReleaseScript(restoreId), "backup", MOVE_TIMEOUTS.drop).catch(() => undefined);
  }

  /** One part through the relay (see transferPartResilient): back-off, a growing time budget, a named reason (a stall is not a plain failure). */
  private async part(i: CarryInput, part: number, info: { size: number; sha256: string }): Promise<void> {
    const out = await transferPartResilient(
      this.transfers,
      { moveId: i.moveId, idx: i.idx, part, size: info.size, sha256: info.sha256, srcServerId: i.srcServerId, dstServerId: i.dstServerId },
      { sleep: (ms) => this.sleep(ms), backoffMs: this.retryBackoffMs, backoffMaxMs: this.retryBackoffMaxMs, busyBackoffMs: this.busyWaitMs, busyBackoffMaxMs: Math.max(this.busyWaitMs, 15_000), ...(i.deadlineMs !== undefined ? { deadlineMs: i.deadlineMs } : {}) },
    );
    if (!out.ok) throw new VolumeCarryError(out.reason === "stalled" ? "transfer_stalled" : out.reason === "agent_offline" ? "agent_offline" : out.reason === "deadline" ? "deadline" : "transfer_failed");
  }
}
