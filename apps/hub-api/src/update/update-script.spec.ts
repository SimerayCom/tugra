import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveSignedRelease } from "./testing/signed-release-stand-in";

const UPDATE_SH = join(__dirname, "..", "..", "..", "..", "scripts", "update.sh");
const source = readFileSync(UPDATE_SH, "utf8");

describe("scripts/update.sh", () => {
  it("is valid bash syntax (bash -n)", () => {
    expect(() => execFileSync("bash", ["-n", UPDATE_SH], { stdio: "pipe" })).not.toThrow();
  });

  it("only ever recreates hub-api + web + the local agent (never itself, postgres, or redis)", () => {
    expect(source).toContain("pull hub-api web");
    expect(source).toContain("up -d --no-deps hub-api web");
    expect(source).toContain("up -d --no-deps agent"); // refreshed only AFTER hub-api + web are healthy
    expect(source).not.toMatch(/up -d\s*$/m); // never a bare `up -d`
    // every `compose up` carries --no-deps and names one of the allowed services
    const ups = source.split("\n").filter((l) => /compose up -d/.test(l) && !l.trim().startsWith("#"));
    expect(ups.length).toBeGreaterThan(0);
    for (const l of ups) expect(l).toMatch(/up -d --no-deps (hub-api web|agent)\b/);
    const mutating = source.split("\n").filter((l) => /compose (up|restart|down|stop|rm|kill|run)\b/.test(l) && !l.trim().startsWith("#"));
    for (const l of mutating) expect(l).not.toMatch(/postgres|redis|tugra-updater/);
  });

  it("drains the Redis job queue with a blocking pop", () => {
    expect(source).toContain("BLPOP");
    expect(source).toContain("instance:update:queue");
  });

  describe("--dry-run", () => {
    const dir = mkdtempSync(join(tmpdir(), "update-sh-"));
    const envFile = join(dir, ".env");
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const run = (target: string, currentVersion: string): string => {
      writeFileSync(envFile, `TUGRA_VERSION=${currentVersion}\n`);
      return execFileSync("bash", [UPDATE_SH, "--dry-run", "--target", target], {
        stdio: "pipe",
        env: { PATH: process.env.PATH, ENV_FILE: envFile } as NodeJS.ProcessEnv,
      }).toString();
    };

    it("pulls + recreates hub-api/web and bumps TUGRA_VERSION for a newer target", () => {
      const out = run("0.2.0", "0.1.0");
      expect(out).toContain("SET_ENV: TUGRA_VERSION=0.2.0");
      expect(out).toContain("pull hub-api web");
      expect(out).toContain("up -d --no-deps hub-api web");
      expect(out).toContain('"phase":"done"');
      // dry-run must not have mutated the real env file
      expect(readFileSync(envFile, "utf8")).toContain("TUGRA_VERSION=0.1.0");
    });

    it("REFUSES a downgrade (defense-in-depth) — status failed, no pull", () => {
      const out = run("0.0.9", "0.1.0");
      expect(out).toContain("refusing non-newer target");
      expect(out).toContain('"phase":"failed"');
      expect(out).not.toContain("pull hub-api web");
    });

    it("refuses an equal target (no-op)", () => {
      const out = run("0.1.0", "0.1.0");
      expect(out).toContain("refusing non-newer target");
      expect(out).not.toContain("pull hub-api web");
    });

    it("does not abort under set -e when .env has no TUGRA_VERSION yet (fresh install)", () => {
      writeFileSync(envFile, "DATABASE_URL=postgres://x\n"); // a stock install: no TUGRA_VERSION line
      const out = execFileSync("bash", [UPDATE_SH, "--dry-run", "--target", "1.2.4"], {
        stdio: "pipe",
        env: { PATH: process.env.PATH, ENV_FILE: envFile } as NodeJS.ProcessEnv,
      }).toString();
      // grep found no key → the "latest" fallback runs → the guard is skipped → we reach the plan preview.
      expect(out).toContain("pull hub-api web");
      expect(out).toContain("SET_ENV: TUGRA_VERSION=1.2.4");
    });
  });

  describe("pre-update snapshot + agent refresh (H4/H6) — --dry-run", () => {
    const dir = mkdtempSync(join(tmpdir(), "update-sh-snap-"));
    const envFile = join(dir, ".env");
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const dry = (target: string, envText: string, extra: Record<string, string> = {}): string => {
      writeFileSync(envFile, envText);
      return execFileSync("bash", [UPDATE_SH, "--dry-run", "--target", target], {
        stdio: "pipe",
        env: { PATH: process.env.PATH, ENV_FILE: envFile, ...extra } as NodeJS.ProcessEnv,
      }).toString();
    };

    it("takes the pg_dump snapshot BEFORE the .env bump and the image pull", () => {
      const out = dry("0.2.0", "TUGRA_VERSION=0.1.0\n");
      const dump = out.indexOf("exec -T postgres pg_dump -U tugra -Fc tugra");
      expect(dump).toBeGreaterThan(-1);
      expect(out).toMatch(/SNAPSHOT: .*backups\/pre-update-0\.1\.0-to-0\.2\.0-\d{8}T\d{6}Z\.dump/);
      expect(dump).toBeLessThan(out.indexOf("SET_ENV: TUGRA_VERSION=0.2.0"));
      expect(dump).toBeLessThan(out.indexOf("pull hub-api web"));
    });

    it("refreshes the local agent only after the hub/web health wait, and pre-pulls the updater (never recreates it)", () => {
      const out = dry("0.2.0", "TUGRA_VERSION=0.1.0\n");
      const wait = out.indexOf("wait up to");
      const pullAgent = out.indexOf("docker pull ghcr.io/simeraycom/tugra-agent:0.2.0"); // a plain pull — never `compose pull agent`
      const upAgent = out.indexOf("up -d --no-deps agent");
      const done = out.indexOf('"phase":"done"');
      expect(wait).toBeGreaterThan(-1);
      expect(pullAgent).toBeGreaterThan(wait);
      expect(upAgent).toBeGreaterThan(pullAgent);
      expect(done).toBeGreaterThan(upAgent);
      expect(out).toContain("RUN: docker pull ghcr.io/simeraycom/tugra-updater:0.2.0"); // a plain pull, like the agent: never `compose pull`
      expect(out).not.toMatch(/compose[^\n]* pull[^\n]* (agent|tugra-updater)/); // compose pull of the agent hit the in-toto 404 on the containerd store
      expect(out).not.toMatch(/up -d[^\n]*(postgres|redis|tugra-updater)/);
      expect(out).not.toMatch(/up -d\s*$/m);
    });

    it("PRE_UPDATE_BACKUP=0 (in .env or the env) skips the dump and says so; nothing else changes", () => {
      for (const out of [dry("0.2.0", "TUGRA_VERSION=0.1.0\nPRE_UPDATE_BACKUP=0\n"), dry("0.2.0", "TUGRA_VERSION=0.1.0\n", { PRE_UPDATE_BACKUP: "0" })]) {
        expect(out).not.toContain("pg_dump");
        expect(out).toContain("WITHOUT a pre-update restore point");
        expect(out).toContain("pull hub-api web");
        expect(out).toContain('"phase":"done"');
      }
    });

    it("a refused downgrade / no-op takes NO snapshot", () => {
      const out = dry("0.0.9", "TUGRA_VERSION=0.1.0\n");
      expect(out).toContain("refusing non-newer target");
      expect(out).not.toContain("pg_dump");
      expect(out).not.toContain("SNAPSHOT:");
    });
  });

  describe("pre-update snapshot (non-dry, PATH shims for docker + redis-cli)", () => {
    const dir = mkdtempSync(join(tmpdir(), "update-sh-shim-"));
    const bin = join(dir, "bin");
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const LOG = join(dir, "calls.log");
    const BASH = execFileSync("sh", ["-c", "command -v bash"]).toString().trim();
    execFileSync("mkdir", ["-p", bin]);
    // The sidecar's REPO_DIR is derived from the script location, and a TUGRA_BACKUP_DIR must live inside it, so
    // run a COPY of the scripts from a throwaway "checkout" and keep the backup dirs inside that.
    const repo = join(dir, "repo");
    execFileSync("mkdir", ["-p", join(repo, "scripts", "lib")]);
    writeFileSync(join(repo, "scripts", "update.sh"), readFileSync(UPDATE_SH));
    writeFileSync(join(repo, "scripts", "lib", "snapshot.sh"), readFileSync(join(UPDATE_SH, "..", "lib", "snapshot.sh")));
    writeFileSync(join(repo, "scripts", "lib", "hostfiles.sh"), readFileSync(join(UPDATE_SH, "..", "lib", "hostfiles.sh")));
    writeFileSync(join(repo, "scripts", "lib", "images.sh"), readFileSync(join(UPDATE_SH, "..", "lib", "images.sh")));
    // an update never runs without the host stack lock (lib/stacklock.sh, flock(1)); machines without flock (macOS) get a python stand-in
    writeFileSync(join(repo, "scripts", "lib", "stacklock.sh"), readFileSync(join(UPDATE_SH, "..", "lib", "stacklock.sh")));
    if (spawnSync("sh", ["-c", "command -v flock"]).status !== 0) {
      writeFileSync(join(bin, "flock"), "#!/usr/bin/env python3\nimport fcntl, sys\na = sys.argv[1:]\nnb = False\nwhile a and a[0].startswith('-'):\n    nb = nb or a[0] == '-n'\n    a = a[1:]\ntry:\n    fcntl.flock(int(a[0]), fcntl.LOCK_EX | (fcntl.LOCK_NB if nb else 0))\nexcept BlockingIOError:\n    sys.exit(1)\n", { mode: 0o755 });
    }
    const SH = join(repo, "scripts", "update.sh");
    // docker: logs; pg_dump fails when SHIM_DUMP_FAIL is set; ps -q yields an id; inspect says healthy.
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/bash
echo "docker $*" >> "$SHIM_LOG"
case "$1" in
  inspect) echo healthy; exit 0 ;;
  compose)
    case "$*" in
      *pg_dump*) [ -n "$SHIM_DUMP_FAIL" ] && exit 1; printf 'PGDMP-fake-dump'; exit 0 ;;
      *psql*) [ -n "$SHIM_DB_SIZE" ] && printf '%s\n' "$SHIM_DB_SIZE"; exit 0 ;;
      *" ps -q "*) echo "cid-\${@: -1}"; exit 0 ;;
    esac ;;
