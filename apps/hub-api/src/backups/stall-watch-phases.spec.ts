import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRestoreScript, stallWatchLines } from "./backup-script";
import { LOCAL_DEST } from "./destination";

/**
 * A restore of a big database goes quiet twice without being stuck: after its last byte was read, `pg_restore` still builds the indexes
 * (minutes to hours on a big table), and the cluster's other databases follow the main one. The watcher may only judge "no byte for N
 * seconds" while a transfer stage (`dd`) is alive; when none is, nothing is moving because nothing is supposed to.
 */
describe("the stall watcher judges a transfer only while one is running", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "stall-ph-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (body: string[], stallSec: number) => {
    const file = join(dir, "x.progress");
    const script = [...stallWatchLines(file, stallSec, 1), "set -e", "set -o pipefail", ...body.map((l) => l.replaceAll("$FILE", `'${file}'`)), "echo DONE"].join("\n");
    const t0 = Date.now();
    const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", timeout: 60_000 });
    return { ...r, secs: (Date.now() - t0) / 1000 };
  };

  it("after the last byte, a long quiet phase (the index builds of a restore) is not a stall", () => {
    const r = run([`head -c 140000 /dev/zero | $TUGRA_XFER 2>>$FILE > /dev/null`, `sleep 9`], 3);
    expect(r.stderr).not.toContain("TUGRA_STALLED");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("DONE");
    expect(r.secs).toBeGreaterThan(8);
  });

  it("a second transfer stage after the first one (the cluster's other databases) is watched and may run longer than the stall limit", () => {
    const r = run([
      `head -c 140000 /dev/zero | $TUGRA_XFER 2>>$FILE > /dev/null`,
      `sleep 5`,
      `{ for i in 1 2 3 4 5 6; do head -c 140000 /dev/zero; sleep 1; done; } | $TUGRA_XFER 2>>$FILE > /dev/null`,
    ], 3);
    expect(r.stderr).not.toContain("TUGRA_STALLED");
    expect(r.status).toBe(0);
  });

  it("…and a second stage that really stops is still caught", () => {
    const r = run([
      `head -c 140000 /dev/zero | $TUGRA_XFER 2>>$FILE > /dev/null`,
      `{ head -c 140000 /dev/zero; sleep 40; } | $TUGRA_XFER 2>>$FILE > /dev/null`,
    ], 3);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("TUGRA_STALLED: no data moved for 3s");
    expect(r.secs).toBeLessThan(25);
  });

  it("the restore script counts the cluster's other databases through the same stage as the main one", () => {
    const script = buildRestoreScript({ id: "dst", engine: "POSTGRES", image: "postgres:16", port: 5432, credentials: { username: "tugra", password: "pw", database: "app" } }, "f.dump.gz", LOCAL_DEST, "src");
    const stage = "$TUGRA_XFER 2>>/tmp/tugra-xfer.src.f.dump.gz.progress";
    // the main object's pipe and the loop over the other databases both carry the stage
    expect(script.split(stage).length - 1).toBe(2);
  });
});
