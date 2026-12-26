import type { AppMoveAck, ProjectMoveAck, ProjectMoveItemProgress, ProjectMovePhase, ProjectMoveView } from "@tugra/shared";
import { APP_MOVE_ACK_BLOCKERS, PROJECT_MOVE_ACK_BLOCKERS } from "@tugra/shared/dist/app-move";
import { ApiError, type ProjectMovePreviewView } from "./api";
import type { ProgressData, ProgressState } from "../components/progress-view";

const TERMINAL: readonly ProjectMovePhase[] = ["COMPLETED", "ROLLED_BACK", "FAILED"];
export const moveIsActive = (m: Pick<ProjectMoveView, "phase"> | null | undefined): boolean => !!m && !TERMINAL.includes(m.phase);
/** Cancel is offered until an app has been cut over (the hub refuses later). */
export const moveCanCancel = (m: Pick<ProjectMoveView, "phase">): boolean => m.phase === "QUEUED" || m.phase === "PRECHECK" || m.phase === "MOVING";
/** The owner's undo is offered for a failed move that changed something (the hub says so; it re-checks everything). */
export const moveCanRollback = (m: Pick<ProjectMoveView, "phase" | "rollbackAvailable">): boolean => m.phase === "FAILED" && m.rollbackAvailable === true;
export const moveHasSafetyCopy = (m: Pick<ProjectMoveView, "phase" | "archiveUntil">): boolean => m.phase === "COMPLETED" && !!m.archiveUntil;

export function moveErrorKey(e: unknown): string {
  if (e instanceof ApiError) {
    const known = ["preflight_failed", "project_move_active", "move_not_cancellable", "move_not_completed", "nothing_to_purge", "confirm_name_mismatch", "move_not_rollbackable", "nothing_to_roll_back", "child_move_active"];
    if (e.code && known.includes(e.code)) return `projectMove.error.${e.code}`;
    if (e.status === 403) return "projectMove.error.forbidden";
  }
  return "projectMove.error.generic";
}

/** The blockers of a failed start (409 preflight_failed carries them), else of the last preview. */
export function blockersOf(e: unknown): ProjectMovePreviewView["blockers"] | null {
  if (e instanceof ApiError && e.code === "preflight_failed") {
    const b = e.data?.blockers;
    return Array.isArray(b) ? (b as ProjectMovePreviewView["blockers"]) : null;
  }
  return null;
}

/** A warning string stored on a move is `code` or `code:ref`. */
export function parseWarning(s: string): { code: string; ref?: string } {
  const i = s.indexOf(":");
  return i < 0 ? { code: s } : { code: s.slice(0, i), ref: s.slice(i + 1) };
}

/** The words a stored warning's text is filled with: the database, and for `db_published_port_writers` (`name|port|clients`) its port and open connections. */
export function warningVars(code: string, ref?: string): Record<string, string> {
  if (code === "db_published_port_writers") {
    const [name, port, clients] = (ref ?? "").split("|");
    return { ref: name ?? "", name: name ?? "", port: port ?? "", clients: clients ?? "?" };
  }
  return { ref: ref ?? "" };
}

/** Servers a project can move to: the team's online servers except the one it already sits on. */
export function targetServers<T extends { name: string; teamId: string; status: string }>(servers: readonly T[], teamId: string, excludeNames: readonly string[]): T[] {
  return servers.filter((s) => s.teamId === teamId && s.status === "ONLINE" && !excludeNames.includes(s.name));
}

/** The one server a project's resources all sit on (by name), or none when they are spread: then the hub decides. */
export function soleServerName(resources: ReadonlyArray<{ serverName: string | null }>): string[] {
  const names = new Set(resources.map((r) => r.serverName).filter((n): n is string => !!n));
  return names.size === 1 ? [...names] : [];
}

/** Every acknowledgement an app move can ask for, in the order the panel lists them: the locale line the checkbox says, and the line that explains the consequence. */
/** Every acknowledgement a project move can ask for: its apps' (their own preflight) and its own (the plan). */
export type MoveAckKey = AppMoveAck | ProjectMoveAck;

export const MOVE_ACKS: ReadonlyArray<{ ack: MoveAckKey; label: string; text: string }> = [
  { ack: "domainChanges", label: "apps.moveAckDomainChanges", text: "apps.moveBlocker_domain_changes" },
  { ack: "hostPortChanged", label: "apps.moveAckHostPortChanged", text: "apps.moveBlocker_host_port_changed" },
  { ack: "hostMounts", label: "apps.moveAckHostMounts", text: "apps.moveBlocker_host_mounts" },
  { ack: "externalVolumes", label: "apps.moveAckExternalVolumes", text: "apps.moveBlocker_external_volume" },
  { ack: "dropPrivilegedOptions", label: "apps.moveAckDropPrivileged", text: "apps.moveBlocker_privileged_options" },
  { ack: "dropGpus", label: "apps.moveAckDropGpus", text: "apps.moveBlocker_gpus_unavailable" },
  { ack: "resetCpuset", label: "apps.moveAckResetCpuset", text: "apps.moveBlocker_cpuset_exceeds" },
  // a project move only: raised by the plan itself (a database), not by an app's preflight
  { ack: "mongoReplicaSet", label: "projectMove.ackMongoReplicaSet", text: "projectMove.blocker.db_replica_set" },
  { ack: "mysqlOrphanDefiners", label: "projectMove.ackMysqlOrphanDefiners", text: "projectMove.blocker.db_definer_missing" },
];


