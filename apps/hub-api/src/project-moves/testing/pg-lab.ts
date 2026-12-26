import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A real Postgres for the specs that check SQL: throwaway clusters in a temp directory (unix socket only, no network port), and a fake
 * `docker` that runs `docker exec <container> <command>` against the cluster that container name stands for. The hub's own scripts then run
 * under real bash against a real server, exactly as they would inside the database container.
 */

/**
 * The directory of the Postgres binaries on this machine (initdb, pg_ctl, psql, pg_dump, pg_restore), or null. `TUGRA_PG_BIN` names it
 * explicitly (CI installs a pinned version and sets it); a value that does not hold the binaries is an error, never a silent fallback.
 */
export function findPgBin(): string | null {
  const pinned = process.env.TUGRA_PG_BIN;
  if (pinned) {
    if (!existsSync(join(pinned, "initdb")) || !existsSync(join(pinned, "psql"))) throw new Error(`TUGRA_PG_BIN=${pinned} does not hold initdb and psql`);
    return pinned;
  }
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
  /** The port the postmaster listens on (the unix socket file is named after it too). */
  port: number;
  stop(): void;
}

export interface StartOptions {
  database?: string;
  /** Also listen on 127.0.0.1 (trust auth), so a client can connect over TCP the way an app does. */
  tcp?: boolean;
  /** Extra postmaster settings, e.g. `["-c", "log_statement=all"]`. */
  args?: string[];
}

/** The agent returns at most this much output of a command (agent/internal/exec/exec.go), the head of it, then a marker. */
export const AGENT_OUTPUT_CAP = 64 * 1024;
export const AGENT_TRUNCATED_MARK = "\n…(truncated)";

export class PgLab {
  readonly bin: string;
  readonly root: string;
  private readonly clusters: Cluster[] = [];
  /** container name -> socket directory and port of its cluster */
  private readonly containers = new Map<string, { socket: string; port: number }>();
  private nextPort = 41000 + (process.pid % 1000) * 8;
  readonly env: NodeJS.ProcessEnv;

  constructor(bin: string) {
    this.bin = bin;
    this.root = mkdtempSync(join(tmpdir(), "pglab-"));
    this.env = { ...process.env, LC_ALL: "C", PATH: `${join(this.root, "bin")}:${bin}:${process.env.PATH ?? ""}` };
  }

