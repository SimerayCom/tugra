import { buildDatabaseRunScript, type DbSpec } from "../databases/database-script";
import {
  binlogClosedObjects,
  binlogExitHint,
  binlogGcCandidates,
  binlogIntervals,
  buildBinlogApplyScript,
  buildBinlogBaseScript,
  buildBinlogCloseScript,
  buildBinlogListScript,
  buildBinlogPreflightScript,
  buildBinlogShipScript,
  buildBinlogVerifyScript,
  isClusterImage,
  nextBinlogName,
  parseBinlogAnchor,
  parseBinlogVerify,
  pickBinlogBase,
} from "./binlog";
import { type DestinationSpec } from "./destination";

const PW = "s3cr3tPassw0rd";
const spec: DbSpec = { id: "db1", engine: "MYSQL", image: "mysql:8", port: 3306, credentials: { username: "app", password: PW, database: "shop" } };
const local: DestinationSpec = { type: "LOCAL", encryption: { enabled: false, key: "" } };
const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 10, m, 0));
const file = (n: number, m = 0) => `binlog.${String(n).padStart(6, "0")}.${at(m).getTime() / 1000}`;
const obj = (n: number, m: number) => ({ name: file(n, m), size: 100, mtime: at(m) });
const base = (id: string, file: string, from: number, to: number) => ({ id, createdAt: at(from), completedAt: at(to), startLsn: `${file}:157`, timeline: 1 });

describe("run script", () => {
  it("adds the binary log arguments only when PITR is on", () => {
    for (const engine of ["MYSQL", "MARIADB"] as const) {
      const off = buildDatabaseRunScript({ ...spec, engine });
      expect(off).not.toContain("--log-bin");
      expect(buildDatabaseRunScript({ ...spec, engine, pitr: false })).toBe(off);
      const on = buildDatabaseRunScript({ ...spec, engine, pitr: true });
      expect(on).toContain("--server-id=1 --log-bin=binlog --binlog-format=ROW");
      expect(on).not.toContain("/etc/tugra/wal");
    }
  });
});

