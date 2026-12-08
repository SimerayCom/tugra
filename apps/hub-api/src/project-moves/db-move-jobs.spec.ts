import { handOverJobs, restoreSourceJobs, snapshotOf, type JobRow, type JobsDeps } from "./db-move-jobs";

const row = (o: Partial<JobRow> = {}): JobRow => ({
  backupEnabled: true, backupIntervalHours: null, backupCron: "0 3 * * *", backupRetention: 30, backupRetentionDays: 90, backupMaxSizeGb: 50, backupDestinationId: "dest1",
  verifyEnabled: true, verifyIntervalHours: null, verifyCron: "0 5 * * 0",
  baseBackupEnabled: true, baseBackupIntervalHours: null, baseBackupCron: "0 4 * * *",
  ...o,
});
const OFF = { backupEnabled: false, backupCron: null, verifyEnabled: false, verifyCron: null, baseBackupEnabled: false, baseBackupCron: null };

/** Two rows in memory and a BackupsService that writes to them the way the real one does (an `on` schedule sets the columns, `enabled: false` clears the flag). */
function world(o: { copyRefuses?: Array<"backup" | "verify" | "base">; srcFails?: boolean } = {}) {
  const rows: Record<string, JobRow> = { src: row(), copy: row({ ...OFF }) };
  const calls: string[] = [];
  const apply = (id: string, kind: "backup" | "verify" | "base", cfg: Record<string, unknown>) => {
    calls.push(`${kind}:${id}:${cfg.enabled ? "on" : "off"}`);
    if (id === "copy" && o.copyRefuses?.includes(kind) && cfg.enabled) throw new Error("refused");
    if (id === "src" && o.srcFails && cfg.enabled) throw new Error("refused");
    const r = rows[id];
    if (kind === "backup") Object.assign(r, { backupEnabled: cfg.enabled, ...(cfg.enabled ? { backupCron: cfg.cron ?? null, backupIntervalHours: cfg.intervalHours ?? null, backupRetention: cfg.retention ?? r.backupRetention, backupDestinationId: cfg.destinationId ?? null } : {}) });
    if (kind === "verify") Object.assign(r, { verifyEnabled: cfg.enabled, ...(cfg.enabled ? { verifyCron: cfg.cron ?? null, verifyIntervalHours: cfg.intervalHours ?? null } : {}) });
    if (kind === "base") Object.assign(r, { baseBackupEnabled: cfg.enabled, ...(cfg.enabled ? { baseBackupCron: cfg.cron ?? null, baseBackupIntervalHours: cfg.intervalHours ?? null } : {}) });
  };
  const deps: JobsDeps = {
    prisma: { database: { findUnique: async ({ where }) => (rows[where.id] ? { ...rows[where.id] } : null) } },
    backups: { setSchedule: async (_u, id, cfg) => apply(id, "backup", cfg), setVerifySchedule: async (_u, id, cfg) => apply(id, "verify", cfg), setBaseBackupSchedule: async (_u, id, cfg) => apply(id, "base", cfg) },
  };
  return { rows, calls, deps };
}

