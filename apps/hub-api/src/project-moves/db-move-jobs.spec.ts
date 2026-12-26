import { handOverJobs, restoreSourceJobs, snapshotOf, type JobRow, type JobsDeps } from "./db-move-jobs";

const row = (o: Partial<JobRow> = {}): JobRow => ({
  backupEnabled: true, backupIntervalHours: null, backupCron: "0 3 * * *", backupRetention: 30, backupRetentionDays: 90, backupMaxSizeGb: 50, backupDestinationId: "dest1",
  verifyEnabled: true, verifyIntervalHours: null, verifyCron: "0 5 * * 0",
  baseBackupEnabled: true, baseBackupIntervalHours: null, baseBackupCron: "0 4 * * *",
  ...o,
});
const OFF = { backupEnabled: false, backupCron: null, verifyEnabled: false, verifyCron: null, baseBackupEnabled: false, baseBackupCron: null };

/** Two rows in memory and a BackupsService that writes to them the way the real one does (an `on` schedule sets the columns, `enabled: false` clears the flag). */
function world(o: { copyRefuses?: Array<"backup" | "verify" | "base">; srcFails?: boolean; queueRefuses?: string[] } = {}) {
  const rows: Record<string, JobRow> = { src: row(), copy: row({ ...OFF }) };
  const calls: string[] = [];
  /** What is armed in the queue: the repeatable jobs by `family:id`. A schedule that is on arms one, one that is off removes it. */
  const queue = new Map<string, Array<{ pattern: string | null; every: number | null }>>();
  for (const [id, r] of Object.entries(rows)) {
    if (r.backupEnabled) queue.set(`backup:${id}`, [{ pattern: r.backupCron, every: r.backupIntervalHours ? r.backupIntervalHours * 3_600_000 : null }]);
    if (r.verifyEnabled) queue.set(`verify:${id}`, [{ pattern: r.verifyCron, every: null }]);
    if (r.baseBackupEnabled) queue.set(`base:${id}`, [{ pattern: r.baseBackupCron, every: null }]);
  }
  const apply = (id: string, kind: "backup" | "verify" | "base", cfg: Record<string, unknown>) => {
    calls.push(`${kind}:${id}:${cfg.enabled ? "on" : "off"}`);
    // the row is written first, the queue second (as the real service does): a queue that refuses leaves the row alone
    const arm = () => {
      if (cfg.enabled && o.queueRefuses?.includes(`${kind}:${id}`)) throw new Error("the queue is down");
      if (cfg.enabled) queue.set(`${kind}:${id}`, [{ pattern: (cfg.cron as string | undefined) ?? null, every: cfg.intervalHours ? Number(cfg.intervalHours) * 3_600_000 : null }]);
      else queue.delete(`${kind}:${id}`);
    };
    if (id === "copy" && o.copyRefuses?.includes(kind) && cfg.enabled) throw new Error("refused");
    if (id === "src" && o.srcFails && cfg.enabled) throw new Error("refused");
    const r = rows[id];
    if (kind === "backup") Object.assign(r, { backupEnabled: cfg.enabled, ...(cfg.enabled ? { backupCron: cfg.cron ?? null, backupIntervalHours: cfg.intervalHours ?? null, backupRetention: cfg.retention ?? r.backupRetention, backupDestinationId: cfg.destinationId ?? null } : {}) });
    if (kind === "verify" && "restoreTestMode" in r) r.restoreTestMode = cfg.mode ? (cfg.mode === "default" ? null : String(cfg.mode)) : cfg.enabled ? "on" : "off";
    if (kind === "verify") Object.assign(r, { verifyEnabled: cfg.enabled, ...(cfg.enabled ? { verifyCron: cfg.cron ?? null, verifyIntervalHours: cfg.intervalHours ?? null } : {}) });
    if (kind === "base") Object.assign(r, { baseBackupEnabled: cfg.enabled, ...(cfg.enabled ? { baseBackupCron: cfg.cron ?? null, baseBackupIntervalHours: cfg.intervalHours ?? null } : {}) });
    arm();
  };
  const deps: JobsDeps = {
    prisma: { database: { findUnique: async ({ where }) => (rows[where.id] ? { ...rows[where.id] } : null) } },
    backups: { setSchedule: async (_u, id, cfg) => apply(id, "backup", cfg), setVerifySchedule: async (_u, id, cfg) => apply(id, "verify", cfg), setBaseBackupSchedule: async (_u, id, cfg) => apply(id, "base", cfg), repeatablesOf: async (id, family) => queue.get(`${family}:${id}`) ?? [] },
  };
  return { rows, calls, deps, queue };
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

describe("restore tests across a move: the database's own choice goes with it", () => {
  const plain = (mode: string | null, o: Partial<JobRow> = {}) => row({ ...OFF, restoreTestMode: mode, ...o });
  it("off stays off on the copy, on stays on, and one that follows its team has nothing to carry; the source is not tested any more", async () => {
    for (const [mode, copyMode] of [["off", "off"], ["on", "on"], [null, null]] as const) {
      const w = world();
      w.rows.src = plain(mode, { verifyEnabled: mode === "on" });
      w.rows.copy = plain(null);
      const snap = snapshotOf(w.rows.src);
      expect(await handOverJobs(w.deps, "u1", "src", "copy", snap)).toEqual({ moved: true, reasons: [] });
      expect(w.rows.copy.restoreTestMode).toBe(copyMode);
      expect(w.rows.src.restoreTestMode).toBe("off");
      await restoreSourceJobs(w.deps, "u1", "src", snap);
      expect(w.rows.src).toMatchObject({ restoreTestMode: mode, verifyEnabled: mode === "on", verifyCron: null });
    }
  });
  it("a time left over from a schedule that was switched off does not switch tests on at the copy", async () => {
    const w = world();
    w.rows.src = plain(null, { verifyCron: "0 5 * * 0" });
    w.rows.copy = plain(null);
    expect(await handOverJobs(w.deps, "u1", "src", "copy", snapshotOf(w.rows.src))).toEqual({ moved: true, reasons: [] });
    expect(w.rows.copy).toMatchObject({ restoreTestMode: null, verifyEnabled: false });
  });
  it("a copy that did not take the off keeps the source's jobs", async () => {
    const w = world({ copyRefuses: ["verify"] });
    w.rows.src = plain("off");
    w.rows.copy = plain(null);
    const set = w.deps.backups.setVerifySchedule;
    w.deps.backups.setVerifySchedule = async (u, id, cfg) => { if (id === "copy") throw new Error("refused"); return set(u, id, cfg); };
    expect(await handOverJobs(w.deps, "u1", "src", "copy", snapshotOf(w.rows.src))).toEqual({ moved: false, reasons: ["verify_not_set"] });
  });
  it("a move that began before the choice existed is judged as it was", async () => {
    const w = world();
    const snap = JSON.parse(JSON.stringify(snapshotOf(w.rows.src)));
    delete snap.verify.mode;
    w.rows.src.restoreTestMode = "on";
    await restoreSourceJobs(w.deps, "u1", "src", snap);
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

describe("the queue, not just the row: a schedule is only a job once it is armed", () => {
  it("a copy whose row was written but whose job the queue refused does NOT take the source's jobs off (the old check read only the row)", async () => {
    const w = world({ queueRefuses: ["backup:copy"] });
    w.rows.copy.baseBackupEnabled = true;
    w.rows.copy.baseBackupCron = "0 4 * * *";
    w.queue.set("base:copy", [{ pattern: "0 4 * * *", every: null }]);
    const r = await handOverJobs(w.deps, "u1", "src", "copy", snapshotOf(w.rows.src));
    expect(w.rows.copy.backupEnabled).toBe(true); // the row says scheduled
    expect(r).toEqual({ moved: false, reasons: ["backup_not_set"] });
    expect(w.queue.get("backup:src")).toBeDefined(); // the source still backs up
    expect(w.rows.src.backupEnabled).toBe(true);
  });

  it("a job the queue refused the first time is armed again once, and then the handover goes through", async () => {
    const w = world();
    w.rows.copy.baseBackupEnabled = true;
    w.rows.copy.baseBackupCron = "0 4 * * *";
    w.queue.set("base:copy", [{ pattern: "0 4 * * *", every: null }]);
    let first = true;
    const set = w.deps.backups.setSchedule;
    w.deps.backups.setSchedule = async (u, id, cfg) => {
      await set(u, id, cfg);
      if (first && id === "copy" && cfg.enabled) { first = false; w.queue.delete("backup:copy"); throw new Error("the queue hiccuped"); }
    };
    expect(await handOverJobs(w.deps, "u1", "src", "copy", snapshotOf(w.rows.src))).toEqual({ moved: true, reasons: [] });
    expect(w.queue.get("backup:copy")).toEqual([{ pattern: "0 3 * * *", every: null }]);
    expect(w.queue.has("backup:src")).toBe(false);
  });

  it("an armed job that does not carry the row's schedule is not held either", async () => {
    const w = world({ queueRefuses: ["verify:copy"] });
    w.rows.copy.baseBackupEnabled = true;
    w.rows.copy.baseBackupCron = "0 4 * * *";
    w.queue.set("base:copy", [{ pattern: "0 4 * * *", every: null }]);
    w.queue.set("verify:copy", [{ pattern: "0 1 * * *", every: null }]); // a leftover with another time
    expect(await handOverJobs(w.deps, "u1", "src", "copy", snapshotOf(w.rows.src))).toEqual({ moved: false, reasons: ["verify_not_set"] });
  });

  it("a rollback whose source row already matches still arms the job that is missing from the queue, and fails when it cannot", async () => {
    const w = world();
    const snap = snapshotOf(w.rows.src);
    w.queue.delete("backup:src"); // the row says scheduled, the queue lost it
    await restoreSourceJobs(w.deps, "u1", "src", snap);
    expect(w.queue.get("backup:src")).toEqual([{ pattern: "0 3 * * *", every: null }]);
    const down = world({ queueRefuses: ["backup:src"] });
    const s2 = snapshotOf(down.rows.src);
    down.queue.delete("backup:src");
    await expect(restoreSourceJobs(down.deps, "u1", "src", s2)).rejects.toThrow();
    // a setter that returns quietly while the queue stays empty is caught by reading the queue
    const quiet = world();
    const s3 = snapshotOf(quiet.rows.src);
    quiet.queue.delete("verify:src");
    quiet.deps.backups.setVerifySchedule = async () => undefined;
    await expect(restoreSourceJobs(quiet.deps, "u1", "src", s3)).rejects.toThrow(/verify/);
  });
});
