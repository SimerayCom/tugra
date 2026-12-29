import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCleanupScript, buildDiskUsageScript, buildJournalVacuumScript, buildLogsUsageScript, parseDiskUsage, parseLogsUsage, RETAG_RUNNING_IMAGES } from "./cleanup-script";

describe("disk usage", () => {
  it("buildDiskUsageScript asks docker for one JSON object per line (no user input)", () => {
    expect(buildDiskUsageScript()).toBe("docker system df --format '{{json .}}'");
  });

  it("parseDiskUsage maps the four categories, parses counts, and strips the reclaimable percentage", () => {
    const out = [
      '{"Type":"Images","TotalCount":"7","Active":"3","Size":"2.1GB","Reclaimable":"800MB (38%)"}',
      '{"Type":"Containers","TotalCount":"4","Active":"2","Size":"120MB","Reclaimable":"40MB (33%)"}',
      '{"Type":"Local Volumes","TotalCount":"5","Active":"5","Size":"1GB","Reclaimable":"0B (0%)"}',
      '{"Type":"Build Cache","TotalCount":"20","Active":"0","Size":"3.4GB","Reclaimable":"3.4GB"}',
    ].join("\n");
    const d = parseDiskUsage(out);
    expect(d.images).toEqual({ totalCount: 7, active: 3, size: "2.1GB", reclaimable: "800MB" });
    expect(d.containers.totalCount).toBe(4);
    expect(d.volumes.reclaimable).toBe("0B");
    expect(d.buildCache).toEqual({ totalCount: 20, active: 0, size: "3.4GB", reclaimable: "3.4GB" });
  });

  it("defaults missing categories to zero and skips blank / non-JSON lines", () => {
    const d = parseDiskUsage('\nwarning: something\n{"Type":"Images","TotalCount":"1","Active":"1","Size":"5MB","Reclaimable":"0B"}\n{bad json');
    expect(d.images.totalCount).toBe(1);
    expect(d.containers).toEqual({ totalCount: 0, active: 0, size: "0B", reclaimable: "0B" });
    expect(d.volumes).toEqual({ totalCount: 0, active: 0, size: "0B", reclaimable: "0B" });
    expect(d.buildCache).toEqual({ totalCount: 0, active: 0, size: "0B", reclaimable: "0B" });
  });
});

describe("buildCleanupScript", () => {
  it("prunes dangling layers and old build cache, best-effort, without volumes by default", () => {
    expect(buildCleanupScript({ volumes: false })).toBe(
      `rc=0; ${RETAG_RUNNING_IMAGES} || rc=1; docker image prune -f || rc=1; docker builder prune -af --filter until=168h || rc=1; docker builder prune -af --keep-storage 10GB || rc=1; exit $rc`,
    );
  });

  it("never removes containers, networks or tagged images (would strand managed state / rollback)", () => {
    const script = buildCleanupScript({ volumes: true });
    expect(script).not.toContain("system prune");
    expect(script).not.toContain("container prune");
    expect(script).not.toContain("network prune");
    expect(script).not.toContain("image prune -a"); // no `-a`: tagged rollback images are left to the hub's keep-5
  });

  it("removes unnamed volumes only, and only when requested: an engine before 23 would take named ones too", () => {
    expect(buildCleanupScript({ volumes: true })).toContain("docker volume prune -f --filter label=com.docker.volume.anonymous || rc=1");
  });

  it("clamps the retention window (floored, min 1h, max 1y, non-finite → default)", () => {
    expect(buildCleanupScript({ volumes: false, retentionHours: 24 })).toContain("--filter until=24h");
    expect(buildCleanupScript({ volumes: false, retentionHours: 0 })).toContain("--filter until=1h");
    expect(buildCleanupScript({ volumes: false, retentionHours: 1e9 })).toContain("--filter until=8760h"); // capped at 1y
    expect(buildCleanupScript({ volumes: false, retentionHours: Number.NaN })).toContain("--filter until=168h");
    expect(buildCleanupScript({ volumes: false, retentionHours: Infinity })).toContain("--filter until=168h");
  });
});

describe("buildJournalVacuumScript", () => {
  it("rotates before it vacuums (vacuum alone never touches the active journal) and keeps a floor", () => {
    const s = buildJournalVacuumScript(500);
    expect(s).toContain("journalctl --rotate");
    expect(s.indexOf("--rotate")).toBeLessThan(s.indexOf("--vacuum-size=500M"));
    expect(buildJournalVacuumScript(1)).toContain("--vacuum-size=50M");
    expect(s.startsWith("command -v journalctl")).toBe(true);
  });
});

describe("a server's own limits", () => {
  it("keeps the build cache and the journal it is given, within sane bounds, and the defaults otherwise", () => {
    expect(buildCleanupScript({ volumes: false, cacheKeepGb: 25 })).toContain("docker builder prune -af --keep-storage 25GB");
    expect(buildCleanupScript({ volumes: false })).toContain("--keep-storage 10GB");
    expect(buildCleanupScript({ volumes: false, cacheKeepGb: 0 })).toContain("--keep-storage 1GB"); // never 0: that empties the cache
    expect(buildCleanupScript({ volumes: false, cacheKeepGb: 99999 })).toContain("--keep-storage 500GB");
    expect(buildJournalVacuumScript(2000)).toContain("--vacuum-size=2000M");
    expect(buildJournalVacuumScript()).toContain("--vacuum-size=500M");
  });
});

