import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { buildBackupScript, buildBackupSizeScript, buildDumpUploadScript, buildRestoreScript } from "./backup-script";
import { pgClusterRestoreLines, pgClusterRestorePreflightLines } from "./pg-cluster";
import { buildBaseBackupScript, parseBaseMeta } from "./base-backup-script";
import { LOCAL_DEST, mcHostEnv, mcTarget, type DestinationSpec } from "./destination";
import { parseSize, newSizeNonce } from "./backup-size";
import { restoreNote } from "./backup-runner.service";
import { buildWalShipScript, parseWalShipped } from "./wal-ship-script";
import { buildVolumeBackupScript } from "../volume-backups/volume-backup-script";
import type { DbSpec } from "../databases/database-script";

/**
 * 5 Dec 2026: a ~2 GB base backup finished SUCCESS with an empty size. The agent keeps only the FIRST 64 KB of a run's combined output
 * (agent/internal/exec/exec.go: chunkWriter), so a size line printed after more than that is cut off. These specs run the generated bash for
 * real, against a fake `mc` and a fake `docker`, put its output through the same cut, and read the size back the way the runners do.
 */
const AGENT_CAP = 64 * 1024;

/** What the hub gets back from the agent: the combined output, cut at 64 KB with the agent's own suffix. */
function agentCaptured(out: Buffer): string {
  return out.length <= AGENT_CAP ? out.toString("utf8") : `${out.subarray(0, AGENT_CAP).toString("utf8")}\n…(truncated)`;
}

/** A cluster manifest as a backup writes it: header, `db` lines, `globals`, then the terminal record `end <count> <sha256 of the lines before it>`. */
function manifestOf(dbs: string[], o: { count?: number; hash?: string; lines?: string[] } = {}): string {
  const body = `${(o.lines ?? ["tugra-cluster-backup 1", ...dbs.map((d) => `db ${d}`), "globals"]).join("\n")}\n`;
  const hash = o.hash ?? createHash("sha256").update(body).digest("hex");
  return `${body}end ${o.count ?? dbs.length} ${hash}\n`;
}

const s3: DestinationSpec = {
  type: "S3",
  s3: { endpoint: "https://s3.example.com", bucket: "b", region: "r", accessKey: "a", secretKey: "s", prefix: null } as never,
  encryption: { enabled: false, key: "" },
};

// A fake MinIO client: `pipe` stores stdin as a file (and writes a progress meter to stderr when asked to, quiet flag or not — a client
// that ignores --quiet, or a dump tool that chatters, is exactly what filled the cap); `stat --json` reports that file's size; `ls --json` prints
// what the test hands it and ends with the exit code the test wants (a listing that fails after it returned some entries).
const FAKE_MC = `#!/bin/bash
[ "$1" = "--quiet" ] && shift
target="\${!#}"
case "$1" in
  pipe)
    # a failing uploader: for every target, or only the ones that contain STUB_PIPE_FAIL_ON; it drains its stdin first unless STUB_PIPE_EARLY is set
    if [ -n "$STUB_PIPE_FAIL" ] && { [ -z "$STUB_PIPE_FAIL_ON" ] || [[ "$2" == *"$STUB_PIPE_FAIL_ON"* ]]; }; then
      [ -n "$STUB_PIPE_EARLY" ] || cat >/dev/null
      echo "mc: <ERROR> upload failed" >&2
      exit "$STUB_PIPE_FAIL"
    fi
    [ -n "$STUB_PIPE_HANG_ON" ] && [[ "$2" == *"$STUB_PIPE_HANG_ON"* ]] && exec sleep 30
    cat > "$STUB_DIR/obj.$(printf %s "$2" | tr '/' '_')"
    awk -v n="\${STUB_MC_STDOUT:-0}" 'BEGIN { for (i = 0; i < n; i++) printf "mc stdout noise line %d that nobody reads at all\\n", i }'
    awk -v n="\${STUB_MC_FRAMES:-0}" 'BEGIN { for (i = 0; i < n; i++) printf "%d.04 GiB / ?  7.05 MiB/s  00:%02d\\r", i, i % 60 }' >&2
    ;;
  stat)
    [ -n "$STUB_STAT_HANG" ] && exec sleep 30
    [ -n "$STUB_STAT_FAIL" ] && { echo "mc: <ERROR> Unable to stat" >&2; exit 1; }
    f="$STUB_DIR/obj.$(printf %s "$target" | tr '/' '_')"
    [ -n "$STUB_STAT_NOSIZE" ] && { echo '{"status":"success","name":"x"}'; exit 0; }
    printf '{"status":"success","name":"x","lastModified":"2026-12-05T10:00:00Z","size":%s,"etag":"e","type":"file"}\\n' "$(wc -c < "$f" | tr -d ' ')"
    ;;
  cat)
    # the manifest answers STUB_MANIFEST (a failing read: STUB_MANIFEST_FAIL); every other object is a gzip of something
    case "$2" in
      *.manifest|*.manifest.gpg) [ -n "$STUB_MANIFEST_FAIL" ] && { echo "mc: <ERROR> read failed" >&2; exit 1; }; printf '%s\\n' "$STUB_MANIFEST" ;;
      *) echo "pretend dump of $2" | gzip ;;
    esac
    ;;
  ls)
    # the folder beside a backup (…​.d/) answers STUB_LS / STUB_LS_RC; the folder the backup itself lives in answers STUB_LS_PARENT / STUB_LS_PARENT_RC
    case "$target" in
      *.d/) [ -n "$STUB_LS" ] && printf '%s\\n' "$STUB_LS"; exit "\${STUB_LS_RC:-0}" ;;
      *) [ -n "$STUB_LS_PARENT" ] && printf '%s\\n' "$STUB_LS_PARENT"; [ -n "$STUB_LS_PARENT_RC" ] && echo "mc: <ERROR> Unable to list folder." >&2; exit "\${STUB_LS_PARENT_RC:-0}" ;;
    esac
    ;;
esac
`;

