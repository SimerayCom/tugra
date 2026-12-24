import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Real-bash tests of the host stack lock (scripts/lib/stacklock.sh, a kernel flock), the install consistency check
// (stackcheck.sh) and the detached refresh helper (refreshhelper.sh). docker is a PATH shim; flock is the real flock(1) when
// the machine has one, else a tiny python stand-in with the same `flock -n <fd>` behaviour (macOS ships none).
const SCRIPTS = join(__dirname, "..", "..", "..", "..", "scripts");
const LIB = join(SCRIPTS, "lib");
const BASH = execFileSync("sh", ["-c", "command -v bash"]).toString().trim();

const dir = mkdtempSync(join(tmpdir(), "stacklock-"));
const bin = join(dir, "bin");
mkdirSync(bin, { recursive: true });
const procs: ChildProcess[] = [];
afterAll(() => {
  for (const p of procs) {
    try {
      process.kill(p.pid!, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

if (spawnSync("sh", ["-c", "command -v flock"]).status !== 0) {
  writeFileSync(
    join(bin, "flock"),
    `#!/usr/bin/env python3
import fcntl, sys
a = sys.argv[1:]
nb = False
while a and a[0].startswith("-"):
    if a[0] == "-n": nb = True
    a = a[1:]
try:
    fcntl.flock(int(a[0]), fcntl.LOCK_EX | (fcntl.LOCK_NB if nb else 0))
except BlockingIOError:
    sys.exit(1)
`,
    { mode: 0o755 },
  );
}

// docker shim: scripted by env; every call is logged. `compose config` prints a model built from SHIM_* variables.
writeFileSync(
  join(bin, "docker"),
  `#!/bin/bash
echo "docker $*" >> "$SHIM_LOG"
last="\${@: -1}"
case "$1" in
  inspect) case "$*" in *Labels*) [ "$last" = hubcid ] && { echo "\${SHIM_HUB_LABEL-0.1.0-beta.20}"; exit 0; }; echo ""; exit 0 ;; esac ;;
  ps) case "$*" in *service=hub-api*) [ -n "$SHIM_NO_HUB" ] || echo "hubcid \${SHIM_HUB_NAME:-tugra-hub-api-1}" ;; esac; exit 0 ;;
  compose)
    case "$*" in
      *" config --images"*) [ -n "$SHIM_IMAGES_PARTIAL_FAIL" ] && { printf 'ghcr.io/simeraycom/tugra-hub:0.1.0-beta.20\\n'; exit 1; }; [ -n "$SHIM_IMAGES_FAIL" ] && exit 1; printf '%b' "\${SHIM_IMAGES_LIST-x\\\\n}"; exit 0 ;;
      *" config"*)
        [ -n "$SHIM_CONFIG_FAIL" ] && exit 1
        [ -n "$SHIM_CONFIG_EMPTY" ] && exit 0
        echo "name: \${SHIM_PROJECT-tugra}"; echo "services:"
        for svc in hub-api web tugra-updater agent; do
          case "$svc" in hub-api) v=hub ;; web) v=web ;; tugra-updater) v=updater ;; agent) v=agent ;; esac
          var="SHIM_IMG_\${v}"; img="\${!var-ghcr.io/simeraycom/tugra-\${v}:0.1.0-beta.20}"
          [ "$img" = NONE ] && continue
          echo "  $svc:"; echo "    image: $img"; echo "    restart: unless-stopped"
        done
        echo "  postgres:"; echo "    image: postgres:18"
        exit 0 ;;
      *" up -d"*) echo "compose up: $*" >> "$SHIM_LOG"; [ -n "$SHIM_UP_SLEEP" ] && { echo "up-start $$" >> "$SHIM_ORDER"; sleep "$SHIM_UP_SLEEP"; echo "up-end $$" >> "$SHIM_ORDER"; }
        [ -n "$SHIM_UP_OUT" ] && echo "$SHIM_UP_OUT" >&2; exit "\${SHIM_UP_RC:-0}" ;;
    esac ;;
esac
exit 0
`,
  { mode: 0o755 },
);
chmodSync(join(bin, "docker"), 0o755);

let n = 0;
const baseEnv = (extra: Record<string, string> = {}, log = join(dir, `log-${++n}`)) => {
  writeFileSync(log, "");
  return { PATH: `${bin}:${process.env.PATH}`, SHIM_LOG: log, SHIM_ORDER: join(dir, "order"), ...extra } as NodeJS.ProcessEnv;
};
function sh(script: string, extra: Record<string, string> = {}) {
  const env = baseEnv(extra);
  const r = spawnSync(BASH, ["-c", script], { encoding: "utf8", env });
  return { r, out: r.stdout, rc: r.status, log: readFileSync(env.SHIM_LOG as string, "utf8") };
}
let lockN = 0;
const freshLock = () => join(dir, `repo${++lockN}`, "backups", ".tugra-stack.flock");
const lib = `source ${join(LIB, "stacklock.sh")}; `;
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A background process that takes the lock and then becomes `sleep` (so the lock lives in that very pid), reporting HELD. */
async function holder(lock: string, extra: Record<string, string> = {}): Promise<ChildProcess> {
  const p = spawn(BASH, ["-c", `${lib} stacklock_acquire "${lock}" 0 || exit 9; echo HELD; exec sleep 600`], { env: baseEnv(extra) });
  procs.push(p);
  await new Promise<void>((res, rej) => {
    p.stdout!.on("data", (d) => String(d).includes("HELD") && res());
    p.on("close", (c) => rej(new Error(`holder exited ${c}`)));
  });
  return p;
}
const waitClosed = (p: ChildProcess) => new Promise<void>((res) => (p.exitCode !== null || p.signalCode ? res() : p.on("close", () => res())));

describe("stacklock.sh (kernel flock)", () => {
  it("all three libraries are valid bash and live where the hub's host-files publisher picks them up (scripts/lib/*.sh)", () => {
    for (const f of ["stacklock.sh", "stackcheck.sh", "refreshhelper.sh"]) expect(spawnSync(BASH, ["-n", join(LIB, f)]).status).toBe(0);
  });

  it("there is NO owner file, hostname id, stale detection, age takeover or steal protocol left to get wrong", () => {
    const src = readFileSync(join(LIB, "stacklock.sh"), "utf8").replace(/^#.*$/gm, "");
    expect(src).not.toMatch(/hostname|\.steal|MAX_AGE|docker inspect|mkdir "\$dir"|stale|handoff/i);
  });

  it("a free lock is taken (0); a held one is busy (1) at once for a zero-wait caller", async () => {
    const lock = freshLock();
    const h = await holder(lock);
    const t0 = Date.now();
    expect(sh(`${lib} stacklock_acquire "${lock}" 0`).rc).toBe(1);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(sh(`${lib} stacklock_busy "${lock}"`).rc).toBe(0);
    process.kill(h.pid!, "SIGKILL");
    await waitClosed(h);
    expect(sh(`${lib} stacklock_busy "${lock}"`).rc).toBe(1);
    expect(sh(`${lib} stacklock_acquire "${lock}" 0`).rc).toBe(0);
  });

  it("a holder killed with SIGKILL frees the lock by itself - nothing to detect, nothing to age out", async () => {
    const lock = freshLock();
    const h = await holder(lock);
    expect(sh(`${lib} stacklock_acquire "${lock}" 0`).rc).toBe(1);
    process.kill(h.pid!, "SIGKILL");
    await waitClosed(h);
    expect(sh(`${lib} stacklock_acquire "${lock}" 0`).rc).toBe(0);
  }, 30000);

  it("a PAUSED holder (SIGSTOP) still holds it: nobody else may recreate services meanwhile; resuming and ending frees it", async () => {
    const lock = freshLock();
    const h = await holder(lock);
    process.kill(h.pid!, "SIGSTOP");
    await sleepMs(300);
    expect(sh(`${lib} stacklock_acquire "${lock}" 0`).rc).toBe(1);
    expect(sh(`${lib} stacklock_acquire "${lock}" 2`).rc).toBe(1); // even waiting a while does not break in
    process.kill(h.pid!, "SIGCONT");
    process.kill(h.pid!, "SIGKILL");
    await waitClosed(h);
    expect(sh(`${lib} stacklock_acquire "${lock}" 0`).rc).toBe(0);
  }, 30000);

  it("the facility is validated, not assumed: a missing flock, a lock file that cannot be opened, or a flock that fails is an ERROR (2), never busy and never a silent pass", () => {
    const lock = freshLock();
    expect(sh(`${lib} stacklock_acquire "${lock}" 0`, { STACKLOCK_FLOCK_BIN: "/nonexistent/flock" }).rc).toBe(2);
    expect(sh(`${lib} stacklock_ready "${lock}"`, { STACKLOCK_FLOCK_BIN: "/nonexistent/flock" }).rc).toBe(1);
    // the lock path is a directory: it cannot be opened for writing
    mkdirSync(lock, { recursive: true });
    expect(sh(`${lib} stacklock_acquire "${lock}" 0`).rc).toBe(2);
    // ...and readiness is judged on THAT path, not on a sibling probe file next to it (which opens fine in the same directory)
    expect(sh(`${lib} stacklock_ready "${lock}"`).rc).toBe(1);
    // a flock that fails (any status but "busy") is the tool failing
    const bad = join(dir, "badflock");
    writeFileSync(bad, "#!/bin/sh\nexit 64\n", { mode: 0o755 });
    expect(sh(`${lib} stacklock_acquire "${freshLock()}" 0`, { STACKLOCK_FLOCK_BIN: bad }).rc).toBe(2);
    expect(sh(`${lib} stacklock_ready "${freshLock()}"`, { STACKLOCK_FLOCK_BIN: bad }).rc).toBe(1);
  });

  it("stacklock_ready proves the facility on the REAL lock file: it works while that lock is held by someone else, and leaves nothing behind", async () => {
    const lock = freshLock();
    expect(sh(`${lib} stacklock_ready "${lock}"; echo rc=$?`).out).toContain("rc=0");
    const h = await holder(lock);
    expect(sh(`${lib} stacklock_ready "${lock}"; echo rc=$?`).out).toContain("rc=0");
    process.kill(h.pid!, "SIGKILL");
    await waitClosed(h);
    const left = spawnSync("sh", ["-c", `ls "$(dirname "${lock}")" | grep -c ready || true`], { encoding: "utf8" }).stdout.trim();
    expect(left).toBe("0");
  });

  it("an abandoned lock FILE (left behind by anything, with any content) never strands a zero-wait caller", () => {
    const lock = freshLock();
    mkdirSync(join(lock, ".."), { recursive: true });
    writeFileSync(lock, "ghost 1 update\n");
    expect(sh(`${lib} stacklock_acquire "${lock}" 0`).rc).toBe(0);
  });

  it("release frees it for the next taker; a second acquire in the same shell is refused rather than opening another descriptor", () => {
    const lock = freshLock();
    const r = sh(`${lib} stacklock_acquire "${lock}" 0; echo a=$?; stacklock_acquire "${lock}" 0; echo b=$?; stacklock_release; ( ${lib} stacklock_acquire "${lock}" 0; echo c=$? )`);
    expect(r.out).toMatch(/a=0\s+b=2\s+c=0/);
  });

  it("RELEASE RACING ACQUIRE: a waiter gets the lock the moment the holder lets go, and never two at once", async () => {
    const lock = freshLock();
    for (let i = 0; i < 6; i++) {
      const h = await holder(lock);
      const waiter = spawn(BASH, ["-c", `${lib} stacklock_acquire "${lock}" 20; echo rc=$?; sleep 0.3`], { env: baseEnv() });
      procs.push(waiter);
      let out = "";
      waiter.stdout!.on("data", (d) => (out += d));
      await sleepMs(300 + i * 50);
      process.kill(h.pid!, "SIGKILL");
      await waitClosed(h);
      await waitClosed(waiter);
      expect(out).toContain("rc=0");
    }
  }, 60000);

  it("an update blocks a refresh, and a refresh blocks an update: the same lock, whoever came first", async () => {
    const lock = freshLock();
    const update = await holder(lock); // update.sh holding it for its job
    const refresh = sh(`for f in stacklock stackcheck refreshhelper; do source ${LIB}/$f.sh; done; REFRESHHELPER_LOCK_WAIT=0 refreshhelper_run /srv tugra 0.1.0-beta.20 "${lock}" "" tugra-updater; echo "rc=$?"`);
    expect(refresh.out).toContain("TUGRA_HELPER error=lock-busy");
    expect(refresh.out).toContain("rc=3");
    expect(refresh.log).not.toMatch(/compose .* up/);
    process.kill(update.pid!, "SIGKILL");
    await waitClosed(update);
    // and the reverse: a refresh helper working (compose up sleeping) blocks an update's zero-wait acquire
    const repo = join(dir, `rev${++lockN}`);
    mkdirSync(join(repo, "deploy"), { recursive: true });
    writeFileSync(join(repo, ".env"), "TUGRA_VERSION=0.1.0-beta.20\n");
    const helper = spawn(BASH, ["-c", `for f in stacklock stackcheck refreshhelper; do source ${LIB}/$f.sh; done; REFRESHHELPER_DELAY=0 refreshhelper_run "${repo}" tugra 0.1.0-beta.20 "${lock}" "" tugra-updater`], { env: baseEnv({ SHIM_UP_SLEEP: "4", REFRESHHELPER_PRUNE: "/bin/true" }) });
    procs.push(helper);
    let hout = "";
    helper.stdout!.on("data", (d) => (hout += d));
    for (let i = 0; i < 40 && !hout.includes("verified"); i++) await sleepMs(100);
    expect(hout).toContain("TUGRA_HELPER locked");
    expect(sh(`${lib} stacklock_acquire "${lock}" 0`).rc).toBe(1);
    await waitClosed(helper);
    expect(sh(`${lib} stacklock_acquire "${lock}" 0`).rc).toBe(0);
  }, 60000);
});

describe("stackcheck.sh (the install agrees on the release before anything is changed)", () => {
  const repo = () => {
    const r = join(dir, `chk${++lockN}`);
    mkdirSync(join(r, "deploy"), { recursive: true });
    writeFileSync(join(r, ".env"), "TUGRA_VERSION=0.1.0-beta.20\nOTHER=1\n");
    return r;
  };
  const verify = (r: string, env: Record<string, string> = {}, version = "0.1.0-beta.20") => sh(`source ${join(LIB, "stackcheck.sh")}; stackcheck_verify "${r}" tugra ${version}`, { SHIM_IMAGES_LIST: "x\\n", ...env });

  it("all four required services, the project, .env and the live hub agree: ok", () => {
    expect(verify(repo()).rc).toBe(0);
  });

  it("a .env left on ANOTHER release (rollback leaves .env on the failed target while the older hub still serves) changes nothing: stack-mismatch:env", () => {
    const r = repo();
    writeFileSync(join(r, ".env"), "TUGRA_VERSION=0.1.0-beta.21\n");
    const v = verify(r);
    expect(v.rc).toBe(1);
    expect(v.out).toContain("TUGRA_STEP error=stack-mismatch:env");
    expect(v.log).not.toMatch(/compose .*up/);
  });

  it("a different compose project, or a hub that serves another release (or none), is refused", () => {
    expect(verify(repo(), { SHIM_PROJECT: "deploy" }).out).toContain("error=stack-mismatch:project");
    expect(verify(repo(), { SHIM_HUB_LABEL: "0.1.0-beta.19" }).out).toContain("error=stack-mismatch:hub");
    expect(verify(repo(), { SHIM_NO_HUB: "1" }).out).toContain("error=stack-mismatch:hub");
  });

  it("NO FAIL-OPEN: a compose model that does not resolve, an empty one, or an empty/failing image list is a FAILURE", () => {
    for (const env of [{ SHIM_CONFIG_FAIL: "1" }, { SHIM_CONFIG_EMPTY: "1" }, { SHIM_IMAGES_FAIL: "1" }, { SHIM_IMAGES_LIST: "" }, { SHIM_IMAGES_PARTIAL_FAIL: "1" }] as Record<string, string>[]) {
      const v = verify(repo(), env);
      expect(v.rc).toBe(1);
      expect(v.out).toContain("error=stack-mismatch:compose");
    }
  });

  it("a container that only has the hub's labels (from its image) is not the hub that is serving", () => {
    for (const n of ["tugra_clx1", "brave_curie", "tugra_x-probe-7"]) expect(verify(repo(), { SHIM_HUB_NAME: n }).out).toContain("stack-mismatch:hub");
  });

  it("EVERY required service must name an image of this release: a missing service, another tag or an untagged image is refused (any repository, any pin)", () => {
    for (const env of [{ SHIM_IMG_agent: "NONE" }, { SHIM_IMG_web: "ghcr.io/simeraycom/tugra-web:0.1.0-beta.19" }, { SHIM_IMG_updater: "ghcr.io/simeraycom/tugra-updater" }, { SHIM_IMG_hub: "registry.local/hub:latest" }] as Record<string, string>[]) {
      const v = verify(repo(), env);
      expect(v.rc).toBe(1);
      expect(v.out).toContain("error=stack-mismatch:images");
    }
    // a mirror with a registry port, and digest-pinned tags, are read correctly
    expect(verify(repo(), { SHIM_IMG_hub: "registry.local:5000/simeraycom/tugra-hub:0.1.0-beta.20@sha256:abc", SHIM_IMG_web: "mirror/web:v0.1.0-beta.20" }).rc).toBe(0);
  });
});

describe("refreshhelper.sh (the detached helper that outlives the script that started it)", () => {
  const mkrepo = () => {
    const r = join(dir, `hr${++lockN}`);
    mkdirSync(join(r, "deploy"), { recursive: true });
    writeFileSync(join(r, ".env"), "TUGRA_VERSION=0.1.0-beta.20\n");
    return r;
  };
  writeFileSync(join(dir, "update.sh"), `#!/bin/bash\necho "update.sh $*" >> "$SHIM_LOG"\n[ -n "$UPDATE_FAIL" ] && exit 1\nexit 0\n`, { mode: 0o755 });
  const run = (lock: string, repo: string, env: Record<string, string> = {}, hf = "", svcs = "tugra-updater agent") =>
    sh(`for f in stacklock stackcheck refreshhelper; do source ${LIB}/$f.sh; done; refreshhelper_run "${repo}" tugra 0.1.0-beta.20 "${lock}" "${hf}" ${svcs}; echo "rc=$?"`, { REFRESHHELPER_DELAY: "0", REFRESHHELPER_LOCK_WAIT: "1", REFRESHHELPER_UPDATE: join(dir, "update.sh"), REFRESHHELPER_PRUNE: join(dir, "update.sh"), SHIM_IMAGES_LIST: "x\\n", ...env });

  it("takes the lock ITSELF (no handoff) and says so: locked, verified, then recreates ONLY the named services with --no-deps and prunes", () => {
    const r = run(freshLock(), mkrepo());
    expect(r.out).toContain("rc=0");
    expect(r.out.indexOf("TUGRA_HELPER locked")).toBeLessThan(r.out.indexOf("TUGRA_HELPER verified"));
    expect(r.out).toContain("TUGRA_HELPER up=0 diag=unknown");
    expect(r.log).toMatch(/compose --profile updater --project-directory .*\/deploy --env-file .*\/\.env -f .*docker-compose\.yml up -d --no-deps tugra-updater agent/);
    expect(r.log).toContain("update.sh --prune-images 0.1.0-beta.20");
    expect(r.log.indexOf("up -d")).toBeLessThan(r.log.indexOf("--prune-images"));
  });

  it("applies the signed host files (only when a digest is given) AFTER the check and BEFORE the recreate", () => {
    const r = run(freshLock(), mkrepo(), {}, "c".repeat(64));
    expect(r.out).toContain("TUGRA_HELPER hostfiles=applied");
    expect(r.log).toContain(`update.sh --apply-host-files 0.1.0-beta.20 ${"c".repeat(64)}`);
    expect(r.out.indexOf("verified")).toBeLessThan(r.out.indexOf("hostfiles=applied"));
    expect(r.log.indexOf("--apply-host-files")).toBeLessThan(r.log.indexOf("up -d"));
    expect(run(freshLock(), mkrepo(), { UPDATE_FAIL: "1" }, "c".repeat(64)).out).toContain("TUGRA_HELPER hostfiles=failed");
    expect(run(freshLock(), mkrepo()).log).not.toContain("--apply-host-files");
  });

  it("a stack that disagrees (the .env names another release): NOTHING is applied, recreated or pruned (exit 5)", () => {
    const repo = mkrepo();
    writeFileSync(join(repo, ".env"), "TUGRA_VERSION=0.1.0-beta.21\n");
    const r = run(freshLock(), repo, {}, "c".repeat(64));
    expect(r.out).toContain("rc=5");
    expect(r.out).toContain("TUGRA_HELPER error=stack-mismatch:env");
    expect(r.out).not.toContain("verified");
    expect(r.log).not.toMatch(/ up -d|--prune-images|--apply-host-files/);
  });

  it("the SAME check guards the updater's own self-refresh path: an empty compose model refuses it (no fail-open)", () => {
    const r = run(freshLock(), mkrepo(), { SHIM_CONFIG_EMPTY: "1" }, "", "tugra-updater");
    expect(r.out).toContain("TUGRA_HELPER error=stack-mismatch:compose");
    expect(r.log).not.toMatch(/ up -d/);
  });

  it("a failed recreate reports its exit status and a CLASS, never the compose output; no prune", () => {
    const r = run(freshLock(), mkrepo(), { SHIM_UP_RC: "1", SHIM_UP_OUT: "Error response from daemon: pull access denied for https://deploy:hunter2-s3cret@ghcr.io password: short-secret TOKEN=abc" });
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("TUGRA_HELPER up=1 diag=registry_denied");
    expect(r.out + r.log.replace(/compose up:.*/g, "")).not.toMatch(/hunter2|short-secret|TOKEN=abc/);
    expect(r.out).not.toMatch(/https?:\/\//);
    expect(r.log).not.toContain("--prune-images");
  });

  it("TWO HELPERS at once: the second waits for the first and runs after it (never overlapping), or gives up with lock-busy", async () => {
    const lock = freshLock();
    const repo = mkrepo();
    const order = join(dir, "order");
    writeFileSync(order, "");
    const mk = (wait: string) => spawn(BASH, ["-c", `for f in stacklock stackcheck refreshhelper; do source ${LIB}/$f.sh; done; REFRESHHELPER_DELAY=0 REFRESHHELPER_LOCK_WAIT=${wait} refreshhelper_run "${repo}" tugra 0.1.0-beta.20 "${lock}" "" tugra-updater; echo "rc=$?"`], { env: baseEnv({ SHIM_UP_SLEEP: "2", REFRESHHELPER_PRUNE: "/bin/true", SHIM_IMAGES_LIST: "x\\n" }) });
    const a = mk("1");
    procs.push(a);
    await sleepMs(500);
    const b = mk("20");
    procs.push(b);
    const c = mk("0");
    procs.push(c);
    let bo = "";
    let co = "";
    b.stdout!.on("data", (d) => (bo += d));
    c.stdout!.on("data", (d) => (co += d));
    await Promise.all([waitClosed(a), waitClosed(b), waitClosed(c)]);
    const lines = readFileSync(order, "utf8").split("\n").filter(Boolean).map((l) => l.split(" ")[0]);
    expect(co).toContain("TUGRA_HELPER error=lock-busy"); // zero-wait: a clear busy, not a hang
    expect(bo).toContain("rc=0");
    expect(lines).toEqual(["up-start", "up-end", "up-start", "up-end"]); // strictly one recreate at a time
  }, 60000);
});
