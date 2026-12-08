import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { XFER_DEAD_CHECKS, XFER_FIRST_BYTE_SEC, XFER_STALL_SEC, XFER_TAIL_SEC, buildBackupScript, buildDumpUploadScript, buildRestoreScript, stallWatchLines, type StallWatchOpts } from "./backup-script";
import { LOCAL_DEST } from "./destination";

/**
 * A transfer can be stuck in three places the "no byte for N seconds while a counting stage runs" rule cannot see, and each has its own budget:
 * before its first byte, after its last byte on a backup (the upload finishing), and after its last byte on a restore (the index builds, which are
 * legitimately long: kept while the restore is provably alive).
 */
describe("the stall watcher's phase budgets", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "stall-bud-"));
    mkdirSync(join(dir, "bin"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (body: string[], opts: StallWatchOpts, extraPath = false) => {
    const file = join(dir, "x.progress");
    const script = [...stallWatchLines(file, 900, 1, opts), "set -e", "set -o pipefail", ...body.map((l) => l.replaceAll("$FILE", `'${file}'`).replaceAll("$DIR", dir)), "echo DONE"].join("\n");
    const t0 = Date.now();
    const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${extraPath ? join(dir, "bin") + ":" : ""}${process.env.PATH}` } });
    return { ...r, secs: (Date.now() - t0) / 1000 };
  };
  const bytes = `head -c 140000 /dev/zero | $TUGRA_XFER 2>>$FILE > /dev/null`;

  describe("before the first byte", () => {
    it("a run that never moves a byte (a step stuck before the transfer starts) is stopped at the first-byte budget, with the reason", () => {
      const r = run([`sleep 40`], { firstByteSec: 3 });
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain("DONE");
      expect(r.stderr).toContain("TUGRA_STALLED: no byte was moved within 3s of the start");
      expect(r.secs).toBeLessThan(25);
    });

    it("a run whose first byte arrives within the budget is not touched by it, however long it goes on", () => {
      const r = run([`sleep 1`, bytes, `sleep 6`], { firstByteSec: 4 });
      expect(r.stderr).not.toContain("TUGRA_STALLED");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("DONE");
    });
  });

  describe("after the last byte of a BACKUP", () => {
    it("an upload that does not finish within the tail budget is stopped, with the reason", () => {
      const r = run([bytes, `sleep 40`], { firstByteSec: 60, tailSec: 3 });
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain("DONE");
      expect(r.stderr).toContain("TUGRA_STALLED: the transfer did not finish within 3s of its last byte");
      expect(r.secs).toBeLessThan(25);
    });

    it("an upload that finishes inside the tail budget passes", () => {
      const r = run([bytes, `sleep 2`], { firstByteSec: 60, tailSec: 8 });
      expect(r.stderr).not.toContain("TUGRA_STALLED");
      expect(r.status).toBe(0);
    });

    it("a cluster's next database restarts the tail: only a quiet gap counts, not the whole run", () => {
      const r = run([bytes, `sleep 2`, bytes, `sleep 2`, bytes, `sleep 2`], { firstByteSec: 60, tailSec: 4 });
      expect(r.stderr).not.toContain("TUGRA_STALLED");
      expect(r.status).toBe(0);
    });
  });

  describe("after the last byte of a RESTORE", () => {
    it("an index build that is provably alive (a non-idle backend answers) keeps running for as long as it needs", () => {
      writeFileSync(join(dir, "alive"), "");
      const r = run([bytes, `sleep 9`], { firstByteSec: 60, restore: { alive: `test -f ${dir}/alive`, checks: 3 } });
      expect(r.stderr).not.toContain("TUGRA_STALLED");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("DONE");
      expect(r.secs).toBeGreaterThan(8);
    });

    it("…and so does one whose client process (`docker exec`) is still running, with no backend answer at all", () => {
      symlinkSync(spawnSync("which", ["sleep"], { encoding: "utf8" }).stdout.trim(), join(dir, "bin", "docker")); // a real binary that is called docker
      const r = run([bytes, `docker 9`], { firstByteSec: 60, restore: { alive: null, checks: 3 } }, true);
      expect(r.stderr).not.toContain("TUGRA_STALLED");
      expect(r.status).toBe(0);
      expect(r.secs).toBeGreaterThan(8);
    });

    it("a restore that shows no sign of life for N checks in a row is stopped, with the reason", () => {
      const r = run([bytes, `sleep 40`], { firstByteSec: 60, restore: { alive: `false`, checks: 3 } });
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain("DONE");
      expect(r.stderr).toContain("TUGRA_STALLED: the restore shows no sign of life after its last byte (3 checks)");
      expect(r.secs).toBeLessThan(25);
    });

    it("a restore that dies half way through its quiet phase is caught once the evidence is gone", () => {
      writeFileSync(join(dir, "alive"), "");
      const r = run([bytes, `( sleep 3; rm -f $DIR/alive ) & sleep 40`], { firstByteSec: 60, restore: { alive: `test -f ${dir}/alive`, checks: 3 } });
      expect(r.stderr).toContain("TUGRA_STALLED: the restore shows no sign of life");
      expect(r.secs).toBeGreaterThan(5);
      expect(existsSync(join(dir, "alive"))).toBe(false);
    });
  });

  describe("what the generated scripts carry", () => {
    it("a scheduled dump carries the first-byte and tail budgets", () => {
      const s = buildDumpUploadScript("DUMP", "db1", "f.gz", LOCAL_DEST, null, { stallSec: XFER_STALL_SEC });
      expect(s).toContain(`-ge ${XFER_FIRST_BYTE_SEC} ]`);
      expect(s).toContain(`did not finish within ${XFER_TAIL_SEC}s of its last byte`);
      expect(XFER_FIRST_BYTE_SEC).toBe(1800);
      expect(XFER_TAIL_SEC).toBe(1800);
    });

    it("a Postgres restore carries the first-byte budget and asks the target's pg_stat_activity for signs of life; a restore has no tail budget", () => {
      const pg = { id: "dst", engine: "POSTGRES", image: "postgres:16", port: 5432, credentials: { username: "tugra", password: "pw", database: "app" } } as never;
      const s = buildRestoreScript(pg, "f.dump.gz", LOCAL_DEST, "src");
      expect(s).toContain(`-ge ${XFER_FIRST_BYTE_SEC} ]`);
      expect(s).toContain("from pg_stat_activity where state =");
      expect(s).toContain(`(${XFER_DEAD_CHECKS} checks)`);
      expect(s).not.toContain("did not finish within");
    });

    it("a Postgres backup's cluster restore script and its dump script share the same watcher shape", () => {
      const pg = { id: "db1", engine: "POSTGRES", image: "postgres:16", port: 5432, credentials: { username: "tugra", password: "pw", database: "app" } } as never;
      expect(buildBackupScript(pg, "f.dump.gz", LOCAL_DEST)).toContain("TUGRA_STALLED");
    });
  });

  describe("a watcher that cannot see, and a watcher that gives up", () => {
    const which = (n: string) => spawnSync("which", [n], { encoding: "utf8" }).stdout.trim();
    const scriptOf = (body: string[], opts: StallWatchOpts) => {
      const file = join(dir, "x.progress");
      return [...stallWatchLines(file, 900, 1, opts), "set -e", "set -o pipefail", ...body, "echo DONE"].join("\n");
    };

    it("without pgrep/ps (procps) the script stops before it starts anything, and says what is missing", () => {
      // a PATH that holds the tools a script needs up to that point, and no pgrep, no ps
      for (const n of ["dd", "sleep", "cat", "tr", "grep", "tail", "wc", "sed", "head", "rm"]) symlinkSync(which(n), join(dir, "bin", n));
      const r = spawnSync(which("bash"), ["-s"], { input: scriptOf([`touch ${dir}/started`], { firstByteSec: 60 }), encoding: "utf8", timeout: 30_000, env: { PATH: join(dir, "bin") } });
      expect(r.status).toBe(6);
      expect(r.stderr).toContain("pgrep and ps (procps) are not installed");
      expect(r.stdout).not.toContain("DONE");
      expect(existsSync(join(dir, "started"))).toBe(false);
    });

    it("a watchdog that gives up ends the script non-zero even when it cannot find a single process to stop", () => {
      // a pgrep that sees nothing: no children to stop, no counter to find
      writeFileSync(join(dir, "bin", "pgrep"), "#!/bin/bash\nexit 1\n");
      chmodSync(join(dir, "bin", "pgrep"), 0o755);
      const t0 = Date.now();
      const r = spawnSync("bash", ["-s"], { input: scriptOf([`sleep 18`], { firstByteSec: 3 }), encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` } });
      expect(r.stderr).toContain("TUGRA_STALLED: no byte was moved within 3s of the start");
      expect(r.stdout).not.toContain("DONE"); // the run did not go on as if nothing happened
      expect(r.status ?? 137).not.toBe(0);
      expect((Date.now() - t0) / 1000).toBeLessThan(40);
    });

    it("…and a watchdog that can stop the children ends the script with 124, not 0", () => {
      const r = spawnSync("bash", ["-s"], { input: scriptOf([`sleep 40`], { firstByteSec: 3 }), encoding: "utf8", timeout: 60_000 });
      expect(r.stderr).toContain("TUGRA_STALLED");
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain("DONE");
    });
  });
});
