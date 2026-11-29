import { Logger } from "@nestjs/common";
import { ACTOR, RunWorld } from "../../core/testing/run-world";
import type { RunSettingsReport } from "../../../importer/settings/import-settings.service";

jest.setTimeout(30_000);

beforeAll(() => {
  jest.spyOn(Logger.prototype, "warn").mockImplementation();
  jest.spyOn(Logger.prototype, "error").mockImplementation();
  jest.spyOn(Logger.prototype, "log").mockImplementation();
});

const ok = (): RunSettingsReport => ({
  sections: [
    { section: "backups", source: 2, carried: 2, failed: 0, notCarried: {}, localOnly: 1 },
    { section: "scheduledTasks", source: 3, carried: 3, failed: 0, notCarried: { invalid_schedule: 1 } },
    { section: "tags", source: 0, carried: 0, failed: 0, notCarried: {} },
  ],
  ownerSections: [{ section: "notifications", entries: 2 }],
});
const zoned = (): RunSettingsReport => ({
  sections: [{ section: "backups", source: 1, carried: 1, failed: 0, notCarried: {}, zones: ["Europe/Istanbul"] }],
  ownerSections: [{ section: "notifications", entries: 1 }, { section: "storages", entries: 1 }],
});
const unreadable = (): RunSettingsReport => ({ ...ok(), sections: [{ section: "scheduledTasks", source: 0, carried: 0, failed: 0, notCarried: {}, unreadable: "forbidden" }] });

function world(reports: Array<() => RunSettingsReport>) {
  const w = new RunWorld();
  const calls: Array<{ opId: string; sessionId: string }> = [];
  (w.port as unknown as { carrySettings: unknown }).carrySettings = async (_u: string, input: { opId: string; sessionId: string }) => {
    calls.push(input);
    return (reports[Math.min(calls.length - 1, reports.length - 1)] ?? ok)();
  };
  return { w, calls };
}
const events = async (w: RunWorld, id: string) => (await w.service.events(ACTOR, id, { afterSeq: 0, limit: 500 })).events;

describe("IMPORT carries what the source runs besides its apps", () => {
  it("once per op, with the run's op; says per section what was carried and what is waiting for the owner", async () => {
    const { w, calls } = world([ok]);
    const id = await w.run();
    expect(calls).toEqual([expect.objectContaining({ opId: "op-1", sessionId: "s1" })]);
    expect(w.store.step(id, "IMPORT").compensation).toMatchObject({ settings: ok() });
    const ev = await events(w, id);
    expect(ev.find((e) => e.code === "import.settings-tasks-carried")?.params).toEqual({ carried: 3, total: 3 });
    expect(ev.find((e) => e.code === "import.settings-backups-carried")?.params).toEqual({ carried: 2, total: 2 });
    expect(ev.find((e) => e.code === "import.settings-backup-local")?.params).toEqual({ count: 1 });
    expect(ev.find((e) => e.code === "import.settings-schedule-invalid")?.params).toEqual({ count: 1 });
    expect(ev.find((e) => e.code === "import.settings-owner")?.params).toEqual({ count: 2 });
    const gate = (await w.view(id)).steps.find((s) => s.key === "IMPORT")!.gate!;
    // a backup carried local-only (its S3 storage is not in Tugra yet) is not carried as the source had it
    expect(gate.checks.filter((c) => c.id === "import.settings").map((c) => [c.subject, c.status])).toEqual([["backups", "warn"], ["scheduledTasks", "pass"]]);
  });

  it("names the backups' time zone and each section left to the owner (S3 storages as a warning)", async () => {
    const { w } = world([zoned]);
    const id = await w.run();
    const ev = await events(w, id);
    expect(ev.find((e) => e.code === "import.settings-backup-timezone")).toMatchObject({ level: "warn", params: { zones: "Europe/Istanbul" } });
    expect(ev.find((e) => e.code === "import.settings-owner-notifications")).toMatchObject({ level: "info", params: { count: 1 } });
    expect(ev.find((e) => e.code === "import.settings-owner-storages")).toMatchObject({ level: "warn", params: { count: 1 } });
    const gate = (await w.view(id)).steps.find((s) => s.key === "IMPORT")!.gate!;
    expect(gate.checks.filter((c) => c.id === "import.settings").map((c) => [c.subject, c.status])).toEqual([["backups", "pass"]]);
  });

  it("a copy move goes on when a section could not be read, and says so", async () => {
    const { w } = world([unreadable]);
    const id = await w.run();
    expect(w.store.row(id).failureCode).not.toBe("import.settings-tasks-unreadable");
    expect((await events(w, id)).some((e) => e.code === "import.settings-tasks-unreadable" && e.level === "warn")).toBe(true);
  });

  it("an in-place move stops before the switch while the tasks could not be read, and a retry after the fix goes on", async () => {
    const { w, calls } = world([unreadable, ok]);
    const v = await w.service.create(ACTOR, w.createBody({ topology: "swap-proxy", mode: "takeover" }), { inPlace: true });
    await w.start(v.id);
    await w.settle(v.id);
    expect(w.store.row(v.id).failureCode).toBe("import.settings-tasks-unreadable");
    expect(w.stepStatus(v.id, "IMPORT")).toBe("FAILED");
    await w.service.retry(ACTOR, v.id, "IMPORT", {});
    await w.settle(v.id, "retry");
    expect(calls).toHaveLength(2);
    expect(w.stepStatus(v.id, "IMPORT")).toBe("PASSED");
  });
});
