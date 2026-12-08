import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A real Postgres for the specs that check SQL: throwaway clusters in a temp directory (unix socket only, no network port), and a fake
 * `docker` that runs `docker exec <container> <command>` against the cluster that container name stands for. The hub's own scripts then run
 * under real bash against a real server, exactly as they would inside the database container.
 */

/** The directory of the Postgres binaries on this machine (initdb, pg_ctl, psql, pg_dump, pg_restore), or null. */
export function findPgBin(): string | null {
  const cands: string[] = [];
  const onPath = spawnSync("sh", ["-c", "command -v initdb"], { encoding: "utf8" }).stdout.trim();
  if (onPath) cands.push(onPath.replace(/\/initdb$/, ""));
  for (const root of ["/opt/homebrew/opt", "/usr/local/opt"]) {
    if (existsSync(root)) for (const d of readdirSync(root).filter((x) => /^postgresql(@\d+)?$/.test(x)).sort().reverse()) cands.push(join(root, d, "bin"));
  }
  if (existsSync("/usr/lib/postgresql")) for (const v of readdirSync("/usr/lib/postgresql").sort((a, b) => Number(b) - Number(a))) cands.push(join("/usr/lib/postgresql", v, "bin"));
  return cands.find((c) => existsSync(join(c, "initdb")) && existsSync(join(c, "psql"))) ?? null;
}

export interface Cluster {
  dir: string;
  socket: string;
  stop(): void;
}

export class PgLab {
  readonly bin: string;
  readonly root: string;
  private readonly clusters: Cluster[] = [];
  /** container name -> socket directory of its cluster */
  private readonly containers = new Map<string, string>();
  readonly env: NodeJS.ProcessEnv;

  constructor(bin: string) {
    this.bin = bin;
    this.root = mkdtempSync(join(tmpdir(), "pglab-"));
    this.env = { ...process.env, LC_ALL: "C", PATH: `${join(this.root, "bin")}:${bin}:${process.env.PATH ?? ""}` };
  }

  /** Start a cluster whose login is `tugra` (trust auth, socket only) and make `container` stand for it. */
  start(container: string, database = "app"): Cluster {
    const dir = join(this.root, container);
    const socket = join(dir, "sock");
    mkdirSync(socket, { recursive: true });
    const run = (cmd: string, args: string[]) => {
      const r = spawnSync(join(this.bin, cmd), args, { encoding: "utf8", env: this.env });
      if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}`);
    };
    run("initdb", ["-D", join(dir, "data"), "-U", "tugra", "--auth=trust"]);
    run("pg_ctl", ["-D", join(dir, "data"), "-w", "-o", `-p 5432 -k ${socket} -c listen_addresses=`, "-l", join(dir, "log"), "start"]);
    const c: Cluster = { dir, socket, stop: () => void spawnSync(join(this.bin, "pg_ctl"), ["-D", join(dir, "data"), "-m", "immediate", "stop"], { env: this.env }) };
    this.clusters.push(c);
    this.containers.set(container, socket);
    this.sql(container, "postgres", `create database "${database}"`);
    this.installDocker();
    return c;
  }

  private installDocker(): void {
    const bin = join(this.root, "bin");
    mkdirSync(bin, { recursive: true });
    const cases = [...this.containers].map(([name, sock]) => `  ${name}) export PGHOST='${sock}' PGPORT=5432 ;;`).join("\n");
    const script = `#!/bin/bash
# fake docker: \`docker exec [-i] [-e K=V]... <container> <command...>\` runs the command against the cluster the container stands for
[ "$1" = exec ] || { echo "fake docker: $*" >&2; exit 1; }; shift
while [ $# -gt 0 ]; do case "$1" in -i) shift;; -e) export "$2"; shift 2;; *) break;; esac; done
ctr="$1"; shift
case "$ctr" in
${cases}
  *) echo "fake docker: no such container $ctr" >&2; exit 1 ;;
esac
exec "$@"
`;
    writeFileSync(join(bin, "docker"), script);
    chmodSync(join(bin, "docker"), 0o755);
    // the scripts use GNU `stat -c %s`; a Mac's stat has no -c
    writeFileSync(join(bin, "stat"), `#!/bin/bash\nif [ "$1" = "-c" ] && [ "$2" = "%s" ]; then shift 2; for f in "$@"; do wc -c < "$f" | tr -d ' '; done; exit 0; fi\nexec /usr/bin/stat "$@"\n`);
    chmodSync(join(bin, "stat"), 0o755);
    // …and `find -printf '%s\n'` (sizes of the files under a folder); a Mac's find has no -printf
    writeFileSync(join(bin, "find"), `#!/bin/bash\ncase " $* " in *" -printf "*) d="$1"; [ -d "$d" ] || exit 1; /usr/bin/find "$d" -type f -exec sh -c 'for f; do wc -c < "$f" | tr -d " "; done' sh {} + ; exit 0;; esac\nexec /usr/bin/find "$@"\n`);
    chmodSync(join(bin, "find"), 0o755);
  }

  /** The socket directory of the cluster a container name stands for (for tools the specs run themselves, like pg_dumpall). */
  socketOf(container: string): string {
    return this.containers.get(container)!;
  }

  /** Run SQL in a database of a container's cluster (psql, ON_ERROR_STOP); returns its stdout. */
  sql(container: string, database: string, sql: string): string {
    const sock = this.containers.get(container)!;
    const r = spawnSync(join(this.bin, "psql"), ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-h", sock, "-p", "5432", "-U", "tugra", "-d", database, "-c", sql], { encoding: "utf8", env: this.env });
    if (r.status !== 0) throw new Error(`psql: ${r.stderr}`);
    return r.stdout;
  }

  /** pg_dump of one database piped into pg_restore of another container's cluster, the way a backup and its restore do (custom format). */
  copyDatabase(from: string, to: string, database: string): void {
    const a = this.containers.get(from)!;
    const b = this.containers.get(to)!;
    const r = spawnSync("bash", ["-c", `set -o pipefail; pg_dump -h '${a}' -p 5432 -U tugra -Fc -Z0 --no-owner --no-acl '${database}' | pg_restore -h '${b}' -p 5432 -U tugra --no-owner --clean --if-exists --single-transaction -d '${database}'`], { encoding: "utf8", env: this.env });
    if (r.status !== 0) throw new Error(`copy failed: ${r.stderr}`);
  }

  /** Run a hub-built script with bash, with the fake docker first on the PATH. */
  bash(script: string, timeoutMs = 120_000): { status: number | null; stdout: string; stderr: string } {
    const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", env: this.env, timeout: timeoutMs });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  stop(): void {
    for (const c of this.clusters) c.stop();
    rmSync(this.root, { recursive: true, force: true });
  }
}

/** `describe` for specs that need a real Postgres: skipped (with a visible note) on a machine without one, but never in CI. */
export function describePg(name: string, fn: (lab: () => PgLab) => void): void {
  const bin = findPgBin();
  if (!bin) {
    if (process.env.CI) {
      describe(name, () => it("needs a Postgres install on the CI runner", () => { throw new Error("no initdb/psql found on this runner"); }));
    } else {
      // eslint-disable-next-line no-console
      console.warn(`[pg-lab] no Postgres binaries on this machine: "${name}" is skipped (CI runs it)`);
      describe.skip(name, () => fn(() => { throw new Error("no postgres"); }));
    }
    return;
  }
  describe(name, () => {
    let lab: PgLab;
    beforeAll(() => { lab = new PgLab(bin); });
    afterAll(() => lab?.stop());
    fn(() => lab);
  });
}
