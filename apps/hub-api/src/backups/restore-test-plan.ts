import { createHash } from "node:crypto";
import { supportsBackup, type DbEngine } from "../databases/database-script";
import { nextRuns } from "../common/cron";

/** A database's own choice: "on", "off", or null, which follows the team's switch. */
export const RESTORE_TEST_MODES = ["on", "off"] as const;
export type RestoreTestMode = (typeof RESTORE_TEST_MODES)[number];

export interface RestoreTestRow {
  id: string;
  engine: string;
  restoreTestMode: string | null;
  verifyEnabled: boolean;
  verifyIntervalHours: number | null;
  verifyCron: string | null;
  temporary?: boolean;
  status?: string;
}
export interface RestoreTestTeam {
  restoreTestEnabled: boolean;
  restoreTestCron: string | null;
}
/** The columns the plan reads; every place that decides about a restore test selects exactly these. */
export const RESTORE_TEST_SELECT = {
  id: true,
  engine: true,
  restoreTestMode: true,
  verifyEnabled: true,
  verifyIntervalHours: true,
  verifyCron: true,
  temporary: true,
  status: true,
  team: { select: { restoreTestEnabled: true, restoreTestCron: true } },
} as const;

/**
 * Is this database restore-tested on a schedule? Its own "on" or "off" wins. Without one, a schedule switched on before the choice existed
 * (`verifyEnabled`) keeps running, and everything else follows the team. `verifyEnabled` is never written for a database that only follows the team:
 * a hub that goes back to an older version, which reads that column alone, must not start tests nobody asked it for.
 * A stopped database takes no new backups, so the team's switch does not have its last one restored again every week; its own "on" still does.
 */
export function restoreTestOn(db: RestoreTestRow, team: RestoreTestTeam): boolean {
  if (db.temporary || !supportsBackup(db.engine as DbEngine)) return false;
  if (db.restoreTestMode === "off") return false;
  return db.restoreTestMode === "on" || db.verifyEnabled || (team.restoreTestEnabled && db.status !== "STOPPED");
}

export type RestoreTestSchedule = { cron: string } | { intervalHours: number };
export type RestoreTestScheduleFrom = "database" | "team" | "default";

/**
 * Once a week at a fixed moment of its own. The moment comes from the id, so the databases of a server spread over the week instead of all being
 * restored on Sunday night, and it stays the same over restarts.
 */
export function defaultRestoreTestCron(databaseId: string): string {
  const h = createHash("sha256").update(databaseId).digest();
  return `${h[0] % 60} ${h[1] % 24} * * ${h[2] % 7}`;
}

export function restoreTestSchedule(db: RestoreTestRow, team: RestoreTestTeam): { schedule: RestoreTestSchedule; from: RestoreTestScheduleFrom } {
  // the time of a schedule that was switched off stays on the row; a database that only follows its team does not run by it
  if (db.restoreTestMode === "on" || db.verifyEnabled) {
    if (db.verifyCron) return { schedule: { cron: db.verifyCron }, from: "database" };
    if (db.verifyIntervalHours) return { schedule: { intervalHours: db.verifyIntervalHours }, from: "database" };
  }
  if (team.restoreTestCron) return { schedule: { cron: team.restoreTestCron }, from: "team" };
  return { schedule: { cron: defaultRestoreTestCron(db.id) }, from: "default" };
}

/** When the schedule fires next. An interval fires on multiples of itself since the epoch, which is how the queue counts it. */
export function nextRestoreTest(s: RestoreTestSchedule, from: Date = new Date()): Date | null {
  if ("cron" in s) return nextRuns(s.cron, 1, from)[0] ?? null;
  const every = s.intervalHours * 3_600_000;
  return new Date((Math.floor(from.getTime() / every) + 1) * every);
}
