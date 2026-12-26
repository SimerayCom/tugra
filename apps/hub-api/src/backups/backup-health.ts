import { DestType } from "@prisma/client";
import { missingWindowMs } from "./backup-alerts.service";

/** What is wrong with a database's or a volume's backups, worst first. The order is the order of the list. */
export const HEALTH_PROBLEMS = ["test_failed", "no_schedule", "overdue", "backup_failed", "same_server", "test_missing"] as const;
export type HealthProblem = (typeof HEALTH_PROBLEMS)[number];
/** Why something about it could not be told. Never shown as fine. */
export const HEALTH_UNKNOWNS = ["first_backup_pending", "schedule_unreadable", "destination_removed", "volumes_unreadable"] as const;
export type HealthUnknown = (typeof HEALTH_UNKNOWNS)[number];
/** `not_supported`: no backup exists for the engine. `not_started`: never ran, so it holds nothing. `excluded`: the owner chose this volume out. */
export const HEALTH_STATES = ["healthy", "problem", "unknown", "not_supported", "not_started", "excluded"] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

/** Where a stored backup is, seen from the server its source runs on. `other_server`: on the disk of the server the app ran on before it moved.
 *  `removed`: the destination it was written to is no longer known here. */
export const BACKUP_PLACES = ["local", "same_server", "other_server", "remote", "removed"] as const;
export type BackupPlace = (typeof BACKUP_PLACES)[number];

export interface PlaceDestination {
  type: DestType;
  s3Endpoint: string | null;
  sftpHost: string | null;
}
export interface PlaceServer {
  hostname: string | null;
  publicIp: string | null;
  publicIpv6: string | null;
  reportedIps: string[];
}

/** The host part of an endpoint as people type it: with or without a scheme, a port, a path. */
export function endpointHost(endpoint: string): string | null {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) ? endpoint : `http://${endpoint}`).hostname.replace(/^\[|\]$/g, "").toLowerCase() || null;
  } catch {
    return null;
  }
}

const LOOPBACK = /^(localhost|127(\.\d+){3}|::1|host\.docker\.internal)$/;

/** A storage server that runs on the very machine is lost with it, so a remote-looking destination there counts as the same server. */
export function backupPlace(destinationId: string | null, dest: PlaceDestination | null | undefined, server: PlaceServer | null | undefined, onOtherServer = false): BackupPlace {
  if (!destinationId) return onOtherServer ? "other_server" : "local";
  if (!dest) return "removed";
  if (dest.type === DestType.LOCAL) return "local";
  const at = dest.type === DestType.SFTP ? dest.sftpHost : dest.s3Endpoint;
  const host = at ? endpointHost(at) : null;
  if (!host) return "remote";
  const own = [server?.hostname, server?.publicIp, server?.publicIpv6, ...(server?.reportedIps ?? [])].filter((x): x is string => !!x).map((x) => x.toLowerCase());
  return LOOPBACK.test(host) || own.includes(host) ? "same_server" : "remote";
}

export interface HealthSchedule {
  cron: string | null;
  intervalHours: number | null;
}
export interface HealthInput {
  /** The schedules that make backups of it; empty = none. */
  schedules: HealthSchedule[];
  lastOk: { at: Date; place: BackupPlace } | null;
  /** The newest run of any outcome, and the oldest: a schedule that only ever failed has been without a backup since its first try. */
  lastRun: { at: Date; failed: boolean } | null;
  firstRunAt: Date | null;
  /** Since when the hub has been waiting for a first backup, when nothing ever ran. */
  waitingSince: Date | null;
  /** Null for what has no restore test (volumes). `windowMs`: how old the last passed test may be. */
  test: { windowMs: number | null; lastPassAt: Date | null; lastVerdict: "passed" | "failed" | null } | null;
}
export interface HealthVerdict {
  state: "healthy" | "problem" | "unknown";
  problems: HealthProblem[];
  unknown: HealthUnknown | null;
}

/** With scheduled tests off, a passed test counts for as long as two of the weekly ones would have. */
export const TEST_WINDOW_DEFAULT_MS = 14 * 24 * 3_600_000;

export function judgeHealth(i: HealthInput, now: Date): HealthVerdict {
  const found = new Set<HealthProblem>();
  let unknown: HealthUnknown | null = null;
  const age = (d: Date) => now.getTime() - d.getTime();
  if (!i.schedules.length) found.add("no_schedule");
  else {
    // with more than one schedule the most frequent one says how old the newest backup may be
    const windows = i.schedules.map((s) => missingWindowMs(s, now)).filter((w): w is number => w !== null);
    const since = i.lastOk?.at ?? i.firstRunAt ?? i.waitingSince;
    if (!windows.length) unknown = "schedule_unreadable";
    else if (since && age(since) > Math.min(...windows)) found.add("overdue");
    else if (!i.lastOk && !i.lastRun?.failed) unknown = "first_backup_pending";
  }
  if (i.lastRun?.failed && (!i.lastOk || i.lastRun.at > i.lastOk.at)) found.add("backup_failed");
  if (i.lastOk) {
    if (i.lastOk.place === "local" || i.lastOk.place === "same_server") found.add("same_server");
    if (i.lastOk.place === "removed") unknown ??= "destination_removed";
  }
  if (i.test) {
    if (i.test.lastVerdict === "failed") found.add("test_failed");
    else if (!i.test.lastPassAt || age(i.test.lastPassAt) > (i.test.windowMs ?? TEST_WINDOW_DEFAULT_MS)) found.add("test_missing");
  }
  const problems = HEALTH_PROBLEMS.filter((p) => found.has(p));
  return { state: problems.length ? "problem" : unknown ? "unknown" : "healthy", problems, unknown };
}
