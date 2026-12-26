/**
 * The scheduled jobs of a database (logical backups, restore-verify drills, PITR base backups) across a project move. A copy takes them
 * over only when it is shown to hold them, the source's own are switched off only after that, and the source's original settings are kept
 * from the start so that both rollbacks put them back exactly: a rolled-back move must never leave the source running without its backups.
 */

/** The columns of a Database row that make up its jobs. */
export interface JobRow {
  backupEnabled: boolean;
  backupIntervalHours: number | null;
  backupCron: string | null;
  backupRetention: number;
  backupRetentionDays: number | null;
  backupMaxSizeGb: number | null;
  backupDestinationId: string | null;
  verifyEnabled: boolean;
  verifyIntervalHours: number | null;
  verifyCron: string | null;
  /** The database's own choice about restore tests ("on" | "off"; null follows the team). */
  restoreTestMode?: string | null;
  baseBackupEnabled: boolean;
  baseBackupIntervalHours: number | null;
  baseBackupCron: string | null;
}

/** The source's jobs as they were before the move touched them (ids and numbers only). */
export interface SourceJobs {
  backup: { enabled: boolean; intervalHours: number | null; cron: string | null; retention: number; retentionDays: number | null; maxSizeGb: number | null; destinationId: string | null };
  /** `on`: the drill has a schedule (the move's own rule: a cron or an interval, as before). */
  verify: { on: boolean; enabled: boolean; intervalHours: number | null; cron: string | null; /** absent in a move that began on a hub without it */ mode?: string | null };
  base: { enabled: boolean; intervalHours: number | null; cron: string | null };
}

export function snapshotOf(r: JobRow): SourceJobs {
  return {
    backup: { enabled: !!r.backupEnabled, intervalHours: r.backupIntervalHours ?? null, cron: r.backupCron ?? null, retention: r.backupRetention, retentionDays: r.backupRetentionDays ?? null, maxSizeGb: r.backupMaxSizeGb ?? null, destinationId: r.backupDestinationId ?? null },
    verify: { on: !!(r.verifyCron || r.verifyIntervalHours), enabled: !!r.verifyEnabled, intervalHours: r.verifyIntervalHours ?? null, cron: r.verifyCron ?? null, mode: r.restoreTestMode },
    base: { enabled: !!r.baseBackupEnabled, intervalHours: r.baseBackupIntervalHours ?? null, cron: r.baseBackupCron ?? null },
  };
}

export interface JobsDeps {
  prisma: { database: { findUnique(args: { where: { id: string } }): Promise<JobRow | null> } };
  backups: {
    setSchedule(userId: string, id: string, cfg: Record<string, unknown>): Promise<unknown>;
    setVerifySchedule(userId: string, id: string, cfg: Record<string, unknown>): Promise<unknown>;
    setBaseBackupSchedule(userId: string, id: string, cfg: Record<string, unknown>): Promise<unknown>;
    /** What one database has armed in the queue right now (null when the queues are off). Absent: the arming cannot be read, so it is not claimed. */
    repeatablesOf?(id: string, family: "backup" | "verify" | "base"): Promise<Array<{ pattern: string | null; every: number | null }> | null>;
  };
}

type Family = "backup" | "verify" | "base";

/**
 * Is the schedule a row carries also ARMED in the queue? A row is written before its repeatable job is added, so a queue that refused leaves
 * a row that says "scheduled" and a database nothing ever backs up. Exactly one repeatable must exist and match the row's cron or interval.
 * Where the arming cannot be read (no reader, queues off) there is nothing to contradict the row and it is taken as armed.
 */
async function armed(d: JobsDeps, id: string, family: Family, cron: string | null, intervalHours: number | null): Promise<boolean> {
  if (!d.backups.repeatablesOf) return true;
  const reps = await d.backups.repeatablesOf(id, family).catch(() => undefined);
  if (reps === null) return true;
  if (reps === undefined) return false; // the queue could not be read: not shown
  return reps.length === 1 && (cron ? reps[0].pattern === cron : intervalHours ? reps[0].every === intervalHours * 3_600_000 : false);
}

const when = (cron: string | null, intervalHours: number | null): Record<string, unknown> => (cron ? { cron } : intervalHours ? { intervalHours } : {});

