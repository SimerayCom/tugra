/** One entry of AppMove.volumes (JSON). `state` is the transfer state machine, not the plan's move/skip choice. */
export interface StoredVolume {
  name: string;
  dockerName: string;
  kind: "app" | "compose";
  sizeBytes: number | null;
  /** PENDING -> PACKED -> TRANSFERRED -> APPLIED, or SKIPPED (absent on the source / external). */
  state: "PENDING" | "PACKED" | "TRANSFERRED" | "APPLIED" | "SKIPPED";
  parts: number;
  partsDone: number;
  bytesDone: number;
  /** Entry count the pack reported (`find | wc -l`); the apply must reproduce it. */
  entries: number | null;
  /** Created by this move's prepare (so rollback may remove it); false = it already existed (never removed). */
  createdOnTarget: boolean;
  /** The destination volume held an archive of an earlier move that the apply overwrites. */
  archiveOverwritten: boolean;
  /** The apply may have left its rollback snapshot (`tugra_restore_rb_<moveId>_<i>`) as the only intact copy of the
   *  data it wiped (exit 70, or a timeout / lost agent whose outcome is unknown). Automatic cleanup never removes it;
   *  only an explicit purge-source does. Absent / false = the snapshot is safe to remove. */
  rollbackKept?: boolean;
  /** The sender's size and sha256 of every part, by part number: the apply checks the parts it reads against them before the wipe. */
  manifest?: Array<{ size: number; sha256: string }>;
  /** The destination held an unexpired archive of an earlier move and the apply replaced it: its snapshot (the previous generation) is HELD
   *  until `priorArchiveUntil` (that archive's own deadline) or until the owner disposes of it. */
  priorArchiveKept?: boolean;
  /** Matrix row 97: the volume was copied once while the app still ran (see app-move-delta.ts); after the stop only a delta is sent. Cleared when
   *  the delta cannot be used, and the full copy runs instead. */
  precopied?: boolean;
  priorArchiveUntil?: string | null;
}

export interface MoveWarning {
  code: string;
  details?: Record<string, unknown>;
}

export function asArray<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}