// A fake `docker exec`: psql answers the base-backup preflight and the cluster's database list, pg_basebackup prints its -v lines (and optional
// chatter, before and after the start point) on stderr and a tar's worth of bytes on stdout, pg_dump / pg_dumpall hand over bytes (and chatter),
// everything else succeeds quietly.
const FAKE_DOCKER = `#!/bin/bash
all="$*"
lines() { awk -v n="$1" -v w="$2" 'BEGIN { for (i = 0; i < n; i++) printf "%s: chatter line %d with enough text to count for something real\\n", w, i }' >&2; }
case "$all" in
  *" -D - "*)
    # a custom image with a translated client: its messages are English only when the script asked for the C locale
    case "$all" in *"LC_ALL=C"*) msg="write-ahead log start point"; end="write-ahead log end point" ;; *) msg="WAL-Startpunkt"; end="WAL-Endpunkt" ;; esac
    echo "pg_basebackup: initiating base backup, waiting for checkpoint to complete" >&2
    lines "\${STUB_PG_BEFORE:-0}" before
    echo "pg_basebackup: checkpoint completed" >&2
    echo "pg_basebackup: $msg: 0/4000028 on timeline 1" >&2
    lines "\${STUB_PG_FRAMES:-0}" after
    echo "pg_basebackup: $end: 0/4000100" >&2
    head -c "\${STUB_BASE_BYTES:-300000}" /dev/urandom
    ;;
  *"tar -C /data"*) [ -n "$STUB_TAR_FAIL" ] && { echo "tar-broke" >&2; exit "$STUB_TAR_FAIL"; }; lines "\${STUB_DUMP_FRAMES:-0}" tar; head -c 4000 /dev/urandom ;;
  *pg_dumpall*) lines "\${STUB_DUMP_FRAMES:-0}" dumpall; echo "-- globals"; head -c 1000 /dev/urandom ;;
  *"pg_dump -Fc"*) lines "\${STUB_DUMP_FRAMES:-0}" dump; head -c 5000 /dev/urandom ;;
  *"select count(*) from pg_database"*) echo "\${STUB_DBCOUNT:-3}" ;;
  *datistemplate*) [ -n "$STUB_LIST_FAIL" ] && { echo "psql: error: connection to server failed" >&2; exit 2; }; [ -n "$STUB_LIST_EMPTY" ] || printf 'other1\\nother2\\n' ;;
  *pg_restore*)
    # which progress files can this restore see while it runs (two restores of one backup at once), and how long does it take (target A is slow, B fast)
    ls /tmp | grep -c '^tugra-xfer\.src\.t\.dump\.gz\.' >> "$STUB_DIR/seen.log" || true
    cat >> "$STUB_DIR/restored.log"; echo "--- restored" >> "$STUB_DIR/restored.log"
    case "$all" in *tgtA*) sleep 5 ;; *tgtB*) sleep 1 ;; esac
    ls /tmp | grep -c '^tugra-xfer\.src\.t\.dump\.gz\.' >> "$STUB_DIR/seen.log" || true
    ;;
  *"from pg_database where datname"*) echo 1 ;;
  *current_setting*) echo "replica,0,16MB" ;;
  *pg_database_size*) echo 0 ;;
esac
exit 0
`;

// a stand-in for coreutils' timeout that gives every call one second (`timeout [-k grace] seconds command…`), so the real bounds are exercised without waiting for them
const TIMEOUT_STUB = `#!/bin/bash
[ "$1" = "-k" ] && shift 2
shift
"$@" & p=$!
( sleep 1; pkill -P $p 2>/dev/null; kill $p 2>/dev/null ) & w=$!
wait $p; rc=$?
kill $w 2>/dev/null
exit $rc
`;

