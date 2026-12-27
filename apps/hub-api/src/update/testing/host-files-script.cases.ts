import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { HOST_FILES_HEADER, buildHostFilesManifest, hostFilesDigest, sha256Hex } from "../host-files";
import { derivePublicKeyB64, seedToPrivateKey, signDetached } from "../manifest-merge";
import { buildReleaseRecord, canonicalizeReleaseRecord } from "../release-record";
import { UPDATER_DIGEST, entryForJob, publishVersions } from "./signed-release-stand-in";
import type { ChannelEntry } from "../update-manifest";

/**
 * Drives the REAL scripts/update.sh + scripts/lib/hostfiles.sh end to end (non-dry, PATH shims for docker,
 * redis-cli and curl; real openssl, real sha256sum) against a throwaway "checkout" and a fake release server whose
 * files are produced by the SAME TypeScript module the release runner uses — so the format, the ed25519 signature
 * and the path rule are verified across both implementations.
 */

const SCRIPTS = join(__dirname, "..", "..", "..", "..", "..", "scripts");
const REAL_UPDATE = readFileSync(join(SCRIPTS, "update.sh"), "utf8");
const REAL_SNAPSHOT = readFileSync(join(SCRIPTS, "lib", "snapshot.sh"), "utf8");
const REAL_HOSTFILES = readFileSync(join(SCRIPTS, "lib", "hostfiles.sh"), "utf8");
const REAL_IMAGES = readFileSync(join(SCRIPTS, "lib", "images.sh"), "utf8");
const REAL_CHECKOUT = readFileSync(join(SCRIPTS, "lib", "checkout.sh"), "utf8");
const REAL_STACKLOCK = readFileSync(join(SCRIPTS, "lib", "stacklock.sh"), "utf8");
const REAL_STACKCHECK = readFileSync(join(SCRIPTS, "lib", "stackcheck.sh"), "utf8");
const REAL_REFRESHHELPER = readFileSync(join(SCRIPTS, "lib", "refreshhelper.sh"), "utf8");
const HAS_FLOCK = spawnSync("sh", ["-c", "command -v flock"]).status === 0;
/** The real sleep(1), resolved before any rig's bin dir is on PATH. */
const REAL_SLEEP = spawnSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).stdout.trim();
const BASH = execFileSync("sh", ["-c", "command -v bash"]).toString().trim();

const BASE_URL = "https://example.test/tugra";
const OLD_COMPOSE = "name: tugra\n# old compose\nservices:\n  hub-api:\n    image: ghcr.io/simeraycom/tugra-hub:${TUGRA_VERSION:-latest}${TUGRA_HUB_DIGEST:+@sha256:}${TUGRA_HUB_DIGEST:-}\n  web:\n    image: ghcr.io/simeraycom/tugra-web:${TUGRA_VERSION:-latest}${TUGRA_WEB_DIGEST:+@sha256:}${TUGRA_WEB_DIGEST:-}\n";
const NEW_COMPOSE = OLD_COMPOSE.replace("# old compose", "# new compose (adds a service)");
const OLD_INSTALL = "#!/usr/bin/env bash\n# old installer\n";
const NEW_INSTALL = "#!/usr/bin/env bash\n# new installer\n";

function keypair() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const seedB64 = Buffer.from(privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32)).toString("base64");
  const priv = seedToPrivateKey(seedB64);
  return { priv, publicKeyB64: derivePublicKeyB64(priv) };
}

// Does this machine's openssl verify ed25519 (OpenSSL >= 3; macOS' stock LibreSSL cannot)? The sidecar image ships
// OpenSSL 3, and so does CI — without it these end-to-end checks cannot run, so they skip rather than lie.
function opensslVerifiesEd25519(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "hf-probe-"));
  try {
    const { priv, publicKeyB64 } = keypair();
    writeFileSync(join(dir, "m"), "probe\n");
    writeFileSync(join(dir, "m.sig"), signDetached(priv, "probe\n"));
    const r = spawnSync(BASH, ["-c", `. "${join(SCRIPTS, "lib", "hostfiles.sh")}"; hf_verify_sig "${join(dir, "m")}" "${join(dir, "m.sig")}" "${publicKeyB64}"`], { encoding: "utf8" });
    return r.status === 0;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const suite = opensslVerifiesEd25519() ? describe : describe.skip;

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

interface Rig {
  dir: string;
  repo: string;
  rel: string;
  envFile: string;
  log: string;
  pub: string;
  priv: ReturnType<typeof keypair>["priv"];
  envText: string;
  /** true: the test published its own versions.json; otherwise each run publishes the one an honest hub read before it queued the job. */
  ownVersions?: boolean;
}
const site = (rig: Rig) => join(rig.dir, "site");
function publishForJob(rig: Rig, job: Record<string, string>) {
  if (!rig.ownVersions) publishVersions(site(rig), rig.priv, { beta: entryForJob(job) });
}

const ENV_LINES = ["POSTGRES_PASSWORD=s3cr3t-do-not-touch", "JWT_ACCESS_SECRET=abc/def+ghi==", "HUB_PUBLIC_URL=https://hub.example.com", "CUSTOM_SETTING=keep me"];

function makeRig(extraEnv: string[] = []): Rig {
  const dir = mkdtempSync(join(tmpdir(), "hf-rig-"));
  dirs.push(dir);
  const repo = join(dir, "repo");
  const bin = join(dir, "bin");
  const rel = join(dir, "rel");
  for (const d of [join(repo, "scripts", "lib"), join(repo, "deploy"), bin, rel]) mkdirSync(d, { recursive: true });
  writeFileSync(join(repo, "scripts", "update.sh"), REAL_UPDATE, { mode: 0o755 });
  writeFileSync(join(repo, "scripts", "lib", "snapshot.sh"), REAL_SNAPSHOT, { mode: 0o755 });
  writeFileSync(join(repo, "scripts", "lib", "hostfiles.sh"), REAL_HOSTFILES, { mode: 0o755 });
  writeFileSync(join(repo, "scripts", "lib", "images.sh"), REAL_IMAGES, { mode: 0o755 });
  writeFileSync(join(repo, "scripts", "lib", "checkout.sh"), REAL_CHECKOUT, { mode: 0o755 });
  writeFileSync(join(repo, "scripts", "lib", "stacklock.sh"), REAL_STACKLOCK, { mode: 0o755 });
  writeFileSync(join(repo, "scripts", "lib", "stackcheck.sh"), REAL_STACKCHECK, { mode: 0o755 });
  writeFileSync(join(repo, "scripts", "lib", "refreshhelper.sh"), REAL_REFRESHHELPER, { mode: 0o755 });
  // flock(1) is the host stack lock; machines without it (macOS) get a python stand-in with the same `flock -n <fd>` behaviour
  // sleep(1) as the job sees it. With SHIM_DEADLINE_FROM_STUCK set to the deadline, the update's deadline sleep (that argument alone) first
  // waits until the job is stuck where the test hangs it: the deadline then always falls on the hang, never before the job gets there on
  // a slow machine (where it caught the job early and the outcome under test never happened). Every other sleep is the real one.
  writeFileSync(join(bin, "sleep"), `#!/bin/sh\nif [ -n "$SHIM_DEADLINE_FROM_STUCK" ] && [ "$#" -eq 1 ] && [ "$1" = "$SHIM_DEADLINE_FROM_STUCK" ]; then\n  while [ ! -e "$SHIM_STATE.stuck" ]; do ${REAL_SLEEP} 0.05; done\nfi\nexec ${REAL_SLEEP} "$@"\n`, { mode: 0o755 });
  if (!HAS_FLOCK) writeFileSync(join(bin, "flock"), "#!/usr/bin/env python3\nimport fcntl, sys\na = sys.argv[1:]\nnb = False\nwhile a and a[0].startswith('-'):\n    nb = nb or a[0] == '-n'\n    a = a[1:]\ntry:\n    fcntl.flock(int(a[0]), fcntl.LOCK_EX | (fcntl.LOCK_NB if nb else 0))\nexcept BlockingIOError:\n    sys.exit(1)\n", { mode: 0o755 });
  writeFileSync(join(repo, "scripts", "install.sh"), OLD_INSTALL, { mode: 0o755 });
  writeFileSync(join(repo, "deploy", "docker-compose.yml"), OLD_COMPOSE);
  const { priv, publicKeyB64 } = keypair();
  const envText = ["TUGRA_VERSION=0.1.0", ...ENV_LINES, `UPDATE_MANIFEST_URL=${BASE_URL}/versions.json`, `UPDATE_PUBLISHER_KEY=${publicKeyB64}`, ...extraEnv].join("\n") + "\n";
  const envFile = join(repo, ".env");
  writeFileSync(envFile, envText);
  const log = join(dir, "calls.log");
  writeFileSync(log, "");

  // docker: logs everything; behaviour switches via env (SHIM_*).
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/bash
echo "docker $*" >> "$SHIM_LOG"
case "$1" in
  inspect)
    case "$*" in
      *State.Running*) for n in $SHIM_ALIVE; do [ "\${@: -1}" = "$n" ] && { echo true; exit 0; }; done; echo "Error: No such object: \${@: -1}" >&2; exit 1 ;;
      *Mounts*) echo "/host/checkout"; exit 0 ;;
      *Config.Image*) echo "\${SHIM_UPDATER_HAVE:-ghcr.io/simeraycom/tugra-updater:0.2.0}"; exit 0 ;;
      *"{{.Image}}"*) echo "\$SHIM_UPDATER_RUNNING_ID"; exit 0 ;;
    esac
    n=$(grep -c 'up -d --no-deps hub-api web' "$SHIM_LOG" || true)
    if [ -n "$SHIM_UNHEALTHY_FIRST" ] && [ "$n" -lt 2 ]; then echo unhealthy; exit 0; fi
    if [ -n "$SHIM_UNHEALTHY_WHEN_STUCK" ] && [ -e "$SHIM_STATE.stuck" ]; then echo unhealthy; exit 0; fi
    echo healthy; exit 0 ;;
  image) [ -n "$SHIM_IMAGE_MISSING" ] && exit 1; case "$*" in *"{{.Id}}"*@sha256:*) echo "sha256:pulled"; exit 0 ;; esac; case "$*" in *Labels*) echo "\${SHIM_IMG_LABEL:-0.2.0}"; exit 0 ;; esac; echo "\$SHIM_UPDATER_WANT_ID"; exit 0 ;;
  pull) [ -n "$SHIM_UPDATER_PULL_FAIL" ] && [[ "$2" == *tugra-updater* ]] && exit 1; exit 0 ;;
  run|rm) [ -n "$SHIM_RUN_FAIL" ] && [ "$1" = run ] && exit 1; exit 0 ;;
  compose)
    case "$*" in
      *pg_dump*) printf 'PGDMP-fake-dump'; exit 0 ;;
      *psql*) exit 0 ;;
      *"config --hash"*)
        f=""; prev=""; for a in "$@"; do if [ "$prev" = "-f" ]; then f="$a"; fi; prev="$a"; done
        d="$(mktemp -d)"
        awk -v d="$d" '/^services:/{s=1;next} /^[A-Za-z]/{s=0} s&&/^  [A-Za-z0-9_-]+:$/{name=$1; sub(":","",name)} s&&name{print >> (d "/" name)}' "$f"
        for n in "$d"/*; do [ -f "$n" ] && echo "$(basename "$n") $(cksum < "$n" | cut -d' ' -f1)"; done
        rm -rf "$d"; exit 0 ;;
      *"--profile updater config"*)
        if [ -n "$SHIM_UPDATER_WANT_FROM_ENV" ]; then
          envf=""; prev=""; for a in "$@"; do if [ "$prev" = "--env-file" ]; then envf="$a"; fi; prev="$a"; done
          SHIM_UPDATER_WANT="ghcr.io/simeraycom/tugra-updater:$(grep '^TUGRA_VERSION=' "$envf" | cut -d= -f2)"
        fi
        [ -n "$SHIM_UPDATER_WANT" ] && printf 'services:\n  hub-api:\n    image: ghcr.io/x/hub:1\n  tugra-updater:\n    image: %s\n    restart: unless-stopped\n  web:\n    image: ghcr.io/x/web:1\n' "$SHIM_UPDATER_WANT"
        exit 0 ;;
      *" config"*)
        f=""; prev=""; for a in "$@"; do if [ "$prev" = "-f" ]; then f="$a"; fi; prev="$a"; done
        if grep -q INVALID_COMPOSE "$f" 2>/dev/null; then echo "invalid compose" >&2; exit 1; fi
        if grep -q NEEDS_NEW_VAR "$f" 2>/dev/null; then
          if [ -n "$SHIM_PLAIN_WARN" ]; then echo 'WARN[0000] The "NEEDS_NEW_VAR" variable is not set. Defaulting to a blank string.' >&2
          else echo 'time="x" level=warning msg="The \\"NEEDS_NEW_VAR\\" variable is not set. Defaulting to a blank string."' >&2; fi
        fi
        exit 0 ;;
      *" pull hub-api web"*)
        if [ -n "$SHIM_LOCKFILE" ]; then ( exec 7>>"$SHIM_LOCKFILE"; flock -n 7 && echo free || echo held ) > "$SHIM_STATE.during"; fi
        [ -n "$SHIM_PULL_SLEEP" ] && sleep "$SHIM_PULL_SLEEP"
        # a stubborn pull: it ignores TERM, keeps working, and leaves a grandchild that outlives any wrapper that is killed
        if [ -n "$SHIM_PULL_STUBBORN" ]; then : > "$SHIM_STATE.stuck"; trap "" TERM; ( trap "" TERM; exec sleep "$SHIM_PULL_STUBBORN" ) & sleep "$SHIM_PULL_STUBBORN"; fi
        [ -n "$SHIM_WIPE_BACKUPS" ] && rm -rf "$SHIM_WIPE_BACKUPS"/host-files-*
        [ -n "$SHIM_PULL_FAIL" ] && exit 1; exit 0 ;;
      *" up -d --no-deps hub-api web"*)
        [ -n "$SHIM_UP_FAIL_ALWAYS" ] && exit 1
        # a recreate that hangs and ignores TERM (the job is then past its deadline with .env already rewritten)
        if [ -n "$SHIM_UP_STUBBORN" ]; then : > "$SHIM_STATE.stuck"; trap "" TERM; ( trap "" TERM; exec sleep "$SHIM_UP_STUBBORN" ) & sleep "$SHIM_UP_STUBBORN"; fi
        if [ -n "$SHIM_UP_FAIL_FIRST" ] && [ "$(grep -c 'up -d --no-deps hub-api web' "$SHIM_LOG")" -lt 2 ]; then exit 1; fi
        exit 0 ;;
      *" ps -q "*)
        # hub-api / web gone (stopped or removed) once the job has hung: the running release is then unknown
        if [ -n "$SHIM_PS_EMPTY_WHEN_STUCK" ] && [ -e "$SHIM_STATE.stuck" ]; then exit 0; fi
        echo "cid-\${@: -1}"; exit 0 ;;
    esac ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "redis-cli"),
    `#!/bin/bash
echo "redis-cli $*" >> "$SHIM_LOG"
case "$*" in
  *"GET instance:update:updater-refreshed"*)
    # the marker as the script itself last wrote it (so a restart after a refresh sees it), else the seeded value
    v="$(grep '^redis-cli .* SET instance:update:updater-refreshed ' "$SHIM_LOG" | tail -n1 | awk '{print $NF}')"
    printf '%s\\n' "\${v:-$SHIM_REFRESHED}"; exit 0 ;;
  *BLPOP*) if [ -e "$SHIM_STATE" ]; then exit 1; fi; : > "$SHIM_STATE"; printf 'instance:update:queue\\n%s\\n' "$SHIM_JOB"; exit 0 ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  // curl: maps https://example.test/tugra/host/<rest> to $SHIM_REL/<rest>; records the URL; fails like curl --fail (22).
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/bash
out=""; url=""; prev=""
for a in "$@"; do
  if [ "$prev" = "--output" ]; then out="$a"; fi
  prev="$a"; url="$a"
done
echo "curl $url" >> "$SHIM_LOG"
case "$url" in
  ${BASE_URL}/host/*) src="$SHIM_REL/\${url#${BASE_URL}/host/}" ;;
  ${BASE_URL}/*) src="$SHIM_REL/../site/\${url#${BASE_URL}/}" ;;
  *) exit 22 ;;
esac
[ -f "$src" ] || exit 22
cp "$src" "$out"
`,
    { mode: 0o755 },
  );
  return { dir, repo, rel, envFile, log, pub: publicKeyB64, priv, envText };
}

/** Publish release `version` into the fake server: HOSTFILES (+sig) built by the real TS module, files at their paths. */
function publish(rig: Rig, version: string, files: Record<string, string>, opts: { signWith?: Rig["priv"]; manifestText?: string } = {}): string {
  const text = opts.manifestText ?? buildHostFilesManifest(version, files);
  const sig = signDetached(opts.signWith ?? rig.priv, text);
  const base = join(rig.rel, version);
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, "HOSTFILES"), text);
  writeFileSync(join(base, "HOSTFILES.sig"), sig + "\n");
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(base, p)), { recursive: true });
    writeFileSync(join(base, p), c);
  }
  return hostFilesDigest(text);
}

