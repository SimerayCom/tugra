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

  // `pre` runs BEFORE the watcher starts (it is a background subshell: only what exists by then is inherited), e.g. a clock of the test's own
  const run = (body: string[], opts: StallWatchOpts, extraPath = false, pre: string[] = []) => {
    const file = join(dir, "x.progress");
    const script = [`__run=t-run-1`, ...pre, ...stallWatchLines(file, 900, 1, opts), "set -e", "set -o pipefail", ...body.map((l) => l.replaceAll("$FILE", `'${file}'`).replaceAll("$DIR", dir)), "echo DONE"].join("\n");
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
    // the probe of a PostgreSQL restore prints `<active> <lock-waiting> <wait event>` for the run's own sessions; here a file stands in for the database
    const probeFile = (text: string) => writeFileSync(join(dir, "probe"), `${text}\n`);
    const probe = () => `cat ${dir}/probe`;
    const client = (secs: number, run = "t-run-1") => `bash -c 'sleep ${secs}; true' TUGRA_RUN=${run} >/dev/null 2>&1`;

    it("an index build that is provably alive (an active session of the run, not waiting on a lock) keeps running for as long as it needs", () => {
      probeFile("1 0 -");
      const r = run([bytes, `sleep 9`], { firstByteSec: 60, restore: { probe: probe(), checks: 3, lockSec: 3 } });
      expect(r.stderr).not.toContain("TUGRA_STALLED");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("DONE");
      expect(r.secs).toBeGreaterThan(8);
    });

    it("a restore that is blocked on a lock is stopped once the lock budget runs out, naming the lock, although its client process is alive", () => {
      probeFile("0 1 transactionid");
      const r = run([bytes, client(40)], { firstByteSec: 60, restore: { probe: probe(), checks: 3, lockSec: 4 } });
      expect(r.stderr).toContain("TUGRA_STALLED: the restore has been waiting on a lock (wait event: transactionid) for 4s");
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain("DONE");
      expect(r.secs).toBeLessThan(25);
    });

    it("a lock wait that clears inside its budget is not stopped", () => {
      probeFile("0 1 relation");
      const r = run([bytes, `( sleep 3; echo "1 0 -" > $DIR/probe ) & sleep 9`], { firstByteSec: 60, restore: { probe: probe(), checks: 3, lockSec: 6 } });
      expect(r.stderr).not.toContain("TUGRA_STALLED");
      expect(r.status).toBe(0);
    });

    it("a healthy restore is not killed after its last byte while its client is alive: quiet probes (no active session, or a probe that fails) do not stop it", () => {
      probeFile("0 0 -");
      const quiet = run([bytes, client(9)], { firstByteSec: 60, restore: { probe: probe(), checks: 3 } });
      expect(quiet.stderr).not.toContain("TUGRA_STALLED");
      expect(quiet.status).toBe(0);
      expect(quiet.secs).toBeGreaterThan(8);
      // a probe that fails outright (a hung or refused call prints nothing) says nothing about the restore
      const failing = run([bytes, client(9)], { firstByteSec: 60, restore: { probe: `false`, checks: 3 } });
      expect(failing.stderr).not.toContain("TUGRA_STALLED");
      expect(failing.status).toBe(0);
    });

    it("…but once the client is gone and the database shows no work either, N checks in a row stop it", () => {
      probeFile("0 0 -");
      const r = run([bytes, `( ${client(2)} ) ; sleep 40`], { firstByteSec: 60, restore: { probe: probe(), checks: 3 } });
      expect(r.stderr).toContain("TUGRA_STALLED: the restore shows no sign of life after its last byte (3 checks)");
      expect(r.status).not.toBe(0);
    });

    it("an engine without a session probe is kept by its live client for as long as the client lives: no time cap ends it", () => {
      const ok = run([bytes, client(12)], { firstByteSec: 60, restore: { probe: null, checks: 3 } });
      expect(ok.stderr).not.toContain("TUGRA_STALLED");
      expect(ok.status).toBe(0);
      expect(ok.secs).toBeGreaterThan(11);
    });

    it("a process of ANOTHER run, or any docker child, is not evidence that this restore is alive", () => {
      const r = run([bytes, client(40, "some-other-run")], { firstByteSec: 60, restore: { probe: null, checks: 3 } });
      expect(r.stderr).toContain("TUGRA_STALLED: the restore shows no sign of life");
      expect(r.status).not.toBe(0);
    });

    it("a restore that shows no sign of life for N checks in a row is stopped, with the reason", () => {
      probeFile("0 0 -");
      const r = run([bytes, `sleep 40`], { firstByteSec: 60, restore: { probe: probe(), checks: 3 } });
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain("DONE");
      expect(r.stderr).toContain("TUGRA_STALLED: the restore shows no sign of life after its last byte (3 checks)");
      expect(r.secs).toBeLessThan(25);
    });

    it("a restore that dies half way through its quiet phase is caught once the evidence is gone", () => {
      probeFile("1 0 -");
      const r = run([bytes, `( sleep 3; rm -f $DIR/probe ) & sleep 40`], { firstByteSec: 60, restore: { probe: probe(), checks: 3 } });
      expect(r.stderr).toContain("TUGRA_STALLED: the restore shows no sign of life");
      expect(r.secs).toBeGreaterThan(5);
      expect(existsSync(join(dir, "probe"))).toBe(false);
    });

    it("on expiry the restore's sessions are cancelled server-side first and its client process is killed by its tag, even where it is no child of the script", () => {
      probeFile("0 1 relation");
      // a client that outlives the script's own children: started in a subshell that exits at once, so only its tag can find it
      const detached = `( bash -c 'sleep 30; true' TUGRA_RUN=t-run-1 >/dev/null 2>&1 & )`;
      const r = run([detached, bytes, `sleep 30`], { firstByteSec: 60, restore: { probe: probe(), cancel: `touch ${dir}/cancelled`, checks: 3, lockSec: 3 } });
      expect(r.stderr).toContain("waiting on a lock");
      expect(existsSync(join(dir, "cancelled"))).toBe(true);
      expect(spawnSync("pgrep", ["-f", "TUGRA_RUN=t-run-1"], { encoding: "utf8" }).stdout.trim()).toBe("");
    });
  });

  describe("every object has phases and budgets of its own", () => {
    const start = `echo @start >> $FILE`;
    const end = `echo @end >> $FILE`;

    it("the first-byte budget is re-armed for each object: a second object that never starts moving is caught though the first moved", () => {
      const r = run([start, bytes, end, start, `sleep 40`], { firstByteSec: 3 });
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain("DONE");
      expect(r.stderr).toContain("TUGRA_STALLED: no byte was moved within 3s of the start");
      expect(r.secs).toBeLessThan(25);
    });

    it("between objects, and after the last one (the size measured, the copy compared), nothing is judged: that is outside the transfer", () => {
      const r = run([start, bytes, end, `sleep 9`, start, bytes, end, `sleep 9`], { firstByteSec: 3, tailSec: 3, restore: { probe: `echo "0 0 -"`, checks: 2 } });
      expect(r.stderr).not.toContain("TUGRA_STALLED");
      expect(r.status).toBe(0);
      expect(r.secs).toBeGreaterThan(17);
    });

    it("an object whose upload is confirmed ends its transfer deadline there: a long measurement after it is not part of it", () => {
      const r = run([start, bytes, `sleep 1`, end, `sleep 8`], { firstByteSec: 60, tailSec: 4 });
      expect(r.stderr).not.toContain("TUGRA_STALLED");
      expect(r.status).toBe(0);
    });

    it("an object whose upload never gets confirmed is judged at its tail even after earlier objects finished", () => {
      const r = run([start, bytes, end, start, bytes, `sleep 40`], { firstByteSec: 60, tailSec: 3 });
      expect(r.stderr).toContain("TUGRA_STALLED: the transfer did not finish within 3s of its last byte");
      expect(r.status).not.toBe(0);
    });

    it("the deadline is wall clock: the time a slow probe takes counts, it is not a count of polls", () => {
      // every poll costs a 3 s probe; counted as polls (1 s each) a 6 s deadline would be reached only after ~24 s of real time
      const r = run([start, bytes, `sleep 40`], { firstByteSec: 60, deadlineSec: 6, restore: { probe: `sleep 3; echo "1 0 -"`, checks: 3 } });
      expect(r.stderr).toContain("TUGRA_STALLED: the run did not finish within its deadline of 6s");
      expect(r.status).not.toBe(0);
      expect(r.secs).toBeLessThan(16);
    });

    it("the overall deadline is enforced on its own, with no object in flight (between objects, after the last one)", () => {
      const r = run([start, bytes, end, `sleep 40`], { firstByteSec: 60, deadlineSec: 4 });
      expect(r.stderr).toContain("TUGRA_STALLED: the run did not finish within its deadline of 4s");
      expect(r.status).not.toBe(0);
      expect(r.secs).toBeLessThan(25);
    });

    it("a caller's own deadline stops a restore that is alive but taking too long, with the reason (the hook a project move uses for its outage budget)", () => {
      writeFileSync(join(dir, "probe"), "1 0 -\n");
      const r = run([start, bytes, `sleep 40`], { firstByteSec: 60, deadlineSec: 4, restore: { probe: `cat ${dir}/probe`, checks: 3 } });
      expect(r.stderr).toContain("TUGRA_STALLED: the run did not finish within its deadline of 4s");
      expect(r.status).not.toBe(0);
      expect(r.secs).toBeLessThan(25);
    });
  });

  describe("a step of the wall clock does not move a deadline (elapsed time is monotonic)", () => {
    const REAL_DATE = spawnSync("sh", ["-c", "command -v date"], { encoding: "utf8" }).stdout.trim();
    /** `date +%s` that agrees with the real clock on its FIRST call (the watcher's start) and is `stepSec` away on every later one: the wall clock was stepped meanwhile. */
    const steppedDate = (stepSec: number) => {
      writeFileSync(join(dir, "bin", "date"), `#!/bin/bash\nn=$(cat '${dir}/dn' 2>/dev/null || echo 0); echo $((n+1)) > '${dir}/dn'\noff=0; [ "$n" -ge 1 ] && off=${stepSec}\nif [ "$1" = "+%s" ]; then ${REAL_DATE} +%s | awk -v o="$off" '{print $1+o}'; else exec ${REAL_DATE} "$@"; fi\n`);
      chmodSync(join(dir, "bin", "date"), 0o755);
    };
    // a monotonic clock of the test's own, independent of `date` (defined before the watcher, which keeps it)
    const mono = [`__now() { echo "$SECONDS"; }`];
    const hasProcUptime = existsSync("/proc/uptime");

    it("a clock stepped BACK an hour does not stretch the budget: a 4 s deadline still stops a run that outlives it", () => {
      steppedDate(-3600);
      const r = run([`sleep 14`], { firstByteSec: 60, deadlineSec: 4 }, true, mono);
      expect(r.stderr).toContain("TUGRA_STALLED: the run did not finish within its deadline of 4s");
      expect(r.status).not.toBe(0);
      expect(r.secs).toBeLessThan(12);
    });

    it("a clock stepped FORWARD an hour does not abort a run that is well within its budget", () => {
      steppedDate(3600);
      const r = run([`sleep 5`], { firstByteSec: 60, deadlineSec: 600 }, true, mono);
      expect(r.stderr).not.toContain("TUGRA_STALLED");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("DONE");
    });

    // the shipped clock source: /proc/uptime read with awk (mawk on the agent image) — only a Linux host has it, the macOS fallback is `date`
    (hasProcUptime ? it : it.skip)("the shipped clock source reads /proc/uptime, so the same steps change nothing (no injected clock)", () => {
      steppedDate(-3600);
      const back = run([`sleep 14`], { firstByteSec: 60, deadlineSec: 4 }, true);
      expect(back.stderr).toContain("TUGRA_STALLED: the run did not finish within its deadline of 4s");
      steppedDate(3600);
      const fwd = run([`sleep 5`], { firstByteSec: 60, deadlineSec: 600 }, true);
      expect(fwd.stderr).not.toContain("TUGRA_STALLED");
      expect(fwd.status).toBe(0);
    });

    it("the generated watcher carries the monotonic clock (uptime via awk printf %d, date only as the fallback) and no longer subtracts raw `date +%s`", () => {
      const text = stallWatchLines("/tmp/f", 900, 1, { deadlineSec: 60 }).join("\n");
      expect(text).toContain("/proc/uptime");
      expect(text).toContain("__t0=$(__now)");
      expect(text).toContain("$(($(__now) - __t0))");
      expect(text).not.toContain("$(($(date +%s) - __t0))");
      expect(text).not.toContain("{64}"); // no regex interval: mawk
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
      expect(s).toContain("from pg_stat_activity where application_name = '$__run'");
      expect(s).toContain("wait_event_type = 'Lock'");
      expect(s).toContain("pg_cancel_backend");
      expect(s).toContain("TUGRA_RUN=$__run");
      expect(s).toContain(`(${XFER_DEAD_CHECKS} checks)`);
      expect(s).not.toContain("did not finish within");
    });

    it("a cluster backup marks every object (the main dump, each other database, the roles) and counts the roles too", () => {
      const pg = { id: "db1", engine: "POSTGRES", image: "postgres:16", port: 5432, credentials: { username: "tugra", password: "pw", database: "app" } } as never;
      const s = buildBackupScript(pg, "f.dump.gz", LOCAL_DEST);
      expect(s.match(/echo @start >>/g)).toHaveLength(3);
      expect(s.match(/echo @end >>/g)).toHaveLength(3);
      expect(s).toMatch(/pg_dumpall -g [^\n]*\| \$TUGRA_XFER 2>>/); // the roles pass through a counting stage
      // the end mark comes only after the upload is confirmed, and the size is read after it
      expect(s.indexOf("echo @end >>")).toBeLessThan(s.indexOf("TUGRA_BACKUP_SIZE"));
    });

    it("a Postgres restore tags the client that does the work with the run's id, bounds its control calls, and takes a caller's deadline", () => {
      const pg = { id: "dst", engine: "POSTGRES", image: "postgres:16", port: 5432, credentials: { username: "tugra", password: "pw", database: "app" } } as never;
      const s = buildRestoreScript(pg, "f.dump.gz", LOCAL_DEST, "src", { deadlineSec: 7200 });
      expect(s).toContain('__run="tugra-restore-$$-$(date +%s)"');
      expect(s).toContain('-e PGAPPNAME="$__run" -e TUGRA_RUN="$__run"');
      expect(s).toContain('"$($__t30 docker exec'); // the database-exists check has its own 30 s
      expect(s).toContain('$__t30 docker exec -e PGAPPNAME="$__run-probe"'); // so has the liveness probe, under a name of its own
      expect(s).toContain("did not finish within its deadline of 7200s");
      expect(buildRestoreScript(pg, "f.dump.gz", LOCAL_DEST, "src")).not.toContain("outage deadline");
    });

    it("a restore of an engine without a session probe has no time cap after its last byte: only its client being gone, or the caller's deadline, ends it", () => {
      const mysql = { id: "dst", engine: "MYSQL", image: "mysql:8", port: 3306, credentials: { username: "tugra", password: "pw", database: "app" } } as never;
      const s = buildRestoreScript(mysql, "f.sql.gz", LOCAL_DEST, "src");
      expect(s).toContain("TUGRA_RUN=$__run");
      expect(s).not.toContain("of its last byte"); // no tail budget
      expect(s).not.toContain("tugra-cluster-backup"); // (and no Postgres cluster checks)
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
      expect(r.stderr).toContain("pgrep (procps) is not installed");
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