/** Does the row carry the snapshot's backup schedule? */
const backupMatches = (r: JobRow, b: SourceJobs["backup"]): boolean =>
  !!r.backupEnabled === b.enabled && (!b.enabled || ((r.backupCron ?? null) === b.cron && (r.backupIntervalHours ?? null) === b.intervalHours && (r.backupDestinationId ?? null) === b.destinationId && r.backupRetention === b.retention));
const sameSchedule = (r: JobRow, v: SourceJobs["verify"]): boolean => (r.verifyCron ?? null) === v.cron && (r.verifyIntervalHours ?? null) === v.intervalHours;
/**
 * What the copy has to be told about restore tests: the source's own schedule or choice, or nothing when the source only follows its team, as
 * the copy does. A time left over from a schedule that was switched off is no choice.
 */
const toCarry = (v: SourceJobs["verify"]): "on" | "off" | null => (v.mode === "off" ? "off" : v.mode === "on" || v.enabled || (v.mode === undefined && v.on) ? "on" : null);
const copyTests = (r: JobRow, v: SourceJobs["verify"]): boolean => {
  const c = toCarry(v);
  return !c || (c === "off" ? r.restoreTestMode === "off" : !!r.verifyEnabled && (!v.on || sameSchedule(r, v)));
};
/** Is the source's row as the snapshot has it? A schedule that was on counts as back when it is on again, whichever way the row says so. */
const verifyMatches = (r: JobRow, v: SourceJobs["verify"]): boolean => {
  if (v.mode === undefined) return !v.on || (!!r.verifyEnabled === v.enabled && sameSchedule(r, v));
  return !!r.verifyEnabled === v.enabled && (!v.on || sameSchedule(r, v)) && (v.enabled || (r.restoreTestMode ?? null) === v.mode);
};
const baseMatches = (r: JobRow, b: SourceJobs["base"]): boolean => !!r.baseBackupEnabled === b.enabled && (!b.enabled || ((r.baseBackupCron ?? null) === b.cron && (r.baseBackupIntervalHours ?? null) === b.intervalHours));

export interface HandOver {
  /** The copy holds every job the source had, and the source's were switched off. */
  moved: boolean;
  /** What stopped the source's jobs from being switched off (fixed words; nothing from an error's text). */
  reasons: Array<"backup_not_set" | "verify_not_set" | "base_not_set">;
}

/**
 * The copy takes over the source's schedule and drill (the base schedule is set by the PITR step), then the copy's rows are READ BACK: only
 * when every job the source had is there are the source's switched off (it is set aside and stopped; a schedule on it only fails every night).
 * Otherwise the source keeps its jobs and the reasons say what is missing on the copy.
 */
export async function handOverJobs(d: JobsDeps, actor: string, srcId: string, copyId: string, snap: SourceJobs): Promise<HandOver> {
  const reasons: HandOver["reasons"] = [];
  const settle = async (set: () => Promise<unknown>): Promise<void> => void (await set().catch(() => undefined));
  const setBackup = () => d.backups.setSchedule(actor, copyId, { enabled: true, ...when(snap.backup.cron, snap.backup.intervalHours), retention: snap.backup.retention, retentionDays: snap.backup.retentionDays, maxSizeGb: snap.backup.maxSizeGb, destinationId: snap.backup.destinationId });
  const carry = toCarry(snap.verify);
  const testsArmed = async (id: string) => !(carry === "on" && snap.verify.on) || (await armed(d, id, "verify", snap.verify.cron, snap.verify.intervalHours));
  const setVerify = () => d.backups.setVerifySchedule(actor, copyId, carry === "off" ? { enabled: false } : { enabled: true, ...when(snap.verify.cron, snap.verify.intervalHours) });
  const setBase = () => d.backups.setBaseBackupSchedule(actor, copyId, { enabled: true, ...when(snap.base.cron, snap.base.intervalHours) });
  if (snap.backup.enabled) await settle(setBackup);
  if (carry) await settle(setVerify);
  const heldBy = async (): Promise<Record<Family, boolean>> => {
    const copy = await d.prisma.database.findUnique({ where: { id: copyId } });
    return {
      backup: !snap.backup.enabled || (!!copy && backupMatches(copy, snap.backup) && (await armed(d, copyId, "backup", snap.backup.cron, snap.backup.intervalHours))),
      verify: !!copy && copyTests(copy, snap.verify) && (await testsArmed(copyId)),
      base: !!copy && baseMatches(copy, snap.base) && (!snap.base.enabled || (await armed(d, copyId, "base", snap.base.cron, snap.base.intervalHours))),
    };
  };
  let held = await heldBy();
  // a row that matches while its job is not armed (the queue refused after the row was written): arm it again once, then judge. The base
  // schedule is the PITR step's to set (it needs recovery on): it is only armed again when its row is there already.
  if (!held.backup && snap.backup.enabled) await settle(setBackup);
  if (!held.verify && carry) await settle(setVerify);
  if (!held.base && snap.base.enabled) {
    const row = await d.prisma.database.findUnique({ where: { id: copyId } });
    if (row && baseMatches(row, snap.base)) await settle(setBase);
  }
  if (!held.backup || !held.verify || !held.base) held = await heldBy();
  if (!held.backup) reasons.push("backup_not_set");
  if (!held.verify) reasons.push("verify_not_set");
  if (!held.base) reasons.push("base_not_set");
  if (reasons.length > 0) return { moved: false, reasons };
  // every job is on the copy, armed: the source's go off (best effort; the source is stopped)
  if (snap.backup.enabled) await settle(() => d.backups.setSchedule(actor, srcId, { enabled: false }));
  // also when it only followed its team: a database that is set aside is not tested any more
  if (snap.verify.on || (snap.verify.mode !== undefined && snap.verify.mode !== "off")) await settle(() => d.backups.setVerifySchedule(actor, srcId, { enabled: false }));
  if (snap.base.enabled) await settle(() => d.backups.setBaseBackupSchedule(actor, srcId, { enabled: false }));
  return { moved: true, reasons: [] };
}

