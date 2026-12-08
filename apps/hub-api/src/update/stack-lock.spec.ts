import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Real-bash tests of the host stack lock (scripts/lib/stacklock.sh), the install consistency check (stackcheck.sh) and the
// detached refresh helper (refreshhelper.sh). Docker is a PATH shim; the lock itself is the real directory protocol.
const SCRIPTS = join(__dirname, "..", "..", "..", "..", "scripts");
const LIB = join(SCRIPTS, "lib");
const BASH = execFileSync("sh", ["-c", "command -v bash"]).toString().trim();

const dir = mkdtempSync(join(tmpdir(), "stacklock-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bin = join(dir, "bin");
const state = join(dir, "state"); // alive/<name>, exited/<name>, err
for (const d of [bin, join(state, "alive")]) mkdirSync(d, { recursive: true });

// docker shim: `inspect --type container -f {{.State.Running}} X` reads the state dir; everything else is logged and scripted by env.
writeFileSync(
  join(bin, "docker"),
  `#!/bin/bash
echo "docker $*" >> "$SHIM_LOG"
last="\${@: -1}"
case "$1" in
  inspect)
    case "$*" in
      *State.Running*)
        [ -e "$SHIM_STATE/err" ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
        [ -e "$SHIM_STATE/alive/$last" ] && { echo true; exit 0; }
        [ -e "$SHIM_STATE/exited/$last" ] && { echo false; exit 0; }
        echo "Error: No such object: $last" >&2; exit 1 ;;
      *Labels*) [ "$last" = hubcid ] && { echo "\${SHIM_HUB_LABEL-0.1.0-beta.20}"; exit 0; }; echo ""; exit 0 ;;
    esac ;;
  ps) case "$*" in *service=hub-api*) [ -n "$SHIM_NO_HUB" ] || echo hubcid ;; esac; exit 0 ;;
  compose)
    case "$*" in
      *" config --images"*) printf '%b' "\${SHIM_IMAGES-ghcr.io/simeraycom/tugra-hub:0.1.0-beta.20\\\\nghcr.io/simeraycom/tugra-web:0.1.0-beta.20@sha256:abc\\\\nghcr.io/simeraycom/tugra-updater:0.1.0-beta.20\\\\npostgres:18\\\\n}"; exit 0 ;;
      *" config"*) echo "name: \${SHIM_PROJECT-tugra}"; echo "services: {}"; exit 0 ;;
      *" up -d"*) echo "compose up: $*" ; exit "\${SHIM_UP_RC:-0}" ;;
    esac ;;
esac
exit 0
`,
  { mode: 0o755 },
);
chmodSync(join(bin, "docker"), 0o755);

let n = 0;
function sh(script: string, env: Record<string, string> = {}) {
  const log = join(dir, `log-${++n}`);
  writeFileSync(log, "");
  const r = spawnSync(BASH, ["-c", script], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, SHIM_LOG: log, SHIM_STATE: state, ...env } as NodeJS.ProcessEnv });
  return { r, out: r.stdout, rc: r.status, log: readFileSync(log, "utf8") };
}
const alive = (name: string) => writeFileSync(join(state, "alive", name), "");
const gone = (name: string) => rmSync(join(state, "alive", name), { force: true });
const lib = `source ${join(LIB, "stacklock.sh")}; `;
let lockN = 0;
const freshLock = () => join(dir, `repo${++lockN}`, "backups", ".tugra-stack.lock");
const ownerOf = (lock: string) => (existsSync(join(lock, "owner")) ? readFileSync(join(lock, "owner"), "utf8").split(" ")[0] : "");