  /** Start a cluster whose login is `tugra` (trust auth, socket only) and make `container` stand for it. */
  start(container: string, databaseOrOpts: string | StartOptions = "app"): Cluster {
    const o: StartOptions = typeof databaseOrOpts === "string" ? { database: databaseOrOpts } : databaseOrOpts;
    const database = o.database ?? "app";
    const dir = join(this.root, container);
    const socket = join(dir, "sock");
    mkdirSync(socket, { recursive: true });
    const run = (cmd: string, args: string[]) => {
      const r = spawnSync(join(this.bin, cmd), args, { encoding: "utf8", env: this.env });
      if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}`);
    };
    run("initdb", ["-D", join(dir, "data"), "-U", "tugra", "--auth=trust", "--no-sync"]);
    // The port comes from a fixed range per process, inside the system's ephemeral range: another process's outgoing connection (or a
    // parallel lab) can already hold it. Only THAT failure moves on to the next port; any other start failure is thrown with the log's tail.
    let port = 0;
    for (let attempt = 1; ; attempt++) {
      port = this.nextPort++;
      const log = join(dir, "log"); // one log (Postgres appends): logOf() reads it
      const r = spawnSync(join(this.bin, "pg_ctl"), ["-D", join(dir, "data"), "-w", "-o", `-p ${port} -k ${socket} -c listen_addresses=${o.tcp ? "127.0.0.1" : ""} ${NO_DISK_WAIT} ${(o.args ?? []).join(" ")}`, "-l", log, "start"], { encoding: "utf8", env: this.env });
      if (r.status === 0) break;
      const tail = existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(-15).join("\n") : "";
      if (attempt < 5 && /already in use|could not bind|could not create any TCP\/IP sockets|could not create .*socket/i.test(tail)) continue;
      throw new Error(`pg_ctl failed (port ${port}, attempt ${attempt}): ${r.stderr}\n--- postgres log ---\n${tail}`);
    }
    const c: Cluster = { dir, socket, port, stop: () => void spawnSync(join(this.bin, "pg_ctl"), ["-D", join(dir, "data"), "-m", "immediate", "stop"], { env: this.env }) };
    this.clusters.push(c);
    this.containers.set(container, { socket, port });
    this.sql(container, "postgres", `create database "${database}"`);
    this.installDocker();
    return c;
  }

  private installDocker(): void {
    const bin = join(this.root, "bin");
    mkdirSync(bin, { recursive: true });
    const cases = [...this.containers].map(([name, c]) => `  ${name}) export PGHOST='${c.socket}' PGPORT=${c.port} ;;`).join("\n");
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
    return this.containers.get(container)!.socket;
  }

  portOf(container: string): number {
    return this.containers.get(container)!.port;
  }

  /** The server log of a container's cluster (what Postgres wrote: statements, errors). */
  logOf(container: string): string {
    return readFileSync(join(this.root, container, "log"), "utf8");
  }

  /** Restart a container's cluster (same data, same port). */
  restart(container: string): void {
    const dir = join(this.root, container);
    const r = spawnSync(join(this.bin, "pg_ctl"), ["-D", join(dir, "data"), "-w", "-m", "fast", "-l", join(dir, "log"), "restart"], { encoding: "utf8", env: this.env });
    if (r.status !== 0) throw new Error(`restart failed: ${r.stderr}`);
  }

  /** Run SQL in a database of a container's cluster (psql, ON_ERROR_STOP); returns its stdout. */
  sql(container: string, database: string, sql: string): string {
    const c = this.containers.get(container)!;
    const r = spawnSync(join(this.bin, "psql"), ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-h", c.socket, "-p", String(c.port), "-U", "tugra", "-d", database, "-c", sql], { encoding: "utf8", env: this.env });
    if (r.status !== 0) throw new Error(`psql: ${r.stderr}`);
    return r.stdout;
  }

  /** pg_dump of one database piped into pg_restore of another container's cluster, the way a backup and its restore do (custom format). */
  copyDatabase(from: string, to: string, database: string): void {
    const a = this.containers.get(from)!;
    const b = this.containers.get(to)!;
    const r = spawnSync("bash", ["-c", `set -o pipefail; pg_dump -h '${a.socket}' -p ${a.port} -U tugra -Fc -Z0 --no-owner --no-acl '${database}' | pg_restore -h '${b.socket}' -p ${b.port} -U tugra --no-owner --clean --if-exists --single-transaction -d '${database}'`], { encoding: "utf8", env: this.env });
    if (r.status !== 0) throw new Error(`copy failed: ${r.stderr}`);
  }

  /**
   * Run a hub-built script with bash, with the fake docker first on the PATH. Like the agent, it hands back stdout and stderr combined
   * in one capped string: the head of at most {@link AGENT_OUTPUT_CAP} bytes, then a truncation marker. A script that prints more than the
   * agent would return is therefore cut here exactly as it would be in production (`stdout` carries the capped text, `stderr` is empty).
   * `uncapped` keeps the old split streams for the specs that read a script's own stderr.
   */
  bash(script: string, timeoutMs = 120_000, uncapped = false): { status: number | null; stdout: string; stderr: string } {
    if (uncapped) {
      const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", env: this.env, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    }
    const r = spawnSync("bash", ["-s"], { input: script, env: this.env, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024 });
    const all = Buffer.concat([r.stdout ?? Buffer.alloc(0), r.stderr ?? Buffer.alloc(0)]);
    const out = all.length > AGENT_OUTPUT_CAP ? `${all.subarray(0, AGENT_OUTPUT_CAP).toString("utf8")}${AGENT_TRUNCATED_MARK}` : all.toString("utf8");
    return { status: r.status, stdout: out, stderr: "" };
  }

  /** Start a long-running shell command in the background (a writer client); `stop()` ends it. */
  spawnBackground(script: string): { stop(): void; output(): string } {
    const child = spawn("bash", ["-c", script], { env: this.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let out = "";
    child.stdout?.on("data", (d) => (out += d));
    child.stderr?.on("data", (d) => (out += d));
    return { stop: () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } }, output: () => out };
  }

  stop(): void {
    for (const c of this.clusters) c.stop();
    rmSync(this.root, { recursive: true, force: true });
  }
}

/** The clusters are thrown away and nothing here crashes the machine, so none of them waits for the disk. */
const NO_DISK_WAIT = "-c fsync=off -c synchronous_commit=off -c full_page_writes=off";

/** Wait until `cond` holds: how long a client or a server's worker needs to get going is the machine's business, not the test's. */
export async function until(what: string, cond: () => boolean, ms = 60_000): Promise<void> {
  for (const end = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 100))) {
    if (Date.now() > end) throw new Error(`still waiting after ${ms} ms: ${what}`);
  }
}

/**
 * `describe` for specs that need a real Postgres: skipped (with a visible note) on a machine without one, but never in CI. CI also has to
 * name the version it installed: without the name the newest one on the machine would be taken, whatever version that is.
 */
export function describePg(name: string, fn: (lab: () => PgLab) => void): void {
  if (process.env.CI && !process.env.TUGRA_PG_BIN) {
    describe(name, () => it("runs on the Postgres CI installed", () => { throw new Error("TUGRA_PG_BIN did not reach the tests (turbo.json lists the variables that do)"); }));
    return;
  }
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
