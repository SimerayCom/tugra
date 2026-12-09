import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeLab, type Lab } from "./db-lab";
import type { DbEngine, DbSpec } from "../../databases/database-script";

/**
 * REAL redis-server processes behind the database lab's fake `docker`: the hub's own Redis scripts (backup, restore, consistency check, probe)
 * run under real bash against real servers, the way they run inside the database container.
 *
 * Each "container" is a redis-server in its own directory (`<lab>/ctr/<container>/`, what `/data` stands for in that container) on a free
 * port. The fake `docker` handles what the Redis scripts use: `exec` (the container's `/data/` mapped to its directory, the client reaching
 * the container's port), `kill` (no shutdown save), `start` (from the arguments it was created with, the files it finds), `cp`, `restart`
 * (SIGTERM, which saves when a snapshot rule is set, then start). Throwaway: every process is killed at {@link RedisRealLab.stop}.
 */

export const haveRedisServer = (): boolean => spawnSync("redis-server", ["--version"]).status === 0;

/** A free TCP port on this machine. */
export function freePort(): number {
  const r = spawnSync(process.execPath, ["-e", "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"], { encoding: "utf8" });
  return Number(r.stdout.trim());
}

const NAME = (id: string): string => `tugra_db_${id}`;

export interface ServerOptions {
  password?: string;
  /** Extra redis-server arguments (e.g. `["--appendonly", "yes"]`); the defaults are `--save "" --appendonly no`. */
  args?: string[];
  /** Start with this snapshot as its `dump.rdb`. */
  rdbFrom?: string;
  /** Arguments that must come first (a config file path, as a Sentinel needs). */
  first?: string[];
  /** Run without a password (a Sentinel). */
  noPassword?: boolean;
}

export class RedisRealLab {
  readonly lab: Lab = makeLab();
  readonly cli: string;
  readonly server: string;
  private readonly ports = new Map<string, number>();
  private readonly passwords = new Map<string, string>();

  constructor() {
    this.cli = spawnSync("sh", ["-c", "command -v redis-cli"], { encoding: "utf8" }).stdout.trim();
    this.server = spawnSync("sh", ["-c", "command -v redis-server"], { encoding: "utf8" }).stdout.trim();
    const l = this.lab;
    mkdirSync(join(l.dir, "ctr"), { recursive: true });
    // the client of every container: the port its name selects, the password from REDISCLI_AUTH (the scripts' own way)
    l.bin("redis-cli", `exec "${this.cli}" -p "$(cat "$LAB/ctr/$TUGRA_CTR.port")" "$@"`);
    l.bin("keydb-cli", `exec "${this.cli}" -p "$(cat "$LAB/ctr/$TUGRA_CTR.port")" "$@"`);
    // a host whose dd cannot count (macOS) gets GNU dd when there is one: the pipe's byte-counting stage then works as it does on a server
    const gdd = spawnSync("sh", ["-c", "command -v gdd"], { encoding: "utf8" }).stdout.trim();
    if (gdd) l.bin("dd", `exec "${gdd}" "$@"`);
    // docker exec with this container's own /data
    l.docker(
      "exec",
      [
        `envs=()`,
        `while [ $# -gt 0 ]; do`,
        `  case "$1" in`,
        `    -i|-t|-it) shift ;;`,
        `    -e) if [[ "$2" == *=* ]]; then envs+=("$2"); fi; shift 2 ;;`,
        `    -u|-w) shift 2 ;;`,
        `    *) break ;;`,
        `  esac`,
        `done`,
        `ctr="$1"; shift`,
        `args=()`,
        `for a in "$@"; do args+=("\${a//\\/data\\//$LAB/ctr/$ctr/}"); done`,
        `exec env "\${envs[@]}" TUGRA_CTR="$ctr" PATH="$LAB/bin:$PATH" "\${args[@]}"`,
      ].join("\n"),
    );
    l.docker("kill", `c="$1"; [ -f "$LAB/ctr/$c.pid" ] || exit 1; kill -9 "$(cat "$LAB/ctr/$c.pid")" 2>/dev/null; for i in $(seq 1 50); do kill -0 "$(cat "$LAB/ctr/$c.pid")" 2>/dev/null || break; sleep 0.1; done; exit 0`);
    l.docker("start", this.startBody());
    l.docker("cp", `src="$1"; dst="\${2#*:}"; cp "$src" "$dst"`);
    l.docker("restart", `c="$1"; kill -TERM "$(cat "$LAB/ctr/$c.pid")" 2>/dev/null; for i in $(seq 1 100); do kill -0 "$(cat "$LAB/ctr/$c.pid")" 2>/dev/null || break; sleep 0.1; done; exec "$LAB/docker.d/start" "$c"`);
  }

