import { utimesSync } from "node:fs";
import { join } from "node:path";
import { dumpDbToStdout, buildBackupScript, buildDumpUploadScript } from "../backups/backup-script";
import { LOCAL_DEST } from "../backups/destination";
import { makeLab, type Lab } from "../backups/testing/db-lab";
import { parseXferBytes, stallReason, watchTransferBytes, xferProgressScript } from "./db-transfer-progress";
import type { DbSpec } from "../databases/database-script";

/**
 * Row 15 of the move matrix, run for real: a dump that keeps moving runs as long as it takes, a dump that stops moving is stopped and says
 * why, and the byte count the pipe keeps is what the move shows. The fake `mariadb-dump` prints in bursts so the real byte-counting stage and
 * its watcher (backup-script.ts) are what is under test, not a mock of them.
 */
const CREDS = { username: "app", password: "app-secret-pw", database: "appdb" };
let lab: Lab;
beforeEach(() => (lab = makeLab()));
afterEach(() => lab.cleanup());

const dumpScript = (stallSec: number) => buildDumpUploadScript(dumpDbToStdout("MARIADB", "tugra_db_src1", CREDS), "src1", "t.sql.gz", LOCAL_DEST, null, { stallSec, pollSec: 1 });

describe("a big dump over a slow link (row 15)", () => {
  it("a dump that keeps moving finishes, however long it runs past the stall limit", () => {
    lab.bin("mariadb-dump", `for i in 1 2 3 4 5 6; do head -c 140000 /dev/zero; sleep 1; done`);
    const t0 = Date.now();
    const r = lab.run(dumpScript(3));
    expect(r.stderr).not.toContain("TUGRA_STALLED");
    expect(r.status).toBe(0);
    expect((Date.now() - t0) / 1000).toBeGreaterThan(5); // longer than the stall limit: no fixed total timeout
  });

  it("a dump that stops moving is stopped after the stall limit, fails, and its reason reads as one", () => {
    // data moves for more than a second (GNU dd reports its count once a second, so a burst shorter than that is judged by the first-byte
    // budget instead), then nothing more comes
    lab.bin("mariadb-dump", `head -c 70000 /dev/zero; sleep 2; head -c 70000 /dev/zero; sleep 90`);
    const t0 = Date.now();
    const r = lab.run(dumpScript(3));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_STALLED: no data moved for 3s");
    expect((Date.now() - t0) / 1000).toBeLessThan(55); // stopped by the watcher: the lab itself ends a run at 60 s, the dump at 90 s
    expect(stallReason(r.stderr)).toBe("stalled, no data moved for 3s");
  });

  it("the scheduled backup of every engine carries the watcher and the byte count (900 s without a byte)", () => {
    const s = buildBackupScript({ id: "src1", engine: "MARIADB", image: "mariadb:11", port: 3306, hostPort: null, credentials: CREDS } as DbSpec, "t.sql.gz", LOCAL_DEST);
    expect(s).toContain("no data moved for 900s");
    expect(s).toContain('$TUGRA_XFER 2>>"$__xf"');
    expect(s).toContain("/tmp/tugra-xfer.src1.t.sql.gz.");
  });
});

describe("the byte count", () => {
  it("reads the last number the counting stage printed, from the newest file of the database's transfer", () => {
    lab.write("xfer.src1.old.sql.gz.progress", "100 bytes (100 B) copied\r\n");
    utimesSync(join(lab.dir, "xfer.src1.old.sql.gz.progress"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000)); // an earlier transfer: older
    lab.write("xfer.src1.t.sql.gz.progress", "65536 bytes (66 kB, 64 KiB) copied, 1 s, 66 kB/s\r131072 bytes (131 kB, 128 KiB) copied, 2 s, 66 kB/s\r2362368 bytes (2.4 MB, 2.3 MiB) copied, 3 s, 78 kB/s\r");
    const r = lab.run(xferProgressScript("src1"), {});
    expect(parseXferBytes(r.stdout)).toBe(2362368);
  });

  it("another database's transfer is not read; no transfer prints nothing", () => {
    lab.write("xfer.other.t.sql.gz.progress", "999 bytes copied\r");
    expect(lab.run(xferProgressScript("src1")).stdout).toBe("");
    expect(parseXferBytes("")).toBeNull();
  });

  it("an id with an odd character is read under the same name the pipe wrote it under", () => {
    lab.write("xfer.a_b.t.progress", "42 bytes copied\r");
    expect(parseXferBytes(lab.run(xferProgressScript("a/b")).stdout)).toBe(42);
  });

  it("a real dump leaves a count the reader finds while it runs, under the name the pipe wrote it", () => {
    lab.bin("mariadb-dump", `for i in 1 2 3 4 5; do head -c 200000 /dev/zero; sleep 1; done`);
    const r = lab.run(["( " + dumpScript(30) + " ) >/dev/null 2>&1 &", "sleep 3", xferProgressScript("src1"), "wait"].join("\n"));
    const bytes = parseXferBytes(r.stdout);
    expect(bytes).not.toBeNull();
    expect(bytes!).toBeGreaterThan(0);
    expect(bytes!).toBeLessThanOrEqual(1_000_000);
  });
});

describe("watchTransferBytes", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const answers = (...a: Array<string | Error>) => {
    const queue = [...a];
    return jest.fn(async () => {
      const next = queue.shift() ?? "";
      if (next instanceof Error) throw next;
      return { exitCode: 0, output: next };
    });
  };

  it("hands over each new byte count, once, and skips a read that failed or answered nothing", async () => {
    const sendCommand = answers("TUGRA_XFER_BYTES 100\n", "TUGRA_XFER_BYTES 100\n", new Error("agent offline"), "", "TUGRA_XFER_BYTES 250\n");
    const seen: number[] = [];
    const stop = watchTransferBytes({ sendCommand } as never, "s1", "src1", (n) => void seen.push(n), 1000);
    for (let i = 0; i < 5; i++) await jest.advanceTimersByTimeAsync(1000);
    stop();
    expect(seen).toEqual([100, 250]);
    expect(sendCommand).toHaveBeenCalledWith("s1", expect.stringContaining("tugra-xfer.src1."), "backup", 15_000);
  });

  it("stops reading once stopped", async () => {
    const sendCommand = answers("TUGRA_XFER_BYTES 1\n", "TUGRA_XFER_BYTES 2\n");
    const stop = watchTransferBytes({ sendCommand } as never, "s1", "src1", () => undefined, 1000);
    await jest.advanceTimersByTimeAsync(1000);
    stop();
    await jest.advanceTimersByTimeAsync(5000);
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });
});

describe("stallReason", () => {
  it("names the stall, nothing else", () => {
    expect(stallReason("mariadb-dump: error\nTUGRA_STALLED: no data moved for 900s\nTerminated")).toBe("stalled, no data moved for 900s");
    expect(stallReason("mc: <ERROR> connection reset")).toBeNull();
    expect(stallReason(null)).toBeNull();
  });
});