describe("a backup's size survives a run that says a lot", () => {
  let dir: string;
  let bin: string;
  const leftovers = () => readdirSync(tmpdir()).filter((n) => n.startsWith("tugra-err."));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bk-size-"));
    bin = join(dir, "bin");
    mkdirSync(bin);
    for (const [n, body] of [["mc", FAKE_MC], ["docker", FAKE_DOCKER]] as const) {
      writeFileSync(join(bin, n), body);
      chmodSync(join(bin, n), 0o755);
    }
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Run a script like the agent does (from a file, stdout and stderr combined) and cut the output like the agent does. */
  const run = (script: string, env: Record<string, string> = {}, extra: { timeout?: number } = {}) => {
    const file = join(dir, "script.sh");
    writeFileSync(file, script);
    const r = spawnSync("bash", ["-c", `bash ${JSON.stringify(file)} 2>&1`], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_DIR: dir, ...env },
      maxBuffer: 256 * 1024 * 1024,
      ...(extra.timeout ? { timeout: extra.timeout, killSignal: "SIGKILL" as const } : {}),
    });
    return { status: r.status, full: r.stdout, captured: agentCaptured(r.stdout) };
  };
  const objFor = (target: string) => join(dir, `obj.${target.replace(/\//g, "_")}`);
  const stored = () => {
    const f = readdirSync(dir).filter((n) => n.startsWith("obj."));
    expect(f).toHaveLength(1);
    return statSync(join(dir, f[0])).size;
  };

  /** A dump that chatters on stderr (a progress line per second of a long dump) before it hands over its bytes. */
  const chatty = (lines: number) =>
    `{ awk 'BEGIN { for (i = 0; i < ${lines}; i++) printf "dump: processing table %d of the database ............................\\n", i }' >&2; head -c 20000 /dev/urandom; }`;

  // The script as it was before this change: the uploaded object's `mc stat --json` as the last line, stderr untouched. Shape only.
  const legacyS3Script = (dump: string) =>
    ["set -e", "set -o pipefail", `${mcHostEnv(s3.s3!)} bash -o pipefail -c ${JSON.stringify(`${dump} | gzip | mc --quiet pipe ${mcTarget(s3.s3!, "db1", "f.gz")}`)}`, `${mcHostEnv(s3.s3!)} mc stat --json ${mcTarget(s3.s3!, "db1", "f.gz")}`].join("\n");
  // and its reader: the first "size" in the output, else a trailing number
  const legacyParseSize = (output: string): bigint | null => {
    const text = output.trim();
    const m = text.match(/"size"\s*:\s*(\d+)/);
    if (m) return BigInt(m[1]);
    const last = text.split(/\s+/).filter(Boolean).pop();
    return last && /^\d+$/.test(last) ? BigInt(last) : null;
  };

  const nonce = newSizeNonce();
  const upload = (dump: string, dest: DestinationSpec = s3, opts: Parameters<typeof buildDumpUploadScript>[5] = {}) =>
    buildDumpUploadScript(dump, "db1", "f.gz", dest, null, { sizeNonce: nonce, verifyStored: false, ...opts });
  const lastLine = (out: string) => out.trim().split("\n").pop();

  it("the cause: with more than 64 KB before it, the old script's size line is cut off and the old reader finds none", () => {
    const r = run(legacyS3Script(chatty(3000)), { STUB_MC_FRAMES: "3000" });
    expect(r.status).toBe(0);
    expect(r.full.length).toBeGreaterThan(AGENT_CAP); // the run said more than the agent keeps…
    expect(r.captured).toContain("…(truncated)");
    expect(r.captured).not.toContain('"size"'); // …so the size line never reached the hub
    expect(legacyParseSize(r.captured)).toBeNull();
    expect(stored()).toBeGreaterThan(0); // the object WAS stored: only its size was lost
  });

  it("a dump script keeps what a long run says small, and the size record is the last line the hub gets", () => {
    const r = run(upload(chatty(3000)), { STUB_MC_FRAMES: "3000" });
    expect(r.status).toBe(0);
    expect(r.full.length).toBeLessThan(AGENT_CAP); // nothing to cut
    expect(r.captured).not.toContain("…(truncated)");
    expect(lastLine(r.captured)).toBe(`TUGRA_BACKUP_SIZE.${nonce}=${stored()}`);
    expect(parseSize(r.captured, nonce)).toBe(BigInt(stored()));
    expect(r.captured).toContain("lines omitted"); // the chatter is summed up, not dropped without a word
  });

  it("a record that tool output or an earlier run could have produced is not the size: only the run's own nonce counts", () => {
    const forging = `{ echo "TUGRA_BACKUP_SIZE=999" >&2; echo "TUGRA_BACKUP_SIZE.${"0".repeat(24)}=888" >&2; head -c 5000 /dev/urandom; }`;
    const r = run(upload(forging));
    expect(parseSize(r.captured, nonce)).toBe(BigInt(stored()));
    expect(parseSize(r.captured, "f".repeat(24))).toBeNull();
    const cut = run(["set -e", `head -c 100000 /dev/zero | tr '\\0' x | fold -w 100`, `printf '\\nTUGRA_BACKUP_SIZE.${nonce}=1\\n'`].join("\n"));
    expect(cut.captured).toContain("…(truncated)");
    expect(parseSize(cut.captured, nonce)).toBeNull(); // a record found in a cut output is never trusted
  });

  it("when a run still says more than 64 KB, a size found in what was kept is never guessed", () => {
    // 2000 bytes of noise per line on stdout (outside the script's control) fills the cap before the script ends
    const script = ["set -e", `head -c 200000 /dev/zero | tr '\\0' 'x' | fold -w 100`, `printf '\\nTUGRA_BACKUP_SIZE=1\\n'`].join("\n");
    const r = run(script);
    expect(r.captured).toContain("…(truncated)");
    expect(parseSize(r.captured)).toBeNull();
    expect(parseSize(`12 ${r.captured}`)).toBeNull(); // a number in the middle of a cut output is not the size
  });

  it("a failing dump stops the run with the dump's exit code and shows the END of what it said", () => {
    const failing = `{ awk 'BEGIN { for (i = 0; i < 3000; i++) printf "noise %d ............................\\n", i }' >&2; echo "pg_dump: error: boom at the end" >&2; exit 3; }`;
    const r = run(upload(failing), { STUB_MC_FRAMES: "0" });
    expect(r.status).toBe(3);
    expect(r.full.length).toBeLessThan(AGENT_CAP);
    expect(r.captured).toContain("pg_dump: error: boom at the end");
    expect(r.captured).not.toContain("TUGRA_BACKUP_SIZE");
  });

  it("a failing uploader stops the run with the uploader's exit code and says why", () => {
    const r = run(upload(chatty(3000)), { STUB_PIPE_FAIL: "7", STUB_MC_FRAMES: "0" });
    expect(r.status).toBe(7);
    expect(r.captured).toContain("mc: <ERROR> upload failed");
    expect(r.captured).not.toContain("TUGRA_BACKUP_SIZE");
    const local = run(upload("{ echo gone >&2; exit 9; }", LOCAL_DEST).replaceAll("/etc/tugra/backups", join(dir, "backups")));
    expect(local.status).toBe(9);
    expect(local.captured).toContain("gone");
  });

  it("a formatter that breaks cannot change the run's status or kill the stage that writes to it", () => {
    writeFileSync(join(bin, "fold"), "#!/bin/bash\nexit 1\n");
    chmodSync(join(bin, "fold"), 0o755);
    const ok = run(upload(chatty(500)));
    expect(ok.status).toBe(0);
    expect(lastLine(ok.captured)).toBe(`TUGRA_BACKUP_SIZE.${nonce}=${stored()}`);
    const bad = run(upload("{ echo x >&2; exit 4; }"));
    expect(bad.status).toBe(4);
  });

  it("a stored object whose size cannot be read says so in its record, and an uploaded backup still succeeds", () => {
    const r = run(upload(chatty(10)), { STUB_STAT_FAIL: "1" });
    expect(r.status).toBe(0);
    expect(lastLine(r.captured)).toBe(`TUGRA_BACKUP_SIZE.${nonce}=unreadable`);
    expect(parseSize(r.captured, nonce)).toBeNull();
  });

  it("a caller that keeps verifying the stored object (the WAL shipper) still fails when it cannot be read", () => {
    const r = run(upload(chatty(10), s3, { verifyStored: true }), { STUB_STAT_FAIL: "1" });
    expect(r.status).toBe(1);
    expect(r.captured).toContain("could not be verified");
  });

  it("nothing of a run's stderr is ever kept on disk, and a killed run leaves nothing behind", () => {
    const before = leftovers().length;
    // a producer that makes 3 MB of stderr and then reports what it can see of the disk: no spool file at all
    const probe = `{ head -c 3000000 /dev/zero | tr '\\0' e >&2; ls /tmp | grep -c '^tugra-err\\.' > "$STUB_DIR/spool_seen" || true; head -c 1000 /dev/urandom; }`;
    const r = run(upload(probe));
    expect(r.status).toBe(0);
    expect(readFileSync(join(dir, "spool_seen"), "utf8").trim()).toBe(String(before));
    expect(leftovers().length).toBe(before);
    // the agent kills a timed-out run with SIGKILL, which no shell trap survives
    run(upload(`{ head -c 2000000 /dev/zero | tr '\\0' e >&2; sleep 4; }`), {}, { timeout: 1500 });
    expect(leftovers().length).toBe(before);
    for (const n of leftovers()) rmSync(join(tmpdir(), n), { force: true }); // what an OLD script leaves behind
  });

  it("LOCAL: the size is the file's, as a record on a line of its own after a noisy dump", () => {
    const r = run(upload(chatty(3000), LOCAL_DEST).replaceAll("/etc/tugra/backups", join(dir, "backups")));
    expect(r.status).toBe(0);
    expect(r.full.length).toBeLessThan(AGENT_CAP);
    const size = statSync(join(dir, "backups", "db1", "f.gz")).size;
    expect(lastLine(r.captured)).toBe(`TUGRA_BACKUP_SIZE.${nonce}=${size}`);
  });

  it("LOCAL, atomic: a missing file is reported as unreadable, not as an empty size", () => {
    const script = upload("echo x", LOCAL_DEST, { atomicLocal: true }).replaceAll("/etc/tugra/backups", join(dir, "backups"));
    const r = run(script.replace(/^mv .*$/m, "true"));
    expect(r.status).toBe(0);
    expect(lastLine(r.captured)).toBe(`TUGRA_BACKUP_SIZE.${nonce}=unreadable`);
  });

  const pg: DbSpec = { id: "db1", engine: "POSTGRES", image: "postgres:16", port: 5432, hostPort: null, credentials: { username: "tugra", password: "pw", database: "app" } } as never;
  const mainKey = mcTarget(s3.s3!, "db1", "t.dump.gz");

  describe("a Postgres cluster backup reports ONE size record, after its sidecars", () => {
    const sidecars = (...sizes: number[]) => sizes.map((n, i) => `{"status":"success","type":"file","key":"f${i}.dump.gz","size":${n}}`).join("\n");

    it("sums multi-GiB sidecars exactly, as a decimal integer", () => {
      const nn = newSizeNonce();
      const r = run(buildBackupScript(pg, "t.dump.gz", s3, nn), { STUB_LS: sidecars(5_000_000_000, 7_000_000_000, 100), STUB_DUMP_FRAMES: "3000" });
      expect(r.status).toBe(0);
      const main = statSync(objFor(mainKey)).size;
      expect(r.captured.match(/TUGRA_BACKUP_SIZE/g)).toHaveLength(1); // one record, not a main-object one followed by a total
      expect(lastLine(r.captured)).toBe(`TUGRA_BACKUP_SIZE.${nn}=${main + 12_000_000_100}`);
      expect(r.full.length).toBeLessThan(AGENT_CAP); // the sidecars' chatter stays out of the run's output
    });

    it("a listing that fails after returning some entries is `unreadable`, never a partial total, and the uploaded backup still succeeds", () => {
      const nn = newSizeNonce();
      const r = run(buildBackupScript(pg, "t.dump.gz", s3, nn), { STUB_LS: sidecars(5_000_000_000, 7_000_000_000), STUB_LS_RC: "1" });
      expect(r.status).toBe(0);
      expect(lastLine(r.captured)).toBe(`TUGRA_BACKUP_SIZE.${nn}=unreadable`);
    });

    it("a sidecar that fails AFTER the main upload succeeded fails the run with its exit code (the main object is stored)", () => {
      const r = run(buildBackupScript(pg, "t.dump.gz", s3, newSizeNonce()), { STUB_LS: sidecars(1), STUB_PIPE_FAIL: "6", STUB_PIPE_FAIL_ON: ".d/" });
      expect(r.status).toBe(6);
      expect(existsSync(objFor(mainKey))).toBe(true);
      expect(r.captured).toContain("mc: <ERROR> upload failed");
      expect(r.captured).not.toContain("TUGRA_BACKUP_SIZE");
    });

    it("an uploader that exits before it drained its stdin fails the run with ITS exit code, not the producer's SIGPIPE", () => {
      const r = run(upload(chatty(200)), { STUB_PIPE_FAIL: "9", STUB_PIPE_EARLY: "1" });
      expect(r.status).toBe(9);
      const side = run(buildBackupScript(pg, "t.dump.gz", s3, newSizeNonce()), { STUB_LS: sidecars(1), STUB_PIPE_FAIL: "9", STUB_PIPE_FAIL_ON: ".d/", STUB_PIPE_EARLY: "1" });
      expect(side.status).toBe(9);
    });

    it("a database list that cannot be read after the main dump fails the backup instead of reporting a cluster with databases missing", () => {
      const r = run(buildBackupScript(pg, "t.dump.gz", s3, newSizeNonce()), { STUB_LS: sidecars(1), STUB_LIST_FAIL: "1" });
      expect(r.status).toBe(4);
      expect(r.captured).toContain("could not list the databases of the cluster");
      expect(existsSync(objFor(mainKey))).toBe(true); // the main dump was done; the run still fails
      expect(r.captured).not.toContain("TUGRA_BACKUP_SIZE");
    });

    it("an empty database list is refused when the cluster holds more than its own database, and fine when it does not", () => {
      const bad = run(buildBackupScript(pg, "t.dump.gz", s3, newSizeNonce()), { STUB_LS: sidecars(1), STUB_LIST_EMPTY: "1", STUB_DBCOUNT: "3" });
      expect(bad.status).toBe(4);
      expect(bad.captured).toContain("the cluster holds 3 databases");
      const nn = newSizeNonce();
      const ok = run(buildBackupScript(pg, "t.dump.gz", s3, nn), { STUB_LS: sidecars(10), STUB_LIST_EMPTY: "1", STUB_DBCOUNT: "1" });
      expect(ok.status).toBe(0);
      expect(parseSize(ok.captured, nn)).toBe(BigInt(statSync(objFor(mainKey)).size + 10));
    });

    it("a hung `mc stat` / `mc ls` after the upload costs 60 s at most and reads as `unreadable`: the stored backup does not fail", () => {
      // a stand-in for coreutils' timeout that gives every call one second, so the 60 s bound is exercised without waiting for it
      writeFileSync(join(bin, "timeout"), TIMEOUT_STUB);
      chmodSync(join(bin, "timeout"), 0o755);
      const nn = newSizeNonce();
      const script = buildBackupScript(pg, "t.dump.gz", s3, nn);
      expect(script).toContain('__to="timeout 60"');
      const t0 = Date.now();
      const r = run(script, { STUB_LS: sidecars(1), STUB_STAT_HANG: "1" });
      expect(r.status).toBe(0);
      expect(lastLine(r.captured)).toBe(`TUGRA_BACKUP_SIZE.${nn}=unreadable`);
      expect(Date.now() - t0).toBeLessThan(25_000);
    });

    it("LOCAL: the sidecars' real sizes are in the total, both on the first measurement and on the re-measure", () => {
      const nn = newSizeNonce();
      const root = join(dir, "backups");
      const local = (script: string) => script.replaceAll("/etc/tugra/backups", root);
      const r = run(local(buildBackupScript(pg, "t.dump.gz", LOCAL_DEST, nn)));
      expect(r.status).toBe(0);
      const main = statSync(join(root, "db1", "t.dump.gz")).size;
      const side = readdirSync(join(root, "db1", "t.dump.gz.d")).map((f) => statSync(join(root, "db1", "t.dump.gz.d", f)).size);
      expect(side.length).toBe(3); // other1, other2, globals
      expect(lastLine(r.captured)).toBe(`TUGRA_BACKUP_SIZE.${nn}=${main + side.reduce((a, b) => a + b, 0)}`);
      const again = newSizeNonce();
      const re = run(local(buildBackupSizeScript("db1", "t.dump.gz", LOCAL_DEST, { cluster: true, nonce: again })));
      expect(parseSize(re.captured, again)).toBe(BigInt(main + side.reduce((a, b) => a + b, 0)));
      const one = newSizeNonce();
      expect(parseSize(run(local(buildBackupSizeScript("db1", "t.dump.gz", LOCAL_DEST, { cluster: false, nonce: one }))).captured, one)).toBe(BigInt(main));
    });
  });

  it("a ~2 GB-style base backup whose upload and pg_basebackup both chatter still reports its size and its WAL anchor", () => {
    const nn = newSizeNonce();
    const r = run(buildBaseBackupScript(pg, "t.basebackup.tar.gz", s3, "ts", nn), { STUB_MC_FRAMES: "4000", STUB_PG_FRAMES: "4000" });
    expect(r.status).toBe(0);
    expect(r.full.length).toBeLessThan(AGENT_CAP);
    expect(r.captured).not.toContain("…(truncated)");
    expect(parseSize(r.captured, nn)).toBe(BigInt(stored()));
    expect(parseBaseMeta(r.captured)).toMatchObject({ startLsn: "0/4000028", timeline: 1, walSegmentSize: "16MB" });
  });

  it("the PITR start point survives when it falls in the omitted middle of a very chatty checkpoint", () => {
    const nn = newSizeNonce();
    const r = run(buildBaseBackupScript(pg, "t.basebackup.tar.gz", s3, "ts", nn), { STUB_PG_BEFORE: "200", STUB_PG_FRAMES: "300" });
    expect(r.status).toBe(0);
    expect(r.captured).toContain("lines omitted");
    expect(r.captured).not.toContain("before: chatter line 100 "); // the middle is gone…
    expect(parseBaseMeta(r.captured)).toMatchObject({ startLsn: "0/4000028", timeline: 1 }); // …the anchor is not
    expect(parseSize(r.captured, nn)).toBe(BigInt(stored()));
  });

  it("the anchor survives a translated client (the script asks for the C locale) and an uploader that writes a lot to its stdout", () => {
    const nn = newSizeNonce();
    const r = run(buildBaseBackupScript(pg, "t.basebackup.tar.gz", s3, "ts", nn), { STUB_MC_STDOUT: "6000", STUB_PG_BEFORE: "100", STUB_PG_FRAMES: "100" });
    expect(r.status).toBe(0);
    expect(r.full.length).toBeLessThan(AGENT_CAP); // the uploader's stdout is dropped, it cannot crowd anything out
    expect(r.captured).not.toContain("mc stdout noise");
    expect(parseBaseMeta(r.captured)).toMatchObject({ startLsn: "0/4000028", timeline: 1, walSegmentSize: "16MB" });
    expect(parseSize(r.captured, nn)).toBe(BigInt(stored()));
    // without the C locale the same image says it in German, and no parser finds an anchor — the script must have asked for English
    expect(buildBaseBackupScript(pg, "t.basebackup.tar.gz", s3, "ts", nn)).toContain("docker exec -e LC_ALL=C");
  });

  it("the same base backup under the OLD script: the size is gone (the run records SUCCESS with an empty size)", () => {
    const old = legacyS3Script(`docker exec ctr pg_basebackup -D - -Ft`);
    const r = run(old, { STUB_MC_FRAMES: "4000", STUB_PG_FRAMES: "4000" });
    expect(legacyParseSize(r.captured)).toBeNull();
  });

  it("a volume backup whose tar and upload chatter keeps its size record too, and a failing tar keeps its exit code", () => {
    const nn = newSizeNonce();
    const script = buildVolumeBackupScript("a1", "data", "v", "t.tar.gz", s3, nn);
    const r = run(script, { STUB_DUMP_FRAMES: "3000", STUB_MC_FRAMES: "3000" });
    expect(r.status).toBe(0);
    expect(r.full.length).toBeLessThan(AGENT_CAP);
    expect(parseSize(r.captured, nn)).toBe(BigInt(stored()));
    const failing = run(script, { STUB_TAR_FAIL: "12" });
    expect(failing.status).toBe(12);
    expect(failing.captured).toContain("tar-broke");
    expect(failing.captured).not.toContain("TUGRA_BACKUP_SIZE");
    const local = run(buildVolumeBackupScript("a1", "data", "v", "t.tar.gz", LOCAL_DEST, nn).replaceAll("/etc/tugra/volume-backups", join(dir, "vb")), { STUB_DUMP_FRAMES: "3000" });
    expect(parseSize(local.captured, nn)).toBe(BigInt(statSync(join(dir, "vb", "a1", "data", "t.tar.gz")).size));
  });

  describe("a cluster restore is complete or it aborts before it touches the target", () => {
    const preflight = (dest: DestinationSpec = s3, format: number | null = 1) => [...pgClusterRestorePreflightLines("src", "t.dump.gz", dest, format), ...pgClusterRestoreLines(pg, "src", "t.dump.gz", dest, null, null, format)].join("\n");
    const restored = () => (existsSync(join(dir, "restored.log")) ? readFileSync(join(dir, "restored.log"), "utf8").match(/--- restored/g)?.length ?? 0 : 0);
    const ls = (...names: string[]) => names.map((n) => `[2026-12-05 10:00:00 UTC]  1.0KiB STANDARD ${n}`).join("\n");
    const parent = (...extra: string[]) => ls("t.dump.gz", ...extra);
    const modern = {
      STUB_LS_PARENT: parent("t.dump.gz.d/", "t.dump.gz.manifest"),
      STUB_LS: ls("other1.dump.gz", "other2.dump.gz", "globals.sql.gz"),
      STUB_MANIFEST: manifestOf(["other1", "other2"]),
    };

    it("restores every database the manifest lists, and not the roles", () => {
      const r = run(preflight(), modern);
      expect(r.status).toBe(0);
      expect(restored()).toBe(2);
    });

    it("a format-1 record whose manifest is missing aborts, with or without the folder: the record says there was one", () => {
      const neither = run(preflight(), { STUB_LS_PARENT: parent() });
      expect(neither.status).toBe(4);
      expect(neither.captured).toContain("recorded with a manifest");
      const folderOnly = run(preflight(), { STUB_LS_PARENT: parent("t.dump.gz.d/"), STUB_LS: ls("other1.dump.gz", "globals.sql.gz") });
      expect(folderOnly.status).toBe(4);
      expect(folderOnly.captured).toContain("cut off partway");
      expect(restored()).toBe(0);
    });

    it("a sidecar folder without a manifest aborts, whatever it holds — only the roles, or databases", () => {
      for (const sidecars of [ls("globals.sql.gz"), ls("other1.dump.gz", "globals.sql.gz")]) {
        const r = run(preflight(), { STUB_LS_PARENT: parent("t.dump.gz.d/"), STUB_LS: sidecars });
        expect(r.status).toBe(4);
        expect(r.captured).toContain("has no manifest");
        expect(r.captured).toContain("before it touches the target");
        expect(restored()).toBe(0);
      }
    });

    it("a database dump that vanished while the roles remain aborts, naming it", () => {
      const r = run(preflight(), { ...modern, STUB_LS: ls("other1.dump.gz", "globals.sql.gz") });
      expect(r.status).toBe(4);
      expect(r.captured).toContain("the dump of database other2 is missing");
      expect(restored()).toBe(0);
    });

    it("every sidecar gone (the folder with them) while the manifest remains aborts: it is not a legacy backup", () => {
      const noFolder = run(preflight(), { ...modern, STUB_LS_PARENT: parent("t.dump.gz.manifest") });
      expect(noFolder.status).toBe(4);
      expect(noFolder.captured).toContain("the folder stored beside the backup is gone");
      const emptyFolder = run(preflight(), { ...modern, STUB_LS: "" });
      expect(emptyFolder.status).toBe(4);
      expect(restored()).toBe(0);
    });

    it("a truncated, altered or malformed manifest aborts before the target is touched, whatever the folder still holds", () => {
      const cases: Array<[string, string, string]> = [
        ["cut off after the header", "tugra-cluster-backup 1\n", "no terminal record"],
        ["cut off after a database line", "tugra-cluster-backup 1\ndb other1\n", "no terminal record"],
        ["cut off inside the terminal record", `${manifestOf(["other1", "other2"]).split("end ")[0]}end 2`, "no terminal record"],
        ["a wrong checksum", manifestOf(["other1", "other2"], { hash: "0".repeat(64) }), "does not match its own checksum"],
        ["a database line removed after the fact (checksum no longer fits)", manifestOf(["other1", "other2"]).replace("db other2\n", ""), "does not match its own checksum"],
        ["a duplicate database line", manifestOf(["other1", "other1"], { lines: ["tugra-cluster-backup 1", "db other1", "db other1", "globals"] }), "malformed, duplicate or unknown record"],
        ["a wrong database count", manifestOf(["other1", "other2"], { count: 3 }), "malformed, duplicate or unknown record"],
        ["an unknown record", manifestOf(["other1"], { lines: ["tugra-cluster-backup 1", "db other1", "role admin", "globals"] }), "malformed, duplicate or unknown record"],
        ["a database name it cannot carry", manifestOf(["x"], { lines: ["tugra-cluster-backup 1", "db we;ird", "globals"], count: 1 }), "malformed, duplicate or unknown record"],
      ];
      for (const [name, manifest, reason] of cases) {
        const r = run(preflight(), { ...modern, STUB_MANIFEST: manifest });
        expect({ name, status: r.status }).toEqual({ name, status: 4 });
        expect(r.captured).toContain(reason);
        expect(r.captured).toContain("before it touches the target");
      }
      expect(restored()).toBe(0);
    });

    it("the roles missing, an unknown manifest format and an unreadable manifest abort too", () => {
      expect(run(preflight(), { ...modern, STUB_LS: ls("other1.dump.gz", "other2.dump.gz") }).captured).toContain("the roles (globals) are missing");
      expect(run(preflight(), { ...modern, STUB_MANIFEST: "tugra-cluster-backup 9\ndb other1\nglobals" }).captured).toContain("unknown format");
      const unreadable = run(preflight(), { ...modern, STUB_MANIFEST_FAIL: "1" });
      expect(unreadable.status).toBe(4);
      expect(unreadable.captured).toContain("could not read the backup's manifest");
    });

    it("a failing listing of the backup's folder or of its sidecars aborts with the reason, and a listing without trailing slashes works", () => {
      const a = run(preflight(), { ...modern, STUB_LS_PARENT_RC: "1" });
      expect(a.status).toBe(4);
      expect(a.captured).toContain("could not list the folder the backup is stored in");
      const b = run(preflight(), { ...modern, STUB_LS_RC: "1" });
      expect(b.status).toBe(4);
      expect(b.captured).toContain("could not list the databases stored beside the backup");
      expect(restored()).toBe(0);
      const noSlash = run(preflight(), { ...modern, STUB_LS_PARENT: parent("t.dump.gz.d", "t.dump.gz.manifest") });
      expect(noSlash.status).toBe(0);
      expect(restored()).toBe(2);
    });

    it("names that merely contain the sidecar folder's or the manifest's name are other objects (a legacy record: no folder, main database alone)", () => {
      const r = run(preflight(s3, null), { STUB_LS_PARENT: parent("t.dump.gz.dx/", "old-t.dump.gz.d/", "t.dump.gz.manifest.bak"), STUB_LS: modern.STUB_LS });
      expect(r.status).toBe(0);
      expect(restored()).toBe(0);
    });

    it("the whole restore script runs the checks before the main restore, so a failed check leaves the target untouched", () => {
      const script = buildRestoreScript(pg, "t.dump.gz", s3, "src", { format: 1 });
      expect(script.indexOf("tugra-cluster-backup 1")).toBeLessThan(script.indexOf("pg_restore"));
      const r = run(script, { STUB_LS_PARENT: parent("t.dump.gz.d/"), STUB_LS: ls("globals.sql.gz") });
      expect(r.status).toBe(4);
      expect(r.captured).toContain("has no manifest");
      expect(restored()).toBe(0); // not even the main database was restored
    });

    it("through the whole restore script: a dump that vanished beside the manifest aborts before the main database is restored, and a complete backup restores", () => {
      const script = buildRestoreScript(pg, "t.dump.gz", s3, "src", { format: 1 });
      const lost = run(script, { ...modern, STUB_LS: ls("other1.dump.gz", "globals.sql.gz") });
      expect(lost.status).toBe(4);
      expect(lost.captured).toContain("the dump of database other2 is missing");
      expect(restored()).toBe(0); // the main restore never ran
      const ok = run(script, modern);
      expect(ok.status).toBe(0);
      expect(restored()).toBe(3); // the main database and the manifest's two others
    });

    it("LOCAL, format 1: a manifest and its folder restore completely; a folder without a manifest, a missing dump or nothing at all abort", () => {
      const root = join(dir, "backups");
      const script = preflight(LOCAL_DEST).replaceAll("/etc/tugra/backups", root);
      mkdirSync(join(root, "src"), { recursive: true });
      expect(run(script).status).toBe(4); // a format-1 record with nothing beside it
      mkdirSync(join(root, "src", "t.dump.gz.d"));
      writeFileSync(join(root, "src", "t.dump.gz.d", "globals.sql.gz"), "");
      expect(run(script).captured).toContain("has no manifest");
      writeFileSync(join(root, "src", "t.dump.gz.manifest"), manifestOf(["other1"]));
      const missing = run(script);
      expect(missing.status).toBe(4);
      expect(missing.captured).toContain("the dump of database other1 is missing");
      writeFileSync(join(root, "src", "t.dump.gz.d", "other1.dump.gz"), gzipSync("x"));
      expect(run(script).status).toBe(0);
      expect(restored()).toBe(1);
    });

    it("what a real LOCAL backup wrote is what a restore accepts: the manifest lists exactly the databases it stored", () => {
      const root = join(dir, "backups");
      const local = (script: string) => script.replaceAll("/etc/tugra/backups", root);
      expect(run(local(buildBackupScript(pg, "t.dump.gz", LOCAL_DEST, newSizeNonce()))).status).toBe(0);
      expect(readFileSync(join(root, "db1", "t.dump.gz.manifest"), "utf8")).toBe(manifestOf(["other1", "other2"]));
      expect(readdirSync(join(root, "db1", "t.dump.gz.d")).sort()).toEqual(["globals.sql.gz", "other1.dump.gz", "other2.dump.gz"]);
      const r = run(local(["set -e", "set -o pipefail", ...pgClusterRestorePreflightLines("db1", "t.dump.gz", LOCAL_DEST, 1), ...pgClusterRestoreLines(pg, "db1", "t.dump.gz", LOCAL_DEST, null, null, 1)].join("\n")));
      expect(r.status).toBe(0);
      expect(restored()).toBe(2);
      // the folder lost, the manifest kept: the same backup now refuses to restore
      rmSync(join(root, "db1", "t.dump.gz.d"), { recursive: true });
      expect(run(local(["set -e", ...pgClusterRestorePreflightLines("db1", "t.dump.gz", LOCAL_DEST, 1)].join("\n"))).status).toBe(4);
    });

    it("the S3 backup stores the manifest as a sibling object of the main one, after the sidecars", () => {
      const nn = newSizeNonce();
      const r = run(buildBackupScript(pg, "t.dump.gz", s3, nn), { STUB_LS: ls("x.dump.gz") });
      expect(r.status).toBe(0);
      expect(readFileSync(objFor(mcTarget(s3.s3!, "db1", "t.dump.gz.manifest")), "utf8")).toBe(manifestOf(["other1", "other2"]));
    });
  });

  describe("control operations have deadlines of their own", () => {
    const withTimeoutStub = () => {
      writeFileSync(join(bin, "timeout"), TIMEOUT_STUB);
      chmodSync(join(bin, "timeout"), 0o755);
    };

    it("a manifest upload that hangs is killed and fails the backup (a backup without its manifest is not a backup), instead of holding it open", () => {
      withTimeoutStub();
      const t0 = Date.now();
      const r = run(buildBackupScript(pg, "t.dump.gz", s3, newSizeNonce()), { STUB_LS: "", STUB_PIPE_HANG_ON: ".manifest" });
      expect(r.status).not.toBe(0);
      expect(r.status).not.toBeNull();
      expect(r.captured).not.toContain("TUGRA_BACKUP_SIZE");
      expect(Date.now() - t0).toBeLessThan(25_000);
    });

    it("the cluster's database enumeration, the manifest upload and the local listings and manifest reads carry an explicit timeout with a kill grace", () => {
      const script = buildBackupScript(pg, "t.dump.gz", LOCAL_DEST, newSizeNonce());
      expect(script).toContain('__t30="timeout -k 5 30"');
      expect(script).toContain('__t120="timeout -k 5 120"');
      expect(script).toContain("$($__t30 docker exec");
      expect(script).toContain("$__t120 bash -o pipefail -c");
      const restore = pgClusterRestorePreflightLines("src", "t.dump.gz", LOCAL_DEST, 1).join("\n");
      expect(restore).toContain("$($__t30 ls -1");
      expect(restore).toContain("$__t30 bash -o pipefail -c 'cat "); // the read and any decryption are one bounded call
    });

    it("an encrypted manifest read is bounded as a whole: a decryption that hangs aborts the restore, not just a `cat` that hangs", () => {
      withTimeoutStub();
      const enc: DestinationSpec = { type: "LOCAL", encryption: { enabled: true, key: "k3y" } };
      const root = join(dir, "backups");
      mkdirSync(join(root, "src", "t.dump.gz.gpg.d"), { recursive: true });
      writeFileSync(join(root, "src", "t.dump.gz.gpg.manifest.gpg"), "not really gpg");
      writeFileSync(join(bin, "gpg"), "#!/bin/bash\nexec sleep 30\n"); // a decryption that never ends
      chmodSync(join(bin, "gpg"), 0o755);
      const script = [...pgClusterRestorePreflightLines("src", "t.dump.gz.gpg", enc, 1), "echo REACHED"].join("\n").replaceAll("/etc/tugra/backups", root);
      const t0 = Date.now();
      const r = run(script);
      expect(r.status).toBe(4);
      expect(r.captured).toContain("could not read the backup's manifest");
      expect(r.captured).not.toContain("REACHED");
      expect(Date.now() - t0).toBeLessThan(25_000);
    });

    it("a local listing that hangs aborts the restore, the main database untouched", () => {
      withTimeoutStub();
      const root = join(dir, "backups");
      mkdirSync(join(root, "src", "t.dump.gz.d"), { recursive: true });
      writeFileSync(join(bin, "ls"), "#!/bin/bash\nexec sleep 30\n");
      chmodSync(join(bin, "ls"), 0o755);
      const script = [...pgClusterRestorePreflightLines("src", "t.dump.gz", LOCAL_DEST, null), "echo REACHED"].join("\n").replaceAll("/etc/tugra/backups", root);
      const t0 = Date.now();
      const r = run(script);
      expect(r.status).toBe(4);
      expect(r.captured).toContain("could not list the folder the backup is stored in");
      expect(r.captured).not.toContain("REACHED");
      expect(Date.now() - t0).toBeLessThan(25_000);
    });
  });

  it("two restores of the same backup into different targets at once each keep a private progress file: the one that finishes first cannot disturb the other", async () => {
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_DIR: dir, STUB_LS_PARENT: "[2026-12-05 10:00:00 UTC]  1.0MiB STANDARD t.dump.gz" };
    const go = (db: DbSpec, name: string) =>
      new Promise<{ status: number | null; out: string }>((resolve) => {
        const file = join(dir, `${name}.sh`);
        writeFileSync(file, buildRestoreScript(db, "t.dump.gz", s3, "src", { format: null }));
        const child = spawn("bash", ["-c", `bash ${JSON.stringify(file)} 2>&1`], { env });
        let out = "";
        child.stdout.on("data", (c) => (out += c));
        child.on("close", (status) => resolve({ status, out }));
      });
    const [a, b] = await Promise.all([go({ ...pg, id: "tgtA" } as DbSpec, "a"), go({ ...pg, id: "tgtB" } as DbSpec, "b")]);
    expect(a.status).toBe(0);
    expect(b.status).toBe(0);
    expect(a.out).not.toContain("TUGRA_STALLED");
    expect(b.out).not.toContain("TUGRA_STALLED");
    const seen = readFileSync(join(dir, "seen.log"), "utf8").trim().split("\n").map(Number);
    expect(Math.max(...seen)).toBe(2); // while both ran there were two files, one each
    expect(seen[seen.length - 1]).toBe(1); // when B finished, A's file was still there
    expect(readdirSync("/tmp").filter((n) => n.startsWith("tugra-xfer.src.t.dump.gz."))).toEqual([]); // and both removed their own
    expect(buildRestoreScript(pg, "t.dump.gz", s3, "src")).toContain('__xf="/tmp/tugra-xfer.src.t.dump.gz.$$.progress"');
  }, 40_000);

  describe("a legacy record (no format: every backup from before manifests) is restored as found", () => {
    const legacy = (dest: DestinationSpec = s3) => [...pgClusterRestorePreflightLines("src", "t.dump.gz", dest, null), ...pgClusterRestoreLines(pg, "src", "t.dump.gz", dest, null, null, null)].join("\n");
    const restored = () => (existsSync(join(dir, "restored.log")) ? readFileSync(join(dir, "restored.log"), "utf8").match(/--- restored/g)?.length ?? 0 : 0);
    const ls = (...names: string[]) => names.map((n) => `[2026-12-05 10:00:00 UTC]  1.0KiB STANDARD ${n}`).join("\n");
    const withFolder = { STUB_LS_PARENT: ls("t.dump.gz", "t.dump.gz.d/"), STUB_LS: ls("other1.dump.gz", "other2.dump.gz", "globals.sql.gz") };

    it("with a sidecar folder and no manifest it restores every database found in it, and reports legacy mode with the count", () => {
      const r = run(legacy(), withFolder);
      expect(r.status).toBe(0);
      expect(restored()).toBe(2);
      expect(r.captured).toContain("TUGRA_RESTORE_MODE legacy-unverified databases=2");
      expect(restoreNote(r.captured)).toBe("legacy_unverified:2");
    });

    it("through the whole restore script the main database is restored too, after the folder was listed", () => {
      const r = run(buildRestoreScript(pg, "t.dump.gz", s3, "src", { format: null }), withFolder);
      expect(r.status).toBe(0);
      expect(restored()).toBe(3);
      expect(r.captured).toContain("legacy-unverified databases=2");
    });

    it("a folder that holds only the roles restores no other database and says databases=0; no folder at all restores the main database alone", () => {
      const rolesOnly = run(legacy(), { STUB_LS_PARENT: withFolder.STUB_LS_PARENT, STUB_LS: ls("globals.sql.gz") });
      expect(rolesOnly.status).toBe(0);
      expect(restored()).toBe(0);
      expect(rolesOnly.captured).toContain("databases=0");
      const none = run(buildRestoreScript(pg, "t.dump.gz", s3, "src", { format: null }), { STUB_LS_PARENT: ls("t.dump.gz") });
      expect(none.status).toBe(0);
      expect(restored()).toBe(1); // the main database
      expect(none.captured).toContain("databases=0");
    });

    it("fails closed: a failing parent or sidecar listing, and a folder that lists nothing, abort before the target is touched", () => {
      const parentFails = run(buildRestoreScript(pg, "t.dump.gz", s3, "src", { format: null }), { ...withFolder, STUB_LS_PARENT_RC: "1" });
      expect(parentFails.status).toBe(4);
      expect(parentFails.captured).toContain("could not list the folder the backup is stored in");
      const folderFails = run(buildRestoreScript(pg, "t.dump.gz", s3, "src", { format: null }), { ...withFolder, STUB_LS_RC: "1" });
      expect(folderFails.status).toBe(4);
      expect(folderFails.captured).toContain("could not list the databases stored beside the backup");
      const empty = run(buildRestoreScript(pg, "t.dump.gz", s3, "src", { format: null }), { ...withFolder, STUB_LS: "" });
      expect(empty.status).toBe(4);
      expect(empty.captured).toContain("exists but lists nothing");
      expect(restored()).toBe(0); // not even the main database was restored
    });

    it("LOCAL: restores what is in the folder and counts it; an unlistable or empty folder aborts", () => {
      const root = join(dir, "backups");
      const script = legacy(LOCAL_DEST).replaceAll("/etc/tugra/backups", root);
      mkdirSync(join(root, "src", "t.dump.gz.d"), { recursive: true });
      expect(run(script).status).toBe(4); // exists, lists nothing
      writeFileSync(join(root, "src", "t.dump.gz.d", "other1.dump.gz"), gzipSync("x"));
      writeFileSync(join(root, "src", "t.dump.gz.d", "globals.sql.gz"), gzipSync("x"));
      const ok = run(script);
      expect(ok.status).toBe(0);
      expect(restored()).toBe(1);
      expect(ok.captured).toContain("databases=1");
      writeFileSync(join(bin, "ls"), "#!/bin/bash\nexit 1\n");
      chmodSync(join(bin, "ls"), 0o755);
      expect(run(script).status).toBe(4);
    });
  });

  describe("a WAL batch keeps the acknowledgement of every segment", () => {
    const spoolOf = (names: string[]) => {
      const spool = join(dir, "wal");
      mkdirSync(join(spool, "db1"), { recursive: true });
      for (const n of names) writeFileSync(join(spool, "db1", n), `wal-${n}`);
      return spool;
    };

    it("shipped segments say nothing, so noisy uploads cannot hide the segments after them", () => {
      const names = Array.from({ length: 40 }, (_, i) => `0000000100000000000000${(i + 16).toString(16).toUpperCase().padStart(2, "0")}`);
      const spool = spoolOf(names);
      const r = run(buildWalShipScript("db1", names, s3).replaceAll("/etc/tugra/wal", spool), { STUB_MC_FRAMES: "3000" });
      expect(r.status).toBe(0);
      expect(r.full.length).toBeLessThan(AGENT_CAP);
      expect(parseWalShipped(r.captured).shipped).toEqual(names);
      for (const n of names) expect(existsSync(join(spool, "db1", n))).toBe(false); // every shipped segment left the spool, and every one was acknowledged
    });

    it("a segment whose stored object cannot be confirmed (mc stat fails) is NOT acknowledged and keeps its spool copy", () => {
      const names = ["000000010000000000000010"];
      const spool = spoolOf(names);
      const r = run(buildWalShipScript("db1", names, s3).replaceAll("/etc/tugra/wal", spool), { STUB_STAT_FAIL: "1" });
      expect(r.status).not.toBe(0);
      expect(parseWalShipped(r.captured)).toEqual({ shipped: [], failed: [names[0]] });
      expect(existsSync(join(spool, "db1", names[0]))).toBe(true);
    });

    it("an object that exists but whose size cannot be read does not stall shipping: it is acknowledged and leaves the spool", () => {
      const names = ["000000010000000000000010", "000000010000000000000011"];
      const spool = spoolOf(names);
      const r = run(buildWalShipScript("db1", names, s3).replaceAll("/etc/tugra/wal", spool), { STUB_STAT_NOSIZE: "1" });
      expect(r.status).toBe(0);
      expect(parseWalShipped(r.captured).shipped).toEqual(names);
      expect(existsSync(join(spool, "db1", names[0]))).toBe(false);
    });

    it("a segment whose spool copy cannot be removed is NOT acknowledged (it must stay counted as backlog)", () => {
      const names = ["000000010000000000000010", "000000010000000000000011"];
      const spool = spoolOf(names);
      writeFileSync(join(bin, "rm"), "#!/bin/bash\nexit 1\n");
      chmodSync(join(bin, "rm"), 0o755);
      const r = run(buildWalShipScript("db1", names, s3).replaceAll("/etc/tugra/wal", spool));
      expect(r.status).not.toBe(0);
      expect(parseWalShipped(r.captured)).toEqual({ shipped: [], failed: [names[0]] });
      expect(r.captured).not.toContain("TUGRA_WAL_OK");
      expect(existsSync(join(spool, "db1", names[0]))).toBe(true);
    });

    it("a failing segment stops the batch with one bounded excerpt and its FAIL line, and keeps its spool copy", () => {
      const names = ["000000010000000000000010", "000000010000000000000011"];
      const spool = spoolOf(names);
      const r = run(buildWalShipScript("db1", names, s3).replaceAll("/etc/tugra/wal", spool), { STUB_PIPE_FAIL: "5" });
      expect(r.status).not.toBe(0);
      expect(r.captured).toContain("mc: <ERROR> upload failed");
      expect(parseWalShipped(r.captured)).toEqual({ shipped: [], failed: [names[0]] });
      expect(existsSync(join(spool, "db1", names[0]))).toBe(true);
    });
  });
});