/** What a normal release publishes: same snapshot/hostfiles libs, a NEW compose, a NEW installer, a marked update.sh. */
function changedFiles(): Record<string, string> {
  return {
    "deploy/docker-compose.yml": NEW_COMPOSE,
    "scripts/install.sh": NEW_INSTALL,
    "scripts/update.sh": REAL_UPDATE + "\n# release marker\n",
    "scripts/lib/snapshot.sh": REAL_SNAPSHOT,
    "scripts/lib/hostfiles.sh": REAL_HOSTFILES,
    "scripts/lib/images.sh": REAL_IMAGES,
    "scripts/lib/checkout.sh": REAL_CHECKOUT,
    "scripts/lib/stacklock.sh": REAL_STACKLOCK,
    "scripts/lib/stackcheck.sh": REAL_STACKCHECK,
    "scripts/lib/refreshhelper.sh": REAL_REFRESHHELPER,
  };
}
function unchangedFiles(rig: Rig): Record<string, string> {
  const read = (p: string) => readFileSync(join(rig.repo, p), "utf8");
  return Object.fromEntries(["deploy/docker-compose.yml", "scripts/install.sh", "scripts/update.sh", "scripts/lib/snapshot.sh", "scripts/lib/hostfiles.sh", "scripts/lib/images.sh", "scripts/lib/checkout.sh", "scripts/lib/stacklock.sh", "scripts/lib/stackcheck.sh", "scripts/lib/refreshhelper.sh"].map((p) => [p, read(p)]));
}

function run(rig: Rig, job: Record<string, string>, env: Record<string, string> = {}, extraArgs: string[] = ["--watch"]) {
  writeFileSync(rig.log, "");
  publishForJob(rig, job);
  const r = spawnSync(BASH, [join(rig.repo, "scripts", "update.sh"), ...extraArgs], {
    encoding: "utf8",
    env: {
      PATH: `${join(rig.dir, "bin")}:${process.env.PATH}`,
      ENV_FILE: rig.envFile,
      TUGRA_BACKUP_DIR: join(rig.repo, "backups"),
      SHIM_LOG: rig.log,
      SHIM_REL: rig.rel,
      SHIM_STATE: join(rig.dir, "state"),
      SHIM_JOB: JSON.stringify(job),
      UPDATE_HEALTH_TIMEOUT: "1",
      UPDATER_REFRESH_WAIT: "0",
      ...env,
    } as NodeJS.ProcessEnv,
  });
  return { r, log: readFileSync(rig.log, "utf8"), out: `${r.stdout}${r.stderr}` };
}

const read = (rig: Rig, p: string) => readFileSync(join(rig.repo, p), "utf8");
const leftovers = (rig: Rig) => readdirSync(rig.repo, { recursive: true } as never).map(String).filter((f) => /update-staging|tugra-new/.test(f) && !/staging\.(stale|fresh)/.test(f));
const statusLines = (log: string) => log.split("\n").filter((l) => l.includes("SET instance:update:status"));
const finalStatus = (log: string) => statusLines(log).pop() ?? "";
const fileCurls = (log: string) => log.split("\n").filter((l) => l.startsWith(`curl ${BASE_URL}/host/`) && !/HOSTFILES/.test(l));