  private startBody(): string {
    // the server's arguments are a file of its own, one per line (written by addServer); bash 3.2 (macOS) has no mapfile
    return [
      `c="$1"; [ -f "$LAB/ctr/$c.args" ] || exit 1`,
      `if "${this.cli}" -p "$(cat "$LAB/ctr/$c.port")" --no-auth-warning PING 2>&1 | grep -qE 'PONG|NOAUTH'; then exit 0; fi`,
      `A=(); while IFS= read -r l; do A+=("$l"); done < "$LAB/ctr/$c.args"`,
      `"${this.server}" "\${A[@]}" >/dev/null 2>&1 </dev/null`,
      `for i in $(seq 1 100); do "${this.cli}" -p "$(cat "$LAB/ctr/$c.port")" --no-auth-warning PING 2>&1 | grep -qE 'PONG|NOAUTH' && exit 0; sleep 0.1; done`,
      `exit 1`,
    ].join("\n");
  }

  /** The spec of the container `id` (what the hub's builders take). */
  spec(id: string, engine: DbEngine = "REDIS", over: Partial<DbSpec> = {}): DbSpec {
    return { id, engine, image: engine === "KEYDB" ? "eqalpha/keydb:latest" : "redis:7", port: 6379, hostPort: null, credentials: { username: "default", password: this.passwords.get(NAME(id)) ?? "pw", database: "0" }, ...over };
  }

  portOf(id: string): number {
    return this.ports.get(NAME(id))!;
  }

  dirOf(id: string): string {
    return join(this.lab.dir, "ctr", NAME(id));
  }

  /** Start a real redis-server standing for the container of database `id`. */
  addServer(id: string, o: ServerOptions = {}): number {
    const c = NAME(id);
    const port = freePort();
    const pw = o.password ?? "pw";
    const dir = join(this.lab.dir, "ctr", c);
    mkdirSync(dir, { recursive: true });
    if (o.rdbFrom) writeFileSync(join(dir, "dump.rdb"), readFileSync(o.rdbFrom));
    const args = [...(o.first ?? []), "--port", String(port), "--bind", "127.0.0.1", "--dir", dir, ...(o.noPassword ? [] : ["--requirepass", pw]), "--daemonize", "yes", "--pidfile", join(this.lab.dir, "ctr", `${c}.pid`), "--logfile", join(this.lab.dir, "ctr", `${c}.log`), "--enable-debug-command", "yes", "--enable-protected-configs", "yes", "--save", "", "--appendonly", "no", ...(o.args ?? [])];
    writeFileSync(join(this.lab.dir, "ctr", `${c}.args`), args.join("\n") + "\n");
    writeFileSync(join(this.lab.dir, "ctr", `${c}.port`), String(port));
    this.ports.set(c, port);
    this.passwords.set(c, pw);
    const r = spawnSync(join(this.lab.dir, "docker.d", "start"), [c], { env: { ...process.env, LAB: this.lab.dir } });
    if (r.status !== 0) throw new Error(`redis-server for ${c} did not start: ${existsSync(join(this.lab.dir, "ctr", `${c}.log`)) ? readFileSync(join(this.lab.dir, "ctr", `${c}.log`), "utf8").slice(-400) : ""}`);
    return port;
  }

  /** A redis-cli call straight to the server of database `id` (the test's own, never through a script). */
  run(id: string, ...args: string[]): string {
    const r = spawnSync(this.cli, ["-p", String(this.portOf(id)), "-a", this.passwords.get(NAME(id)) ?? "pw", "--no-auth-warning", ...args], { encoding: "utf8" });
    return r.stdout;
  }

  /** Feed redis-cli commands on stdin (one per line, the way `--pipe`-less bulk loading works). */
  runStdin(id: string, input: string, ...args: string[]): string {
    const r = spawnSync(this.cli, ["-p", String(this.portOf(id)), "-a", this.passwords.get(NAME(id)) ?? "pw", "--no-auth-warning", ...args], { encoding: "utf8", input, maxBuffer: 1 << 28 });
    return r.stdout;
  }

  /** A script of the hub, run in this lab. */
  exec(script: string, env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
    return this.lab.run(script, env);
  }

  stop(): void {
    for (const c of this.ports.keys()) {
      const f = join(this.lab.dir, "ctr", `${c}.pid`);
      if (existsSync(f)) {
        try {
          process.kill(Number(readFileSync(f, "utf8").trim()), "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    }
    this.lab.cleanup();
  }
}
