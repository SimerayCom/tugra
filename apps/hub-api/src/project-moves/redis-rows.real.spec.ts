import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildBackupScript, buildRestoreScript } from "../backups/backup-script";
import { LOCAL_DEST } from "../backups/destination";
import { intoLab } from "../backups/testing/db-lab";
import { RedisRealLab, haveRedisServer } from "../backups/testing/redis-real-lab";
import { compareRedis, parseRedisFingerprint, redisFingerprintCommand } from "./db-consistency-redis";
import { parseXferBytes, xferProgressScript } from "./db-transfer-progress";
import { progressProbeLines, parseProgress } from "./xfer-progress";

/**
 * Rows 25, 27 and R2, R7 of the project-move matrix (Redis section), run against REAL redis-server processes (skipped where there is none on
 * the PATH): the hub's own backup, restore and consistency scripts under real bash, the container's `docker` faked by the lab
 * (backups/testing/redis-real-lab.ts) so that `docker exec redis-cli` reaches a real server.
 */
describe("row R1 / rollback: why a matching Redis copy is still not discarded (documented limit of the expiry comparison)", () => {
  /** A fingerprint of one database whose `later` keys (an expiry beyond twenty minutes) have the given deadline sum, as the check script would print it. */
  const later = (count: number, deadlineSum: number) => {
    const nums = Array.from({ length: 69 }, () => 0);
    nums[3] = count;
    nums[4] = 12345; // the digest halves are the same on both sides: the VALUES are equal
    nums[5] = 678;
    nums[6] = deadlineSum;
    const lines = [`TUGRA_FP\tK\t0\t${nums.join("\t")}`, "TUGRA_FP\tD\t1", "TUGRA_FP\tS\tnoacl", "TUGRA_FP_DONE"].join("\n");
    return parseRedisFingerprint(lines);
  };
  it("one key's expiry moved by 40 minutes among a thousand keys that expire later is NOT seen (3 s per key is allowed in total); a thousand keys all 40 minutes off are", () => {
    const base = Date.now();
    const day = 86_400_000;
    const sum = 1000 * day;
    const hidden = compareRedis(later(1000, sum), later(1000, sum + 40 * 60_000), base, base + 1000);
    expect(hidden.ok).toBe(true); // the limit: this is why copyHoldsNothingNew keeps Redis / KeyDB copies
    const moved = compareRedis(later(1000, sum), later(1000, sum + 1000 * 40 * 60_000), base, base + 1000);
    expect(moved.mismatches).toContain("keys that expire later: their deadlines differ");
  });
});

