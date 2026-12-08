import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseBackupFilename, baseNs, baseSlotLines, baseSlotName, basebackupProducer, basebackupPrelude, buildBaseBackupScript, parseBaseMeta } from "./base-backup-script";
import { LOCAL_DEST, type DestinationSpec } from "./destination";
import { resolveImage, enginePort, type DbSpec } from "../databases/database-script";

function pgSpec(): DbSpec {
  return {
    id: "db1",
    engine: "POSTGRES",
    image: resolveImage("POSTGRES"),
    port: enginePort("POSTGRES"),
    hostPort: null,
    credentials: { username: "tugra", password: "pw", database: "appdb" },
  };
}

const s3Dest: DestinationSpec = {
  type: "S3",
  s3: { bucket: "my-bucket", region: "us-east-1", endpoint: "s3.amazonaws.com", accessKey: "AK", secretKey: "SK", prefix: "tugra" },
  encryption: { enabled: false, key: "" },
};
const s3Encrypted: DestinationSpec = { ...s3Dest, encryption: { enabled: true, key: "secretpass" } };

describe("base-backup-script", () => {
  describe("baseBackupFilename / baseNs", () => {
    it("is <ts>.basebackup.tar.gz, +.gpg when encrypted, and never contains .dump", () => {
      expect(baseBackupFilename("2026-11-14T10-00-00", LOCAL_DEST)).toBe("2026-11-14T10-00-00.basebackup.tar.gz");
      expect(baseBackupFilename("t", s3Encrypted)).toBe("t.basebackup.tar.gz.gpg");
      expect(baseBackupFilename("t", LOCAL_DEST)).not.toContain(".dump");
    });
    it("namespaces physical bases under <dbId>/base", () => {
      expect(baseNs("db1")).toBe("db1/base");
    });
  });

  describe("basebackupProducer", () => {
    const cmd = basebackupProducer("tugra_db_db1", { username: "tugra", password: "pw", database: "appdb" }, "tugra-db1-ts");
    it("runs pg_basebackup in the container as a single self-contained tar to stdout", () => {
      expect(cmd).toContain("docker exec -e PGPASSWORD='pw' tugra_db_db1 pg_basebackup");
      expect(cmd).toContain("-U 'tugra'");
      expect(cmd).toContain("-D -");
      expect(cmd).toContain("-Ft");
      expect(cmd).toContain("-X fetch"); // the only WAL mode valid with tar-to-stdout
      expect(cmd).not.toContain("-X stream");
      expect(cmd).toContain("-c fast"); // immediate checkpoint
      expect(cmd).toContain("-w"); // never prompt
      expect(cmd).toContain("-v"); // metadata on stderr
      expect(cmd).toContain("-l 'tugra-db1-ts'");
      expect(cmd).not.toContain(" -h "); // local socket
    });
    it("shell-escapes a quote-bearing password/username", () => {
      const c = basebackupProducer("c", { username: "o'brien", password: "p'w", database: "d" }, "l");
      expect(c).toContain("PGPASSWORD='p'\\''w'");
      expect(c).toContain("-U 'o'\\''brien'");
    });
  });

  describe("basebackupPrelude", () => {
    const creds = { username: "tugra", password: "pw", database: "appdb" };
    it("waits for readiness and preflights the binary, wal_level and tablespaces with distinct exit codes", () => {
      const p = basebackupPrelude("tugra_db_db1", creds, { local: false });
      expect(p).toContain("SELECT 1"); // readiness poll
      expect(p).toContain("command -v pg_basebackup");
      expect(p).toContain("exit 6");
      expect(p).toContain("wal_level"); // SHOW/read wal_level (SQL is single-quote-escaped inside sh -c)
      expect(p).toContain("exit 4"); // wal_level=minimal
      expect(p).toContain("pg_tablespace");
      expect(p).toContain("exit 7"); // extra tablespaces
    });
    it("adds a LOCAL-only disk-headroom guard (exit 5), absent for S3, that cannot abort the run", () => {
      const local = basebackupPrelude("c", creds, { local: true });
      const remote = basebackupPrelude("c", creds, { local: false });
      expect(local).toContain("df -Pk /etc/tugra/backups"); // POSIX-portable (not GNU -B1)
      expect(local).toContain("mkdir -p /etc/tugra/backups"); // the dir may not exist on a first LOCAL backup
      expect(local).toContain("|| true"); // best-effort: a df quirk must never abort under set -e/pipefail
      expect(local).toContain("exit 5");
      expect(local).not.toContain("-B1"); // the GNU-only flag is gone
      expect(remote).not.toContain("df -P");
      expect(remote).not.toContain("exit 5");
    });
  });

  describe("buildBaseBackupScript", () => {
    it("LOCAL: preflight → pg_basebackup | gzip > /etc/tugra/backups/db1/base/<f>, size marker LAST (read by stat), no mc, no gpg", () => {
      const s = buildBaseBackupScript(pgSpec(), "t.basebackup.tar.gz", LOCAL_DEST, "ts");
      expect(s).toContain("set -o pipefail");
      expect(s).toContain("pg_basebackup");
      expect(s).toContain("mkdir -p /etc/tugra/backups/db1/base");
      expect(s).toContain("| gzip > /etc/tugra/backups/db1/base/t.basebackup.tar.gz");
      expect(s.trim().split("\n").slice(-3).join("\n")).toContain("stat -c %s '/etc/tugra/backups/db1/base/t.basebackup.tar.gz'");
      expect(s.trim().split("\n").pop()).toContain("TUGRA_BACKUP_SIZE=%s");
      expect(s).not.toContain("mc pipe");
      expect(s).not.toContain("gpg");
    });
    it("S3: streams via mc --quiet pipe to <bucket>/tugra/db1/base/<f> inside bash -o pipefail, size marker LAST (read from mc stat)", () => {
      const s = buildBaseBackupScript(pgSpec(), "t.basebackup.tar.gz", s3Dest, "ts");
      expect(s).toContain("bash -o pipefail -c");
      expect(s).toContain("mc --quiet pipe tdest/my-bucket/tugra/db1/base/t.basebackup.tar.gz");
      expect(s.trim().split("\n").slice(-3).join("\n")).toContain("mc stat --json tdest/my-bucket/tugra/db1/base/t.basebackup.tar.gz");
      expect(s.trim().split("\n").pop()).toContain("TUGRA_BACKUP_SIZE=%s");
    });
    it("encrypted S3: gpg comes AFTER gzip in the pipe", () => {
      const s = buildBaseBackupScript(pgSpec(), "t.basebackup.tar.gz.gpg", s3Encrypted, "ts");
      expect(s).toMatch(/gzip \| gpg .*--symmetric --cipher-algo AES256/);
    });
  });

  describe("parseBaseMeta", () => {
    it("parses the -v start LSN + timeline, nulls on a miss", () => {
      const out = "TUGRA_BASE_SEGSIZE 16MB\npg_basebackup: initiating base backup, waiting for checkpoint to complete\npg_basebackup: write-ahead log start point: 0/2000028 on timeline 1\n12345";
      expect(parseBaseMeta(out)).toEqual({ startLsn: "0/2000028", timeline: 1, walSegmentSize: "16MB" });
      expect(parseBaseMeta("no metadata here\n999")).toEqual({ startLsn: null, timeline: null, walSegmentSize: null });
      // start point without an explicit timeline → LSN captured, timeline null
      expect(parseBaseMeta("write-ahead log start point: 1/ABC\n5")).toEqual({ startLsn: "1/ABC", timeline: null, walSegmentSize: null });
      expect(parseBaseMeta("TUGRA_BASE_SEGSIZE 64MB\nwrite-ahead log start point: 1/ABC on timeline 1\n5").walSegmentSize).toBe("64MB");
    });

    it("the prelude reports the WAL segment size (the hub drops the anchor for anything but 16MB)", () => {
      const s = buildBaseBackupScript(pgSpec(), "t.basebackup.tar.gz", { type: "LOCAL", encryption: { enabled: false, key: "" } }, "ts");
      expect(s).toContain("wal_segment_size");
      expect(s).toContain('echo "TUGRA_BASE_SEGSIZE $SEG"');
    });
  });
});