suite("update.sh applying a release's compose + scripts (end to end)", () => {
  it("happy path: verified files replace the checkout atomically, .env keeps every line, rollback copies are saved, status done", () => {
    const rig = makeRig();
    const digest = publish(rig, "0.2.0", changedFiles());
    const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });

    expect(read(rig, "deploy/docker-compose.yml")).toBe(NEW_COMPOSE);
    expect(read(rig, "scripts/install.sh")).toBe(NEW_INSTALL);
    expect(read(rig, "scripts/update.sh")).toContain("# release marker");
    expect(finalStatus(log)).toContain('"phase":"done"');
    expect(log).toContain("DEL instance:update:lock");

    // ONLY the files that differ were downloaded (plus the signed manifest + signature)
    expect(fileCurls(log).map((l) => l.replace(`curl ${BASE_URL}/host/0.2.0/`, "")).sort()).toEqual(["deploy/docker-compose.yml", "scripts/install.sh", "scripts/update.sh"]);

    // .env: every operator line intact; the updater only moved TUGRA_VERSION
    const after = readFileSync(rig.envFile, "utf8").split("\n").filter(Boolean);
    const before = rig.envText.split("\n").filter(Boolean);
    expect(after.filter((l) => !l.startsWith("TUGRA_VERSION="))).toEqual(before.filter((l) => !l.startsWith("TUGRA_VERSION=")));
    expect(after).toContain("TUGRA_VERSION=0.2.0");

    // the previous copies are in a 0700 backup dir and the applied record exists
    const bk = readdirSync(join(rig.repo, "backups")).find((d) => d.startsWith("host-files-0.1.0-to-0.2.0-")) as string;
    expect(bk).toBeDefined();
    expect(statSync(join(rig.repo, "backups", bk)).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(rig.repo, "backups", bk, "files", "deploy", "docker-compose.yml"), "utf8")).toBe(OLD_COMPOSE);
    expect(readFileSync(join(rig.repo, ".tugra-host-applied"), "utf8")).toContain(`${sha256Hex(NEW_COMPOSE)}  deploy/docker-compose.yml`);
    expect(leftovers(rig)).toEqual([]); // staging dir + temp files cleaned up
    // scripts keep their executable bit
    expect(statSync(join(rig.repo, "scripts", "install.sh")).mode & 0o111).not.toBe(0);
  });

  it("order: files are applied AFTER the pre-update snapshot and BEFORE the image pull; scripts changed -> the loop reloads; compose changed -> the updater refresh helper is started", () => {
    const rig = makeRig();
    const digest = publish(rig, "0.2.0", changedFiles());
    const { log, out } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
    const dump = log.indexOf("pg_dump");
    const validate = log.indexOf(" config -q");
    const pull = log.indexOf(" pull hub-api web");
    expect(dump).toBeGreaterThan(-1);
    expect(validate).toBeGreaterThan(-1);
    expect(validate).toBeLessThan(dump); // validated before anything (incl. the snapshot) happens
    expect(dump).toBeLessThan(pull);
    expect(out).toContain("scripts were updated — reloading the updater");
    // the refresh helper: one-shot container, host path of the checkout, only ever `up -d --no-deps tugra-updater`
    const runLine = log.split("\n").find((l) => l.startsWith("docker run "));
    expect(runLine).toBeDefined();
    expect(runLine).toContain("-v /host/checkout:/host/checkout");
    expect(runLine).toContain("ghcr.io/simeraycom/tugra-updater:0.2.0");
    expect(runLine).toContain("refreshhelper_run");
    expect(runLine).toContain('"" tugra-updater');
    expect(runLine).toContain("/host/checkout/backups/.tugra-stack.flock"); // the helper takes the host lock itself
    expect(log.indexOf('"phase":"done"')).toBeLessThan(log.indexOf("docker run "));
  });

  describe("updater image follows the release (image-only releases change no compose text but move the tag)", () => {
    const helperRuns = (log: string) => log.split("\n").filter((l) => l.startsWith("docker run "));
    const imageOnly = (rig: Rig) => publish(rig, "0.2.0", unchangedFiles(rig));

    it("an image-only release whose compose now names a newer updater image recreates the updater, detached and last", () => {
      const rig = makeRig();
      const digest = imageOnly(rig);
      const { log, out } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, {
        SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0",
        SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:0.2.0",
        SHIM_REFRESHED: "ghcr.io/simeraycom/tugra-updater:0.2.0", // the start-up catch-up already tried; this is the post-update path
      });
      expect(finalStatus(log)).toContain('"phase":"done"');
      const runs = helperRuns(log);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toContain("-v /host/checkout:/host/checkout");
      expect(runs[0]).toContain("ghcr.io/simeraycom/tugra-updater:0.1.0"); // the helper runs on the image that is running now
      expect(runs[0]).toContain('"" tugra-updater');
      expect(runs[0]).not.toMatch(/hub-api|postgres|redis/);
      expect(log.indexOf('"phase":"done"')).toBeLessThan(log.indexOf("docker run ")); // after the status is final
      expect(out).toContain("updater refresh scheduled");
    });

    it("the same tag whose local image id moved (a re-pulled latest) is refreshed too", () => {
      const rig = makeRig();
      const digest = imageOnly(rig);
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, {
        SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:latest",
        SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:latest",
        SHIM_UPDATER_RUNNING_ID: "sha256:old",
        SHIM_UPDATER_WANT_ID: "sha256:new",
        SHIM_REFRESHED: "ghcr.io/simeraycom/tugra-updater:latest",
      });
      expect(helperRuns(log)).toHaveLength(1);
    });

    it("an updater already on the release's image is left alone", () => {
      const rig = makeRig();
      const digest = imageOnly(rig);
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, {
        SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.2.0",
        SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:0.2.0",
        SHIM_UPDATER_RUNNING_ID: "sha256:same",
        SHIM_UPDATER_WANT_ID: "sha256:same",
      });
      expect(finalStatus(log)).toContain('"phase":"done"');
      expect(helperRuns(log)).toEqual([]);
    });

    it("when the expected image cannot be determined nothing is restarted (and the update still completes)", () => {
      const rig = makeRig();
      const digest = imageOnly(rig);
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0" });
      expect(finalStatus(log)).toContain('"phase":"done"');
      expect(helperRuns(log)).toEqual([]);
    });

    it("a failing refresh helper never fails an otherwise good update", () => {
      const rig = makeRig();
      const digest = imageOnly(rig);
      const { log, out } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, {
        SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0",
        SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:0.2.0",
        SHIM_RUN_FAIL: "1",
        SHIM_REFRESHED: "ghcr.io/simeraycom/tugra-updater:0.2.0",
      });
      expect(finalStatus(log)).toContain('"phase":"done"');
      expect(out).toContain("could not start the updater refresh helper");
    });
  });

  describe("start-up catch-up (an updater left on an older image converges without an installer run)", () => {
    const stale = { SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0", SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:0.2.0" };
    const runs = (log: string) => log.split("\n").filter((l) => l.startsWith("docker run "));

    it("a stale updater is refreshed BEFORE it takes any job, and the attempt is recorded", () => {
      const rig = makeRig();
      const { log } = run(rig, {}, stale); // a job without a target is ignored: only the start-up path is exercised
      expect(runs(log)).toHaveLength(1);
      expect(runs(log)[0]).toContain('"" tugra-updater');
      expect(log).toContain("SET instance:update:updater-refreshed ghcr.io/simeraycom/tugra-updater:0.2.0");
      expect(log.indexOf("docker run ")).toBeLessThan(log.indexOf("BLPOP"));
    });

    it("the new image is pulled BEFORE the helper is scheduled, so the recreate is a quick local swap", () => {
      const rig = makeRig();
      const { log } = run(rig, {}, stale);
      const pull = `docker pull ghcr.io/simeraycom/tugra-updater@sha256:${UPDATER_DIGEST}`; // a plain pull of the signed digest, never `compose pull`
      expect(log).toContain(pull);
      expect(log).toContain("docker tag sha256:pulled ghcr.io/simeraycom/tugra-updater:0.2.0"); // the ref compose resolves now is that image
      expect(log).not.toMatch(/docker compose .* pull tugra-updater/);
      expect(log.indexOf(pull)).toBeLessThan(log.indexOf("docker run "));
      expect(log.indexOf("docker run ")).toBeLessThan(log.indexOf("BLPOP"));
    });

    it("an image that is not in the local cache (pull failed) is never recreated onto: the old updater carries on and the next start retries", () => {
      const rig = makeRig();
      const { log, out } = run(rig, {}, { ...stale, SHIM_UPDATER_PULL_FAIL: "1", SHIM_IMAGE_MISSING: "1" });
      expect(runs(log)).toEqual([]);
      expect(log).not.toContain("SET instance:update:updater-refreshed"); // no marker: a later start tries again
      expect(out).toContain("could not pull the updater image");
      expect(out).toContain("is not pulled yet");
      expect(log).toContain("BLPOP"); // and it still serves the queue
    });

    it("a post-update refresh is skipped the same way when the updater image never got pulled", () => {
      const rig = makeRig();
      const digest = publish(rig, "0.2.0", unchangedFiles(rig));
      const { log, finalLog } = (() => {
        const r = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { ...stale, SHIM_IMAGE_MISSING: "1", SHIM_REFRESHED: "ghcr.io/simeraycom/tugra-updater:0.2.0" });
        return { log: r.log, finalLog: finalStatus(r.log) };
      })();
      expect(finalLog).toContain('"phase":"done"');
      expect(runs(log)).toEqual([]);
    });

    it("an update that reloads the scripts schedules ONE refresh: the re-exec'd start-up catch-up sees it as already pending", () => {
      const rig = makeRig();
      const digest = publish(rig, "0.2.0", changedFiles());
      // the updater is current when it starts (compose names the .env version) and only becomes stale once the update moves TUGRA_VERSION
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0", SHIM_UPDATER_WANT_FROM_ENV: "1" });
      expect(finalStatus(log)).toContain('"phase":"done"');
      expect(log).toContain("SET instance:update:updater-refreshed ghcr.io/simeraycom/tugra-updater:0.2.0"); // the post-update schedule records itself
      expect(runs(log)).toHaveLength(1);
      expect(log.split("\n").filter((l) => l.startsWith("docker rm -f tugra-updater-refresh"))).toHaveLength(0); // a pending helper is never killed and redone (nor force-removed by name at all)
    });

    it("is attempted once per expected image: a marker for it means no second restart", () => {
      const rig = makeRig();
      const { log } = run(rig, {}, { ...stale, SHIM_REFRESHED: "ghcr.io/simeraycom/tugra-updater:0.2.0" });
      expect(runs(log)).toEqual([]);
    });

    it("an up-to-date updater is not touched at start", () => {
      const rig = makeRig();
      const { log } = run(rig, {}, { SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.2.0", SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:0.2.0", SHIM_UPDATER_RUNNING_ID: "a", SHIM_UPDATER_WANT_ID: "a" });
      expect(runs(log)).toEqual([]);
      expect(log).not.toContain("updater-refreshed");
    });
  });

  describe("the signature gate: only digests the publisher signed are installed, whatever the job says", () => {
    const hx = (c: string) => c.repeat(64);
    const SIGNED = { hubDigest: hx("a"), webDigest: hx("b"), agentAmd64Digest: hx("c"), agentArm64Digest: hx("c") };
    const entry = (over: Record<string, string> = {}) => entryForJob({ targetVersion: "0.2.0", ...SIGNED, ...over });
    const signedRig = (channels: Record<string, Record<string, unknown>>, extraEnv: string[] = []) => {
      const rig = makeRig(extraEnv);
      rig.ownVersions = true;
      publishVersions(site(rig), rig.priv, channels);
      return rig;
    };
    const refused = (rig: Rig, log: string, why: RegExp) => {
      expect(finalStatus(log)).toMatch(/"phase":"failed"/);
      expect(finalStatus(log)).toMatch(why);
      expect(finalStatus(log)).toContain("nothing was changed");
      expect(log).not.toContain("docker pull");
      expect(log).not.toMatch(/docker compose .* pull /);
      expect(log).not.toContain("up -d");
      expect(log).not.toContain("pg_dump");
      expect(log).toContain("DEL instance:update:lock");
      expect(readFileSync(rig.envFile, "utf8")).toBe(rig.envText);
    };
    /** releases/<served as>/RELEASE.json, built by the module the release runner uses. */
    const publishRecord = (rig: Rig, servedAs: string, version: string, priv = rig.priv) => {
      const e = { ...entry(), version, imageDigests: { hub: SIGNED.hubDigest, web: SIGNED.webDigest, updater: UPDATER_DIGEST, agent: hx("d") }, hostFilesDigest: publish(rig, version, unchangedFiles(rig)) };
      const body = canonicalizeReleaseRecord(buildReleaseRecord(e as ChannelEntry, "beta", "1".repeat(40)));
      const dir = join(site(rig), "releases", servedAs);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "RELEASE.json"), body);
      writeFileSync(join(dir, "RELEASE.json.sig"), signDetached(priv, body) + "\n");
    };

    it("a job naming another hub, web, agent or host files digest is refused before anything is touched", () => {
      const forgeries: Record<string, string>[] = [{ hubDigest: hx("9") }, { webDigest: hx("9") }, { agentAmd64Digest: hx("9") }, { agentArm64Digest: hx("9") }, { hostFilesDigest: hx("9") }, { hubDigest: "not-a-digest" }];
      for (const forged of forgeries) {
        const rig = signedRig({ beta: entry() });
        const { log } = run(rig, { targetVersion: "0.2.0", ...SIGNED, ...forged });
        refused(rig, log, /are not the ones the publisher signed for 0\.2\.0/);
      }
    });

    it("a job that names no digest (so a moved tag would decide) is pinned to the signed ones: hub, web, agent and the updater itself", () => {
      const rig = signedRig({ beta: entry() });
      const { log } = run(rig, { targetVersion: "0.2.0" }, { SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:0.2.0" });
      expect(finalStatus(log)).toContain('"phase":"done"');
      const env = readFileSync(rig.envFile, "utf8");
      expect(env).toContain(`TUGRA_HUB_DIGEST=${SIGNED.hubDigest}\n`);
      expect(env).toContain(`TUGRA_WEB_DIGEST=${SIGNED.webDigest}\n`);
      expect(log).toContain(`docker pull ghcr.io/simeraycom/tugra-updater@sha256:${UPDATER_DIGEST}`);
      expect(log).not.toMatch(/docker pull \S+:0\.2\.0/); // nothing is pulled by tag
    });

    it("a version the publisher never signed is refused", () => {
      const rig = signedRig({ beta: { ...entry(), version: "0.1.9" } });
      refused(rig, run(rig, { targetVersion: "0.2.0", ...SIGNED }).log, /no signed record of release 0\.2\.0/);
    });

    it("a manifest signed by another key, changed after signing, or not reachable is refused", () => {
      const other = signedRig({});
      publishVersions(site(other), keypair().priv, { beta: entry() });
      refused(other, run(other, { targetVersion: "0.2.0", ...SIGNED }).log, /signature does not verify/);

      const edited = signedRig({ beta: entry() });
      const file = join(site(edited), "versions.json");
      writeFileSync(file, readFileSync(file, "utf8").split(SIGNED.hubDigest).join(hx("9")));
      refused(edited, run(edited, { targetVersion: "0.2.0", ...SIGNED, hubDigest: hx("9") }).log, /signature does not verify/);

      const gone = signedRig({ beta: entry() });
      rmSync(site(gone), { recursive: true });
      refused(gone, run(gone, { targetVersion: "0.2.0", ...SIGNED }).log, /could not download the signed release manifest/);
    });

    it("when versions.json has moved on, the release's own permanent record is used, and it is checked just as hard", () => {
      const newer = { beta: { ...entry(), version: "0.3.0" } };
      const ok = signedRig(newer);
      publishRecord(ok, "0.2.0", "0.2.0");
      const { log } = run(ok, { targetVersion: "0.2.0", hubDigest: SIGNED.hubDigest, webDigest: SIGNED.webDigest });
      expect(finalStatus(log)).toContain('"phase":"done"');
      expect(readFileSync(ok.envFile, "utf8")).toContain(`TUGRA_HUB_DIGEST=${SIGNED.hubDigest}\n`);

      const forged = signedRig(newer);
      publishRecord(forged, "0.2.0", "0.2.0");
      refused(forged, run(forged, { targetVersion: "0.2.0", ...SIGNED, hubDigest: hx("9") }).log, /are not the ones the publisher signed/);

      const swapped = signedRig(newer);
      publishRecord(swapped, "0.2.0", "0.1.5");
      refused(swapped, run(swapped, { targetVersion: "0.2.0" }).log, /is not the one of release 0\.2\.0/);

      const otherKey = signedRig(newer);
      publishRecord(otherKey, "0.2.0", "0.2.0", keypair().priv);
      refused(otherKey, run(otherKey, { targetVersion: "0.2.0" }).log, /record does not verify/);
    });

    it("one version in two channels: the entry the job agrees with is used; a digest from neither is refused", () => {
      const channels = { beta: entry(), stable: entry({ hubDigest: hx("7") }) };
      const rig = signedRig(channels);
      const { log } = run(rig, { targetVersion: "0.2.0", hubDigest: hx("7"), webDigest: SIGNED.webDigest });
      expect(finalStatus(log)).toContain('"phase":"done"');
      expect(readFileSync(rig.envFile, "utf8")).toContain(`TUGRA_HUB_DIGEST=${hx("7")}\n`);
      const no = signedRig(channels);
      refused(no, run(no, { targetVersion: "0.2.0", hubDigest: hx("9"), webDigest: SIGNED.webDigest }).log, /are not the ones the publisher signed/);
    });

    it("free text in the signed manifest that looks like a release entry is not one", () => {
      const rig = signedRig({ beta: { ...entry(), version: "0.1.9", notes: `","version":"0.2.0","imageDigests":{"hub":"${hx("9")}"},"x":"\ttugra\tbeta\tversion\t0.2.0` } });
      refused(rig, run(rig, { targetVersion: "0.2.0", hubDigest: hx("9"), webDigest: hx("9") }).log, /no signed record of release 0\.2\.0/);
    });

    it("a compose file that cannot pin images is refused instead of falling back to the tag", () => {
      const rig = signedRig({ beta: entry() });
      writeFileSync(join(rig.repo, "deploy", "docker-compose.yml"), "services:\n  hub-api:\n    image: ghcr.io/simeraycom/tugra-hub:${TUGRA_VERSION:-latest}\n");
      refused(rig, run(rig, { targetVersion: "0.2.0", ...SIGNED }).log, /cannot pin the signed images/); // before the restore point
    });

    it("a release whose own compose file cannot pin images is refused before that file reaches the checkout", () => {
      const rig = makeRig();
      rig.ownVersions = true;
      const digest = publish(rig, "0.2.0", { ...changedFiles(), "deploy/docker-compose.yml": "services:\n  hub-api:\n    image: ghcr.io/simeraycom/tugra-hub:${TUGRA_VERSION:-latest}\n" });
      publishVersions(site(rig), rig.priv, { beta: entry({ hostFilesDigest: digest }) });
      refused(rig, run(rig, { targetVersion: "0.2.0", ...SIGNED, hostFilesDigest: digest }).log, /cannot pin the signed images/);
      expect(read(rig, "deploy/docker-compose.yml")).toBe(OLD_COMPOSE);
    });

    it("an agent or updater image the signed entry does not name is left alone, never pulled by tag; the update itself completes", () => {
      const rig = signedRig({ beta: { version: "0.2.0", imageDigests: { hub: SIGNED.hubDigest, web: SIGNED.webDigest } } });
      const { log, out } = run(rig, { targetVersion: "0.2.0" }, { SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:0.2.0" });
      expect(finalStatus(log)).toContain('"phase":"done"');
      expect(log).not.toContain("docker pull");
      expect(out).toContain("names no agent image for this platform");
      expect(out).toContain("names no updater image");
    });

    it("the start-up refresh pulls no updater image the publisher did not sign; one that is already here is still used", () => {
      const rig = signedRig({ beta: { ...entry(), version: "0.1.9" } });
      const env = { SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0", SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:0.2.0" };
      const { log, out } = run(rig, {}, env);
      expect(log).not.toContain("docker pull");
      expect(out).toContain("not pulling the updater image");
      expect(log).toContain("docker run ");
    });

    it("TUGRA_RELEASE_CHECK=0 in .env is the operator's opt-out: the job is believed, nothing is fetched, and the log says so", () => {
      const rig = signedRig({ beta: entry() }, ["TUGRA_RELEASE_CHECK=0"]);
      const { log, out } = run(rig, { targetVersion: "0.2.0", hubDigest: hx("9"), webDigest: hx("9") });
      expect(finalStatus(log)).toContain('"phase":"done"');
      expect(log).not.toContain("curl ");
      expect(out).toContain("NOT checked against its signature");
    });

    describe("the provenance gate of an official release (provenance-script.spec.ts covers the check itself)", () => {
      /** The rig's publisher taken for the official one, and a check that answers as told. `lib: null` = the file is missing. */
      const officialRig = (lib: string | null, extraEnv: string[] = []) => {
        const rig = signedRig({ beta: entry() }, extraEnv);
        writeFileSync(join(rig.repo, "scripts", "lib", "hostfiles.sh"), REAL_HOSTFILES.replace(/^HF_OFFICIAL_PUBLISHER_KEY=.*$/m, `HF_OFFICIAL_PUBLISHER_KEY="${rig.pub}"`), { mode: 0o755 });
        if (lib !== null) writeFileSync(join(rig.repo, "scripts", "lib", "provenance.sh"), lib, { mode: 0o755 });
        return rig;
      };
      const answers = (rc: 0 | 1) => `PV_ERROR=""
pv_check_release() { echo "provenance $1 $HF_REL_HUB $HF_REL_WEB" >> "$SHIM_LOG"; PV_ERROR="the hub image has no build attestation"; return ${rc}; }
pv_check_image() { echo "provenance-image $*" >> "$SHIM_LOG"; PV_ERROR="the $1 image has no build attestation"; return ${rc}; }
pv_check_host_files() { echo "provenance-files $(sha256sum < "$1" | cut -d' ' -f1) $(cat "$2") $3" >> "$SHIM_LOG"; [ "$(cat "$2")" = good ] && return 0; PV_ERROR="the build attestation of the files is not good"; return 1; }
`;

      it("asks about the signed digests before anything is changed, and goes on when they are proven", () => {
        const rig = officialRig(answers(0));
        const { log } = run(rig, { targetVersion: "0.2.0" });
        expect(finalStatus(log)).toContain('"phase":"done"');
        expect(log).toContain(`provenance 0.2.0 ${SIGNED.hubDigest} ${SIGNED.webDigest}`);
        expect(log.indexOf("provenance 0.2.0")).toBeLessThan(log.indexOf("pg_dump"));
      });
      it("an image that is not proven refuses the update; so does a missing check", () => {
        const bad = officialRig(answers(1));
        refused(bad, run(bad, { targetVersion: "0.2.0" }).log, /the hub image has no build attestation/);
        const none = officialRig(null);
        refused(none, run(none, { targetVersion: "0.2.0" }).log, /updater's scripts are incomplete/);
      });
      it("TUGRA_PROVENANCE_CHECK=0 turns off this check only, and the log says so", () => {
        const rig = officialRig(answers(1), ["TUGRA_PROVENANCE_CHECK=0"]);
        const { log, out } = run(rig, { targetVersion: "0.2.0" });
        expect(finalStatus(log)).toContain('"phase":"done"');
        expect(out).toContain("who built the images is NOT checked");
        expect(log).not.toContain("provenance 0.2.0");
        const forged = officialRig(answers(1), ["TUGRA_PROVENANCE_CHECK=0"]);
        refused(forged, run(forged, { targetVersion: "0.2.0", hubDigest: hx("9") }).log, /are not the ones the publisher signed/);
      });
      it("a publisher of your own is not asked for it", () => {
        const rig = signedRig({ beta: entry() });
        writeFileSync(join(rig.repo, "scripts", "lib", "provenance.sh"), answers(1), { mode: 0o755 });
        const { log } = run(rig, { targetVersion: "0.2.0" });
        expect(finalStatus(log)).toContain('"phase":"done"');
        expect(log).not.toContain("provenance 0.2.0");
      });
      describe("the release's compose file and scripts", () => {
        /** An official release that changes files. `bundle: null` = no attestation is published next to the list. */
        const filesRig = (bundle: string | null, extraEnv: string[] = [], files: (rig: Rig) => Record<string, string> = () => changedFiles()) => {
          const rig = officialRig(answers(0), extraEnv);
          const digest = publish(rig, "0.2.0", files(rig));
          if (bundle !== null) writeFileSync(join(rig.rel, "0.2.0", "HOSTFILES.sigstore.json"), bundle);
          publishVersions(site(rig), rig.priv, { beta: { ...entry(), hostFilesDigest: digest } });
          return { rig, digest, job: { targetVersion: "0.2.0" } };
        };
        const untouched = (rig: Rig) => {
          expect(read(rig, "deploy/docker-compose.yml")).toBe(OLD_COMPOSE);
          expect(read(rig, "scripts/install.sh")).toBe(OLD_INSTALL);
          expect(leftovers(rig)).toEqual([]);
        };
        it("are replaced once their signed list is proven, which is asked before any of them is downloaded", () => {
          const { rig, digest, job } = filesRig("good");
          const { log } = run(rig, job);
          expect(finalStatus(log)).toContain('"phase":"done"');
          expect(log).toContain(`provenance-files ${digest} good 0.2.0`);
          expect(log.match(/provenance-files/g)).toHaveLength(1);
          expect(log.indexOf("provenance-files")).toBeLessThan(log.indexOf(fileCurls(log)[0]));
          expect(read(rig, "deploy/docker-compose.yml")).toBe(NEW_COMPOSE);
        });
        it.each<[string, string | null, RegExp]>([
          ["has no attestation", null, /could not download the build attestation of the release's compose file and scripts/],
          ["has one that is not good", "bad", /the build attestation of the files is not good/],
        ])("a signed list that %s refuses the update with nothing changed", (_n, bundle, why) => {
          const { rig, job } = filesRig(bundle);
          const { log } = run(rig, job);
          refused(rig, log, why);
          expect(fileCurls(log)).toEqual([]);
          untouched(rig);
        });
        it("an updater whose check is an older one refuses too", () => {
          const { rig, job } = filesRig("good");
          writeFileSync(join(rig.repo, "scripts", "lib", "provenance.sh"), answers(0).replace(/^pv_check_host_files.*$/m, ""), { mode: 0o755 });
          refused(rig, run(rig, job).log, /updater's scripts are incomplete/);
          untouched(rig);
        });
        it("a release that changes none of them is not asked for one", () => {
          const { rig, job } = filesRig(null, [], (r) => unchangedFiles(r));
          const { log } = run(rig, job);
          expect(finalStatus(log)).toContain('"phase":"done"');
          expect(log).not.toMatch(/provenance-files|sigstore\.json/);
        });
        it("TUGRA_PROVENANCE_CHECK=0 turns it off, and the log says so", () => {
          const { rig, job } = filesRig(null, ["TUGRA_PROVENANCE_CHECK=0"]);
          const { log, out } = run(rig, job);
          expect(finalStatus(log)).toContain('"phase":"done"');
          expect(out).toContain("who made the release's compose file and scripts is NOT checked");
          expect(read(rig, "deploy/docker-compose.yml")).toBe(NEW_COMPOSE);
        });
        it("TUGRA_RELEASE_CHECK=0 does not turn it off", () => {
          const { rig, digest } = filesRig("bad", ["TUGRA_RELEASE_CHECK=0"]);
          refused(rig, run(rig, { ...SIGNED, targetVersion: "0.2.0", hostFilesDigest: digest }).log, /attestation of the files is not good/);
          untouched(rig);
        });
      });

      it("the start-up refresh pulls no updater image that is not proven", () => {
        const rig = officialRig(answers(1));
        const { log, out } = run(rig, {}, { SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0", SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:0.2.0" });
        expect(log).toContain(`provenance-image updater ${UPDATER_DIGEST} 0.2.0`);
        expect(log).not.toContain("docker pull");
        expect(out).toContain("not pulling the updater image: the updater image has no build attestation");
      });
    });

    it("a release signed without image digests: allowed for a publisher of your own, never for the official key", () => {
      const rig = signedRig({ beta: { version: "0.2.0" } });
      const check = (official: boolean) =>
        spawnSync(BASH, ["-c", `log() { :; }; . "$1/snapshot.sh"; . "$1/hostfiles.sh"; ${official ? `HF_OFFICIAL_PUBLISHER_KEY="${rig.pub}";` : ""} hf_signed_release 0.2.0; echo "rc=$? $HF_REL_ERROR"`, "x", join(SCRIPTS, "lib")], {
          encoding: "utf8",
          env: { PATH: `${join(rig.dir, "bin")}:${process.env.PATH}`, ENV_FILE: rig.envFile, SHIM_LOG: rig.log, SHIM_REL: rig.rel } as NodeJS.ProcessEnv,
        }).stdout;
      expect(check(false)).toContain("rc=0");
      expect(check(true)).toMatch(/rc=1 .*names no image digests/);
    });
  });

  it("FAST PATH: a checkout that already matches the release downloads no file, applies nothing, starts no helper", () => {
    const rig = makeRig();
    const digest = publish(rig, "0.2.0", unchangedFiles(rig));
    const before = { compose: read(rig, "deploy/docker-compose.yml"), install: read(rig, "scripts/install.sh") };
    const { log, out } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
    expect(finalStatus(log)).toContain('"phase":"done"');
    expect(fileCurls(log)).toEqual([]);
    expect(log.split("\n").filter((l) => l.startsWith("curl ")).map((l) => l.replace(`curl ${BASE_URL}/`, ""))).toEqual(["versions.json", "versions.json.sig", "host/0.2.0/HOSTFILES", "host/0.2.0/HOSTFILES.sig"]); // the two signed documents, no file
    expect(read(rig, "deploy/docker-compose.yml")).toBe(before.compose);
    expect(read(rig, "scripts/install.sh")).toBe(before.install);
    expect(existsSync(join(rig.repo, ".tugra-host-applied"))).toBe(false);
    expect(readdirSync(join(rig.repo, "backups")).some((d) => d.startsWith("host-files-"))).toBe(false);
    expect(log).not.toContain("docker run ");
    expect(out).not.toContain("scripts were updated");
    expect(log).not.toContain(" config -q"); // nothing changed, nothing to validate
    expect(leftovers(rig)).toEqual([]);
  });

  it("a job with no hostFilesDigest (older release) is the legacy images-only update: only the signed manifest is fetched, no file touched", () => {
    const rig = makeRig();
    const { log } = run(rig, { targetVersion: "0.2.0" });
    expect(finalStatus(log)).toContain('"phase":"done"');
    expect(log).not.toContain(`curl ${BASE_URL}/host/`);
    expect(read(rig, "deploy/docker-compose.yml")).toBe(OLD_COMPOSE);
  });

  describe("verification failures abort with NOTHING changed (no snapshot, no pull, lock released)", () => {
    const expectRefused = (rig: Rig, log: string, why: RegExp) => {
      expect(finalStatus(log)).toMatch(/"phase":"failed"/);
      expect(finalStatus(log)).toMatch(why);
      expect(finalStatus(log)).toContain("nothing was changed");
      expect(log).toContain("DEL instance:update:lock");
      expect(log).not.toContain("pg_dump");
      expect(log).not.toMatch(/ pull hub-api web/);
      expect(read(rig, "deploy/docker-compose.yml")).toBe(OLD_COMPOSE);
      expect(read(rig, "scripts/install.sh")).toBe(OLD_INSTALL);
      expect(readFileSync(rig.envFile, "utf8")).toBe(rig.envText); // .env byte-for-byte
      expect(existsSync(join(rig.repo, ".tugra-host-applied"))).toBe(false);
      expect(leftovers(rig)).toEqual([]);
    };

    it("a manifest signed by a DIFFERENT key", () => {
      const rig = makeRig();
      const digest = publish(rig, "0.2.0", changedFiles(), { signWith: keypair().priv });
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
      expectRefused(rig, log, /signature verification failed/);
    });

    it("a tampered manifest (bytes changed after signing)", () => {
      const rig = makeRig();
      const digest = publish(rig, "0.2.0", changedFiles());
      const p = join(rig.rel, "0.2.0", "HOSTFILES");
      writeFileSync(p, readFileSync(p, "utf8").replace(sha256Hex(NEW_INSTALL), "0".repeat(64)));
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
      expectRefused(rig, log, /signature verification failed/);
    });

    it("a garbage / missing signature", () => {
      const rig = makeRig();
      const digest = publish(rig, "0.2.0", changedFiles());
      writeFileSync(join(rig.rel, "0.2.0", "HOSTFILES.sig"), "not-a-signature\n");
      expectRefused(rig, run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }).log, /signature verification failed/);
      rmSync(join(rig.rel, "0.2.0", "HOSTFILES.sig"));
      expectRefused(rig, run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { SHIM_STATE: join(rig.dir, "state2") }).log, /could not download/);
    });

    it("a file whose bytes do not match its signed hash", () => {
      const rig = makeRig();
      const digest = publish(rig, "0.2.0", changedFiles());
      writeFileSync(join(rig.rel, "0.2.0", "deploy", "docker-compose.yml"), NEW_COMPOSE + "  evil:\n    privileged: true\n");
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
      expectRefused(rig, log, /deploy\/docker-compose\.yml does not match its signed hash/);
    });

    it("a validly signed manifest that is NOT the one the signed versions.json committed to (digest mismatch)", () => {
      const rig = makeRig();
      publish(rig, "0.2.0", changedFiles());
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: "d".repeat(64) });
      expectRefused(rig, log, /does not match the digest in the signed release manifest/);
    });

    it("replay: a validly signed manifest of ANOTHER version served for this one", () => {
      const rig = makeRig();
      const files = changedFiles();
      const oldText = buildHostFilesManifest("0.1.5", files);
      const digest = publish(rig, "0.2.0", files, { manifestText: oldText }); // signed, digest-consistent, wrong version line
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
      expectRefused(rig, log, /manifest is malformed/);
    });

    it("a signed manifest listing a path outside compose/scripts (traversal, .env, absolute) is refused", () => {
      for (const evil of ["scripts/../.env", ".env", "/etc/cron.d/x", "deploy/Dockerfile.hub", "scripts/sub/x.sh"]) {
        const rig = makeRig();
        const text = `${HOST_FILES_HEADER}\nversion 0.2.0\n${sha256Hex("x")}  ${evil}\n`;
        const digest = publish(rig, "0.2.0", changedFiles(), { manifestText: text });
        const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
        expectRefused(rig, log, /manifest is malformed/);
      }
    });

    it("unsorted / duplicate / uppercase-hex / missing-newline manifests are refused", () => {
      const h = sha256Hex("x");
      const bad = [
        `${HOST_FILES_HEADER}\nversion 0.2.0\n${h}  scripts/b.sh\n${h}  scripts/a.sh\n`,
        `${HOST_FILES_HEADER}\nversion 0.2.0\n${h}  scripts/a.sh\n${h}  scripts/a.sh\n`,
        `${HOST_FILES_HEADER}\nversion 0.2.0\n${h.toUpperCase()}  scripts/a.sh\n`,
        `${HOST_FILES_HEADER}\nversion 0.2.0\n${h}  scripts/a.sh`,
      ];
      for (const text of bad) {
        const rig = makeRig();
        const digest = publish(rig, "0.2.0", changedFiles(), { manifestText: text });
        expectRefused(rig, run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }).log, /manifest is malformed/);
      }
    });

    it("a release script that is not valid shell never reaches the checkout", () => {
      const rig = makeRig();
      const files = { ...changedFiles(), "scripts/install.sh": "#!/usr/bin/env bash\nif then fi (\n" };
      const digest = publish(rig, "0.2.0", files);
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
      expectRefused(rig, log, /scripts\/install\.sh from the release is not valid shell/);
    });

    it("a compose file docker rejects, or one needing a setting .env cannot satisfy, is refused (and says to run the installer)", () => {
      const rig = makeRig();
      let files = { ...changedFiles(), "deploy/docker-compose.yml": NEW_COMPOSE + "# INVALID_COMPOSE\n" };
      let digest = publish(rig, "0.2.0", files);
      expectRefused(rig, run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }).log, /compose file is not valid for this installation/);

      files = { ...changedFiles(), "deploy/docker-compose.yml": NEW_COMPOSE + "# uses ${NEEDS_NEW_VAR}\n" };
      digest = publish(rig, "0.2.0", files);
      // compose prints the warning in two shapes (plain text, or logfmt with escaped quotes): both must be caught
      ["", "1"].forEach((plain, i) => {
        const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { SHIM_STATE: join(rig.dir, `state-v${i}`), SHIM_PLAIN_WARN: plain });
        expectRefused(rig, log, /needs new settings that \.env does not define \(NEEDS_NEW_VAR\).*git pull && \.\/scripts\/install\.sh/);
      });
    });

    it("a compose change to a service the updater does not recreate (or a new service) is refused with nothing changed", () => {
      const rig = makeRig();
      const cases: [string, RegExp][] = [
        [NEW_COMPOSE + "  redis:\n    image: redis:7\n", /changes services the in-app updater does not recreate \(redis\).*install\.sh/],
        [NEW_COMPOSE.replace("services:\n", "services:\n  postgres:\n    image: postgres:17\n"), /does not recreate \(postgres\)/],
      ];
      cases.forEach(([compose, why], i) => {
        const digest = publish(rig, "0.2.0", { ...changedFiles(), "deploy/docker-compose.yml": compose });
        const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { SHIM_STATE: join(rig.dir, `state-svc${i}`) });
        expectRefused(rig, log, why);
      });
    });

    it("a compose change confined to hub-api, web, agent and the updater is applied", () => {
      const rig = makeRig();
      const compose = NEW_COMPOSE.replace("tugra-web:", "tugra-web-x:") + "  agent:\n    image: a\n  tugra-updater:\n    image: u\n";
      const digest = publish(rig, "0.2.0", { ...changedFiles(), "deploy/docker-compose.yml": compose });
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
      expect(finalStatus(log)).toContain('"phase":"done"');
      expect(read(rig, "deploy/docker-compose.yml")).toBe(compose);
    });

    it("TUGRA_UPDATE_CHECKS=0 is a HARD OFF: nothing is fetched, the update is refused", () => {
      const rig = makeRig(["TUGRA_UPDATE_CHECKS=0"]);
      const digest = publish(rig, "0.2.0", changedFiles());
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
      expect(log).not.toContain("curl ");
      expectRefused(rig, log, /update checks are disabled \(TUGRA_UPDATE_CHECKS=0\)/);
    });

    it("TUGRA_UPDATE_CHECKS=\"0\" (quoted, as docker compose reads it) is a hard off too", () => {
      const rig = makeRig(['TUGRA_UPDATE_CHECKS="0"']);
      const digest = publish(rig, "0.2.0", changedFiles());
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
      expect(log).not.toContain("curl ");
      expectRefused(rig, log, /update checks are disabled/);
    });

    it("the shipped .env.example blanks (UPDATE_MANIFEST_URL=\"\" and UPDATE_PUBLISHER_KEY=\"\") mean unset: the official source is used, not a refusal", () => {
      const rig = makeRig();
      const text = readFileSync(rig.envFile, "utf8").split("\n").filter((l) => !/^UPDATE_(MANIFEST_URL|PUBLISHER_KEY)=/.test(l));
      writeFileSync(rig.envFile, [...text, 'UPDATE_MANIFEST_URL=""', "UPDATE_PUBLISHER_KEY=''"].join("\n") + "\n");
      rig.envText = readFileSync(rig.envFile, "utf8");
      const digest = publish(rig, "0.2.0", changedFiles());
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
      expect(log).toContain("curl https://simeraycom.github.io/tugra/versions.json"); // the official source was tried
      expect(finalStatus(log)).not.toMatch(/set UPDATE_MANIFEST_URL/);
    });

    it("a quoted URL and key (\"...\") in .env work exactly like unquoted ones", () => {
      const rig = makeRig();
      const text = readFileSync(rig.envFile, "utf8").split("\n").filter((l) => !/^UPDATE_(MANIFEST_URL|PUBLISHER_KEY)=/.test(l));
      writeFileSync(rig.envFile, [...text, `UPDATE_MANIFEST_URL="${BASE_URL}/versions.json"`, `UPDATE_PUBLISHER_KEY='${rig.pub}'`].join("\r\n") + "\r\n");
      const digest = publish(rig, "0.2.0", changedFiles());
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
      expect(finalStatus(log)).toContain('"phase":"done"');
      expect(read(rig, "deploy/docker-compose.yml")).toBe(NEW_COMPOSE);
    });

    it("a half-configured source (URL without key) or a non-https URL never fetches", () => {
      for (const env of [["UPDATE_MANIFEST_URL=http://example.test/tugra/versions.json"], ["UPDATE_PUBLISHER_KEY="]]) {
        const rig = makeRig();
        const text = readFileSync(rig.envFile, "utf8").split("\n").filter((l) => !/^UPDATE_(MANIFEST_URL|PUBLISHER_KEY)=/.test(l));
        if (env[0].startsWith("UPDATE_MANIFEST_URL")) text.push(env[0], `UPDATE_PUBLISHER_KEY=${rig.pub}`);
        else text.push(`UPDATE_MANIFEST_URL=${BASE_URL}/versions.json`);
        writeFileSync(rig.envFile, text.join("\n") + "\n");
        rig.envText = readFileSync(rig.envFile, "utf8");
        const digest = publish(rig, "0.2.0", changedFiles());
        const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
        expect(log).not.toContain("curl ");
        expectRefused(rig, log, /cannot check the release's signature: set UPDATE_MANIFEST_URL/);
      }
    });

    it("a malformed hostFilesDigest in the job is refused without any network access", () => {
      const rig = makeRig();
      publish(rig, "0.2.0", changedFiles());
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: "not-hex" });
      expect(log).not.toContain("curl ");
      expectRefused(rig, log, /invalid host files digest/);
    });
  });

  describe("rollback restores the previous compose + scripts when a LATER step fails", () => {
    const expectRestored = (rig: Rig) => {
      expect(read(rig, "deploy/docker-compose.yml")).toBe(OLD_COMPOSE);
      expect(read(rig, "scripts/install.sh")).toBe(OLD_INSTALL);
      expect(read(rig, "scripts/update.sh")).toBe(REAL_UPDATE);
      expect(existsSync(join(rig.repo, ".tugra-host-applied"))).toBe(false); // the apply record is rolled back too
      expect(leftovers(rig)).toEqual([]);
      expect(statSync(join(rig.repo, "scripts", "install.sh")).mode & 0o111).not.toBe(0);
    };
    const go = (env: Record<string, string>) => {
      const rig = makeRig();
      const digest = publish(rig, "0.2.0", changedFiles());
      const res = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, env);
      return { rig, ...res };
    };

    it("image pull fails -> .env AND compose/scripts restored, status failed, no helper, no reload", () => {
      const { rig, log, out } = go({ SHIM_PULL_FAIL: "1" });
      expect(finalStatus(log)).toMatch(/"phase":"failed".*image pull failed/);
      expectRestored(rig);
      // the version is put back and every line is identical (set_env re-appends the key, so compare ignoring order)
      expect(readFileSync(rig.envFile, "utf8").split("\n").sort()).toEqual(rig.envText.split("\n").sort());
      expect(log).not.toContain("docker run ");
      expect(out).not.toContain("scripts were updated");
      expect(out).toContain("host files: restored the previous compose/scripts");
      expect(log).toContain("DEL instance:update:lock");
    });

    it("recreate fails -> previous compose is put back BEFORE the previous version is recreated from it, and verified", () => {
      const { rig, log, out } = go({ SHIM_UP_FAIL_FIRST: "1" });
      expect(finalStatus(log)).toMatch(/"phase":"failed".*recreate failed; restored 0\.1\.0/);
      expectRestored(rig);
      const ups = log.split("\n").filter((l) => l.includes("up -d --no-deps hub-api web"));
      expect(ups.length).toBe(2); // the failed update, then the recovery
      expect(out).toContain("host files: restored the previous compose/scripts");
      // the previous compose is back on disk BEFORE the recovery recreate starts
      expect(out.indexOf("host files: restored")).toBeGreaterThan(-1);
      expect(out.indexOf("host files: restored")).toBeLessThan(out.indexOf("restoring previous version 0.1.0"));
      expect(log).not.toContain("docker run ");
    });

    it("health check fails -> restored + verified healthy on the old compose; failed (not recovery_required)", () => {
      const { rig, log } = go({ SHIM_UNHEALTHY_FIRST: "1" });
      expect(finalStatus(log)).toMatch(/"phase":"failed".*failed health check; restored 0\.1\.0 and verified healthy/);
      expectRestored(rig);
      expect(finalStatus(log)).toContain("replaced compose/scripts saved in:");
    });

    it("PRE_UPDATE_KEEP=0 never prunes the backup of the update in flight: a failed pull still restores the files", () => {
      const rig = makeRig(["PRE_UPDATE_KEEP=0"]);
      const digest = publish(rig, "0.2.0", changedFiles());
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { SHIM_PULL_FAIL: "1" });
      expect(finalStatus(log)).toMatch(/"phase":"failed".*image pull failed/);
      expect(finalStatus(log)).not.toContain("could NOT be restored");
      expectRestored(rig);
    });

    it("a missing backup (cleaned while the update ran) is a FAILED restore, never a silent success", () => {
      const rig = makeRig();
      const digest = publish(rig, "0.2.0", changedFiles());
      const { log, out } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { SHIM_PULL_FAIL: "1", SHIM_WIPE_BACKUPS: join(rig.repo, "backups") });
      expect(out).not.toContain("host files: restored the previous compose/scripts");
      expect(out).toContain("is missing or unreadable");
      expect(finalStatus(log)).toContain("compose/scripts could NOT be restored");
    });

    it("a missing backup during the health-check recovery makes the status recovery_required, not 'verified healthy'", () => {
      const rig = makeRig();
      const digest = publish(rig, "0.2.0", changedFiles());
      const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { SHIM_UNHEALTHY_FIRST: "1", SHIM_WIPE_BACKUPS: join(rig.repo, "backups") });
      // the wipe happens at the pull, i.e. before the failing health check
      expect(finalStatus(log)).toContain('"phase":"recovery_required"');
      expect(finalStatus(log)).not.toContain("verified healthy");
    });

    it("recovery itself fails -> recovery_required, and the status says where the previous compose/scripts are", () => {
      const { rig, log } = go({ SHIM_UP_FAIL_ALWAYS: "1" });
      expect(finalStatus(log)).toContain('"phase":"recovery_required"');
      expectRestored(rig); // the files are back even though the containers could not be recreated
      expect(finalStatus(log)).toContain("host-files-0.1.0-to-0.2.0-");
    });
  });

  describe("--dry-run", () => {
    it("fetches + verifies but changes nothing in the checkout, printing what it would replace", () => {
      const rig = makeRig();
      const digest = publish(rig, "0.2.0", changedFiles());
      const { out, log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, {}, ["--dry-run", "--job", JSON.stringify({ targetVersion: "0.2.0", hostFilesDigest: digest })]);
      expect(out).toContain("HOSTFILES: would replace deploy/docker-compose.yml scripts/install.sh scripts/update.sh");
      expect(read(rig, "deploy/docker-compose.yml")).toBe(OLD_COMPOSE);
      expect(read(rig, "scripts/install.sh")).toBe(OLD_INSTALL);
      expect(readFileSync(rig.envFile, "utf8")).toBe(rig.envText);
      expect(log).toContain("curl ");
      expect(leftovers(rig)).toEqual([]);
      expect(out).toContain("refresh tugra-updater via a one-shot helper container");
    });

    it("a bad signature is refused in a dry run too", () => {
      const rig = makeRig();
      const digest = publish(rig, "0.2.0", changedFiles(), { signWith: keypair().priv });
      const { out } = run(rig, {}, {}, ["--dry-run", "--job", JSON.stringify({ targetVersion: "0.2.0", hostFilesDigest: digest })]);
      expect(out).toContain("signature verification failed");
      expect(out).toContain('"phase":"failed"');
    });
  });

  it("hf_verify_sig accepts only a genuine ed25519 key + a 64-byte signature (wrong key kind, short sig, junk all fail)", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-sig-"));
    dirs.push(dir);
    const { priv, publicKeyB64 } = keypair();
    writeFileSync(join(dir, "m"), "payload\n");
    writeFileSync(join(dir, "good.sig"), signDetached(priv, "payload\n") + "\n");
    writeFileSync(join(dir, "short.sig"), Buffer.alloc(32, 1).toString("base64"));
    writeFileSync(join(dir, "junk.sig"), "%%%not base64%%%");
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const verify = (sig: string, key: string) =>
      spawnSync(BASH, ["-c", `. "${join(SCRIPTS, "lib", "hostfiles.sh")}"; hf_verify_sig "${join(dir, "m")}" "${join(dir, sig)}" "${key}"`], { encoding: "utf8" }).status;
    expect(verify("good.sig", publicKeyB64)).toBe(0);
    expect(verify("good.sig", rsa)).not.toBe(0); // not an ed25519 SubjectPublicKeyInfo
    expect(verify("good.sig", publicKeyB64.slice(0, -4))).not.toBe(0); // truncated key
    expect(verify("good.sig", keypair().publicKeyB64)).not.toBe(0); // someone else's key
    expect(verify("short.sig", publicKeyB64)).not.toBe(0);
    expect(verify("junk.sig", publicKeyB64)).not.toBe(0);
  });

  it("a stale staging dir from a killed job is swept at the next job; a fresh one is left alone", () => {
    const rig = makeRig();
    const digest = publish(rig, "0.2.0", unchangedFiles(rig));
    mkdirSync(join(rig.repo, ".update-staging.stale1"));
    mkdirSync(join(rig.repo, ".update-staging.fresh1"));
    const old = new Date(Date.now() - 2 * 3600_000);
    utimesSync(join(rig.repo, ".update-staging.stale1"), old, old);
    run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
    expect(existsSync(join(rig.repo, ".update-staging.stale1"))).toBe(false);
    expect(existsSync(join(rig.repo, ".update-staging.fresh1"))).toBe(true);
  });

  it("the sidecar never lets the hub or Redis supply file CONTENT: the job only carries a digest, and every byte is fetched + verified here", () => {
    const sh = REAL_UPDATE + REAL_HOSTFILES;
    expect(REAL_UPDATE).toContain('host="$(job_field "$job" hostFilesDigest)"');
    expect(REAL_HOSTFILES).toContain("hf_verify_sig");
    expect(sh).not.toMatch(/redis-cli[^\n]*(GET|LRANGE|HGET)/); // no content is ever read back from Redis
  });

  it("the only way the updater container is (re)created is the one-shot refresh helper; hub-api/web/agent behaviour is unchanged", () => {
    const upLines = REAL_UPDATE.split("\n").filter((l) => /up -d/.test(l) && !l.trim().startsWith("#"));
    for (const l of upLines) expect(l).toMatch(/--no-deps (hub-api web|agent|tugra-updater)\b/);
    // update.sh itself never runs a recreate of the updater: it only starts the helper, whose library holds the one `compose up` (checked, under the lock)
    expect(upLines.filter((l) => /tugra-updater/.test(l)).length).toBe(0);
    const helperLib = readFileSync(join(SCRIPTS, "lib", "refreshhelper.sh"), "utf8").split("\n").filter((l) => /compose .* up -d/.test(l) && !l.trim().startsWith("#"));
    expect(helperLib).toHaveLength(1);
    expect(REAL_UPDATE).toContain("refreshhelper_run");
    expect(REAL_UPDATE).toContain("docker run -d --rm --name tugra-updater-refresh");
  });
});

