import type { CleanupRemnant, CleanupView, CompletenessRow } from "@tugra/shared";
import { ApiError } from "./api";
import { formatFixed } from "./format";

/** The i18n key of a failed cleanup call: the hub's stable code when it has a line, else a status-based one. */
export function cleanupErrorKey(e: unknown): string {
  if (e instanceof ApiError) {
    const known = ["incomplete", "list_changed", "not_ready", "cleanup_active", "server_busy", "takeover_not_verified", "control_plane", "no_coolify_link", "read_stale", "confirm_name_mismatch", "not_cleaned", "no_leftovers", "coolify_running", "destination_unusable", "scan_unreadable", "agent_update_required"];
    if (e.code && known.includes(e.code)) return `coolifyCleanup.error.${e.code}`;
    if (e.status === 403) return "coolifyCleanup.error.forbidden";
    if (e.status === 503) return "coolifyCleanup.error.offline";
  }
  return "coolifyCleanup.error.generic";
}

/** Failure codes that are not a fault but a missing first step: no stored Coolify read knows this server (or it is too old). The fix is to read the Coolify. */
export const CLEANUP_NEEDS_READ: readonly string[] = ["no_coolify_link", "read_stale"];
export const cleanupNeedsRead = (code: string | null | undefined): boolean => !!code && CLEANUP_NEEDS_READ.includes(code);

/** The i18n key of a stored failure code. */
export function cleanupFailureKey(code: string | null): string | null {
  if (!code) return null;
  return `coolifyCleanup.failure.${code}`;
}

export function splitRemnants(remnants: readonly CleanupRemnant[]): { removable: CleanupRemnant[]; kept: CleanupRemnant[] } {
  return { removable: remnants.filter((r) => !r.keep), kept: remnants.filter((r) => r.keep) };
}

/** A row the owner has to act on: something missing, or a side that could not be read. */
export const rowNeedsAttention = (r: CompletenessRow): boolean => r.missing.length > 0 || !!r.unreadable || r.tugra < r.coolify;

/** Whether the confirm button may be offered at all: the checklist is complete, the state is READY and there is a list to quote. */
export function canOfferConfirm(v: CleanupView | null | undefined): v is CleanupView & { listHash: string } {
  return !!v && v.status === "READY" && v.complete && !!v.listHash && splitRemnants(v.remnants).removable.length > 0;
}

/** Docker's sizes are bytes here; one short unit. */
export function sizeText(n: number | null): string {
  if (n === null || n < 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : formatFixed(v, v >= 10 ? 0 : 1)} ${units[i]}`;
}

/**
 * Whether a server's "Clean up Coolify" card is shown: only where Coolify left a trace (it runs or manages something there, the server is the
 * Coolify host, a scan sees Coolify's containers, or a cleanup is on record). Nothing while that is still being found out; the card when it
 * cannot be found out (no team to ask, the status call failed), so a server that needs it never loses it.
 */
export function cleanupCardShown(s: {
  teamKnown: boolean;
  pending: boolean;
  record: boolean;
  moveFailed: boolean;
  row?: { coolify: boolean; isCoolifyHub: boolean };
  scanCoolify: number;
}): boolean {
  if (!s.teamKnown) return true;
  if (s.record) return true;
  if (s.pending) return false;
  if (s.moveFailed) return true;
  return !!s.row?.coolify || !!s.row?.isCoolifyHub || s.scanCoolify > 0;
}
