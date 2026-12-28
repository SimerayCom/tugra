/** The backup health of databases and app volumes: the hub's answers, and how the page counts, orders and answers them. */
import type { RestoreTestRun } from "./restore-tests";

/** Worst first, the order of the list. */
export const HEALTH_PROBLEMS = ["test_failed", "no_schedule", "overdue", "backup_failed", "same_server", "test_missing"] as const;
export type HealthProblem = (typeof HEALTH_PROBLEMS)[number];
export type HealthState = "healthy" | "problem" | "unknown" | "not_supported" | "not_started" | "excluded";
export type BackupPlace = "local" | "same_server" | "other_server" | "remote" | "removed";

export interface HealthRow {
  teamId: string;
  serverName: string | null;
  /** Without its server no backup and no test can start. */
  serverOnline: boolean;
  place: BackupPlace | null;
  destination: string | null;
  encrypted: boolean | null;
  lastBackupAt: string | null;
  lastBackupBytes: string | null;
  nextBackupAt: string | null;
  state: HealthState;
  problems: HealthProblem[];
  unknown: "first_backup_pending" | "schedule_unreadable" | "destination_removed" | "volumes_unreadable" | null;
  /** Why the alert about it has not reached every channel; absent on an older hub. */
  alertWait?: "no_channel" | "refused" | null;
  canWrite: boolean;
}
export interface DatabaseHealth extends HealthRow {
  databaseId: string;
  name: string;
  engine: string;
  stopped: boolean;
  testsOn: boolean;
  /** There is a backup a test restore can take (a base backup for point-in-time recovery is not one). */
  testable: boolean;
  lastTest: { id: string; result: RestoreTestRun["result"]; at: string } | null;
  lastPassedAt: string | null;
}
export interface VolumeHealth extends HealthRow {
  appId: string;
  appName: string;
  volume: string;
}
export interface BackupHealth {
  databases: DatabaseHealth[];
  volumes: VolumeHealth[];
}
export interface BackupFixResult {
  databaseId: string;
  ok: boolean;
  error: "denied" | "refused" | "failed" | null;
  message: string | null;
}

export type HealthTile = "no_schedule" | "overdue" | "same_server" | "test";
const IN_TILE: Record<HealthTile, HealthProblem[]> = { no_schedule: ["no_schedule"], overdue: ["overdue"], same_server: ["same_server"], test: ["test_failed", "test_missing"] };
export const inTile = (r: HealthRow, tile: HealthTile): boolean => r.problems.some((p) => IN_TILE[tile].includes(p));

const rank = (r: HealthRow) => (r.state === "problem" ? HEALTH_PROBLEMS.indexOf(r.problems[0]) : HEALTH_PROBLEMS.length);
/** What needs a look (a problem, or something that could not be told), worst first. */
export function toLookAt<T extends HealthRow>(rows: T[], nameOf: (r: T) => string): T[] {
  return rows.filter((r) => r.state === "problem" || r.state === "unknown").sort((a, b) => rank(a) - rank(b) || nameOf(a).localeCompare(nameOf(b)));
}

export type HealthAction = "schedule" | "backup" | "destination" | "test" | "review";
/** The one thing that answers the worst problem. A test needs a backup to test, so without one the backup comes first. */
export function healthAction(r: HealthRow & { testable?: boolean }): HealthAction {
  const worst = r.problems[0];
  if (worst === "no_schedule") return "schedule";
  if (worst === "overdue" || worst === "backup_failed") return "backup";
  if (worst === "same_server") return "destination";
  if (worst) return r.testable ? "test" : "backup";
  return r.unknown === "first_backup_pending" ? "backup" : "review";
}