suite("update.sh and the host stack lock (lib/stacklock.sh, a kernel flock)", () => {
  const lockFile = (rig: Rig) => join(rig.repo, "backups", ".tugra-stack.flock");
  const freeNow = (rig: Rig) => spawnSync("bash", ["-c", `exec 7>>"${lockFile(rig)}"; flock -n 7`], { env: { ...process.env, PATH: `${join(rig.dir, "bin")}:${process.env.PATH}` } }).status === 0;
  /** Another process holding the lock (becomes `sleep`, so the lock lives in that pid). */
  const holdLock = (rig: Rig) => {
    mkdirSync(join(rig.repo, "backups"), { recursive: true });
    const p = spawn("bash", ["-c", `exec 9>>"${lockFile(rig)}"; flock -n 9 || exit 9; echo HELD; exec sleep 120`], { env: { ...process.env, PATH: `${join(rig.dir, "bin")}:${process.env.PATH}` } });
    return new Promise<ChildProcess>((res, rej) => {
      p.stdout!.on("data", (d) => String(d).includes("HELD") && res(p));
      p.on("close", (c) => rej(new Error(`holder exited ${c}`)));
    });
  };
  const runAsync = (rig: Rig, job: Record<string, string>, env: Record<string, string> = {}) =>
    new Promise<{ log: string; out: string }>((res) => {
      writeFileSync(rig.log, "");
      publishForJob(rig, job);
      const p = spawn(BASH, [join(rig.repo, "scripts", "update.sh"), "--watch"], {
        env: { PATH: `${join(rig.dir, "bin")}:${process.env.PATH}`, ENV_FILE: rig.envFile, TUGRA_BACKUP_DIR: join(rig.repo, "backups"), SHIM_LOG: rig.log, SHIM_REL: rig.rel, SHIM_STATE: join(rig.dir, "state"), SHIM_JOB: JSON.stringify(job), UPDATE_HEALTH_TIMEOUT: "1", UPDATER_REFRESH_WAIT: "0", ...env } as NodeJS.ProcessEnv,
      });
      let out = "";
      p.stdout!.on("data", (d) => (out += d));
      p.stderr!.on("data", (d) => (out += d));
      p.on("close", () => res({ log: readFileSync(rig.log, "utf8"), out }));
    });

  it("an update takes the lock for the whole job (a probe during the pull sees it HELD) and the kernel drops it at the end", () => {
    const rig = makeRig();
    const digest = publish(rig, "0.2.0", unchangedFiles(rig));
    const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { SHIM_LOCKFILE: lockFile(rig) });
    expect(finalStatus(log)).toContain('"phase":"done"');
    expect(readFileSync(join(rig.dir, "state.during"), "utf8").trim()).toBe("held");
    expect(freeNow(rig)).toBe(true);
  });

  it("a REFRESH HELPER (or anything else) holding the lock blocks a new update: it fails with a cause, pulls/recreates nothing, and the holder keeps the lock", async () => {
    const rig = makeRig();
    const holder = await holdLock(rig);
    try {
      const { log } = await runAsync(rig, { targetVersion: "0.2.0" }, { STACKLOCK_WAIT: "1" });
      expect(finalStatus(log)).toContain('"phase":"failed"');
      expect(finalStatus(log)).toContain("another refresh or update is still running");
      expect(log).not.toContain(" pull hub-api web");
      expect(log).not.toContain("up -d --no-deps hub-api web");
      expect(freeNow(rig)).toBe(false);
    } finally {
      holder.kill("SIGKILL");
    }
  }, 60000);

  it("a holder that was killed (SIGKILL) frees the lock by itself: the next update runs, no cleanup, no waiting out an age", async () => {
    const rig = makeRig();
    const holder = await holdLock(rig);
    holder.kill("SIGKILL");
    await new Promise((r) => holder.on("close", r));
    const digest = publish(rig, "0.2.0", unchangedFiles(rig));
    const { log } = await runAsync(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { STACKLOCK_WAIT: "2" });
    expect(finalStatus(log)).toContain('"phase":"done"');
  }, 60000);

  it("a failed update releases the lock too (nothing is left holding the stack)", () => {
    const rig = makeRig();
    const { log } = run(rig, { targetVersion: "0.2.0" }, { SHIM_PULL_FAIL: "1" });
    expect(finalStatus(log)).toContain('"phase":"failed"');
    expect(freeNow(rig)).toBe(true);
  });

  it("an OVERALL DEADLINE stops the WHOLE job: it runs in its own process group, a pull that ignores TERM (and its grandchild) is KILLED, the parent records the failure, and the lock is free", async () => {
    const rig = makeRig();
    const digest = publish(rig, "0.2.0", unchangedFiles(rig));
    const t0 = Date.now();
    const { log, out } = await runAsync(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { UPDATE_DEADLINE_S: "2", UPDATE_KILL_GRACE_S: "2", SHIM_DEADLINE_FROM_STUCK: "2", SHIM_PULL_STUBBORN: "4242", SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0" }); // the stack runs the release .env names: positively consistent, so a plain failure
    expect(Date.now() - t0).toBeLessThan(40_000);
    expect(out).toContain("ran past its deadline");
    expect(finalStatus(log)).toContain('"phase":"failed"');
    expect(finalStatus(log)).toContain("ran past its deadline");
    expect(spawnSync("sh", ["-c", "ps -eo command | grep -c '[s]leep 4242'"], { encoding: "utf8" }).stdout.trim()).toBe("0"); // nothing survived, not even the re-parented grandchild
    expect(freeNow(rig)).toBe(true);
  }, 90000);

  describe("past the deadline the parent records RECOVERY unless the stack is positively verified consistent and healthy", () => {
    const PIN_H = "a".repeat(64);
    const PIN_W = "b".repeat(64);
    // the deadline counts from the moment the job hangs (see the rig's sleep), so it is the setup, never a race with the machine's speed
    const deadlineEnv = { UPDATE_DEADLINE_S: "2", UPDATE_KILL_GRACE_S: "2", SHIM_DEADLINE_FROM_STUCK: "2" };
    const recoveryMarker = (log: string) => log.split("\n").filter((l) => l.includes("SET instance:update:recovery_required "));
    const sleepers = (n: string) => spawnSync("sh", ["-c", `ps -eo command | grep -c '[s]leep ${n}'`], { encoding: "utf8" }).stdout.trim();

    it("hub-api / web missing at the deadline: the running release is UNKNOWN, which is recovery_required with a durable marker, never a plain failure", async () => {
      const rig = makeRig();
      const { log, out } = await runAsync(rig, { targetVersion: "0.2.0" }, { ...deadlineEnv, SHIM_PULL_STUBBORN: "4301", SHIM_PS_EMPTY_WHEN_STUCK: "1", SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0" });
      expect(out).toContain("ran past its deadline");
      expect(finalStatus(log)).toContain('"phase":"recovery_required"');
      expect(finalStatus(log)).not.toContain('"phase":"failed"');
      expect(recoveryMarker(log)).toHaveLength(1);
      expect(finalStatus(log)).toContain("TUGRA_VERSION=0.1.0");
      expect(log).toContain("DEL instance:update:lock");
      expect(sleepers("4301")).toBe("0");
      expect(freeNow(rig)).toBe(true);
    }, 90000);

    it("a stack that is positively consistent (running release == .env) and healthy stays a plain failure, with no recovery marker", async () => {
      const rig = makeRig();
      const { log } = await runAsync(rig, { targetVersion: "0.2.0" }, { ...deadlineEnv, SHIM_PULL_STUBBORN: "4302", SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0" });
      expect(finalStatus(log)).toContain('"phase":"failed"');
      expect(finalStatus(log)).toContain("ran past its deadline");
      expect(recoveryMarker(log)).toHaveLength(0);
      expect(freeNow(rig)).toBe(true);
    }, 90000);

    it("a stack that runs but is NOT healthy at the deadline is not verified: recovery_required", async () => {
      const rig = makeRig();
      const { log } = await runAsync(rig, { targetVersion: "0.2.0" }, { ...deadlineEnv, SHIM_PULL_STUBBORN: "4303", SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0", SHIM_UNHEALTHY_WHEN_STUCK: "1" });
      expect(finalStatus(log)).toContain('"phase":"recovery_required"');
      expect(recoveryMarker(log)).toHaveLength(1);
    }, 90000);

    it("a half state (.env already names the new release, the containers still run the old one) is recovery_required with the PRE-UPDATE version and digest pins the job persisted before it changed anything", async () => {
      const rig = makeRig([`TUGRA_HUB_DIGEST=${PIN_H}`, `TUGRA_WEB_DIGEST=${PIN_W}`]);
      // The half state exists only once the job has pulled, checked and rewritten .env and hangs at `up`: the deadline falls on that hang.
      const { log } = await runAsync(rig, { targetVersion: "0.2.0" }, { ...deadlineEnv, SHIM_UP_STUBBORN: "4304", SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0" });
      expect(existsSync(join(rig.dir, "state.stuck"))).toBe(true); // the job really reached `up` and hung there before the deadline
      expect(readFileSync(rig.envFile, "utf8")).toContain("TUGRA_VERSION=0.2.0"); // the job had rewritten .env before it hung
      const status = finalStatus(log);
      expect(status).toContain('"phase":"recovery_required"');
      expect(status).toContain("TUGRA_VERSION=0.1.0");
      expect(status).toContain(`TUGRA_HUB_DIGEST=${PIN_H}`);
      expect(status).toContain(`TUGRA_WEB_DIGEST=${PIN_W}`);
      expect(recoveryMarker(log)[0]).toContain('"previousVersion":"0.1.0"');
      // the restore point the stopped job took is still there, and named
      const dump = /pre-update backup: (\S+?\.dump)/.exec(status)?.[1];
      expect(dump && existsSync(dump)).toBe(true);
      expect(sleepers("4304")).toBe("0");
    }, 90000);

    it("the recovery details file is private to the job state dir and never outlives the job", async () => {
      const rig = makeRig();
      const tmp = join(rig.dir, "tmp");
      mkdirSync(tmp);
      await runAsync(rig, { targetVersion: "0.2.0" }, { ...deadlineEnv, SHIM_PULL_STUBBORN: "4305", SHIM_PS_EMPTY_WHEN_STUCK: "1", TMPDIR: tmp });
      expect(readdirSync(tmp).filter((f) => f.startsWith("tugra-job"))).toEqual([]);
    }, 90000);
  });

  it("if the private job state dir cannot be created the job is failed BEFORE the worker starts: terminal status, the lease released, nothing pulled, the host lock free", () => {
    const rig = makeRig();
    const notADir = join(rig.dir, "not-a-dir");
    writeFileSync(notADir, "x");
    const { log, out } = run(rig, { targetVersion: "0.2.0", lockToken: "update:tok-9" }, { TMPDIR: join(notADir, "sub") });
    expect(out).toMatch(/job state/i);
    expect(finalStatus(log)).toContain('"phase":"failed"');
    expect(log).toMatch(/EVAL .* instance:update:lock update:tok-9/);
    expect(log).not.toContain(" pull hub-api web");
    expect(log).not.toContain("pg_dump");
    expect(freeNow(rig)).toBe(true);
  });

  it("the watcher announces lock support only when the ACTUAL lock file can be locked (a busy lock still counts), not a sibling probe file", async () => {
    const dirLock = makeRig();
    mkdirSync(lockFile(dirLock), { recursive: true }); // the real lock file cannot be opened; a sibling probe in the same dir could
    const broken = run(dirLock, { targetVersion: "0.2.0" }, { SHIM_PULL_FAIL: "1" });
    expect(broken.log).not.toMatch(/SET instance:update:watcher/);
    expect(broken.log).toMatch(/redis-cli .* DEL instance:update:watcher/);
    const busy = makeRig();
    const holder = await holdLock(busy);
    try {
      const r = await runAsync(busy, { targetVersion: "0.2.0" }, { STACKLOCK_WAIT: "1" });
      expect(r.log).toMatch(/SET instance:update:watcher \{"lock":true\} EX 180/); // held by someone else = the facility works
    } finally {
      holder.kill("SIGKILL");
    }
  }, 60000);

  it("a job that finishes within the deadline is unaffected, and the supervisor never outlives it (no stray sleeper holding the lock or the pipes)", () => {
    const rig = makeRig();
    const digest = publish(rig, "0.2.0", unchangedFiles(rig));
    const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { UPDATE_DEADLINE_S: "3000" });
    expect(finalStatus(log)).toContain('"phase":"done"');
    expect(freeNow(rig)).toBe(true);
  });

  it("an update NEVER proceeds without the host lock: a missing flock, an unopenable lock file or a failing flock each fail the job before anything is touched", () => {
    const cases: Array<[string, Record<string, string>, (rig: Rig) => void]> = [
      ["no flock", { STACKLOCK_FLOCK_BIN: "/nonexistent/flock" }, () => undefined],
      ["lock file cannot be opened", {}, (rig) => mkdirSync(lockFile(rig), { recursive: true })],
    ];
    for (const [name, env, prep] of cases) {
      const rig = makeRig();
      prep(rig);
      const { log, out } = run(rig, { targetVersion: "0.2.0" }, env);
      expect(`${name}: ${finalStatus(log)}`).toContain('"phase":"failed"');
      expect(`${name}: ${finalStatus(log)}`).toContain("cannot take the host stack lock");
      expect(`${name}: ${out}`).toContain("cannot take the host stack lock");
      expect(`${name}: ${log}`).not.toContain(" pull hub-api web");
      expect(`${name}: ${log}`).not.toContain("pg_dump");
    }
  });

  it("the watcher advertises lock support ONLY after validating the facility: with a broken flock the announcement is withdrawn instead", () => {
    const good = run(makeRig(), { targetVersion: "0.2.0" }, { SHIM_PULL_FAIL: "1" });
    expect(good.log).toMatch(/redis-cli .* SET instance:update:watcher \{"lock":true\} EX 180/);
    const broken = run(makeRig(), { targetVersion: "0.2.0" }, { SHIM_PULL_FAIL: "1", STACKLOCK_FLOCK_BIN: "/nonexistent/flock" });
    expect(broken.log).not.toMatch(/SET instance:update:watcher/);
    expect(broken.log).toMatch(/redis-cli .* DEL instance:update:watcher/);
  });

  it("the self-refresh has NO unchecked fallback: without the helper libraries the updater is simply not refreshed", () => {
    const rig = makeRig();
    rmSync(join(rig.repo, "scripts", "lib", "refreshhelper.sh"));
    const { log, out } = run(rig, {}, { SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0", SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:0.2.0" });
    expect(log.split("\n").filter((l) => l.startsWith("docker run -d"))).toHaveLength(0);
    expect(log).not.toMatch(/up -d --no-deps tugra-updater/);
    expect(out).toMatch(/not refreshing the updater/);
  });

  it("the update releases the Redis lease only with ITS token: the job's lockToken is compared, a job without one keeps the plain DEL", () => {
    const rig = makeRig();
    const { log } = run(rig, { targetVersion: "0.2.0", lockToken: "update:tok-123" }, { SHIM_PULL_FAIL: "1" });
    expect(log).toMatch(/redis-cli .* EVAL .*redis\.call\('get',KEYS\[1\]\)==ARGV\[1\].* 1 instance:update:lock update:tok-123/);
    expect(log).not.toMatch(/redis-cli .* DEL instance:update:lock/);
    const legacy = makeRig();
    const l = run(legacy, { targetVersion: "0.2.0" }, { SHIM_PULL_FAIL: "1" });
    expect(l.log).toMatch(/redis-cli .* DEL instance:update:lock/);
  });

  it("the watcher announces lock-aware code to the hub (so the hub can tell it from an old one)", () => {
    const rig = makeRig();
    const { log } = run(rig, { targetVersion: "0.2.0" }, { SHIM_PULL_FAIL: "1" });
    expect(log).toMatch(/redis-cli .* SET instance:update:watcher \{"lock":true\} EX 180/);
  });

  it("the updater's own refresh helper is LABELLED, runs the SAME helper library (lock + consistency check under the lock) and the update does not hold the lock for it", () => {
    const rig = makeRig();
    const digest = publish(rig, "0.2.0", changedFiles());
    const { log } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
    expect(finalStatus(log)).toContain('"phase":"done"');
    const helper = log.split("\n").find((l) => l.startsWith("docker run -d --rm --name tugra-updater-refresh")) as string;
    expect(helper).toContain("--label io.tugra.refresh=1");
    expect(helper).toContain("--label io.tugra.project=tugra");
    expect(helper).toContain("--label io.tugra.target=0.2.0");
    expect(helper).toContain("--label io.tugra.services=tugra-updater");
    expect(helper).toMatch(/--label io\.tugra\.attempt=update-\d+/);
    expect(helper).toContain("refreshhelper_run");
    expect(helper).toContain("/host/checkout/backups/.tugra-stack.flock");
    expect(freeNow(rig)).toBe(true); // the helper takes the lock itself; this process holds nothing past its job
  });

  it("the startup catch-up path uses the same helper (and so the same check under the lock)", () => {
    const rig = makeRig();
    const { log } = run(rig, {}, { SHIM_UPDATER_HAVE: "ghcr.io/simeraycom/tugra-updater:0.1.0", SHIM_UPDATER_WANT: "ghcr.io/simeraycom/tugra-updater:0.2.0" });
    const helper = log.split("\n").find((l) => l.startsWith("docker run -d --rm --name tugra-updater-refresh")) as string;
    expect(helper).toBeDefined();
    expect(helper).toContain("refreshhelper_run");
  });

  it("a helper that is still running is never removed or replaced: the new refresh simply does not start", () => {
    const rig = makeRig();
    const digest = publish(rig, "0.2.0", changedFiles());
    const { log, out } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { SHIM_ALIVE: "tugra-updater-refresh" });
    expect(finalStatus(log)).toContain('"phase":"done"');
    expect(out).toContain("a refresh helper is still running");
    expect(log.split("\n").filter((l) => l.startsWith("docker rm"))).toHaveLength(0);
    expect(log.split("\n").filter((l) => l.startsWith("docker run -d"))).toHaveLength(0);
  });
});

describe("hostfiles.sh syntax", () => {
  it("is valid bash and update.sh still parses with it", () => {
    expect(() => execFileSync(BASH, ["-n", join(SCRIPTS, "lib", "hostfiles.sh")], { stdio: "pipe" })).not.toThrow();
    expect(() => execFileSync(BASH, ["-n", join(SCRIPTS, "update.sh")], { stdio: "pipe" })).not.toThrow();
  });
});

suite("update.sh --apply-host-files (the hub's bootstrap for a checkout that predates in-app host files)", () => {
  // The bootstrap runs the updater IMAGE's baked copy of the scripts (/opt/tugra/scripts) against the operator's checkout
  // (TUGRA_REPO_DIR), with the stack already on the release: no pull, no recreate, only the signed files change.
  function applyRun(rig: Rig, version: string, digest: string, env: Record<string, string> = {}) {
    const image = join(rig.dir, "image", "scripts");
    mkdirSync(join(image, "lib"), { recursive: true });
    writeFileSync(join(image, "update.sh"), REAL_UPDATE, { mode: 0o755 });
    for (const [n, c] of [["snapshot.sh", REAL_SNAPSHOT], ["hostfiles.sh", REAL_HOSTFILES], ["images.sh", REAL_IMAGES]] as const) writeFileSync(join(image, "lib", n), c, { mode: 0o755 });
    writeFileSync(rig.log, "");
    const r = spawnSync(BASH, [join(image, "update.sh"), "--apply-host-files", version, digest], {
      encoding: "utf8",
      env: { PATH: `${join(rig.dir, "bin")}:${process.env.PATH}`, ENV_FILE: rig.envFile, TUGRA_REPO_DIR: rig.repo, SHIM_LOG: rig.log, SHIM_REL: rig.rel, ...env } as NodeJS.ProcessEnv,
    });
    return { r, log: readFileSync(rig.log, "utf8"), out: `${r.stdout}${r.stderr}`, image };
  }
  const onRelease = (rig: Rig, v: string) => writeFileSync(rig.envFile, rig.envText.replace("TUGRA_VERSION=0.1.0", `TUGRA_VERSION=${v}`));

  it("brings the checkout (not the image copy) to the release: signed files replaced with a backup, .env untouched, nothing pulled or recreated", () => {
    const rig = makeRig();
    onRelease(rig, "0.2.0");
    const envBefore = readFileSync(rig.envFile, "utf8");
    const digest = publish(rig, "0.2.0", changedFiles());
    const { r, log, out, image } = applyRun(rig, "0.2.0", digest);
    expect(r.status).toBe(0);
    expect(out).toContain("3 file(s) brought to release 0.2.0");
    expect(read(rig, "deploy/docker-compose.yml")).toBe(NEW_COMPOSE);
    expect(read(rig, "scripts/install.sh")).toBe(NEW_INSTALL);
    expect(read(rig, "scripts/update.sh")).toContain("# release marker");
    expect(readFileSync(join(image, "update.sh"), "utf8")).toBe(REAL_UPDATE); // the image's own copy is never rewritten
    expect(readFileSync(rig.envFile, "utf8")).toBe(envBefore);
    expect(readdirSync(join(rig.repo, "backups")).some((d) => d.startsWith("host-files-0.2.0-to-0.2.0-"))).toBe(true);
    expect(log).not.toMatch(/docker pull|compose pull|up -d|docker (stop|restart|rm)/);
    expect(log).not.toContain("redis-cli"); // no queue, no status, no lock: it is not an update job
    expect(leftovers(rig)).toEqual([]);
  });

  it("already current: exits 0 and changes nothing", () => {
    const rig = makeRig();
    onRelease(rig, "0.2.0");
    const digest = publish(rig, "0.2.0", unchangedFiles(rig));
    const { r, out } = applyRun(rig, "0.2.0", digest);
    expect(r.status).toBe(0);
    expect(out).toContain("already match release 0.2.0");
    expect(read(rig, "deploy/docker-compose.yml")).toBe(OLD_COMPOSE);
  });

  it("refuses when the stack does not run that release (it only syncs files to the RUNNING release)", () => {
    const rig = makeRig(); // TUGRA_VERSION=0.1.0
    const digest = publish(rig, "0.2.0", changedFiles());
    const { r, out } = applyRun(rig, "0.2.0", digest);
    expect(r.status).toBe(1);
    expect(out).toContain("not 0.2.0");
    expect(read(rig, "deploy/docker-compose.yml")).toBe(OLD_COMPOSE);
  });

  it("a manifest signed by another key, or a digest that does not match, is refused with the checkout untouched", () => {
    const rig = makeRig();
    onRelease(rig, "0.2.0");
    const digest = publish(rig, "0.2.0", changedFiles(), { signWith: keypair().priv });
    const bad = applyRun(rig, "0.2.0", digest);
    expect(bad.r.status).toBe(1);
    expect(bad.out).toContain("signature verification failed");
    const rig2 = makeRig();
    onRelease(rig2, "0.2.0");
    publish(rig2, "0.2.0", changedFiles());
    const wrong = applyRun(rig2, "0.2.0", "0".repeat(64));
    expect(wrong.r.status).toBe(1);
    expect(wrong.out).toContain("does not match the digest");
    for (const g of [rig, rig2]) expect(read(g, "deploy/docker-compose.yml")).toBe(OLD_COMPOSE);
  });

  it("bad arguments exit non-zero before touching anything", () => {
    const rig = makeRig();
    onRelease(rig, "0.2.0");
    expect(applyRun(rig, "0.2.0", "nothex").r.status).toBe(2);
    expect(applyRun(rig, "bad version", "a".repeat(64)).r.status).toBe(2);
  });
});

suite("update.sh keeps the install's git checkout consistent with the files it wrote", () => {
  const gitIn = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const porcelain = (rig: Rig) => execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: rig.repo, encoding: "utf8" }).replace(/\n$/, "");

  /** Turns the rig's repo into a git checkout at v0.1.0 whose remote also has tag v0.2.0 = the release `files`. */
  function gitify(rig: Rig, release: Record<string, string>): { v1: string; v2: string; origin: string } {
    writeFileSync(join(rig.repo, ".gitignore"), ".env\n.env.*\nbackups/\n.update-staging.*/\n.tugra-host-applied\n");
    gitIn(rig.repo, "init", "-q", "-b", "main");
    gitIn(rig.repo, "add", "-A");
    gitIn(rig.repo, "commit", "-q", "-m", "v1");
    gitIn(rig.repo, "tag", "v0.1.0");
    const v1 = gitIn(rig.repo, "rev-parse", "HEAD");
    const origin = join(rig.dir, "origin.git");
    const work = join(rig.dir, "work");
    gitIn(rig.dir, "init", "-q", "--bare", origin);
    gitIn(rig.dir, "clone", "-q", rig.repo, "work");
    for (const [p, c] of Object.entries(release)) {
      mkdirSync(dirname(join(work, p)), { recursive: true });
      writeFileSync(join(work, p), c, { mode: p.endsWith(".sh") ? 0o755 : 0o644 });
    }
    gitIn(work, "add", "-A");
    gitIn(work, "commit", "-q", "-m", "v2");
    gitIn(work, "tag", "v0.2.0");
    const v2 = gitIn(work, "rev-parse", "HEAD");
    gitIn(work, "push", "-q", origin, "main", "--tags");
    gitIn(rig.repo, "remote", "add", "origin", origin);
    gitIn(rig.repo, "update-ref", "refs/remotes/origin/main", v1);
    gitIn(rig.repo, "branch", "-q", "--set-upstream-to=origin/main", "main");
    expect(porcelain(rig)).toBe("");
    return { v1, v2, origin };
  }

  it("after the update the checkout is clean at the release tag (documented `git pull` / `git checkout <tag>` work again)", () => {
    const rig = makeRig();
    const files = changedFiles();
    const g = gitify(rig, files);
    const digest = publish(rig, "0.2.0", files);
    const { log, out } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });

    expect(finalStatus(log)).toContain('"phase":"done"');
    expect(read(rig, "scripts/install.sh")).toBe(NEW_INSTALL);
    expect(porcelain(rig)).toBe("");
    expect(gitIn(rig.repo, "rev-parse", "HEAD")).toBe(g.v2);
    expect(gitIn(rig.repo, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(out).toContain("git checkout: moved to release tag v0.2.0");
    expect(() => gitIn(rig.repo, "checkout", "-q", "v0.1.0")).not.toThrow();
    expect(() => gitIn(rig.repo, "checkout", "-q", "v0.2.0")).not.toThrow();
  });

  it("an image-only release on a checkout an earlier apply left dirty (fast path: nothing to replace) is cleaned too", () => {
    const rig = makeRig();
    const files = changedFiles();
    const g = gitify(rig, files);
    for (const [p, c] of Object.entries(files)) writeFileSync(join(rig.repo, p), c, { mode: p.endsWith(".sh") ? 0o755 : 0o644 }); // what the earlier apply left
    expect(porcelain(rig)).not.toBe("");
    const digest = publish(rig, "0.2.0", unchangedFiles(rig));
    const { log, out } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
    expect(finalStatus(log)).toContain('"phase":"done"');
    expect(fileCurls(log)).toEqual([]);
    expect(porcelain(rig)).toBe("");
    expect(gitIn(rig.repo, "rev-parse", "HEAD")).toBe(g.v2);
    expect(out).toContain("git checkout: moved to release tag v0.2.0");
  });

  it("a real local edit is replaced as before (backed up) but reported, and git is left untouched", () => {
    const rig = makeRig();
    const files = changedFiles();
    const g = gitify(rig, files);
    writeFileSync(join(rig.repo, "scripts", "install.sh"), "#!/usr/bin/env bash\n# my own edit\n", { mode: 0o755 });
    const digest = publish(rig, "0.2.0", files);
    const { log, out } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });

    expect(finalStatus(log)).toContain('"phase":"done"');
    expect(read(rig, "scripts/install.sh")).toBe(NEW_INSTALL);
    expect(out).toContain("WARNING scripts/install.sh had local edits");
    expect(out).toContain("git checkout: left untouched because scripts/install.sh had local edits");
    const bk = readdirSync(join(rig.repo, "backups")).find((d) => d.startsWith("host-files-0.1.0-to-0.2.0-")) as string;
    expect(readFileSync(join(rig.repo, "backups", bk, "files", "scripts", "install.sh"), "utf8")).toContain("my own edit");
    expect(readFileSync(join(rig.repo, "backups", bk, "LOCAL-EDITS"), "utf8")).toBe("scripts/install.sh\n");
    expect(gitIn(rig.repo, "rev-parse", "HEAD")).toBe(g.v1);
    expect(porcelain(rig)).toContain("M scripts/install.sh");
  });

  it("offline (tag not in the repo, remote unreachable): the update still completes, git is untouched and the reason is logged", () => {
    const rig = makeRig();
    const files = changedFiles();
    const g = gitify(rig, files);
    gitIn(rig.repo, "remote", "set-url", "origin", join(rig.dir, "gone.git"));
    const digest = publish(rig, "0.2.0", files);
    const { log, out } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest });
    expect(finalStatus(log)).toContain('"phase":"done"');
    expect(read(rig, "scripts/install.sh")).toBe(NEW_INSTALL);
    expect(gitIn(rig.repo, "rev-parse", "HEAD")).toBe(g.v1);
    expect(out).toMatch(/git checkout: the release tag v0\.2\.0 is not in the checkout and could not be fetched/);
  });

  it("TUGRA_CHECKOUT_SYNC=0 turns it off; a non-git install never mentions git", () => {
    const rig = makeRig();
    const files = changedFiles();
    const g = gitify(rig, files);
    const digest = publish(rig, "0.2.0", files);
    const { out } = run(rig, { targetVersion: "0.2.0", hostFilesDigest: digest }, { TUGRA_CHECKOUT_SYNC: "0" });
    expect(out).not.toContain("git checkout:");
    expect(gitIn(rig.repo, "rev-parse", "HEAD")).toBe(g.v1);

    const plain = makeRig();
    const d2 = publish(plain, "0.2.0", changedFiles());
    expect(run(plain, { targetVersion: "0.2.0", hostFilesDigest: d2 }).out).not.toContain("git checkout:");
  });
});
