import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDumpUploadScript } from "./backup-script";
import { buildBaseBackupScript, parseBaseMeta } from "./base-backup-script";
import { LOCAL_DEST, mcHostEnv, mcTarget, type DestinationSpec } from "./destination";
import { parseSize } from "./backup-runner.service";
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

const s3: DestinationSpec = {
  type: "S3",
  s3: { endpoint: "https://s3.example.com", bucket: "b", region: "r", accessKey: "a", secretKey: "s", prefix: null } as never,
  encryption: { enabled: false, key: "" },
};

// A fake MinIO client: `pipe` stores stdin as a file (and writes a progress meter to stderr when asked to, quiet flag or not — a client
// that ignores --quiet, or a dump tool that chatters, is exactly what filled the cap); `stat --json` reports that file's size.
const FAKE_MC = `#!/bin/bash
[ "$1" = "--quiet" ] && shift
case "$1" in
  pipe)
    cat > "$STUB_DIR/obj.$(printf %s "$2" | tr '/' '_')"
    awk -v n="\${STUB_MC_FRAMES:-0}" 'BEGIN { for (i = 0; i < n; i++) printf "%d.04 GiB / ?  7.05 MiB/s  00:%02d\\r", i, i % 60 }' >&2
    ;;
  stat)
    [ -n "$STUB_STAT_FAIL" ] && { echo "mc: <ERROR> Unable to stat" >&2; exit 1; }
    f="$STUB_DIR/obj.$(printf %s "$3" | tr '/' '_')"
    printf '{"status":"success","name":"x","lastModified":"2026-12-05T10:00:00Z","size":%s,"etag":"e","type":"file"}\\n' "$(wc -c < "$f" | tr -d ' ')"
    ;;
  ls) ;;
esac
`;

// A fake `docker exec`: psql answers the base-backup preflight, pg_basebackup prints its -v lines (and optional chatter) on stderr and a
// tar's worth of bytes on stdout, everything else succeeds quietly.
const FAKE_DOCKER = `#!/bin/bash
all="$*"
case "$all" in
  *" -D - "*)
    echo "pg_basebackup: initiating base backup, waiting for checkpoint to complete" >&2
    echo "pg_basebackup: checkpoint completed" >&2
    echo "pg_basebackup: write-ahead log start point: 0/4000028 on timeline 1" >&2
    awk -v n="\${STUB_PG_FRAMES:-0}" 'BEGIN { for (i = 0; i < n; i++) printf "pg_basebackup: chatter line %d with enough text to count for something real\\n", i }' >&2
    echo "pg_basebackup: write-ahead log end point: 0/4000100" >&2
    head -c "\${STUB_BASE_BYTES:-300000}" /dev/urandom
    ;;
  *current_setting*) echo "replica,0,16MB" ;;
  *pg_database_size*) echo 0 ;;
esac
exit 0
`;

