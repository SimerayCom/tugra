import { describe, expect, it } from "vitest";
import en from "../i18n/locales/en/instanceUpdate.json";
import { appSettingHref, formatBytes, formatElapsed, goBackSteps, notePoints, recoverySteps, shellWord, updateRunProgress, updateProgress } from "./update-review";

const at = "2026-01-01T00:00:00Z";
describe("the commands of an update", () => {
  const cmds = (s: { key: string; command?: string }[] | null) => s!.map((x) => x.command ?? "").join("\n");
  it("going back uses the update's own snapshot: the old settings file whole, then the database, then the start", () => {
    const steps = goBackSteps({ checkout: "/opt/tugra", snapshot: "/opt/tugra/backups/pre-update-1-to-2-x.dump", files: "/opt/tugra/backups/host-files-1-to-2" });
    expect(steps.map((s) => s.key)).toEqual(["folder", "snapshot", "keepEnv", "stop", "env", "files", "database", "autoOff", "start", "check"]);
    const all = cmds(steps);
    expect(all).toContain("cd /opt/tugra\nSNAPSHOT=/opt/tugra/backups/pre-update-1-to-2-x.dump");
    expect(all).toContain('cp -p "${SNAPSHOT%.dump}.env" .env');
    expect(all).toContain("cp -a /opt/tugra/backups/host-files-1-to-2/files/. ./");
    expect(all).toMatch(/pg_restore .*--clean --if-exists --create < "\$SNAPSHOT"/);
    expect(all).toContain(`psql -U tugra -d tugra -c 'UPDATE "InstanceSettings" SET "autoUpdate" = false'`);
    for (const s of steps) expect(en.cmd).toHaveProperty(s.key);
  });
  it("before the update the snapshot is not there yet: the command finds it by the two versions", () => {
    const steps = goBackSteps({ checkout: null, pattern: { dir: "/opt/tugra/backups", from: "0.1.0", to: "0.2.0" } });
    expect(cmds(steps)).toContain("ls -t /opt/tugra/backups/pre-update-0.1.0-to-0.2.0-*.dump | head -n 1");
    expect(steps[0].key).toBe("folderUnknown");
    expect(steps.some((s) => s.key === "files")).toBe(false);
  });
  it("recovery puts back the version, the image digests when they were touched, and the files when they were replaced", () => {
    const r = { version: "0.1.0", hubDigest: "", webDigest: "ab", pins: true, filesDir: "/opt/t/backups/h" };
    expect(cmds(recoverySteps({ checkout: "/opt/t", recovery: r }))).toContain("TUGRA_VERSION=0.1.0/' .env && sed -i 's/^TUGRA_HUB_DIGEST=.*/TUGRA_HUB_DIGEST=/' .env && sed -i 's/^TUGRA_WEB_DIGEST=.*/TUGRA_WEB_DIGEST=ab/' .env");
    const plain = cmds(recoverySteps({ checkout: "/opt/t", recovery: { ...r, pins: false, filesDir: null } }));
    expect(plain).not.toMatch(/DIGEST|cp -a/);
    expect(plain).toContain("up -d --no-deps hub-api web");
    expect(recoverySteps({ checkout: null, recovery: null })).toBeNull();
  });
  it("a folder with odd characters stays one word", () => {
    expect(shellWord("/opt/tugra")).toBe("/opt/tugra");
    expect(shellWord("/srv/my panel's")).toBe("'/srv/my panel'\\''s'");
  });
});

describe("where an update stands", () => {
  const states = (run: Parameters<typeof updateProgress>[0], unreachable?: boolean) => updateProgress(run, unreachable).map((s) => `${s.key}:${s.state}`);
  const steps = [{ step: "snapshot" as const, at, durationMs: 4000 }, { step: "pull" as const, at, durationMs: null }];
  it("the last reported step runs; without reports the phase says it", () => {
    expect(states({ status: "running", phase: "pulling", steps })).toEqual(["queued:done", "snapshot:done", "pull:active", "recreate:pending", "reconnect:pending"]);
    expect(states({ status: "running", phase: "recreating", steps: [] })[3]).toBe("recreate:active");
    expect(states({ status: "running", phase: "queued", steps: [] })[0]).toBe("queued:active");
  });
  it("a panel that does not answer is reconnecting, not failed", () => {
    expect(states({ status: "running", phase: "recreating", steps }, true)[4]).toBe("reconnect:active");
  });
  it("the shared progress view gets the same steps, counted, with the start of the run", () => {
    const p = updateRunProgress({ status: "running", phase: "pulling", steps, startedAt: at });
    expect(p.items.map((i) => i.state)).toEqual(["done", "done", "running", "pending", "pending"]);
    expect([p.done, p.total, p.failed, p.startedAt]).toEqual([2, 5, 0, at]);
  });
  it("ended: all done, or the step it ended in failed", () => {
    expect(states({ status: "succeeded", phase: null, steps }).every((s) => s.endsWith(":done"))).toBe(true);
    expect(states({ status: "failed", phase: null, steps })[2]).toBe("pull:failed");
  });
});

it("small helpers", () => {
  expect([formatElapsed(-5), formatElapsed(65_000), formatElapsed(3_600_000)]).toEqual(["00:00", "01:05", "60:00"]);
  expect([formatBytes(21_045_339_750), formatBytes(512 * 1024 ** 2)]).toEqual(["19.6 GB", "512 MB"]);
  expect(appSettingHref({ appId: "a1", setting: "folders" })).toBe("/apps/a1?section=storage");
  expect(notePoints("## New\n\n- one\n* two")).toEqual(["New", "one", "two"]);
  expect(notePoints(null)).toEqual([]);
});