describe("WAL slot around the base backup", () => {
  // a stand-in docker that records every call; psql fails when the SQL creates a slot and SLOT_FAIL is set
  const run = (body: string, env: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "tugra-slot-"));
    const log = join(dir, "calls.log");
    writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$*" >> ${log}\ncase "$*" in *pg_create_physical_replication_slot*) [ -n "$SLOT_FAIL" ] && exit 1;; esac\nexit 0\n`);
    chmodSync(join(dir, "docker"), 0o755);
    let out = "";
    let code = 0;
    try {
      out = execFileSync("bash", ["-c", body], { env: { ...process.env, ...env, PATH: `${dir}:${process.env.PATH}` }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      code = (e as { status: number }).status;
      out = String((e as { stdout?: string }).stdout ?? "");
    }
    return { out, code, calls: readFileSync(log, "utf8").trim().split("\n") };
  };
  const creds = { username: "u", password: "p'w", database: "app" };

  it("names one slot per database within postgres' limits", () => {
    expect(baseSlotName("cmx59gk494n8xo801a7f593fk")).toBe("tugra_base_cmx59gk494n8xo801a7f593fk");
    expect(baseSlotName("A-b".repeat(40))).toMatch(/^[a-z0-9_]{1,63}$/);
  });

  it("drops a stale slot, holds a new one before the copy, and drops it when the script ends, even on failure", () => {
    const lines = baseSlotLines("tugra_db_x", creds, "x");
    const r = run(["set -e", ...lines, "docker exec tugra_db_x pg_basebackup", "exit 3"].join("\n"));
    expect(r.code).toBe(3);
    expect(r.out).toContain("TUGRA_BASE_SLOT tugra_base_x");
    const at = (re: RegExp) => r.calls.findIndex((c) => re.test(c));
    expect(at(/pg_drop_replication_slot/)).toBe(0); // stale slot first
    expect(at(/pg_create_physical_replication_slot\('tugra_base_x', true\)/)).toBe(1);
    expect(at(/pg_basebackup/)).toBe(2);
    expect(r.calls[3]).toMatch(/pg_drop_replication_slot.*tugra_base_x.*NOT active/); // the exit trap
    expect(r.calls).toHaveLength(4);
  });

  it("runs the copy without a slot (and says so) when the database cannot take one", () => {
    const lines = baseSlotLines("tugra_db_x", creds, "x");
    const r = run(["set -e", ...lines, "docker exec tugra_db_x pg_basebackup"].join("\n"), { SLOT_FAIL: "1" });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("TUGRA_BASE_SLOT");
    expect(r.calls.filter((c) => /pg_drop_replication_slot/.test(c))).toHaveLength(1); // only the stale-slot sweep, no trap
  });

  it("the full script holds the slot after the preflight and before pg_basebackup", () => {
    const s = buildBaseBackupScript(pgSpec(), "t.basebackup.tar.gz", LOCAL_DEST, "ts");
    const create = s.indexOf("pg_create_physical_replication_slot");
    expect(create).toBeGreaterThan(s.indexOf("TUGRA_BASE_SEGSIZE"));
    expect(create).toBeLessThan(s.indexOf("pg_basebackup -U"));
    expect(s.match(/trap /g)).toHaveLength(1); // nothing later replaces the drop trap
    execFileSync("bash", ["-n", "-c", s]); // still valid shell
  });
});