describe("a backup's size survives a run that says a lot", () => {
  let dir: string;
  let bin: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bk-size-"));
    bin = join(dir, "bin");
    require("node:fs").mkdirSync(bin);
    writeFileSync(join(bin, "mc"), FAKE_MC);
    writeFileSync(join(bin, "docker"), FAKE_DOCKER);
    chmodSync(join(bin, "mc"), 0o755);
    chmodSync(join(bin, "docker"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Run a script like the agent does (from a file, stdout and stderr combined) and cut the output like the agent does. */
  const run = (script: string, env: Record<string, string> = {}) => {
    const file = join(dir, "script.sh");
    writeFileSync(file, script);
    const r = spawnSync("bash", ["-c", `bash ${JSON.stringify(file)} 2>&1`], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_DIR: dir, ...env },
      maxBuffer: 256 * 1024 * 1024,
    });
    return { status: r.status, full: r.stdout, captured: agentCaptured(r.stdout) };
  };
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

  it("the cause: with more than 64 KB before it, the old script's size line is cut off and the old reader finds none", () => {
    const r = run(legacyS3Script(chatty(3000)), { STUB_MC_FRAMES: "3000" });
    expect(r.status).toBe(0);
    expect(r.full.length).toBeGreaterThan(AGENT_CAP); // the run said more than the agent keeps…
    expect(r.captured).toContain("…(truncated)");
    expect(r.captured).not.toContain('"size"'); // …so the size line never reached the hub
    expect(legacyParseSize(r.captured)).toBeNull();
    expect(stored()).toBeGreaterThan(0); // the object WAS stored: only its size was lost
  });

  it("a dump script keeps what a long run says small, and the size is the last line the hub gets", () => {
    const script = buildDumpUploadScript(chatty(3000), "db1", "f.gz", s3);
    const r = run(script, { STUB_MC_FRAMES: "3000" });
    expect(r.status).toBe(0);
    expect(r.full.length).toBeLessThan(AGENT_CAP); // nothing to cut
    expect(r.captured).not.toContain("…(truncated)");
    expect(r.captured.trim().split("\n").pop()).toBe(`TUGRA_BACKUP_SIZE=${stored()}`);
    expect(parseSize(r.captured)).toBe(BigInt(stored()));
    expect(r.captured).toContain("lines omitted"); // the chatter is summed up, not dropped without a word
  });

  it("when a run still says more than 64 KB, a size found in what was kept is never guessed", () => {
    // 2000 bytes of noise per line on stdout (outside the script's control) fills the cap before the script ends
    const script = ["set -e", `head -c 200000 /dev/zero | tr '\\0' 'x' | fold -w 100`, `printf '\\nTUGRA_BACKUP_SIZE=1\\n'`].join("\n");
    const r = run(script);
    expect(r.captured).toContain("…(truncated)");
    expect(parseSize(r.captured)).toBeNull();
    expect(parseSize(`12 ${r.captured}`)).toBeNull(); // a number in the middle of a cut output is not the size
  });

  it("a failing dump stops the run with its exit code and shows the END of what it said", () => {
    const failing = `{ awk 'BEGIN { for (i = 0; i < 3000; i++) printf "noise %d ............................\\n", i }' >&2; echo "pg_dump: error: boom at the end" >&2; exit 3; }`;
    const r = run(buildDumpUploadScript(failing, "db1", "f.gz", s3), { STUB_MC_FRAMES: "0" });
    expect(r.status).not.toBe(0);
    expect(r.full.length).toBeLessThan(AGENT_CAP);
    expect(r.captured).toContain("pg_dump: error: boom at the end");
    expect(r.captured).not.toContain("TUGRA_BACKUP_SIZE=");
  });

  it("a stored object whose size cannot be read says so on its line, and the run still succeeds", () => {
    const r = run(buildDumpUploadScript(chatty(10), "db1", "f.gz", s3), { STUB_STAT_FAIL: "1" });
    expect(r.status).toBe(0);
    expect(r.captured.trim().split("\n").pop()).toBe("TUGRA_BACKUP_SIZE=unreadable");
    expect(parseSize(r.captured)).toBeNull();
  });

  it("LOCAL: the size is the file's, on a line of its own after a noisy dump", () => {
    const script = buildDumpUploadScript(chatty(3000), "db1", "f.gz", LOCAL_DEST).replaceAll("/etc/tugra/backups", join(dir, "backups"));
    const r = run(script);
    expect(r.status).toBe(0);
    expect(r.full.length).toBeLessThan(AGENT_CAP);
    const size = statSync(join(dir, "backups", "db1", "f.gz")).size;
    expect(r.captured.trim().split("\n").pop()).toBe(`TUGRA_BACKUP_SIZE=${size}`);
    expect(readFileSync(join(dir, "backups", "db1", "f.gz")).length).toBe(size);
  });

  it("LOCAL, atomic: a missing file is reported as unreadable, not as an empty size", () => {
    const script = buildDumpUploadScript("echo x", "db1", "f.gz", LOCAL_DEST, null, { atomicLocal: true }).replaceAll("/etc/tugra/backups", join(dir, "backups"));
    const r = run(script.replace(/^mv .*$/m, "true"));
    expect(r.status).toBe(0);
    expect(r.captured.trim().split("\n").pop()).toBe("TUGRA_BACKUP_SIZE=unreadable");
  });

  const pg: DbSpec = { id: "db1", engine: "POSTGRES", image: "postgres:16", port: 5432, hostPort: null, credentials: { username: "tugra", password: "pw", database: "app" } } as never;

  it("a ~2 GB-style base backup whose upload and pg_basebackup both chatter still reports its size and its WAL anchor", () => {
    const script = buildBaseBackupScript(pg, "t.basebackup.tar.gz", s3, "ts");
    const r = run(script, { STUB_MC_FRAMES: "4000", STUB_PG_FRAMES: "4000" });
    expect(r.status).toBe(0);
    expect(r.full.length).toBeLessThan(AGENT_CAP);
    expect(r.captured).not.toContain("…(truncated)");
    expect(parseSize(r.captured)).toBe(BigInt(stored()));
    expect(parseBaseMeta(r.captured)).toMatchObject({ startLsn: "0/4000028", timeline: 1, walSegmentSize: "16MB" });
  });

  it("the same base backup under the OLD script: the size is gone (the run records SUCCESS with an empty size)", () => {
    // the old base script = preflight lines, then the old dump script; here the old tail is enough to show the cut
    const old = legacyS3Script(`docker exec ctr pg_basebackup -D - -Ft`);
    const r = run(old, { STUB_MC_FRAMES: "4000", STUB_PG_FRAMES: "4000" });
    expect(legacyParseSize(r.captured)).toBeNull();
  });
});