/**
 * Put the source's jobs back as the snapshot has them, then read the row to prove it. Throws (so that the rollback ends "incomplete", never
 * "done") when a job could not be restored. A job that was off stays off; one that was never touched is left alone.
 */
export async function restoreSourceJobs(d: JobsDeps, actor: string, srcId: string, snap: SourceJobs): Promise<void> {
  const row = async (): Promise<JobRow> => {
    const r = await d.prisma.database.findUnique({ where: { id: srcId } });
    if (!r) throw new Error("the source database is gone");
    return r;
  };
  const now = await row();
  // a job is put back when its row differs OR when it is not armed in the queue (a row that says "scheduled" proves nothing about the queue)
  if (snap.backup.enabled && !(backupMatches(now, snap.backup) && (await armed(d, srcId, "backup", snap.backup.cron, snap.backup.intervalHours)))) {
    await d.backups.setSchedule(actor, srcId, { enabled: true, ...when(snap.backup.cron, snap.backup.intervalHours), retention: snap.backup.retention, retentionDays: snap.backup.retentionDays, maxSizeGb: snap.backup.maxSizeGb, destinationId: snap.backup.destinationId });
  }
  if (snap.verify.on && snap.verify.enabled && !(verifyMatches(now, snap.verify) && (await armed(d, srcId, "verify", snap.verify.cron, snap.verify.intervalHours)))) {
    await d.backups.setVerifySchedule(actor, srcId, { enabled: true, ...when(snap.verify.cron, snap.verify.intervalHours) });
  } else if (!verifyMatches(now, snap.verify)) {
    const mode = snap.verify.mode === undefined ? {} : { mode: snap.verify.mode ?? "default" };
    await d.backups.setVerifySchedule(actor, srcId, { enabled: snap.verify.enabled, ...mode, ...when(snap.verify.cron, snap.verify.intervalHours) });
  }
  if (snap.base.enabled && !(baseMatches(now, snap.base) && (await armed(d, srcId, "base", snap.base.cron, snap.base.intervalHours)))) {
    await d.backups.setBaseBackupSchedule(actor, srcId, { enabled: true, ...when(snap.base.cron, snap.base.intervalHours) });
  }
  const after = await row();
  const bad = [
    !(!snap.backup.enabled || (backupMatches(after, snap.backup) && (await armed(d, srcId, "backup", snap.backup.cron, snap.backup.intervalHours)))) && "backup",
    !(verifyMatches(after, snap.verify) && (!(snap.verify.on && snap.verify.enabled) || (await armed(d, srcId, "verify", snap.verify.cron, snap.verify.intervalHours)))) && "verify",
    !(!snap.base.enabled || (baseMatches(after, snap.base) && (await armed(d, srcId, "base", snap.base.cron, snap.base.intervalHours)))) && "base",
  ].filter(Boolean);
  if (bad.length > 0) throw new Error(`the source's ${bad.join(", ")} job(s) are not back as they were`);
}