(haveRedisServer() ? describe : describe.skip)("Redis move rows against real servers", () => {
  let rl: RedisRealLab;
  beforeEach(() => (rl = new RedisRealLab()));
  afterEach(() => rl.stop());

  const backup = (id: string) => rl.exec(buildBackupScript(rl.spec(id), "t.rdb.gz", LOCAL_DEST));
  const restore = (from: string, to: string) => rl.exec(buildRestoreScript(rl.spec(to), "t.rdb.gz", LOCAL_DEST, from, { carry: true }));
  const fp = (id: string, base: number) => {
    const r = rl.exec(redisFingerprintCommand(rl.spec(id), base));
    return { r, fp: parseRedisFingerprint(r.stdout) };
  };
  /** The two servers compared the way the move compares them (a fresh base time, the read ends now). */
  const compare = (a: string, b: string) => {
    const base = Date.now();
    return compareRedis(fp(a, base).fp, fp(b, base).fp, base, Date.now());
  };
  const keys = (id: string): number => Number(rl.run(id, "DBSIZE").trim());

  describe("row 25: an empty Redis", () => {
    it("is dumped, restored over a server that held something else, and compares clean (no key, no db line, no ACL user but the default)", () => {
      rl.addServer("src1");
      rl.addServer("dst1");
      rl.run("dst1", "SET", "stale", "from-before"); // what the restore replaces
      expect(keys("src1")).toBe(0);
      const b = backup("src1");
      expect(b.stderr).toBe("");
      expect(b.status).toBe(0);
      const r = restore("src1", "dst1");
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(keys("dst1")).toBe(0);
      const out = compare("src1", "dst1");
      expect(out.mismatches).toEqual([]);
      expect(out.ok).toBe(true);
      expect(out.summary.rows).toBe(0);
    });

    it("the check of two empty servers is a pass that read both (it is not mistaken for an unread one)", () => {
      rl.addServer("src1");
      rl.addServer("dst1");
      const base = Date.now();
      const a = fp("src1", base);
      expect(a.r.status).toBe(0);
      expect(a.fp.done).toBe(true);
      expect(a.fp.expected).toBe(0); // it says it read no database with keys, and the check says so on both sides: that is a pass, not a missing answer
    });
  });

  describe("row R2: persistence off (save \"\" and appendonly no)", () => {
    it("the move takes its own snapshot (SAVE): what was written after the last snapshot, and with none ever taken, is in the copy", () => {
      rl.addServer("src1"); // the lab's servers run with `--save "" --appendonly no`
      rl.addServer("dst1");
      expect(rl.run("src1", "CONFIG", "GET", "save")).toBe("save\n\n");
      expect(rl.run("src1", "CONFIG", "GET", "appendonly")).toBe("appendonly\nno\n");
      expect(existsSync(join(rl.dirOf("src1"), "dump.rdb"))).toBe(false); // no snapshot has ever been taken
      rl.run("src1", "SET", "old", "1");
      rl.run("src1", "SAVE"); // a stale snapshot on disk ...
      rl.run("src1", "SET", "new", "2"); // ... that does not hold this one
      rl.run("src1", "SELECT", "5");
      rl.runStdin("src1", "SELECT 5\nSET five 5\n");
      expect(backup("src1").status).toBe(0);
      expect(restore("src1", "dst1").status).toBe(0);
      expect(rl.run("dst1", "GET", "new").trim()).toBe("2");
      expect(rl.run("dst1", "GET", "old").trim()).toBe("1");
      expect(rl.run("dst1", "-n", "5", "GET", "five").trim()).toBe("5");
    });

    it("a server whose SAVE is refused fails the backup instead of storing whatever file was on disk", () => {
      rl.addServer("src1");
      rl.run("src1", "SET", "k", "v");
      rl.run("src1", "SAVE"); // a stale snapshot exists
      // SAVE writes `temp-<pid>.rdb` first: a directory of that name stops it, for root too, and Redis 7 does not let CONFIG SET change `dir`
      mkdirSync(join(rl.dirOf("src1"), `temp-${readFileSync(`${rl.dirOf("src1")}.pid`, "utf8").trim()}.rdb`));
      expect(rl.run("src1", "SAVE").trim()).not.toBe("OK");
      expect(existsSync(join(rl.dirOf("src1"), "dump.rdb"))).toBe(true);
      const b = backup("src1");
      expect(b.status).not.toBe(0);
      expect(b.stderr).toContain("SAVE failed");
    });
  });

  describe("row R1: several logical databases (db0 .. db15)", () => {
    /** Keys in four logical databases, one of them with a deadline; the same data on the copy through the move's own backup and restore. */
    const seeded = () => {
      rl.addServer("src1");
      rl.addServer("dst1");
      rl.runStdin("src1", ["SET a 1", "SET b 2", "SELECT 3", "SET c 3", "SELECT 7", "SET d 4", "SET e 5 EX 86400", "SELECT 12", "SET f 6"].join("\n") + "\n");
      expect(backup("src1").status).toBe(0);
      expect(restore("src1", "dst1").status).toBe(0);
    };

    it("the copy of the move holds every database's keys, and the result says how many each holds", () => {
      seeded();
      expect(rl.run("dst1", "-n", "7", "GET", "d").trim()).toBe("4");
      const out = compare("src1", "dst1");
      expect(out.mismatches).toEqual([]);
      expect(out.ok).toBe(true);
      expect(out.summary.rows).toBe(6);
      expect(out.summary.keyspaces).toEqual([
        { db: 0, keys: 2 },
        { db: 3, keys: 1 },
        { db: 7, keys: 2 },
        { db: 12, keys: 1 },
      ]);
    });

    it("a key the copy alone holds in database 3, a key it lost in database 7 and a changed value in database 12 are each found, in both directions", () => {
      seeded();
      rl.run("dst1", "-n", "3", "SET", "intruder", "x");
      for (const [a, b] of [["src1", "dst1"], ["dst1", "src1"]]) {
        const out = compare(a, b);
        expect(out.ok).toBe(false);
        expect(out.mismatches.join("\n")).toMatch(/database 3/);
      }
      rl.run("dst1", "-n", "3", "DEL", "intruder");
      rl.run("dst1", "-n", "7", "DEL", "d");
      expect(compare("src1", "dst1").mismatches.join("\n")).toMatch(/database 7/);
      rl.run("dst1", "-n", "7", "SET", "d", "4");
      rl.run("dst1", "-n", "12", "SET", "f", "changed");
      const changed = compare("src1", "dst1");
      expect(changed.ok).toBe(false);
      expect(changed.mismatches.join("\n")).toMatch(/database 12/);
      rl.run("dst1", "-n", "12", "SET", "f", "6");
      expect(compare("src1", "dst1").ok).toBe(true);
    });

    it("a database that is empty on the source and holds a key on the copy (a database the source never had) is found; so is the reverse", () => {
      seeded();
      rl.run("dst1", "-n", "9", "SET", "only-here", "1");
      expect(compare("src1", "dst1").mismatches.join("\n")).toMatch(/database 9/);
      expect(compare("dst1", "src1").mismatches.join("\n")).toMatch(/database 9/);
    });

    it("a deadline moved in database 7 (a day to two days) is found as it is in database 0", () => {
      seeded();
      rl.run("dst1", "-n", "7", "EXPIRE", "e", "172800");
      expect(compare("src1", "dst1").ok).toBe(false);
    });
  });

  describe("row 27: a restore that finishes quickly is not cut by the agent's WaitDelay", () => {
    it("the REAL restore script's watcher leaves within a second of its script, so the agent (which cuts a run whose output stays open 5 s after the script ended) never does", () => {
      rl.addServer("src1");
      rl.addServer("dst1");
      rl.run("src1", "SET", "k", "v");
      expect(backup("src1").status).toBe(0);
      const script = buildRestoreScript(rl.spec("dst1"), "t.rdb.gz", LOCAL_DEST, "src1", { carry: true });
      expect(script).toContain("TUGRA_WATCH"); // the stall watcher is in this script
      // the end of the script's own work, stamped by the script itself (python3 for a clock in ms on any host)
      const stamp = `python3 -c 'import time; print("TUGRA_SCRIPT_END", int(time.time()*1000))'`;
      const t0 = Date.now();
      const r = spawnSync("bash", ["-s"], {
        input: intoLab(`${script}\n${stamp}\n`, rl.lab.dir),
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, LAB: rl.lab.dir, PATH: `${join(rl.lab.dir, "bin")}:${process.env.PATH}` },
      });
      const returned = Date.now(); // spawnSync returns only when every holder of stdout and stderr has closed it, as the agent's Wait does
      expect(r.status).toBe(0);
      const end = Number(/TUGRA_SCRIPT_END (\d+)/.exec(r.stdout)?.[1]);
      expect(end).toBeGreaterThan(t0);
      expect(returned - end).toBeLessThan(2500); // the watcher looks every second; the agent's limit is 5 s
      expect(returned - t0).toBeLessThan(20_000); // and the whole restore of a small dataset is quick (no WaitDelay-sized wait anywhere)
      expect(rl.run("dst1", "GET", "k").trim()).toBe("v");
    }, 60_000);
  });

  describe("row R7: a big snapshot shows byte progress", () => {
    /** A `gzip` that takes its input at about 5 MB/s, so a big dump takes seconds: what a slow upload to the backup destination looks like. */
    const slowGzip = () => {
      const real = spawnSync("sh", ["-c", "command -v gzip"], { encoding: "utf8" }).stdout.trim();
      writeFileSync(
        join(rl.lab.dir, "slow.py"),
        [
          "import subprocess, sys, time",
          `p = subprocess.Popen(["${real}"] + sys.argv[1:], stdin=subprocess.PIPE)`,
          "while True:",
          "    b = sys.stdin.buffer.read1(65536)",
          "    if not b: break",
          "    p.stdin.write(b); p.stdin.flush()",
          "    time.sleep(len(b) / 5e6)",
          "p.stdin.close()",
          "time.sleep(2.5)  # the upload finishing: the pipe's counting stage has ended and said so, the script has not",
          "sys.exit(p.wait())",
        ].join("\n"),
      );
      rl.lab.bin("gzip", `exec python3 "$LAB/slow.py" "$@"`);
    };

    it("both byte counters of the move read a growing count while the real backup of a multi-megabyte dataset runs, and never more than the snapshot holds once the stage has ended", () => {
      rl.addServer("src1");
      // ~20 MB of keys no compression can shrink to nothing
      const lines: string[] = [];
      for (let i = 0; i < 10000; i++) lines.push(`SET key:${i} ${randomBytes(1000).toString("hex")}`);
      rl.runStdin("src1", lines.join("\n") + "\n");
      expect(keys("src1")).toBe(10000);
      slowGzip();
      const script = buildBackupScript(rl.spec("src1"), "t.rdb.gz", LOCAL_DEST);
      const file = join(rl.lab.dir, "backup-run.sh");
      writeFileSync(file, `${intoLab(script, rl.lab.dir)}\necho "$?" > "${join(rl.lab.dir, "done")}"\n`);
      chmodSync(file, 0o755);
      const child = spawn("bash", [file], { stdio: "ignore", env: { ...process.env, LAB: rl.lab.dir, PATH: `${join(rl.lab.dir, "bin")}:${process.env.PATH}` } });
      const project: number[] = []; // db-transfer-progress.ts: what the project move's runner reads
      const single: number[] = []; // xfer-progress.ts: what the single-database move reads
      const t0 = Date.now();
      while (!existsSync(join(rl.lab.dir, "done")) && Date.now() - t0 < 90_000) {
        const a = parseXferBytes(rl.exec(xferProgressScript("src1")).stdout);
        if (a !== null && a > 0 && project.at(-1) !== a) project.push(a);
        const b = parseProgress(rl.exec(progressProbeLines("src1").join("\n")).stdout);
        if (b !== null && b > 0 && single.at(-1) !== b) single.push(b);
        spawnSync("sleep", ["0.3"]);
      }
      child.kill();
      expect(readFileSync(join(rl.lab.dir, "done"), "utf8").trim()).toBe("0");
      const size = statSync(join(rl.dirOf("src1"), "dump.rdb")).size;
      expect(size).toBeGreaterThan(5_000_000);
      for (const samples of [project, single]) {
        expect(samples.length).toBeGreaterThanOrEqual(3); // seen several times while it ran
        expect(samples[0]).toBeLessThan(size); // partial progress, not just the end
        expect(Math.max(...samples)).toBeGreaterThan(size * 0.5);
        expect(samples.filter((n) => n > size)).toEqual([]); // a count of more bytes than the snapshot has is a wrong count
      }
      // only the project move's counter is a plain growing line; the other is summed over stages and may not fall either
      expect([...project].sort((a, b) => a - b)).toEqual(project);
      expect([...single].sort((a, b) => a - b)).toEqual(single);
    }, 120_000);
  });
});
