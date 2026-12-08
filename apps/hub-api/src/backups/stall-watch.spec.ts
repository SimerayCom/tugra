import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDumpUploadScript, stallWatchLines, XFER_STALL_SEC } from "./backup-script";
import { LOCAL_DEST, type DestinationSpec } from "./destination";

const s3: DestinationSpec = { type: "S3", s3: { endpoint: "https://s3.example.com", bucket: "b", region: "r", accessKey: "a", secretKey: "s", prefix: null } as never, encryption: { enabled: false, key: "" } };

describe("a dump runs while data moves and stops on a stall", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "stall-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  // the watcher lines, then a pipe through the byte-counting stage, as the backup and restore scripts put them together
  const run = (producer: string, stallSec: number) => {
    const file = join(dir, "x.progress");
    const script = [...stallWatchLines(file, stallSec, 1), "set -e", "set -o pipefail", `{ ${producer}; } | $TUGRA_XFER 2>>'${file}' > /dev/null`, "echo DONE"].join("\n");
    const t0 = Date.now();
    const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", timeout: 60_000 });
    return { ...r, secs: (Date.now() - t0) / 1000, file };
  };

  it("a long transfer that keeps moving finishes, however long past the stall limit it runs", () => {
    const r = run("for i in 1 2 3 4 5 6; do head -c 140000 /dev/zero; sleep 1; done", 3);
    expect(r.stderr).not.toContain("TUGRA_STALLED");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("DONE");
    expect(r.secs).toBeGreaterThan(5);
    expect(existsSync(r.file)).toBe(false); // the byte count is cleaned up
  });

  it("the script's output closes when it ends, even while the watcher is between two looks", () => {
    const file = join(dir, "y.progress");
    const script = [...stallWatchLines(file, 900, 30), "set -e", `head -c 70000 /dev/zero | $TUGRA_XFER 2>>'${file}' > /dev/null`, "echo DONE"].join("\n");
    const t0 = Date.now();
    const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", timeout: 60_000 });
    expect(r.stdout).toContain("DONE");
    expect((Date.now() - t0) / 1000).toBeLessThan(5); // spawnSync returns only once stdout and stderr are closed
  });

  it("a transfer that stops moving is stopped after the stall limit, fails, and says why", () => {
    const r = run("head -c 140000 /dev/zero; sleep 40", 3);
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain("DONE");
    expect(r.stderr).toContain("TUGRA_STALLED: no data moved for 3s");
    expect(r.secs).toBeLessThan(20);
  });

  it("a scheduled dump carries the stage and the watcher; the other users of the pipe stay as they were", () => {
    const withWatch = buildDumpUploadScript("pg_dump x", "db1", "f.dump.gz", s3, null, { stallSec: XFER_STALL_SEC });
    expect(withWatch).toContain('pg_dump x | $TUGRA_XFER 2>>"$__xf" | gzip');
    expect(withWatch).toContain('__xf="/tmp/tugra-xfer.db1.f.dump.gz.$$.progress"'); // private to this invocation
    expect(withWatch).toContain(`no data moved for ${XFER_STALL_SEC}s`);
    const plain = buildDumpUploadScript("pg_dump x", "db1", "f.dump.gz", LOCAL_DEST);
    expect(plain).not.toContain("TUGRA_XFER");
    expect(plain).toContain("pg_dump x | gzip");
  });
});