describe("cleanup.prune: the agent's catalog operation (protocol v3)", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const gold = require("../../../../packages/shared/fixtures/op-cleanup-prune.json") as { op: string; cases: Array<{ args: Record<string, string>; script: string }> };
  const { buildCleanupScript: build, cleanupPruneArgs: argsOf } = jest.requireActual("./cleanup-script") as typeof import("./cleanup-script");

  it("the golden cases the agent's Go builder is checked against are what this builder makes", () => {
    expect(gold.op).toBe("cleanup.prune");
    for (const c of gold.cases) {
      expect(build({ volumes: c.args.volumes === "true", retentionHours: Number(c.args.retentionHours), cacheKeepGb: Number(c.args.cacheKeepGb) })).toBe(c.script);
    }
  });

  it("the arguments carry the same choices the script would be built from (clamped the same way)", () => {
    expect(argsOf({ volumes: false, cacheKeepGb: null })).toEqual({ volumes: "false", retentionHours: "168", cacheKeepGb: "10" });
    expect(argsOf({ volumes: true, cacheKeepGb: 9999 })).toEqual({ volumes: "true", retentionHours: "168", cacheKeepGb: "500" });
    expect(argsOf({ volumes: false, cacheKeepGb: 0 })).toEqual({ volumes: "false", retentionHours: "168", cacheKeepGb: "1" });
    for (const choice of [{ volumes: false, cacheKeepGb: null }, { volumes: true, cacheKeepGb: 25 }]) {
      const a = argsOf(choice);
      expect(build({ volumes: a.volumes === "true", retentionHours: Number(a.retentionHours), cacheKeepGb: Number(a.cacheKeepGb) })).toBe(build(choice));
    }
  });
});

describe("docker.disk-usage: the agent's catalog operation (protocol v3)", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const gold = require("../../../../packages/shared/fixtures/op-docker-disk-usage.json") as { op: string; cases: Array<{ args: Record<string, string>; script: string }> };
  it("the golden case the agent's Go builder is checked against is what this builder makes", () => {
    const { buildDiskUsageScript } = jest.requireActual("./cleanup-script") as typeof import("./cleanup-script");
    expect(gold.op).toBe("docker.disk-usage");
    expect(gold.cases[0].script).toBe(buildDiskUsageScript());
  });
});

describe("host.journal-vacuum: the agent's catalog operation (protocol v3)", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const gold = require("../../../../packages/shared/fixtures/op-host-journal-vacuum.json") as { op: string; cases: Array<{ args: Record<string, string>; script: string }> };
  it("the golden cases the agent's Go builder is checked against are what the hub's wrapper makes, and the argument clamps the same way", () => {
    const cs = jest.requireActual("./cleanup-script") as typeof import("./cleanup-script");
    const { onHostNamespaces } = jest.requireActual("../common/host-exec") as typeof import("../common/host-exec");
    for (const c of gold.cases) expect(onHostNamespaces(cs.buildJournalVacuumScript(Number(c.args.keepMb)), { deadlineSec: 55 })).toBe(c.script);
    expect(cs.journalVacuumArgs(null)).toEqual({ keepMb: "500" });
    expect(cs.journalVacuumArgs(10)).toEqual({ keepMb: "50" });
    expect(cs.journalVacuumArgs(99999)).toEqual({ keepMb: "20000" });
  });
});

describe("what the logs of a server take", () => {
  const run = (root: string) => {
    const bin = mkdtempSync(join(tmpdir(), "logs-bin-"));
    writeFileSync(join(bin, "docker"), `#!/bin/sh\necho ${root}\n`);
    chmodSync(join(bin, "docker"), 0o755);
    return spawnSync("sh", ["-c", buildLogsUsageScript()], { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" }).stdout;
  };
  it("adds up the container logs, rotated ones too, and leaves other files out", () => {
    const root = mkdtempSync(join(tmpdir(), "logs-root-"));
    const dir = join(root, "containers", "abc");
    mkdirSync(dir, { recursive: true });
    const before = parseLogsUsage(run(root))!; // this machine's own journal, when it has one
    writeFileSync(join(dir, "abc-json.log"), Buffer.alloc(300 * 1024, 1));
    writeFileSync(join(dir, "abc-json.log.1"), Buffer.alloc(200 * 1024, 1));
    writeFileSync(join(dir, "config.v2.json"), Buffer.alloc(900 * 1024, 1));
    const added = (parseLogsUsage(run(root))! - before) / 1024;
    expect(added).toBeGreaterThanOrEqual(500);
    expect(added).toBeLessThan(600);
  });
  it("a server whose containers directory is not there is not measured", () => {
    expect(parseLogsUsage(run("/nowhere"))).toBeNull();
    expect(parseLogsUsage("sh: awk: not found\nTUGRA_LOGS kb=\n")).toBeNull();
  });
});