describe("handOverJobs: the source's jobs go off only once the copy is shown to hold them", () => {
  it("the copy gets the backup schedule and the drill, the base schedule is already there (the PITR step set it), then the source's go off", async () => {
    const w = world();
    const snap = snapshotOf(w.rows.src);
    w.rows.copy.baseBackupEnabled = true; // what the PITR step did
    w.rows.copy.baseBackupCron = "0 4 * * *";
    expect(await handOverJobs(w.deps, "u1", "src", "copy", snap)).toEqual({ moved: true, reasons: [] });
    expect(w.rows.copy).toMatchObject({ backupEnabled: true, backupCron: "0 3 * * *", backupRetention: 30, backupDestinationId: "dest1", verifyEnabled: true, verifyCron: "0 5 * * 0" });
    expect(w.rows.src).toMatchObject({ backupEnabled: false, verifyEnabled: false, baseBackupEnabled: false });
    expect(w.calls.indexOf("backup:copy:on")).toBeLessThan(w.calls.indexOf("backup:src:off"));
  });

  it("a job the copy does not hold keeps the source's jobs ON, and says which", async () => {
    for (const refused of ["backup", "verify"] as const) {
      const w = world({ copyRefuses: [refused] });
      w.rows.copy.baseBackupEnabled = true;
      w.rows.copy.baseBackupCron = "0 4 * * *";
      const r = await handOverJobs(w.deps, "u1", "src", "copy", snapshotOf(w.rows.src));
      expect(r).toEqual({ moved: false, reasons: [`${refused}_not_set`] });
      expect(w.rows.src).toMatchObject({ backupEnabled: true, verifyEnabled: true, baseBackupEnabled: true });
      expect(w.calls.some((c) => c.endsWith(":src:off"))).toBe(false);
    }
  });

  it("a base schedule that PITR could not set on the copy keeps the source's base schedule on too", async () => {
    const w = world(); // the copy's base schedule was never set
    const r = await handOverJobs(w.deps, "u1", "src", "copy", snapshotOf(w.rows.src));
    expect(r).toEqual({ moved: false, reasons: ["base_not_set"] });
    expect(w.rows.src.baseBackupEnabled).toBe(true);
    expect(w.rows.src.backupEnabled).toBe(true);
  });

  it("a source with no jobs has nothing to hand over", async () => {
    const w = world();
    w.rows.src = row({ ...OFF });
    expect(await handOverJobs(w.deps, "u1", "src", "copy", snapshotOf(w.rows.src))).toEqual({ moved: true, reasons: [] });
    expect(w.calls).toEqual([]);
  });
});

describe("restoreSourceJobs: both rollbacks put the source's jobs back, and prove it", () => {
  it("brings back every job the handover switched off, exactly as they were", async () => {
    const w = world();
    const snap = snapshotOf(w.rows.src);
    w.rows.copy.baseBackupEnabled = true;
    w.rows.copy.baseBackupCron = "0 4 * * *";
    await handOverJobs(w.deps, "u1", "src", "copy", snap);
    expect(w.rows.src.backupEnabled).toBe(false);
    await restoreSourceJobs(w.deps, "u1", "src", snap);
    expect(w.rows.src).toMatchObject({ backupEnabled: true, backupCron: "0 3 * * *", backupRetention: 30, backupDestinationId: "dest1", verifyEnabled: true, verifyCron: "0 5 * * 0", baseBackupEnabled: true, baseBackupCron: "0 4 * * *" });
  });

  it("jobs that were never touched are left alone, and ones that were off stay off", async () => {
    const w = world();
    const snap = snapshotOf(w.rows.src);
    await restoreSourceJobs(w.deps, "u1", "src", snap);
    expect(w.calls).toEqual([]);
    const off = world();
    off.rows.src = row({ ...OFF });
    await restoreSourceJobs(off.deps, "u1", "src", snapshotOf(off.rows.src));
    expect(off.calls).toEqual([]);
  });

  it("a job that cannot be put back FAILS the rollback (it never ends 'done' with the source unprotected)", async () => {
    const w = world();
    const snap = snapshotOf(w.rows.src);
    w.rows.src.backupEnabled = false;
    const failing: JobsDeps = { ...w.deps, backups: { ...w.deps.backups, setSchedule: async () => { throw new Error("scheduler down"); } } };
    await expect(restoreSourceJobs(failing, "u1", "src", snap)).rejects.toThrow();
    // a setter that returns but leaves the row wrong is caught by reading it back
    const silent: JobsDeps = { ...w.deps, backups: { ...w.deps.backups, setSchedule: async () => undefined } };
    await expect(restoreSourceJobs(silent, "u1", "src", snap)).rejects.toThrow(/backup/);
  });

  it("a source that is gone fails it", async () => {
    const w = world();
    delete (w.rows as Record<string, unknown>).src;
    await expect(restoreSourceJobs(w.deps, "u1", "src", snapshotOf(row()))).rejects.toThrow(/gone/);
  });
});
