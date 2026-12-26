import type { Restore, RestoreSkip } from "@prisma/client";
import { readChecked, restoreRun, skippedRun } from "./restore-test-runs";

const row = (o: Partial<Restore>): Restore => ({ id: "r1", databaseId: "d1", backupId: "b1", kind: "VERIFY", status: "SUCCESS", exitCode: 0, steps: null, checkSummary: null, createdBy: "scheduler", createdAt: new Date("2026-12-20T03:00:10Z"), completedAt: new Date("2026-12-20T03:01:10Z"), ...o }) as Restore;
const steps = [
  { key: "start", state: "done", ms: 10_000 },
  { key: "restore", state: "done", ms: 50_000 },
  { key: "check", state: "failed", ms: null },
  { key: "remove", state: "done", ms: 5_000 },
];

describe("a restore test's run as it is shown", () => {
  it("counts the start and the removal of the temporary database in its time", () => {
    expect(restoreRun(row({ steps }), false)).toMatchObject({ result: "passed", reason: null, startedAt: "2026-12-20T03:00:00.000Z", durationMs: 75_000, scheduled: true });
    expect(restoreRun(row({ createdBy: "u1" }), false)).toMatchObject({ durationMs: 60_000, scheduled: false });
  });

  it("a failure names the step that failed; one that never came back is not a failure of the backup", () => {
    expect(restoreRun(row({ status: "FAILED", exitCode: 1, steps }), false)).toMatchObject({ result: "failed", reason: "check" });
    expect(restoreRun(row({ status: "FAILED", exitCode: 1 }), false)).toMatchObject({ result: "failed", reason: "unknown" });
    expect(restoreRun(row({ status: "FAILED", exitCode: null, steps }), false)).toMatchObject({ result: "interrupted", reason: null });
  });

  it("a row still running without a test under way was cut off", () => {
    const r = row({ status: "RUNNING", exitCode: null, completedAt: null });
    expect(restoreRun(r, true)).toMatchObject({ result: "running", durationMs: null });
    expect(restoreRun(r, false).result).toBe("interrupted");
  });

  it("a skipped test says why, with the room when that is the reason", () => {
    const s = { id: "s1", databaseId: "d1", backupId: "b1", reason: "no_disk", detail: { needBytes: 300, freeBytes: 100 }, createdBy: "scheduler", createdAt: new Date("2026-12-21T03:00:00Z") } as unknown as RestoreSkip;
    expect(skippedRun(s)).toMatchObject({ result: "skipped", reason: "no_disk", needBytes: 300, freeBytes: 100, durationMs: null });
    expect(skippedRun({ ...s, reason: "server_offline", detail: null })).toMatchObject({ needBytes: null, freeBytes: null });
  });

  it("what was checked reads as unknown when it was not recorded", () => {
    expect(readChecked(null)).toBeNull();
    expect(readChecked([])).toBeNull();
    expect(readChecked({ compared: true, databases: 2, tables: 9 })).toEqual({ compared: true, databases: 2, tables: 9 });
  });
});
