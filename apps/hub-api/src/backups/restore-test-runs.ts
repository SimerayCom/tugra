import { Restore, RestoreSkip } from "@prisma/client";
import { z } from "zod";
import { readSteps, type CheckSummary } from "./drill-steps";

/**
 * What a restore test said about its backup. `skipped` never started and `interrupted` never came back: neither says anything about the backup, so neither
 * is a pass or a failure of it.
 */
export const RestoreTestResultSchema = z.enum(["running", "passed", "failed", "skipped", "interrupted"]);
export type RestoreTestResult = z.infer<typeof RestoreTestResultSchema>;

export const RestoreTestRunSchema = z.object({
  id: z.string(),
  result: RestoreTestResultSchema,
  /** failed: `restore` | `check` | `unknown` (which part failed). skipped: why it did not start (DRILL_SKIP_REASONS). */
  reason: z.string().nullable(),
  /** A skip for lack of room: what the copy needs and what was free. */
  needBytes: z.number().nullable(),
  freeBytes: z.number().nullable(),
  startedAt: z.string(),
  durationMs: z.number().nullable(),
  backupId: z.string().nullable(),
  /** Started by the schedule, not by a person. */
  scheduled: z.boolean(),
});
export type RestoreTestRun = z.infer<typeof RestoreTestRunSchema>;

export const RestoreTestDetailSchema = RestoreTestRunSchema.extend({
  database: z.object({ id: z.string(), name: z.string(), engine: z.string() }),
  /** The database's server is connected now: without it neither a test nor a backup can start. */
  serverOnline: z.boolean(),
  /** Null when the backup was deleted since. */
  backup: z.object({ id: z.string(), filename: z.string(), sizeBytes: z.string().nullable(), createdAt: z.string(), place: z.enum(["local", "remote", "removed"]), destination: z.string().nullable() }).nullable(),
  /** Empty for a run from before steps were kept, and for a skipped one. */
  steps: z.array(z.object({ key: z.enum(["start", "restore", "check", "remove"]), state: z.enum(["done", "failed", "running", "pending", "unknown", "none"]), ms: z.number().nullable() })),
  /** What was looked at in the copy; null when that was not recorded. */
  checked: z.object({ compared: z.boolean(), databases: z.number().nullable(), tables: z.number().nullable() }).nullable(),
  canWrite: z.boolean(),
  /** The command's own output, only for someone who may run tests. */
  output: z.string().nullable(),
});
export type RestoreTestDetail = z.infer<typeof RestoreTestDetailSchema>;

/** `live`: a test is under way on the database's server right now. A row still RUNNING without one was cut off (the hub restarted). */
export function restoreRun(r: Restore, live: boolean): RestoreTestRun {
  const steps = readSteps(r.steps);
  const ms = (key: string) => steps.find((s) => s.key === key)?.ms ?? 0;
  const result: RestoreTestResult =
    r.status === "SUCCESS" ? "passed" : r.status === "FAILED" ? (r.exitCode === null ? "interrupted" : "failed") : live ? "running" : "interrupted";
  const at = steps.find((s) => s.state === "failed")?.key;
  return {
    id: r.id,
    result,
    reason: result === "failed" ? (at ?? "unknown") : null,
    needBytes: null,
    freeBytes: null,
    // the row is written once the temporary database is up: the time that took belongs to the test
    startedAt: new Date(r.createdAt.getTime() - ms("start")).toISOString(),
    durationMs: r.completedAt ? r.completedAt.getTime() - r.createdAt.getTime() + ms("start") + ms("remove") : null,
    backupId: r.backupId,
    scheduled: r.createdBy === "scheduler",
  };
}

export function skippedRun(s: RestoreSkip): RestoreTestRun {
  const d = (s.detail && typeof s.detail === "object" ? s.detail : {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    id: s.id,
    result: "skipped",
    reason: s.reason,
    needBytes: num(d.needBytes),
    freeBytes: num(d.freeBytes),
    startedAt: s.createdAt.toISOString(),
    durationMs: null,
    backupId: s.backupId,
    scheduled: s.createdBy === "scheduler",
  };
}

export function readChecked(v: unknown): CheckSummary | null {
  if (!v || typeof v !== "object" || typeof (v as CheckSummary).compared !== "boolean") return null;
  const c = v as CheckSummary;
  return { compared: c.compared, databases: c.databases ?? null, tables: c.tables ?? null };
}