describe("stacklock.sh", () => {
  it("is valid bash and lives where the hub's host-files publisher picks it up (scripts/lib/*.sh)", () => {
    for (const f of ["stacklock.sh", "stackcheck.sh", "refreshhelper.sh"]) expect(spawnSync(BASH, ["-n", join(LIB, f)]).status).toBe(0);
  });

  it("a free lock is taken (0); a lock held by a LIVE owner is busy (1) and untouched", () => {
    const lock = freshLock();
    alive("updater1");
    expect(sh(`${lib} stacklock_acquire "${lock}" updater1 update 0`).rc).toBe(0);
    expect(ownerOf(lock)).toBe("updater1");
    alive("agent1");
    expect(sh(`${lib} stacklock_acquire "${lock}" agent1 refresh 0`).rc).toBe(1);
    expect(ownerOf(lock)).toBe("updater1");
  });

  it("a lock whose owner container is gone or stopped is taken over; a daemon that cannot answer counts as ALIVE (never steals on a hiccup)", () => {
    const lock = freshLock();
    alive("dead-soon");
    expect(sh(`${lib} stacklock_acquire "${lock}" dead-soon update 0`).rc).toBe(0);
    gone("dead-soon");
    alive("newcomer");
    expect(sh(`${lib} stacklock_acquire "${lock}" newcomer refresh 0`).rc).toBe(0);
    expect(ownerOf(lock)).toBe("newcomer");
    // daemon unreachable: busy
    writeFileSync(join(state, "err"), "");
    alive("other");
    expect(sh(`${lib} stacklock_acquire "${lock}" other refresh 0`).rc).toBe(1);
    expect(ownerOf(lock)).toBe("newcomer");
    rmSync(join(state, "err"));
    // stopped (exists, not running)
    mkdirSync(join(state, "exited"), { recursive: true });
    writeFileSync(join(state, "exited", "newcomer"), "");
    gone("newcomer");
    expect(sh(`${lib} stacklock_acquire "${lock}" other refresh 0`).rc).toBe(0);
    rmSync(join(state, "exited", "newcomer"));
  });

  it("a lock older than STACKLOCK_MAX_AGE is stale even when its owner container is still alive (a dead process in a live container)", () => {
    const lock = freshLock();
    alive("zombie");
    alive("fresh");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner"), `zombie ${Math.floor(Date.now() / 1000) - 7200} update\n`);
    expect(sh(`${lib} stacklock_acquire "${lock}" fresh refresh 0`).rc).toBe(0);
    expect(ownerOf(lock)).toBe("fresh");
  });

  it("only the owner releases: a stranger's release leaves the lock in place", () => {
    const lock = freshLock();
    alive("a");
    alive("b");
    sh(`${lib} stacklock_acquire "${lock}" a update 0`);
    expect(sh(`${lib} stacklock_release "${lock}" b`).rc).toBe(1);
    expect(ownerOf(lock)).toBe("a");
    expect(sh(`${lib} stacklock_release "${lock}" a`).rc).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  it("HANDOFF: the starter passes the lock to the detached helper; nobody else gets in meanwhile, the starter can no longer release it, and the helper's release frees it", () => {
    const lock = freshLock();
    alive("script");
    alive("helper");
    alive("update2");
    expect(sh(`${lib} stacklock_acquire "${lock}" script refresh 0`).rc).toBe(0);
    expect(sh(`${lib} stacklock_handoff "${lock}" script helper`).rc).toBe(0);
    expect(ownerOf(lock)).toBe("helper");
    // the starter's container dies (the agent is one of the services being recreated): the lock is still held by the live helper
    gone("script");
    expect(sh(`${lib} stacklock_acquire "${lock}" update2 update 0`).rc).toBe(1);
    expect(sh(`${lib} stacklock_release "${lock}" script`).rc).toBe(1);
    expect(sh(`${lib} stacklock_handoff "${lock}" script other`).rc).toBe(1); // only the holder can hand it on
    expect(sh(`${lib} stacklock_release "${lock}" helper`).rc).toBe(0);
    expect(sh(`${lib} stacklock_acquire "${lock}" update2 update 0`).rc).toBe(0);
  });

  it("a waiter gets the lock when the holder lets go; with no wait it gives up at once", async () => {
    const lock = freshLock();
    alive("holder");
    alive("waiter");
    sh(`${lib} stacklock_acquire "${lock}" holder update 0`);
    const t0 = Date.now();
    expect(sh(`${lib} stacklock_acquire "${lock}" waiter refresh 0`).rc).toBe(1);
    expect(Date.now() - t0).toBeLessThan(3000);
    const waiting = spawn(BASH, ["-c", `${lib} stacklock_acquire "${lock}" waiter refresh 20`], { env: { PATH: `${bin}:${process.env.PATH}`, SHIM_LOG: join(dir, "w.log"), SHIM_STATE: state } as NodeJS.ProcessEnv });
    const done = new Promise<number | null>((res) => waiting.on("close", (c) => res(c)));
    await new Promise((r) => setTimeout(r, 1500));
    sh(`${lib} stacklock_release "${lock}" holder`);
    expect(await done).toBe(0);
    expect(ownerOf(lock)).toBe("waiter");
  }, 30000);

  it("the helper waits for its handoff and gives up when it never comes", async () => {
    const lock = freshLock();
    alive("script");
    sh(`${lib} stacklock_acquire "${lock}" script refresh 0`);
    expect(sh(`${lib} stacklock_wait_owner "${lock}" helper 1`).rc).toBe(1);
    const waiting = spawn(BASH, ["-c", `${lib} stacklock_wait_owner "${lock}" helper 20`], { env: { PATH: `${bin}:${process.env.PATH}`, SHIM_LOG: join(dir, "w2.log"), SHIM_STATE: state } as NodeJS.ProcessEnv });
    const done = new Promise<number | null>((res) => waiting.on("close", (c) => res(c)));
    await new Promise((r) => setTimeout(r, 1200));
    sh(`${lib} stacklock_handoff "${lock}" script helper`);
    expect(await done).toBe(0);
  }, 30000);

  it("RACE: eight processes try to take over a dead owner's lock at once - exactly one wins", async () => {
    const lock = freshLock();
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner"), `ghost ${Math.floor(Date.now() / 1000)} update\n`);
    const names = Array.from({ length: 8 }, (_, i) => `racer${i}`);
    for (const nme of names) alive(nme);
    const results = await Promise.all(
      names.map(
        (nme) =>
          new Promise<number | null>((res) => {
            const p = spawn(BASH, ["-c", `${lib} stacklock_acquire "${lock}" ${nme} refresh 0`], { env: { PATH: `${bin}:${process.env.PATH}`, SHIM_LOG: join(dir, `r-${nme}.log`), SHIM_STATE: state } as NodeJS.ProcessEnv });
            p.on("close", (c) => res(c));
          }),
      ),
    );
    expect(results.filter((c) => c === 0)).toHaveLength(1);
    expect(names).toContain(ownerOf(lock));
  }, 30000);

  it("an update that is running makes a refresh wait (and the reverse): the same lock, whoever came first", () => {
    const lock = freshLock();
    alive("updater1");
    alive("agent1");
    // update.sh (the updater container) holds it; the hub's refresh script (the agent container) is refused
    sh(`${lib} stacklock_acquire "${lock}" updater1 update 0`);
    expect(sh(`${lib} stacklock_acquire "${lock}" agent1 refresh 0`).rc).toBe(1);
    sh(`${lib} stacklock_release "${lock}" updater1`);
    // the refresh holds it; an update is refused
    sh(`${lib} stacklock_acquire "${lock}" agent1 refresh 0`);
    expect(sh(`${lib} stacklock_acquire "${lock}" updater1 update 0`).rc).toBe(1);
  });
});

describe("stackcheck.sh (the install agrees on the release before anything is changed)", () => {
  const repo = () => {
    const r = join(dir, `chk${++lockN}`);
    mkdirSync(join(r, "deploy"), { recursive: true });
    writeFileSync(join(r, ".env"), "TUGRA_VERSION=0.1.0-beta.20\nOTHER=1\n");
    return r;
  };
  const verify = (r: string, env: Record<string, string> = {}, version = "0.1.0-beta.20") => sh(`source ${join(LIB, "stackcheck.sh")}; stackcheck_verify "${r}" tugra ${version}`, env);

  it("all four agree: ok", () => {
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

  it("a different compose project, a service image of another release, or a hub that serves another release are each refused", () => {
    expect(verify(repo(), { SHIM_PROJECT: "deploy" }).out).toContain("error=stack-mismatch:project");
    expect(verify(repo(), { SHIM_IMAGES: "ghcr.io/simeraycom/tugra-hub:0.1.0-beta.20\\nghcr.io/simeraycom/tugra-web:0.1.0-beta.19\\n" }).out).toContain("error=stack-mismatch:images");
    expect(verify(repo(), { SHIM_HUB_LABEL: "0.1.0-beta.19" }).out).toContain("error=stack-mismatch:hub");
    expect(verify(repo(), { SHIM_NO_HUB: "1" }).out).toContain("error=stack-mismatch:hub");
    // a registry with a port, and a digest-pinned tag, are read correctly
    expect(verify(repo(), { SHIM_IMAGES: "registry.local:5000/simeraycom/tugra-hub:0.1.0-beta.20@sha256:abc\\n" }).rc).toBe(0);
  });
});

describe("refreshhelper.sh (the detached helper that outlives the script that started it)", () => {
  const helperEnv = (extra: Record<string, string> = {}) => ({ REFRESHHELPER_DELAY: "0", REFRESHHELPER_LOCK_WAIT: "1", REFRESHHELPER_PRUNE: join(dir, "prune.sh"), ...extra });
  writeFileSync(join(dir, "prune.sh"), `#!/bin/bash\necho "prune $*" >> "$SHIM_LOG"\n`, { mode: 0o755 });
  const run = (lock: string, repo: string, env: Record<string, string> = {}) =>
    sh(`for f in stacklock stackcheck refreshhelper; do source ${LIB}/$f.sh; done; refreshhelper_run "${repo}" tugra 0.1.0-beta.20 "${lock}" helper1 tugra-updater agent; echo "rc=$?"`, helperEnv(env));
  const mkrepo = () => {
    const r = join(dir, `hr${++lockN}`);
    mkdirSync(join(r, "deploy"), { recursive: true });
    writeFileSync(join(r, ".env"), "TUGRA_VERSION=0.1.0-beta.20\n");
    return r;
  };

  it("takes nothing until the lock is handed to it: without the handoff it never recreates anything (exit 3)", () => {
    const lock = freshLock();
    alive("script");
    sh(`${lib} stacklock_acquire "${lock}" script refresh 0`);
    const r = run(lock, mkrepo());
    expect(r.out).toContain("rc=3");
    expect(r.out).toContain("TUGRA_HELPER error=no-lock");
    expect(r.log).not.toMatch(/compose .*up/);
    expect(ownerOf(lock)).toBe("script"); // not its lock: left alone
  });

  it("with the handoff: re-checks, recreates ONLY the named services with --no-deps, prunes, and releases the lock", () => {
    const lock = freshLock();
    alive("script");
    alive("helper1");
    sh(`${lib} stacklock_acquire "${lock}" script refresh 0`);
    sh(`${lib} stacklock_handoff "${lock}" script helper1`);
    const r = run(lock, mkrepo());
    expect(r.out).toContain("rc=0");
    expect(r.out).toContain("TUGRA_HELPER up=0");
    expect(r.log).toMatch(/compose --profile updater --project-directory .*\/deploy --env-file .*\/\.env -f .*docker-compose\.yml up -d --no-deps tugra-updater agent/);
    expect(r.log).toContain("prune --prune-images 0.1.0-beta.20");
    expect(r.log.indexOf("up -d")).toBeLessThan(r.log.indexOf("prune "));
    expect(existsSync(lock)).toBe(false);
  });

  it("a stack that disagrees (the .env names another release): NOTHING is recreated or pruned, exit 5, lock released", () => {
    const lock = freshLock();
    alive("script");
    alive("helper1");
    sh(`${lib} stacklock_acquire "${lock}" script refresh 0`);
    sh(`${lib} stacklock_handoff "${lock}" script helper1`);
    const repo = mkrepo();
    writeFileSync(join(repo, ".env"), "TUGRA_VERSION=0.1.0-beta.21\n");
    const r = run(lock, repo);
    expect(r.out).toContain("rc=5");
    expect(r.out).toContain("TUGRA_HELPER error=stack-mismatch");
    expect(r.log).not.toMatch(/ up -d|prune /);
    expect(existsSync(lock)).toBe(false);
  });

  it("a failed recreate reports its exit code, never prunes, and still releases the lock", () => {
    const lock = freshLock();
    alive("script");
    alive("helper1");
    sh(`${lib} stacklock_acquire "${lock}" script refresh 0`);
    sh(`${lib} stacklock_handoff "${lock}" script helper1`);
    const r = run(lock, mkrepo(), { SHIM_UP_RC: "1" });
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("TUGRA_HELPER up=1");
    expect(r.log).not.toContain("prune ");
    expect(existsSync(lock)).toBe(false);
  });

  it("the prune is skipped when the hub stops matching after the recreate (never the serving release or the rollback target)", () => {
    const lock = freshLock();
    alive("script");
    alive("helper1");
    sh(`${lib} stacklock_acquire "${lock}" script refresh 0`);
    sh(`${lib} stacklock_handoff "${lock}" script helper1`);
    // the first check passes, the second (after the recreate) does not: a rollback landed meanwhile
    const r = sh(
      `for f in stacklock stackcheck refreshhelper; do source ${LIB}/$f.sh; done
       n=0; stackcheck_verify() { n=$((n+1)); [ "$n" -eq 1 ]; }
       refreshhelper_run "${mkrepo()}" tugra 0.1.0-beta.20 "${lock}" helper1 tugra-updater; echo "rc=$?"`,
      helperEnv(),
    );
    expect(r.out).toContain("TUGRA_HELPER prune=skipped");
    expect(r.log).not.toContain("prune ");
  });
});