/** One acknowledgement the hub asked for, with the apps it concerns. */
export interface AckItem {
  ack: MoveAckKey;
  apps: string[];
}

/**
 * An app's own move preflight reports what the operator can simply accept (a changed domain, a new host port, host mounts that are not copied...)
 * as blocker codes inside `app_preflight_failed`. Those are not dead ends: split them into acknowledgements the panel shows as checkboxes and the
 * blockers that really stop the move (an `app_preflight_failed` that carried only acknowledgeable codes disappears from the latter).
 */
export function splitAckBlockers(blockers: ProjectMovePreviewView["blockers"]): { hard: ProjectMovePreviewView["blockers"]; acks: AckItem[] } {
  const byAck = new Map<MoveAckKey, Set<string>>();
  const hard: ProjectMovePreviewView["blockers"] = [];
  for (const b of blockers) {
    if (b.code in PROJECT_MOVE_ACK_BLOCKERS) {
      const ack = PROJECT_MOVE_ACK_BLOCKERS[b.code as keyof typeof PROJECT_MOVE_ACK_BLOCKERS];
      byAck.set(ack, (byAck.get(ack) ?? new Set()).add(b.ref ?? ""));
      continue;
    }
    if (b.code !== "app_preflight_failed") {
      hard.push(b);
      continue;
    }
    const codes = b.codes ?? [];
    const ackable = codes.filter((c) => c in APP_MOVE_ACK_BLOCKERS);
    for (const c of ackable) {
      const ack = APP_MOVE_ACK_BLOCKERS[c as keyof typeof APP_MOVE_ACK_BLOCKERS];
      byAck.set(ack, (byAck.get(ack) ?? new Set()).add(b.ref ?? ""));
    }
    const rest = codes.filter((c) => !(c in APP_MOVE_ACK_BLOCKERS));
    if (ackable.length === 0) hard.push(b);
    else if (rest.length > 0) hard.push({ ...b, codes: rest, ...(b.items ? { items: b.items.filter((i) => rest.includes(i.code)) } : {}) });
  }
  return { hard, acks: [...byAck].map(([ack, apps]) => ({ ack, apps: [...apps].filter(Boolean) })) };
}

/** The ticked acknowledgements as the hub takes them (`{ domainChanges: true }`); nothing ticked is `{}`. */
export function ackBody(ticked: Partial<Record<MoveAckKey, boolean>>): Record<string, boolean> {
  return Object.fromEntries(Object.entries(ticked).filter(([, v]) => v === true)) as Record<string, boolean>;
}

/**
 * An image travelling to the target, in figures: the percentage from its parts, the rate from the bytes sent since it began, and the time
 * left at that pace. Null for a progress that is not an image's; a figure that cannot be known yet (no time has passed, every part is sent,
 * an unreadable start) is null rather than a guess.
 */
export function imageCarryStats(p: ProjectMoveItemProgress, nowMs: number): { pct: number; bytesPerSec: number | null; etaSec: number | null } | null {
  if (p.step !== "image" || !p.parts || p.parts.total <= 0) return null;
  const { done, total } = p.parts;
  const pct = Math.max(0, Math.min(100, Math.floor((done / total) * 100)));
  const started = Date.parse(p.startedAt ?? "");
  const elapsed = Number.isFinite(started) ? (nowMs - started) / 1000 : 0;
  if (elapsed <= 0) return { pct, bytesPerSec: null, etaSec: null };
  return { pct, bytesPerSec: p.bytes / elapsed, etaSec: done > 0 && done < total ? Math.round((elapsed * (total - done)) / done) : null };
}

/**
 * A project move as shared progress data, one line per app and database. The hub marks every item of a failed move that did not
 * arrive as not moved, without saying it was tried: only the one its failure names is counted as failed.
 */
export function projectMoveProgress(m: Pick<ProjectMoveView, "phase" | "items" | "createdAt" | "finishedAt"> & { failureDetail?: { app: string } | null }): ProgressData {
  const items = m.items.map((i) => {
    const phase: string = i.phase;
    const state: ProgressState =
      phase === "moved" ? "done"
      : phase === "stopped" ? (m.failureDetail?.app === i.name ? "failed" : "halted")
      : phase === "rolled_back" ? "halted"
      : phase === "pending" ? "pending" : "running";
    return { id: `${i.kind}:${i.refId}`, name: i.name, state };
  });
  return {
    items,
    total: items.length,
    done: items.filter((i) => i.state === "done").length,
    failed: items.filter((i) => i.state === "failed").length,
    // the hub keeps the start of the move, not of its undo, which may come days later
    startedAt: m.phase === "ROLLING_BACK" || m.phase === "ROLLED_BACK" ? undefined : m.createdAt,
    finishedAt: m.finishedAt ?? undefined,
    over: TERMINAL.includes(m.phase),
  };
}
