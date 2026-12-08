/**
 * The build lock lifecycle against a REAL `flock` (util-linux) on Linux: run the deploy script's own lock steps in `golang:1.25-bookworm`
 * (which has flock and /proc). Skipped when there is no docker daemon or the image is not present locally (never pulled by a test).
 * What it proves:
 *  - a build holds its lock BEFORE it touches the checkout, and FAILS (does not go on) when it cannot take it;
 *  - a sweeper that wins the lock first and deletes the lock file while holding it cannot leave the build with a lock on a deleted file: the
 *    build notices the path no longer names its inode, reopens and locks the new file;
 *  - the sweep never deletes the checkout of a build that holds its lock, however old, and removes a finished one with its generated files and lock.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDirLockSteps } from "./deploy-script";

const IMAGE = "golang:1.25-bookworm";
const have = spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status === 0;
const d = have ? describe : describe.skip;

d("build lock lifecycle (real flock in Linux)", () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "tugra-lock-"));
    mkdirSync(join(work, "builds"));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  /** The lock steps of build `bid` (app `abc`), pointed at /w/builds, then `after`. Runs in the container with /w mounted. */
  const run = (bid: string, after: string, waitSec = 60, pre = "") => {
    const steps = buildDirLockSteps("abc", bid, waitSec).join("\n").replaceAll("/etc/tugra/builds", "/w/builds");
    const script = `set -e\n${pre}\n${steps}\n${after}`;
    writeFileSync(join(work, "run.sh"), script);
    return spawnSync("docker", ["run", "--rm", "-v", `${work}:/w`, IMAGE, "bash", "/w/run.sh"], { encoding: "utf8", timeout: 120_000 });
  };
  const builds = (n: string) => join(work, "builds", n);
  const seed = (name: string) => {
    mkdirSync(builds(name));
    writeFileSync(builds(`${name}.lock`), "");
    writeFileSync(builds(`${name}.Dockerfile`), "FROM scratch");
  };

  it("takes the lock first: the path and fd 9 are the same file when the steps end, and the build goes on", () => {
    const r = run("abc-new", 'if [ "$TUGRA_LK" -ef /proc/self/fd/9 ]; then echo BOUND; fi; echo past-the-lock > /w/proof');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("BOUND");
    expect(readFileSync(join(work, "proof"), "utf8").trim()).toBe("past-the-lock");
    expect(existsSync(builds("abc-new.lock"))).toBe(true);
  });

  it("FAILS, without going on, when the lock cannot be taken (here: held by another process); nothing after the steps ran", () => {
    const r = run("abc-held", "echo ran > /w/touched", 1, `mkdir -p /w/builds; : > /w/builds/abc-held.lock; (flock 8 && sleep 30) 8>/w/builds/abc-held.lock & sleep 1`);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("TUGRA: could not take the build lock");
    expect(existsSync(join(work, "touched"))).toBe(false);
  });

  it("a sweeper that wins the lock first and deletes the lock file while holding it does not leave the build locking a deleted file", () => {
    // The sweeper holds the lock for 2 s and unlinks the lock file, then lets go; the build (started at once) is waiting on the OLD inode.
    const r = run(
      "abc-race",
      'if [ "$TUGRA_LK" -ef /proc/self/fd/9 ]; then echo BOUND; else echo STALE; fi; ls /w/builds/abc-race.lock && echo ran > /w/touched',
      30,
      `: > /w/builds/abc-race.lock; ( flock 8; sleep 2; rm -f /w/builds/abc-race.lock ) 8>>/w/builds/abc-race.lock & sleep 0.3`,
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("BOUND");
    expect(r.stdout).not.toContain("STALE");
    expect(readFileSync(join(work, "touched"), "utf8").trim()).toBe("ran");
  });

  it("the sweep leaves a build that holds its lock alone, however old, and removes a finished one with its generated files and lock", () => {
    seed("abc-finished");
    seed("abc-running");
    seed("other-app"); // another app: never touched
    const r = run("abc-new", "echo swept > /w/proof", 60, `touch -d '3 days ago' /w/builds/abc-running; mkdir -p /w/builds; (flock 8 && sleep 20) 8>>/w/builds/abc-running.lock & sleep 1`);
    expect(r.status).toBe(0);
    expect(existsSync(builds("abc-finished"))).toBe(false);
    expect(existsSync(builds("abc-finished.Dockerfile"))).toBe(false);
    expect(existsSync(builds("abc-finished.lock"))).toBe(false);
    expect(existsSync(builds("abc-running"))).toBe(true);
    expect(existsSync(builds("abc-running.Dockerfile"))).toBe(true);
    expect(existsSync(builds("other-app"))).toBe(true);
  });

  it("never sweeps its own checkout or lock", () => {
    mkdirSync(builds("abc-new"));
    const r = run("abc-new", "echo ok");
    expect(r.status).toBe(0);
    expect(existsSync(builds("abc-new"))).toBe(true);
    expect(existsSync(builds("abc-new.lock"))).toBe(true);
  });
});