describe("binary log scripts", () => {
  it("never carry the password: the client reads it from the container's environment", () => {
    const scripts = [
      buildBinlogPreflightScript(spec),
      buildBinlogVerifyScript(spec),
      buildBinlogListScript(spec, { flushAbove: null }),
      buildBinlogShipScript(spec, [file(1)], local),
      buildBinlogCloseScript(spec),
      buildBinlogBaseScript(spec, "t.basebackup.sql.gz", local),
      buildBinlogApplyScript({ target: spec, srcId: "db0", baseFilename: "t.basebackup.sql.gz", dest: local, files: [file(2)], position: 157, targetTime: at(5) }),
    ];
    for (const s of scripts) expect(s).not.toContain(PW);
  });

  it("is refused while another server or program reads the binary log, since stored files are purged", () => {
    expect(buildBinlogPreflightScript(spec)).toContain("Binlog Dump%");
    expect(buildBinlogPreflightScript(spec)).toContain("exit 49");
    expect(binlogExitHint(49)).toContain("reading this database's binary log");
  });

  it("purges a file from the server only after its upload, and refuses a name that is not a binary log", () => {
    const s = buildBinlogShipScript(spec, [file(1)], local);
    expect(s).toContain(`TUGRA_WAL_OK ${file(1)}`);
    expect(s).toContain("PURGE BINARY LOGS TO");
    expect(s).toContain("binlog.000002");
    expect(s.indexOf("cat /var/lib/mysql/binlog.000001")).toBeLessThan(s.indexOf("PURGE BINARY LOGS"));
    expect(() => buildBinlogShipScript(spec, ["binlog.000001; rm -rf /"], local)).toThrow();
    expect(() => buildBinlogShipScript(spec, ["binlog.000001"], local)).toThrow(); // without its close time
  });

  it("never uploads a file the server no longer has, and removes what a failed S3 upload left", () => {
    const s = buildBinlogShipScript(spec, [file(1)], local);
    expect(s.indexOf("test -f /var/lib/mysql/binlog.000001")).toBeLessThan(s.indexOf("cat /var/lib/mysql/binlog.000001"));
    expect(s).not.toContain('if [ "$rc" -ne 0 ]');
    const s3: DestinationSpec = { type: "S3", encryption: { enabled: false, key: "" }, s3: { endpoint: "https://s3.example.com", region: "eu", bucket: "b", accessKey: "k", secretKey: "s", prefix: "" } };
    expect(buildBinlogShipScript(spec, [file(1)], s3)).toContain('if [ "$rc" -ne 0 ]');
  });

  it("flushes on the list only when asked", () => {
    expect(buildBinlogListScript(spec, null)).not.toContain("FLUSH BINARY LOGS");
    expect(buildBinlogListScript(spec, { flushAbove: 157 })).toContain("-gt 157");
  });

  it("lists each closed file with the time it was closed, and takes that time over the upload time", () => {
    expect(buildBinlogListScript(spec, null)).toContain("stat -c %Y");
    const uploaded = { name: file(2, 5), size: 1, mtime: at(50) };
    expect(binlogClosedObjects([uploaded])).toEqual([{ ...uploaded, mtime: at(5) }]);
  });

  it("records the position with whichever option the dump client knows", () => {
    const s = buildBinlogBaseScript(spec, "t.basebackup.sql.gz", local);
    expect(s).toContain("--source-data=2");
    expect(s).toContain("--master-data=2");
    expect(s).toContain("--single-transaction");
    expect(parseBinlogAnchor("-- CHANGE MASTER TO MASTER_LOG_FILE='binlog.000003', MASTER_LOG_POS=157;")).toBe("binlog.000003:157");
    expect(parseBinlogAnchor("-- CHANGE REPLICATION SOURCE TO SOURCE_LOG_FILE='binlog.000004', SOURCE_LOG_POS=900;")).toBe("binlog.000004:900");
    expect(parseBinlogAnchor("nothing")).toBeNull();
  });

  it("replays from the recorded position up to the target in UTC", () => {
    const s = buildBinlogApplyScript({ target: spec, srcId: "db0", baseFilename: "b.sql.gz", dest: local, files: [file(2), file(3)], position: 157, targetTime: at(5) });
    expect(s).toContain("--start-position=157");
    expect(s).toContain("2026-12-01 10:05:00");
    expect(s).toContain("TZ=UTC");
    expect(s).toContain("tugra-pitr-failed");
    // events stay off until the replay is in
    expect(s.indexOf("event_scheduler = OFF")).toBeLessThan(s.indexOf("--binary-mode"));
    expect(s.indexOf("--start-position")).toBeLessThan(s.indexOf("event_scheduler = ON"));
  });

  it("reads the verify line", () => {
    expect(parseBinlogVerify("TUGRA_BINLOG_VERIFY ok file=binlog.000007")).toEqual({ wal: "binlog.000007" });
    expect(parseBinlogVerify("error")).toBeNull();
  });
});

describe("window and retention", () => {
  it("stops at a missing file, so a time past the gap is refused", () => {
    const picks = binlogIntervals([base("b1", "binlog.000002", 0, 1)], [obj(2, 5), obj(3, 10), obj(5, 20)], 100);
    expect(picks[0].run.map((o) => o.name)).toEqual([file(2, 5), file(3, 10)]);
    expect(pickBinlogBase(picks, at(8))?.base.id).toBe("b1");
    expect(pickBinlogBase(picks, at(15))).toBeNull();
  });

  it("is empty when the recorded file itself is missing", () => {
    expect(binlogIntervals([base("b1", "binlog.000002", 0, 1)], [obj(3, 10)], 100)).toEqual([]);
  });

  it("does not continue into files left from an earlier numbering", () => {
    const picks = binlogIntervals([base("b1", "binlog.000002", 30, 31)], [obj(2, 40), obj(3, 10)], 100);
    expect(picks[0].run.map((o) => o.name)).toEqual([file(2, 40)]);
  });

  it("deletes only files before the oldest kept base, and nothing when an anchor is unknown", () => {
    const objects = [obj(1, 1), obj(2, 2), obj(3, 3), obj(4, 4)];
    expect(binlogGcCandidates(objects, ["binlog.000004:157", "binlog.000003:157"])).toEqual([file(1, 1), file(2, 2)]);
    expect(binlogGcCandidates(objects, ["binlog.000004:157", null])).toBeNull();
  });

  it("counts past six digits, and tells a cluster image", () => {
    expect(nextBinlogName("binlog.999999")).toBe("binlog.1000000");
    expect(isClusterImage("bitnami/mariadb-galera:11")).toBe(true);
    expect(isClusterImage("mariadb:11")).toBe(false);
  });
});