esac
exit 0
`,
    );
    // redis-cli: logs; the FIRST BLPOP yields one job, the second exits non-zero (set -e ends the watch loop).
    writeFileSync(
      join(bin, "redis-cli"),
      `#!/bin/bash
echo "redis-cli $*" >> "$SHIM_LOG"
case "$*" in
  *BLPOP*) if [ -e "$SHIM_STATE" ]; then exit 1; fi; : > "$SHIM_STATE"; printf 'instance:update:queue\n{"targetVersion":"0.2.0"}\n'; exit 0 ;;
esac
exit 0
`,
    );
    // df: the free-space pre-check reads `df -Pk <dir>` (header + one line, field 4 = KiB available). SHIM_DF_AVAIL_KB
    // fakes that line, SHIM_DF_RAW replaces the whole output (garbage case); otherwise the real df runs. Only the BACKUP
    // dir is faked (the updater's own disk preflight measures the install dir and must see the real filesystem).
    const REAL_DF = execFileSync("sh", ["-c", "command -v df"]).toString().trim();
    writeFileSync(
      join(bin, "df"),
      `#!/bin/bash
case "\${@: -1}" in *backups*) ;; *) exec ${REAL_DF} "$@" ;; esac
if [ -n "$SHIM_DF_RAW" ]; then printf '%s\n' "$SHIM_DF_RAW"; exit 0; fi
if [ -n "$SHIM_DF_AVAIL_KB" ]; then printf 'Filesystem 1024-blocks Used Available Capacity Mounted\nfs 0 0 %s 0%% /\n' "$SHIM_DF_AVAIL_KB"; exit 0; fi
exec ${REAL_DF} "$@"
`,
    );
    chmodSync(join(bin, "docker"), 0o755);
    chmodSync(join(bin, "redis-cli"), 0o755);
    chmodSync(join(bin, "df"), 0o755);

    let n = 0;
    const watchOnce = (envText: string, extra: Record<string, string> = {}) => {
      n += 1;
      const envFile = join(dir, `.env${n}`);
      const backups = join(repo, `backups${n}`);
      writeFileSync(envFile, envText);
      writeFileSync(LOG, "");
      const r = spawnSync(BASH, [SH, "--watch"], {
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          ENV_FILE: envFile,
          TUGRA_BACKUP_DIR: backups,
          SHIM_LOG: LOG,
          SHIM_STATE: join(dir, `state${n}`),
          ...serveSignedRelease(join(dir, "releases"), bin, { targetVersion: "0.2.0" }),
          ...extra,
        } as NodeJS.ProcessEnv,
      });
      return { r, envFile, backups, log: readFileSync(LOG, "utf8") };
    };

    it("a TUGRA_BACKUP_DIR OUTSIDE the checkout (not mounted in the sidecar) aborts: failed, nothing changed", () => {
      const { envFile, log } = watchOnce("TUGRA_VERSION=0.1.0\n", { TUGRA_BACKUP_DIR: join(dir, "elsewhere") });
      expect(log).toMatch(/SET instance:update:status .*"phase":"failed".*TUGRA_BACKUP_DIR must be inside the checkout/);
      expect(log).not.toContain("pg_dump");
      expect(log).not.toMatch(/docker compose .* pull /);
      expect(log).toContain("DEL instance:update:lock");
      expect(readFileSync(envFile, "utf8")).toContain("TUGRA_VERSION=0.1.0");
    });

    it("a relative / `..`-escaping TUGRA_BACKUP_DIR is refused too, and one inside the checkout is accepted", () => {
      for (const bad of ["relative/backups", join(repo, "..", "escape")]) {
        const { log } = watchOnce("TUGRA_VERSION=0.1.0\n", { TUGRA_BACKUP_DIR: bad });
        expect(log).toContain("TUGRA_BACKUP_DIR must be inside the checkout");
      }
      const ok = watchOnce("TUGRA_VERSION=0.1.0\n", { TUGRA_BACKUP_DIR: join(repo, "deep", "snaps") });
      expect(ok.log).toContain('"phase":"done"');
      expect(readdirSync(join(repo, "deep", "snaps")).some((f) => f.endsWith(".dump"))).toBe(true);
    });

    it("an inherited DRY=1 cannot turn the real snapshot into a dry run (the lib uses its own TUGRA_SNAPSHOT_DRY)", () => {
      const { backups, log } = watchOnce("TUGRA_VERSION=0.1.0\n", { DRY: "1", TUGRA_SNAPSHOT_DRY: "1" });
      expect(log).toContain("pg_dump");
      expect(readdirSync(backups).some((f) => f.endsWith(".dump"))).toBe(true);
    });

    it("a FAILED dump aborts the update: status failed, lock released, NO pull, .env untouched", () => {
      const { envFile, log } = watchOnce("TUGRA_VERSION=0.1.0\nOTHER=1\n", { SHIM_DUMP_FAIL: "1" });
      expect(log).not.toMatch(/docker compose .* pull /);
      expect(log).not.toContain("up -d");
      expect(log).toMatch(/SET instance:update:status .*"phase":"failed".*pre-update backup failed; nothing was changed/);
      expect(log).toContain("DEL instance:update:lock");
      expect(readFileSync(envFile, "utf8")).toContain("TUGRA_VERSION=0.1.0");
      expect(readFileSync(envFile, "utf8")).not.toContain("0.2.0");
    });

    it("a successful run writes a 0700 dir / 0600 dump + .env copy, bumps the version, refreshes the agent, ends done", () => {
      const { envFile, backups, log } = watchOnce("TUGRA_VERSION=0.1.0\nJWT_ACCESS_SECRET=abc\n");
      const files = readdirSync(backups);
      const dump = files.find((f) => f.endsWith(".dump"));
      expect(dump).toMatch(/^pre-update-0\.1\.0-to-0\.2\.0-\d{8}T\d{6}Z\.dump$/);
      expect(statSync(backups).mode & 0o777).toBe(0o700);
      expect(statSync(join(backups, dump as string)).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(backups, dump as string), "utf8").startsWith("PGDMP")).toBe(true);
      const envCopy = files.find((f) => f.endsWith(".env")) as string;
      expect(statSync(join(backups, envCopy)).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(backups, envCopy), "utf8")).toContain("TUGRA_VERSION=0.1.0"); // the PRE-update .env
      expect(files.some((f) => f.endsWith(".part"))).toBe(false);
      expect(readFileSync(envFile, "utf8")).toContain("TUGRA_VERSION=0.2.0");
      expect(log.indexOf("pg_dump")).toBeLessThan(log.indexOf(" pull hub-api web"));
      expect(log).toContain("up -d --no-deps agent");
      expect(log).toContain('"phase":"done"');
    });

    it.each([[2020, "in the past"], [2090, "dated ahead: the server's clock was put back"]])("keeps only the newest 5 snapshot sets (PRE_UPDATE_KEEP), oldest pruned first, never the one just taken (%i, %s)", (year) => {
      n += 1;
      const backups = join(repo, `backups-keep-${year}`);
      execFileSync("mkdir", ["-p", backups]);
      for (let i = 1; i <= 6; i++) {
        const base = join(backups, `pre-update-0.0.${i}-to-0.0.${i + 1}-2020010${i}T000000Z`);
        writeFileSync(`${base}.dump`, "PGDMP-old");
        writeFileSync(`${base}.env`, "A=1\n");
        const t = new Date(`${year}-01-0${i}T00:00:00Z`);
        utimesSync(`${base}.dump`, t, t);
        utimesSync(`${base}.env`, t, t);
      }
      const envFile = join(dir, `.env-keep-${year}`);
      writeFileSync(envFile, "TUGRA_VERSION=0.1.0\n");
      writeFileSync(LOG, "");
      spawnSync(BASH, [SH, "--watch"], {
        encoding: "utf8",
        env: { PATH: `${bin}:${process.env.PATH}`, ENV_FILE: envFile, TUGRA_BACKUP_DIR: backups, SHIM_LOG: LOG, SHIM_STATE: join(dir, `state-keep-${year}`), ...serveSignedRelease(join(dir, "releases"), bin, { targetVersion: "0.2.0" }) } as NodeJS.ProcessEnv,
      });
      const dumps = readdirSync(backups).filter((f) => f.endsWith(".dump"));
      expect(dumps.length).toBe(5);
      expect(dumps.some((f) => f.includes("0.1.0-to-0.2.0"))).toBe(true); // the new one is kept
      expect(dumps.some((f) => f.includes("0.0.1-to-"))).toBe(false); // oldest two gone…
      expect(dumps.some((f) => f.includes("0.0.2-to-"))).toBe(false);
      expect(dumps.some((f) => f.includes("0.0.6-to-"))).toBe(true); // …newest old ones kept
      expect(readdirSync(backups).filter((f) => f.endsWith(".env")).length).toBe(5); // each dump's .env goes with it
      expect(existsSync(join(backups, "pre-update-0.0.1-to-0.0.2-20200101T000000Z.env"))).toBe(false);
    });

    describe("free-space pre-check", () => {
      it("refuses when the backup dir clearly lacks room: failed, no pull, lock released, nothing left behind", () => {
        const { envFile, backups, log } = watchOnce("TUGRA_VERSION=0.1.0\n", { SHIM_DB_SIZE: "1073741824", SHIM_DF_AVAIL_KB: "1024" });
        expect(log).toMatch(/SET instance:update:status .*"phase":"failed".*pre-update backup failed; nothing was changed/);
        expect(log).not.toMatch(/docker compose .* pull /);
        expect(log).not.toContain("pg_dump");
        expect(log).toContain("DEL instance:update:lock");
        expect(readFileSync(envFile, "utf8")).toContain("TUGRA_VERSION=0.1.0");
        const left = existsSync(backups) ? readdirSync(backups) : [];
        expect(left.filter((f) => /\.(part|dump|env)$/.test(f))).toEqual([]);
      });

      it("an unparseable database size never blocks (the dump's own failure handling still applies)", () => {
        const { log, backups } = watchOnce("TUGRA_VERSION=0.1.0\n", { SHIM_DB_SIZE: "abc", SHIM_DF_AVAIL_KB: "1024" });
        expect(log).toContain('"phase":"done"');
        expect(readdirSync(backups).some((f) => f.endsWith(".dump"))).toBe(true);
      });

      it("an unparseable df output never blocks", () => {
        const { log } = watchOnce("TUGRA_VERSION=0.1.0\n", { SHIM_DB_SIZE: "1073741824", SHIM_DF_RAW: "garbage" });
        expect(log).toContain('"phase":"done"');
      });

      it("ample space proceeds and writes the dump", () => {
        const { log, backups } = watchOnce("TUGRA_VERSION=0.1.0\n", { SHIM_DB_SIZE: "1073741824", SHIM_DF_AVAIL_KB: "999999999" });
        expect(log).toContain('"phase":"done"');
        expect(readdirSync(backups).some((f) => f.endsWith(".dump"))).toBe(true);
      });

      it("PRE_UPDATE_BACKUP=0 still skips the whole snapshot, space check included", () => {
        const { log } = watchOnce("TUGRA_VERSION=0.1.0\nPRE_UPDATE_BACKUP=0\n", { SHIM_DB_SIZE: "1073741824", SHIM_DF_AVAIL_KB: "1024" });
        expect(log).not.toContain("pg_dump");
        expect(log).not.toContain("psql");
        expect(log).toContain('"phase":"done"');
      });

      describe("how much a dump needs", () => {
        const GIB = 1073741824;
        const MIB = 1048576;
        /** Runs the functions of lib/snapshot.sh with a faked database size and free space; `dumps` are the restore points already there. */
        const ask = (dumps: Record<string, number>, call: string): string => {
          const at = mkdtempSync(join(dir, "need-"));
          for (const [name, size] of Object.entries(dumps)) {
            writeFileSync(join(at, name), "");
            truncateSync(join(at, name), size);
          }
          const stubs = `REPO_DIR=${at}; TUGRA_BACKUP_DIR=${at}; stack_exec() { echo $DB; }; df() { printf 'h\\nfs 0 0 %s 0%% /\\n' "$KB"; }; log() { :; }`;
          return execFileSync(BASH, ["-c", `. ${join(repo, "scripts", "lib", "snapshot.sh")}; ${stubs}; ${call}`, "sh", at], {
            encoding: "utf8",
            env: { PATH: process.env.PATH, DB: String(21 * GIB), KB: String(24 * 1048576) },
          });
        };
        const old = "pre-update-0.1.0-to-0.2.0-20260101T000000Z.dump";
        const upper = 21 * GIB + Math.floor((21 * GIB) / 10) + 64 * MIB;

        it("without an earlier restore point it is the size of the database and a tenth", () => {
          expect(ask({}, "snap_dump_estimate")).toBe(String(upper));
          expect(ask({ "other.dump": GIB, [`${old}.part`]: GIB }, "snap_dump_estimate")).toBe(String(upper));
        });

        it("with earlier restore points it is twice the largest of them", () => {
          const dumps = { [old]: 1400 * MIB, "pre-update-0.2.0-to-0.3.0-20260201T000000Z.dump": 900 * MIB };
          expect(ask(dumps, "snap_dump_estimate")).toBe(String(2864 * MIB));
        });

        it("a small restore point from long ago does not speak for a database that has grown", () => {
          expect(ask({ [old]: MIB }, "snap_dump_estimate")).toBe(String(Math.floor((21 * GIB) / 10) + 64 * MIB));
        });

        it("never asks for more than the size of the database would", () => {
          expect(ask({ [old]: 20 * GIB }, "snap_dump_estimate")).toBe(String(upper));
        });

        it("an empty restore point tells nothing", () => {
          expect(ask({ [old]: 0 }, "snap_dump_estimate")).toBe(String(upper));
        });

        it("the check right before the dump goes by the same number", () => {
          const check = '_snap_space_ok "$1" && echo room || echo short'; // 24 GiB free
          expect(ask({}, check).trim()).toBe("room");
          expect(ask({}, `KB=$((22 * 1048576)); ${check}`).trim()).toBe("short");
          expect(ask({ [old]: 1400 * MIB }, `KB=$((22 * 1048576)); ${check}`).trim()).toBe("room");
          expect(ask({ [old]: 1400 * MIB }, `KB=$((2 * 1048576)); ${check}`).trim()).toBe("short");
        });
      });
    });
  });

  describe("partial-failure compensation (F02)", () => {
    it("defines recover_previous and uses it in BOTH post-pull failure branches", () => {
      expect(source).toContain("recover_previous()");
      // recover restores the prev tag, recreates, AND verifies health (the old code skipped the re-check)
      // (the version + digest-pin writes live in restore_env → write_pins, which sets TUGRA_VERSION first)
      expect(source).toMatch(/recover_previous\(\)\s*\{[\s\S]*?restore_env "\$@" && compose up -d --no-deps hub-api web && wait_healthy/);
      expect(source).toMatch(/write_pins_to\(\)\s*\{[\s\S]*?env_put "\$file" TUGRA_VERSION "\$version"/);
      // used in BOTH the recreate-fail and the health-fail branches, via recover_all (which first puts the release's
      // compose/scripts back, then runs recover_previous)
      expect((source.match(/if recover_all "\$current" /g) ?? []).length).toBe(2);
      expect(source).toMatch(/recover_all\(\)\s*\{[\s\S]*?hf_rollback[\s\S]*?recover_previous "\$@"/);
      // a distinct, non-expiring recovery_required terminal state when recovery itself fails
      expect(source).toContain("set_recovery_required");
      expect(source).toMatch(/redis SET "\$STATUS_KEY".*recovery_required/); // status persisted WITHOUT a TTL
      expect(source).toContain('redis SET "instance:update:recovery_required"'); // durable gate marker
    });

    it("writes .env atomically (same-dir temp, verified, fsync'ed, then mv — never a truncate-in-place)", () => {
      expect(source).toContain('mktemp "${file}.XXXXXX"');
      expect(source).toContain('_fsync_file "$tmp"');
      expect(source).toContain('sync "$1"'); // the helper: coreutils/busybox fsync of just that file
      expect(source).toContain('mv "$tmp" "$file"');
      expect(source).toContain('set_env() { env_put "$ENV_FILE" "$1" "$2"; }');
      expect(source).not.toContain('cat "$tmp" > "$ENV_FILE"'); // the old non-atomic truncate-write is gone
    });

    const dir = mkdtempSync(join(tmpdir(), "update-sh-f02-"));
    const envFile = join(dir, ".env");
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const runHealth = (health: string): string => {
      writeFileSync(envFile, "TUGRA_VERSION=0.1.0\n");
      return execFileSync("bash", [UPDATE_SH, "--dry-run", "--target", "0.2.0"], {
        stdio: "pipe",
        env: { PATH: process.env.PATH, ENV_FILE: envFile, DRY_HEALTH: health } as NodeJS.ProcessEnv,
      }).toString();
    };

    it("on a failed health check restores AND verifies the previous version — status failed, not done", () => {
      const out = runHealth("fail-once"); // unhealthy on the update, healthy again after the restore
      expect(out).toContain("SET_ENV: TUGRA_VERSION=0.2.0"); // tried the target
      expect(out).toContain("SET_ENV: TUGRA_VERSION=0.1.0"); // restored the previous version
      expect(out).toContain("restored 0.1.0 and verified healthy");
      expect(out).toContain('"phase":"failed"');
      expect(out).not.toContain('"phase":"done"');
    });

    it("escalates to recovery_required when the previous version cannot be restored + verified", () => {
      const out = runHealth("fail"); // stays unhealthy even after the restore attempt
      expect(out).toContain('"phase":"recovery_required"');
      expect(out).toContain("RECOVERY REQUIRED");
      expect(out).toContain("instance:update:recovery_required"); // the persistent no-TTL marker is written
      expect(out).not.toContain('"phase":"done"');
    });
  });
  describe("what the hub's update report is made of", () => {
    const dir = mkdtempSync(join(tmpdir(), "update-sh-report-"));
    const envFile = join(dir, ".env");
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const statuses = (health?: string): Record<string, unknown>[] => {
      writeFileSync(envFile, "TUGRA_VERSION=0.1.0\n");
      const out = execFileSync("bash", [UPDATE_SH, "--dry-run", "--target", "0.2.0"], {
        stdio: "pipe",
        env: { PATH: process.env.PATH, ENV_FILE: envFile, ...(health ? { DRY_HEALTH: health } : {}) } as NodeJS.ProcessEnv,
      }).toString();
      return out.split("\n").filter((l) => l.includes("SET instance:update:status ")).map((l) => JSON.parse(l.slice(l.indexOf("{"), l.lastIndexOf("}") + 1)) as Record<string, unknown>);
    };
    const names = (s: Record<string, unknown>) => ((s.steps ?? []) as { step: string; at: string }[]).map((x) => x.step);

    it("every status names the release it started from and the steps so far, with their times", () => {
      const all = statuses();
      const last = all[all.length - 1];
      expect(last).toMatchObject({ phase: "done", targetVersion: "0.2.0", error: null, from: "0.1.0" });
      expect(names(last)).toEqual(["snapshot", "pull", "recreate"]);
      for (const s of last.steps as { at: string }[]) expect(Date.parse(s.at)).not.toBeNaN();
      expect(names(all.find((s) => s.phase === "pulling")!)).toEqual(["snapshot"]);
      expect(names(all.find((s) => s.phase === "recreating")!)).toEqual(["snapshot", "pull", "recreate"]);
    });
    it("a failure after which the previous release runs again says so, one that needs hands says what to put back", () => {
      expect(statuses("fail-once").pop()).toMatchObject({ phase: "failed", result: "rolled_back", from: "0.1.0" });
      expect(statuses("fail").pop()).toMatchObject({ phase: "recovery_required", recovery: { version: "0.1.0", hubDigest: "", webDigest: "", filesDir: "" } });
    });
    it("a refusal before anything changed has no result to report", () => {
      writeFileSync(envFile, "TUGRA_VERSION=0.1.0\n");
      const out = execFileSync("bash", [UPDATE_SH, "--dry-run", "--target", "0.0.9"], { stdio: "pipe", env: { PATH: process.env.PATH, ENV_FILE: envFile } as NodeJS.ProcessEnv }).toString();
      expect(out).toContain('"phase":"failed"');
      expect(out).not.toMatch(/"result"|"steps"/);
    });
  });

  describe("digest-pinned updates (job parsing, pins, label check, digest-aware rollback)", () => {
    const H = "a".repeat(64);
    const W = "b".repeat(64);
    const PH = "c".repeat(64); // previously pinned hub digest
    const PW = "d".repeat(64);
    const dir = mkdtempSync(join(tmpdir(), "update-sh-digest-"));
    const envFile = join(dir, ".env");
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const job = (target: string, hub?: string, web?: string): string =>
      JSON.stringify({ targetVersion: target, ...(hub !== undefined ? { hubDigest: hub } : {}), ...(web !== undefined ? { webDigest: web } : {}) });
    const run = (jobJson: string, envText: string, extraEnv: Record<string, string> = {}): string => {
      writeFileSync(envFile, envText);
      return execFileSync("bash", [UPDATE_SH, "--dry-run", "--job", jobJson], {
        stdio: "pipe",
        env: { PATH: process.env.PATH, ENV_FILE: envFile, ...extraEnv } as NodeJS.ProcessEnv,
      }).toString();
    };
    const idx = (out: string, needle: string): number => {
      const i = out.indexOf(needle);
      expect(i).toBeGreaterThanOrEqual(0);
      return i;
    };

    it("parses hubDigest/webDigest from the job: pull < label check < SET_ENV version < digests < up < done (.env is written LAST)", () => {
      const out = run(job("0.2.0", H, W), "TUGRA_VERSION=0.1.0\n");
      const v = idx(out, "SET_ENV: TUGRA_VERSION=0.2.0");
      const h = idx(out, `SET_ENV: TUGRA_HUB_DIGEST=${H}`);
      const w = idx(out, `SET_ENV: TUGRA_WEB_DIGEST=${W}`);
      const pull = idx(out, "pull hub-api web");
      const labelHub = idx(out, `docker image inspect ghcr.io/simeraycom/tugra-hub@sha256:${H}`);
      const labelWeb = idx(out, `docker image inspect ghcr.io/simeraycom/tugra-web@sha256:${W}`);
      const up = idx(out, "up -d --no-deps hub-api web");
      const done = idx(out, '"phase":"done"');
      const order = [pull, labelHub, labelWeb, v, h, w, up, done];
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(out).toContain("digest-pinned");
      expect(readFileSync(envFile, "utf8")).toBe("TUGRA_VERSION=0.1.0\n"); // dry-run never mutates the file
    });

    it("LEGACY job (no digest fields): only TUGRA_VERSION is written, after the pull; the tag's label is checked first", () => {
      const out = run(job("0.2.0"), "TUGRA_VERSION=0.1.0\n");
      expect(out).toContain("SET_ENV: TUGRA_VERSION=0.2.0");
      expect(out).not.toContain("TUGRA_HUB_DIGEST");
      expect(out).not.toContain("TUGRA_WEB_DIGEST");
      expect(out.indexOf("docker image inspect ghcr.io/simeraycom/tugra-hub:0.2.0")).toBeGreaterThan(out.indexOf("pull hub-api web"));
      expect(out.indexOf("SET_ENV: TUGRA_VERSION=0.2.0")).toBeGreaterThan(out.indexOf("docker image inspect ghcr.io/simeraycom/tugra-web:0.2.0"));
      expect(out).toContain('"phase":"done"');
    });

    it("LEGACY (tag-only) job: a tag whose label names ANOTHER release is refused before .env is written; a missing label is tolerated", () => {
      const bad = run(job("0.2.0"), "TUGRA_VERSION=0.1.0\n", { DRY_LABEL: "0.1.5" });
      expect(bad).toContain("image version label mismatch: hub reports 0.1.5, expected 0.2.0");
      expect(bad).not.toContain("SET_ENV");
      expect(bad).not.toContain("up -d --no-deps hub-api web");
      const none = run(job("0.2.0"), "TUGRA_VERSION=0.1.0\n", { DRY_LABEL: "missing" });
      expect(none).toContain("SET_ENV: TUGRA_VERSION=0.2.0");
      expect(none).toContain('"phase":"done"');
    });

    it("ignores a non-hex / 63-char / partial digest pair (legacy tag path) and says so", () => {
      for (const [hub, web] of [
        ["a".repeat(63), W],
        [H, "Z".repeat(64)],
        [H.toUpperCase(), W],
        [`sha256:${H}`, W],
        [H, undefined],
      ] as Array<[string, string | undefined]>) {
        const out = run(job("0.2.0", hub, web), "TUGRA_VERSION=0.1.0\n");
        expect(out).toContain("ignoring malformed/partial image digests");
        expect(out).not.toContain("TUGRA_HUB_DIGEST");
        expect(out).toContain("SET_ENV: TUGRA_VERSION=0.2.0");
        expect(out).toContain('"phase":"done"');
      }
    });

    it("a malformed job (no targetVersion) is still ignored, even with digests", () => {
      const out = run(JSON.stringify({ hubDigest: H, webDigest: W }), "TUGRA_VERSION=0.1.0\n");
      expect(out).toContain("ignoring malformed job");
      expect(out).not.toContain("pull hub-api web");
      expect(out).not.toContain("SET_ENV");
    });

    it("refuses a targetVersion that is not a plain version string: nothing is written to .env, pulled or recreated", () => {
      for (const bad of ["9.9.9 EVIL=1", "9.9.9$(id)", "9.9.9`id`", "9.9.9;reboot", "9.9.9\\nEVIL=1", "-9.9.9", "../9.9.9", "9.9.9/x", `1.${"0".repeat(70)}`]) {
        const out = run(job(bad), "TUGRA_VERSION=0.1.0\n");
        expect(out).toContain("malformed target version");
        expect(out).not.toContain("SET_ENV");
        expect(out).not.toContain("pull hub-api web");
        expect(out).not.toContain("up -d --no-deps");
        expect(out).not.toContain("SNAPSHOT:");
      }
    });

    it("a legacy target on a PINNED stack clears the old pin (an old digest must not override the new tag)", () => {
      const out = run(job("0.2.0"), `TUGRA_VERSION=0.1.0\nTUGRA_HUB_DIGEST=${PH}\nTUGRA_WEB_DIGEST=${PW}\n`);
      expect(out).toContain("SET_ENV: TUGRA_VERSION=0.2.0");
      expect(out).toContain("SET_ENV: TUGRA_HUB_DIGEST=\n");
      expect(out).toContain("SET_ENV: TUGRA_WEB_DIGEST=\n");
    });

    it("rollback after a failed health check restores the PREVIOUS digests along with the previous tag", () => {
      const out = run(job("0.2.0", H, W), `TUGRA_VERSION=0.1.0\nTUGRA_HUB_DIGEST=${PH}\nTUGRA_WEB_DIGEST=${PW}\n`, { DRY_HEALTH: "fail-once" });
      const afterFail = out.slice(out.indexOf("restoring previous version 0.1.0"));
      expect(afterFail).toContain("SET_ENV: TUGRA_VERSION=0.1.0");
      expect(afterFail).toContain(`SET_ENV: TUGRA_HUB_DIGEST=${PH}`);
      expect(afterFail).toContain(`SET_ENV: TUGRA_WEB_DIGEST=${PW}`);
      expect(afterFail).toContain("up -d --no-deps hub-api web");
      expect(afterFail).toContain("restored 0.1.0 and verified healthy");
      expect(out).not.toContain('"phase":"done"');
    });

    it("rollback of a previously UNPINNED stack unpins (empty digest) instead of leaving the new pin", () => {
      const out = run(job("0.2.0", H, W), "TUGRA_VERSION=0.1.0\n", { DRY_HEALTH: "fail-once" });
      const afterFail = out.slice(out.indexOf("restoring previous version 0.1.0"));
      expect(afterFail).toContain("SET_ENV: TUGRA_VERSION=0.1.0");
      expect(afterFail).toContain("SET_ENV: TUGRA_HUB_DIGEST=\n");
      expect(afterFail).toContain("SET_ENV: TUGRA_WEB_DIGEST=\n");
    });

    it("a tag-only -> tag-only rollback never touches the digest keys (legacy bytes preserved)", () => {
      const out = run(job("0.2.0"), "TUGRA_VERSION=0.1.0\n", { DRY_HEALTH: "fail-once" });
      expect(out).toContain("SET_ENV: TUGRA_VERSION=0.1.0");
      expect(out).not.toContain("TUGRA_HUB_DIGEST");
    });

    it("recovery_required after a failed restore names the previous digests for manual recovery", () => {
      const out = run(job("0.2.0", H, W), `TUGRA_VERSION=0.1.0\nTUGRA_HUB_DIGEST=${PH}\nTUGRA_WEB_DIGEST=${PW}\n`, { DRY_HEALTH: "fail" });
      expect(out).toContain('"phase":"recovery_required"');
      expect(out).toContain(`TUGRA_HUB_DIGEST=${PH}`);
    });

    it("OCI version label MISMATCH is refused BEFORE .env is written — nothing to roll back, nothing recreated", () => {
      const out = run(job("0.2.0", H, W), "TUGRA_VERSION=0.1.0\n", { DRY_LABEL: "0.1.5" });
      expect(out).toContain("image version label mismatch: hub reports 0.1.5, expected 0.2.0");
      expect(out).toContain('"phase":"failed"');
      expect(out).not.toContain("SET_ENV"); // .env never touched
      expect(out).not.toContain("up -d --no-deps hub-api web"); // never recreated
      expect(out).not.toContain('"phase":"done"');
    });

    it("a MISSING label or a failed inspect FAILS CLOSED for a digest-pinned update (an unlabelled image is an older release someone pointed us at); a leading v on the label matches", () => {
      const missing = run(job("0.2.0", H, W), "TUGRA_VERSION=0.1.0\n", { DRY_LABEL: "missing" });
      expect(missing).toContain("image version label missing: hub image carries no org.opencontainers.image.version label");
      expect(missing).toContain(".env was not changed");
      expect(missing).not.toContain("up -d --no-deps hub-api web");
      expect(missing).not.toContain("SET_ENV"); // refused before any write: nothing to restore
      const failed = run(job("0.2.0", H, W), "TUGRA_VERSION=0.1.0\n", { DRY_LABEL: "inspect-fail" });
      expect(failed).toContain("image version check failed: could not inspect the pulled hub image");
      expect(failed).not.toContain("up -d --no-deps hub-api web");
      const v = run(job("0.2.0", H, W), "TUGRA_VERSION=0.1.0\n", { DRY_LABEL: "v0.2.0" });
      expect(v).toContain("up -d --no-deps hub-api web");
    });

    it("an OLD compose file (no digest vars) with the NEW update.sh ignores the job's digests and pulls by tag — never writes pins the stack cannot honour", () => {
      const tmp = mkdtempSync(join(tmpdir(), "tugra-oldcompose-"));
      mkdirSync(join(tmp, "scripts", "lib"), { recursive: true });
      mkdirSync(join(tmp, "deploy"));
      writeFileSync(join(tmp, "scripts", "update.sh"), readFileSync(UPDATE_SH, "utf8"), { mode: 0o755 });
      writeFileSync(join(tmp, "scripts", "lib", "snapshot.sh"), readFileSync(join(UPDATE_SH, "..", "lib", "snapshot.sh")));
      writeFileSync(join(tmp, "scripts", "lib", "hostfiles.sh"), readFileSync(join(UPDATE_SH, "..", "lib", "hostfiles.sh")));
      writeFileSync(join(tmp, "scripts", "lib", "images.sh"), readFileSync(join(UPDATE_SH, "..", "lib", "images.sh")));
      writeFileSync(join(tmp, "deploy", "docker-compose.yml"), "services:\n  hub-api:\n    image: ghcr.io/simeraycom/tugra-hub:${TUGRA_VERSION:-latest}\n");
      writeFileSync(join(tmp, ".env"), "TUGRA_VERSION=0.1.0\n");
      const out = execFileSync("bash", [join(tmp, "scripts", "update.sh"), "--dry-run", "--job", job("0.2.0", H, W)], {
        stdio: "pipe",
        env: { PATH: process.env.PATH, ENV_FILE: join(tmp, ".env") } as NodeJS.ProcessEnv,
      }).toString();
      rmSync(tmp, { recursive: true, force: true });
      expect(out).toContain("no digest pin support");
      expect(out).toContain("SET_ENV: TUGRA_VERSION=0.2.0");
      expect(out).not.toContain("SET_ENV: TUGRA_HUB_DIGEST");
      expect(out).not.toContain("@sha256:"); // the tag, not a digest, is what gets inspected
    });

    it("keeps the downgrade guard in front of digests (non-newer target -> no write, no pull)", () => {
      const out = run(job("0.0.9", H, W), "TUGRA_VERSION=0.1.0\n");
      expect(out).toContain("refusing non-newer target");
      expect(out).not.toContain("SET_ENV");
      expect(out).not.toContain("pull hub-api web");
    });

    it("tolerates a malformed previous pin in .env (treated as unpinned, never written back)", () => {
      const out = run(job("0.2.0", H, W), "TUGRA_VERSION=0.1.0\nTUGRA_HUB_DIGEST=garbage\n", { DRY_HEALTH: "fail-once" });
      const afterFail = out.slice(out.indexOf("restoring previous version 0.1.0"));
      expect(afterFail).not.toContain("garbage");
      expect(afterFail).toContain("SET_ENV: TUGRA_HUB_DIGEST=\n");
    });

    it("the queue parser reads flat string fields without jq and never aborts when a field is absent (set -e)", () => {
      expect(source).toContain("job_field()");
      expect(source).toMatch(/job_field\(\) \{[^\n]*\|\| true/);
      expect(source).toContain('job_field "$job" hubDigest');
      expect(source).toContain('job_field "$job" webDigest');
      expect(source).toMatch(/is_hex64\(\) \{ \[\[ "\$\{1:-\}" =~ \^\[0-9a-f\]\{64\}\$ \]\]; \}/);
    });
  });
  describe("panel-domain job (Settings -> Instance -> Panel domain), scripts/lib/paneldomain.sh", () => {
    const ID = "123e4567-e89b-12d3-a456-426614174000";
    const now = () => String(Math.floor(Date.now() / 1000));
    const pdJob = (o: Record<string, string>): string =>
      JSON.stringify({ action: "panel-domain", jobId: ID, domain: "", acmeEmail: "", publicIp: "", requestedAt: now(), ...o });
    const dir = mkdtempSync(join(tmpdir(), "update-pd-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const run = (job: string, extra: Record<string, string> = {}): string => {
      const envFile = join(dir, ".env");
      writeFileSync(envFile, "TUGRA_VERSION=0.1.0\nHUB_PUBLIC_URL=http://203.0.113.9\n");
      return execFileSync("bash", [UPDATE_SH, "--dry-run", "--job", job], {
        stdio: "pipe",
        env: { PATH: process.env.PATH, ENV_FILE: envFile, ...extra } as NodeJS.ProcessEnv,
      }).toString();
    };

    it("set: switches the URLs to https + the bundled TLS keys, recreates hub-api + web, reports applied", () => {
      const out = run(pdJob({ domain: "panel.example.com", acmeEmail: "ops@real-domain.io" }));
      for (const kv of [
        "HUB_PUBLIC_URL=https://panel.example.com",
        "WEB_PUBLIC_URL=https://panel.example.com",
        "COOKIE_SECURE=true",
        "HUB_TRUSTED_PROXY=true",
        "PANEL_TLS=1",
        "PANEL_DOMAIN=panel.example.com",
        "PANEL_IP_ROUTE=0",
        "ACME_EMAIL=ops@real-domain.io",
      ]) {
        expect(out).toContain(`SET_ENV: ${kv}`);
      }
      expect(out).toContain("up -d --no-deps hub-api web");
      expect(out).toContain('"phase":"applying"');
      expect(out).toContain(`"jobId":"${ID}","phase":"applied"`);
      expect(out).toContain("instance:panel-domain:updater");
      expect(out).not.toContain("instance:update:lock"); // not an update: never touches the update lock or the status key
      expect(out).not.toContain("instance:update:status");
      // the hub now trusts X-Forwarded-For: a still-public raw bind (here: no key = the compose default 0.0.0.0) goes to loopback
      expect(out).toContain("SET_ENV: HUB_BIND=127.0.0.1");
      expect(out).toContain("SET_ENV: WEB_BIND=127.0.0.1");
      expect(out).toContain("probe https://panel.example.com/health"); // the real path is checked before the change is reported applied
    });

    it("a deliberate private-interface bind is left alone; an explicit 0.0.0.0 is moved to loopback", () => {
      const withEnv = (envText: string): string => {
        const envFile = join(dir, ".env.bind");
        writeFileSync(envFile, envText);
        return execFileSync("bash", [UPDATE_SH, "--dry-run", "--job", pdJob({ domain: "panel.example.com" })], {
          stdio: "pipe",
          env: { PATH: process.env.PATH, ENV_FILE: envFile } as NodeJS.ProcessEnv,
        }).toString();
      };
      const kept = withEnv("TUGRA_VERSION=0.1.0\nHUB_BIND=10.0.0.5\nWEB_BIND=10.0.0.5\n");
      expect(kept).not.toContain("SET_ENV: HUB_BIND");
      expect(kept).not.toContain("SET_ENV: WEB_BIND");
      const open = withEnv("TUGRA_VERSION=0.1.0\nHUB_BIND=0.0.0.0\nWEB_BIND=10.0.0.5\n");
      expect(open).toContain("SET_ENV: HUB_BIND=127.0.0.1");
      expect(open).not.toContain("SET_ENV: WEB_BIND");
    });

    it("an address that does not answer through the real path is rolled back: .env restored, hub recreated, reported as unreachable", () => {
      const out = run(pdJob({ domain: "panel.example.com" }), { DRY_PROBE: "fail" });
      expect(out).toContain("UNREACHABLE");
      expect(out).toContain("restoring the previous configuration");
      expect(out.match(/up -d --no-deps hub-api web/g)?.length).toBe(2);
      expect(out).toContain('"error":"unreachable: https://panel.example.com did not answer');
      expect(out).toContain("the previous URL was restored");
      expect(out).not.toContain('"phase":"applied"');
    });

    it("the remove job (back to http://<ip>/) is not probed through the public name", () => {
      expect(run(pdJob({ publicIp: "198.51.100.4" }))).not.toContain("probe https://");
    });

    it("a restore that cannot be verified is reported as restore_unverified", () => {
      expect(run(pdJob({ domain: "panel.example.com" }), { DRY_HEALTH: "fail" })).toContain('"error":"restore_unverified: ');
    });

    describe("a job the hub already gave up on is never applied (queue age + the hub's own record)", () => {
      const LIB = join(__dirname, "..", "..", "..", "..", "scripts", "lib", "paneldomain.sh");
      const wants = (hubRecord: string, jobId = ID): number => {
        const script = `DRY=0; redis() { printf '%s' "$FAKE_RECORD"; }; json_str() { printf '%s' "$1"; }; . "${LIB}"; pd_hub_wants "${jobId}"`;
        return spawnSync("bash", ["-c", script], { env: { PATH: process.env.PATH, FAKE_RECORD: hubRecord } as NodeJS.ProcessEnv }).status ?? -1;
      };
      it("only a hub record that names this job in phase switching lets it through", () => {
        expect(wants(`{"jobId":"${ID}","phase":"switching","action":"set"}`)).toBe(0);
        expect(wants(`{"jobId":"${ID}","phase":"failed","action":"set"}`)).toBe(1); // the hub rolled back
        expect(wants(`{"jobId":"other","phase":"switching"}`)).toBe(1); // a newer change replaced it
        expect(wants("")).toBe(1); // no record at all
      });
      it("the sidecar's max job age is shorter than the hub's 90 s acknowledge window, and the hub check runs before anything is written", () => {
        const lib = readFileSync(LIB, "utf8");
        expect(lib).toMatch(/PANEL_DOMAIN_MAX_AGE="\$\{PANEL_DOMAIN_MAX_AGE:-60\}"/);
        expect(lib.indexOf("pd_hub_wants \"$id\" ||")).toBeGreaterThan(0);
        expect(lib.indexOf("pd_hub_wants \"$id\" ||")).toBeLessThan(lib.indexOf("set_env HUB_PUBLIC_URL"));
      });
    });

    it("set without an email writes no ACME_EMAIL (it is optional)", () => {
      expect(run(pdJob({ domain: "panel.example.com" }))).not.toContain("ACME_EMAIL");
    });

    it("remove (empty domain): back to http://<ip>/ behind the same proxy, IP route on, TLS keys off", () => {
      const out = run(pdJob({ publicIp: "198.51.100.4" }));
      for (const kv of [
        "HUB_PUBLIC_URL=http://198.51.100.4",
        "WEB_PUBLIC_URL=http://198.51.100.4",
        "COOKIE_SECURE=false",
        "HUB_TRUSTED_PROXY=true",
        "HUB_TRUSTED_PROXY_CLOUDFLARE=false",
        "PANEL_TLS=0",
        "PANEL_DOMAIN=",
        "PANEL_IP_ROUTE=1",
      ]) {
        expect(out).toContain(`SET_ENV: ${kv}\n`);
      }
      expect(out).toContain('"phase":"applied"');
    });

    it("rejects anything that is not a bare hostname / IPv4 / email BEFORE writing .env or touching docker", () => {
      for (const bad of [
        pdJob({ domain: "https://x.example.com" }),
        pdJob({ domain: "a b.example.com" }),
        pdJob({ domain: "1.2.3.4" }),
        pdJob({ domain: "x.example.com\nHUB_SIGNING_KEY=evil" }),
        pdJob({ domain: "x.example.com", acmeEmail: "a@b.com\nX=1" }),
        pdJob({ domain: "" }), // remove without an IP
        pdJob({ publicIp: "999.1.1.1.1" }),
      ]) {
        const out = run(bad);
        expect(out).toContain('"phase":"failed"');
        expect(out).not.toContain("SET_ENV");
        expect(out).not.toContain("up -d --no-deps");
      }
    });

    it("ignores a job without a valid id, and a STALE job (the hub already gave up on it) is never applied late", () => {
      const noId = run(JSON.stringify({ action: "panel-domain", jobId: "x", domain: "panel.example.com", requestedAt: now() }));
      expect(noId).toContain("ignoring a job without a valid id");
      expect(noId).not.toContain("SET_ENV");
      const stale = run(pdJob({ domain: "panel.example.com", requestedAt: String(Math.floor(Date.now() / 1000) - 3600) }));
      expect(stale).toContain("queued too long ago");
      expect(stale).not.toContain("SET_ENV");
    });

    it("an unhealthy hub on the new URL: the saved .env goes back, the previous config is recreated and verified, failed is reported", () => {
      const out = run(pdJob({ domain: "panel.example.com" }), { DRY_HEALTH: "fail-once" });
      expect(out).toContain("restoring the previous configuration");
      expect(out).toContain("restore");
      expect(out.match(/up -d --no-deps hub-api web/g)?.length).toBe(2); // new config, then the restored one
      expect(out).toContain('"phase":"failed"');
      expect(out).toContain("the previous URL was restored");
      expect(out).not.toContain('"phase":"applied"');
    });

    it("when even the restore cannot be verified it says so and names the saved .env copy", () => {
      const out = run(pdJob({ domain: "panel.example.com" }), { DRY_HEALTH: "fail" });
      expect(out).toContain("could not be verified");
      expect(out).toMatch(/\.env copy: /);
    });

    it("is wired into the queue handler by its action, only recreates hub-api + web, and the lib is shipped as a host file (scripts/lib/*.sh)", () => {
      expect(source).toContain('"panel-domain"');
      const lib = readFileSync(join(__dirname, "..", "..", "..", "..", "scripts", "lib", "paneldomain.sh"), "utf8");
      const ups = lib.split("\n").filter((l) => /compose up -d/.test(l) && !l.trim().startsWith("#"));
      expect(ups.length).toBeGreaterThan(0);
      for (const l of ups) expect(l).toMatch(/up -d --no-deps hub-api web\b/);
      expect(lib).not.toMatch(/compose (down|stop|rm|kill|run)\b/);
    });
  });
});
