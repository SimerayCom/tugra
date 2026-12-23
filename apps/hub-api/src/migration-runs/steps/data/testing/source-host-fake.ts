/**
 * A fake SOURCE HOST for the data steps' specs: a temp directory with a fake `docker` and a fake `curl` on PATH, so the
 * hub-built scripts (inspect / stop / start / state / launcher) run for REAL under `bash -c`, exactly as the agent runs them,
 * and the specs assert on what the host actually experienced (which containers changed state, which docker verbs were
 * called, what reached an argv) instead of on the text of the scripts.
 *
 * The fake docker keeps its containers in `state.tsv` and appends every invocation to `calls.log`:
 *  - `ps -a --no-trunc --format <tpl>` and `ps -q --filter name=^<prefix>`,
 *  - `inspect -f <tpl> <id>` (`.Id`, `.Name`, `.Config.Image`, `.State.Running`),
 *  - `stop [-t N] <id>` and `start <id>` (an id listed in `failStop` / `failStart` fails),
 *  - anything else is recorded and succeeds (`pull`, `run`, ...).
 *  - `node ls`, `service ls|inspect|scale` when it was given `services` (else: not a Swarm manager),
 * `forbiddenCalls()` returns every call a source host must never see from the engine (`rm`, `kill`, `prune`, `rmi`, ...).
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SourceHostPort } from "../data-contract";

export interface FakeContainer {
  id: string;
  name: string;
  image: string;
  /** What \`docker ps\` shows for its image when the tag moved on (an image ID); \`inspect .Config.Image\` still says \`image\`. */
  listedAs?: string;
  ports?: string;
  running: boolean;
  /** It crashes and its restart policy brings it back: Docker reports the state `restarting`. */
  restarting?: boolean;
  /** The compose project it belongs to. */
  project?: string;
}

/** A Docker Swarm service. `tasks` is how many of its replicas run. */
export interface FakeService {
  id: string;
  name: string;
  image: string;
  replicas: number;
  tasks?: number;
  stack?: string;
  /** Containers that still shut down although Swarm no longer counts them. */
  lingering?: number;
  /** A global service: no replica count. */
  global?: boolean;
}

export interface SourceHostFakeOptions {
  /** Makes the host a Swarm manager. */
  services?: FakeService[];
  nodes?: number;
  /** Services whose tasks never end. */
  stuck?: string[];
  containers: FakeContainer[];
  /** Ids whose `docker stop` / `docker start` fails. */
  failStop?: string[];
  failStart?: string[];
  /** The body of the fake migrator.sh the fake curl serves (default: echo a clean JSON line and exit 0). */
  migratorSh?: string;
  /** Make the fake curl fail (the hub is unreachable from the source host). */
  curlFails?: boolean;
}

/**
 * The fake docker, in awk and not in Node: the scripts call it up to 20 times per step, and on a loaded CI host starting Node for every
 * call took most of a test's time (about 6 times the CPU of awk). Arguments and state are plain text with separators no test value holds.
 */
const DOCKER_SH = `#!/bin/sh
exec awk -f "$FAKE_HOST_DIR/docker.awk" -- "$@"
`;
const DOCKER_AWK = String.raw`
function find(name,   i) { for (i = 1; i < ARGC; i++) if (ARGV[i] == name) return i; return 0 }
# the first row whose column holds the value, compared as text: ids made of digits only are not numbers
function row(T, n, column, value,   i) { for (i = 1; i <= n; i++) if ((T[i, column] "") == (value "")) return i; return 0 }
function after(name,   i) { i = find(name); return i ? ARGV[i + 1] : "" }
function die(msg) { if (msg != "") print msg > "/dev/stderr"; exit 1 }
function put(tpl, token, value,   i, out) {
  out = ""
  while ((i = index(tpl, token)) > 0) { out = out substr(tpl, 1, i - 1) value; tpl = substr(tpl, i + length(token)) }
  return out tpl
}
# docker ps lists a container by its image ID once its tag points to another image (pulled again since it was created)
function shown(i) { return C[i, 5] != "" ? C[i, 5] : C[i, 4] }
function render(tpl, i) {
  tpl = put(tpl, "{{.ID}}", C[i, 2]); tpl = put(tpl, "{{.Id}}", C[i, 2])
  tpl = put(tpl, "{{.Names}}", C[i, 3]); tpl = put(tpl, "{{.Name}}", "/" C[i, 3])
  tpl = put(tpl, "{{.Image}}", shown(i)); tpl = put(tpl, "{{.Config.Image}}", C[i, 4])
  tpl = put(tpl, "{{.Ports}}", C[i, 6]); tpl = put(tpl, "{{.State}}", C[i, 7] == "restarting" ? C[i, 7] : C[i, 7] ? "running" : "exited")
  return put(tpl, "{{.State.Running}}", C[i, 7] ? "true" : "false")
}
function tasks(i) { return S[i, 6] != "" ? S[i, 6] : S[i, 5] }
function save(   i, k, line) {
  printf "" > state
  print head > state
  for (i = 1; i <= nc; i++) { line = "c"; for (k = 2; k <= 10; k++) line = line "\t" C[i, k]; print line > state }
  for (i = 1; i <= ns; i++) { line = "s"; for (k = 2; k <= 10; k++) line = line "\t" S[i, k]; print line > state }
  close(state)
}
BEGIN {
  dir = ENVIRON["FAKE_HOST_DIR"]; state = dir "/state.tsv"
  line = ""; for (i = 1; i < ARGC; i++) line = line "\037" ARGV[i]
  printf "%s\036", line >> (dir "/calls.log"); close(dir "/calls.log")
  while ((getline line < state) > 0) {
    n = split(line, f, "\t")
    if (f[1] == "h") { head = line; swarm = f[2]; nodes = f[3] }
    else if (f[1] == "c") { nc++; for (k = 1; k <= n; k++) C[nc, k] = f[k] }
    else if (f[1] == "s") { ns++; for (k = 1; k <= n; k++) S[ns, k] = f[k] }
  }
  close(state)
  cmd = ARGV[1]; sub2 = ARGV[2]; last = ARGV[ARGC - 1]; tpl = after("--format"); if (find("-f") > find("--format")) tpl = after("-f")
  filter = after("--filter"); quiet = find("-q")

  if (cmd == "service" || cmd == "node") {
    if (!swarm) die("Error response from daemon: This node is not a swarm manager.")
    if (cmd == "node") { for (i = 0; i < nodes; i++) print "node" i; exit 0 }
    if (sub2 == "ls") {
      for (i = 1; i <= ns; i++) {
        if (find("--filter") && filter != "id=" S[i, 2]) continue
        print (quiet ? S[i, 2] : tasks(i) "/" S[i, 5] " (max 1 per node)")
      }
    } else if (sub2 == "inspect") {
      at = row(S, ns, 2, last)
      if (!at) die("Error: no such service")
      print (tpl == "{{.Spec.Name}}" ? S[at, 3] : S[at, 2] "|" S[at, 3] "|" S[at, 4] "|" (S[at, 9] ? "other" : S[at, 5]) "|" S[at, 7])
    } else if (sub2 == "scale") {
      split(last, want, "=")
      at = row(S, ns, 2, want[1])
      if (!at) die("")
      before = tasks(at); S[at, 5] = want[2] + 0
      S[at, 6] = S[at, 10] ? before : S[at, 5]
      save()
    }
    exit 0
  }
  if (cmd == "ps") {
    label = "label=com.docker.swarm.service.name="
    if (index(filter, label) == 1) {
      at = row(S, ns, 3, substr(filter, length(label) + 1))
      if (at) { n = tasks(at); if (S[at, 8] > n) n = S[at, 8]; for (i = 0; i < n + 0; i++) print "task" i }
      exit 0
    }
    for (i = 1; i <= nc; i++) {
      if (!find("-a") && !C[i, 7]) continue
      if (filter == "label=com.docker.compose.project") {
        if (C[i, 8] != "") print C[i, 2] "|" C[i, 3] "|" shown(i) "|" C[i, 6] "|" (C[i, 7] == "restarting" ? C[i, 7] : C[i, 7] ? "running" : "exited") "|" C[i, 8]
        continue
      }
      if (index(filter, "name=^") == 1 && index(C[i, 3], substr(filter, 7)) != 1) continue
      print (quiet ? C[i, 2] : render((find("--format") ? tpl : "{{.ID}}"), i))
    }
    exit 0
  }
  if (cmd == "inspect" || cmd == "stop" || cmd == "start") {
    at = row(C, nc, 2, last)
    if (cmd == "inspect") {
      if (!at) die("Error: No such object: " last)
      print render((find("-f") ? tpl : "{{.Id}}"), at)
      exit 0
    }
    if (!at || C[at, (cmd == "stop" ? 9 : 10)]) die("Error response from daemon")
    C[at, 7] = cmd == "start" ? 1 : 0
    save()
    print last
  }
  exit 0
}
`;

const CURL_SH = `#!/bin/sh
# fake curl: -fsSL URL -o FILE
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -*) ;;
    *) url="$1" ;;
  esac
  shift
done
echo "$url" >> "$FAKE_HOST_DIR/curl.log"
[ -f "$FAKE_HOST_DIR/curl.fail" ] && exit 22
cp "$FAKE_HOST_DIR/migrator.sh" "$out"
`;

export const DEFAULT_FAKE_MIGRATOR_SH = `#!/bin/sh
# fake migrator.sh: records what it was started with, prints the migrator's single JSON result line
{
  echo "ARGS: $*"
  if [ -n "\${TUGRA_MIGRATION_TOKEN:-}" ]; then echo "TOKEN_IN_ENV: yes"; else echo "TOKEN_IN_ENV: no"; fi
} > "$FAKE_HOST_DIR/migrator.invocation"
echo '{"tool":"tugra-migrate","version":"test","schema":1,"ok":true,"exit":0,"code":"ok","counts":{"restored":2,"failed":0},"items":[{"itemRef":"database:_:db1","engine":"POSTGRES","state":"restored"}]}'
exit 0
`;

/** Linux hosts have flock(1), macOS does not: there the same kernel lock on the inherited fd, taken from perl. */
const FLOCK_PL = `#!/usr/bin/perl
use Fcntl ":flock";
open(my $fd, "<&=", $ARGV[-1]) or exit 1;
exit(flock($fd, LOCK_EX | LOCK_NB) ? 0 : 1);
`;
const HAS_FLOCK = spawnSync("sh", ["-c", "command -v flock"]).status === 0;

export class SourceHostFake implements SourceHostPort {
  readonly dir: string;
  /** Every `(serverId, capability)` an execution was requested under (the fake host is one machine). */
  readonly runs: Array<{ serverId: string; capability: string; script: string }> = [];

  constructor(opts: SourceHostFakeOptions) {
    this.dir = mkdtempSync(join(tmpdir(), "tugra-srchost-"));
    this.write({
      head: ["h", opts.services ? 1 : 0, opts.nodes || 1],
      containers: opts.containers.map((c) => ["c", c.id, c.name, c.image, c.listedAs, c.ports, c.restarting ? "restarting" : c.running, c.project, opts.failStop?.includes(c.id), opts.failStart?.includes(c.id)]),
      services: (opts.services ?? []).map((x) => ["s", x.id, x.name, x.image, x.replicas, x.tasks, x.stack, x.lingering, x.global, opts.stuck?.includes(x.id)]),
    });
    writeFileSync(join(this.dir, "calls.log"), "");
    writeFileSync(join(this.dir, "docker.awk"), DOCKER_AWK);
    writeFileSync(join(this.dir, "docker"), DOCKER_SH);
    chmodSync(join(this.dir, "docker"), 0o755);
    writeFileSync(join(this.dir, "curl"), CURL_SH);
    chmodSync(join(this.dir, "curl"), 0o755);
    if (!HAS_FLOCK) writeFileSync(join(this.dir, "flock"), FLOCK_PL, { mode: 0o755 });
    writeFileSync(join(this.dir, "migrator.sh"), opts.migratorSh ?? DEFAULT_FAKE_MIGRATOR_SH);
    if (opts.curlFails) writeFileSync(join(this.dir, "curl.fail"), "");
  }

  /** `SourceHostPort.run`: executes the script with bash, the fake docker/curl first on PATH. */
  run(serverId: string, script: string, capability: "migrate" | "database", timeoutMs: number): Promise<{ exitCode: number; output: string }> {
    this.runs.push({ serverId, capability, script });
    return new Promise((resolve, reject) => {
      const child = spawn("bash", ["-c", script], { env: { PATH: `${this.dir}:${process.env.PATH ?? "/usr/bin:/bin"}`, FAKE_HOST_DIR: this.dir, HOME: this.dir }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (out += d.toString()));
      const t = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("fake host command timed out"));
      }, timeoutMs);
      child.on("close", (code) => {
        clearTimeout(t);
        resolve({ exitCode: code ?? 1, output: out });
      });
      child.on("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
  }

  /** The state file as the fake docker reads it: one row per line, `h` (Swarm manager, nodes), `c` (container) or `s` (service). */
  private write(st: { head: unknown[]; containers: unknown[][]; services: unknown[][] }): void {
    const cell = (v: unknown): string => (v === undefined || v === null || v === false ? "" : v === true ? "1" : String(v));
    const rows = [st.head, ...st.containers, ...st.services].map((r) => r.map(cell));
    if (rows.some((r) => r.some((v) => /[\t\n]/.test(v)))) throw new Error("a fake host value cannot hold a tab or a newline");
    writeFileSync(join(this.dir, "state.tsv"), rows.map((r) => `${r.join("\t")}\n`).join(""));
  }

  private read(): { head: string[]; containers: string[][]; services: string[][] } {
    const rows = readFileSync(join(this.dir, "state.tsv"), "utf8").split("\n").filter(Boolean).map((l) => l.split("\t"));
    return { head: rows.find((r) => r[0] === "h") ?? ["h", "", "1"], containers: rows.filter((r) => r[0] === "c"), services: rows.filter((r) => r[0] === "s") };
  }

  containers(): FakeContainer[] {
    return this.read().containers.map(([, id, name, image, listedAs, ports, running, project]) => ({ id, name, image, ...(listedAs ? { listedAs } : {}), ports, running: running === "1" || running === "restarting", ...(project ? { project } : {}) }));
  }

  services(): FakeService[] {
    return this.read().services.map(([, id, name, image, replicas, tasks, stack, lingering, global]) => ({ id, name, image, replicas: Number(replicas), ...(tasks ? { tasks: Number(tasks) } : {}), ...(stack ? { stack } : {}), ...(lingering ? { lingering: Number(lingering) } : {}), ...(global ? { global: true } : {}) }));
  }

  container(id: string): FakeContainer {
    const c = this.containers().find((x) => x.id === id);
    if (!c) throw new Error(`no fake container ${id}`);
    return c;
  }

  private edit(id: string, change: (row: string[]) => void): void {
    const st = this.read();
    const row = st.containers.find((r) => r[1] === id);
    if (!row) throw new Error("unknown container");
    change(row);
    this.write(st);
  }

  /** Set a container's running state directly (a precondition of a spec, not something the engine does). */
  setRunning(id: string, running: boolean): void {
    this.edit(id, (row) => (row[6] = running ? "1" : ""));
  }

  /** Replace a container (simulates a recreate: same name, new id). */
  recreate(oldId: string, newId: string): void {
    this.edit(oldId, (row) => {
      row[1] = newId;
      row[8] = row[9] = "";
    }); // a failing stop or start belongs to the old id
  }

  calls(): string[][] {
    return readFileSync(join(this.dir, "calls.log"), "utf8")
      .split("\x1e")
      .slice(0, -1)
      .map((l) => l.split("\x1f").slice(1));
  }

  /** Docker verbs the engine must never issue against a source host. */
  forbiddenCalls(): string[][] {
    return this.calls().filter((c) => ["rm", "kill", "prune", "rmi", "volume", "system", "network", "container"].includes(c[0]) || (c[0] === "service" && !["ls", "inspect", "scale"].includes(c[1])));
  }

  file(rel: string): string | null {
    const p = join(this.dir, rel);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  }

  /**
   * Remove the fake host. The launcher script backgrounds the detached runner (`setsid sh run.sh &`), which keeps writing
   * into its run directory (`out`, `err`, `rc`) after the launch call returned, so the directory is only removed once every
   * runner that was started has recorded its exit code (`rc` is its last write) or is gone. Waiting is bounded; a runner
   * that is still alive after that is a real defect of the spec and fails loudly instead of leaking a half-deleted tree.
   */
  dispose(): void {
    const deadline = Date.now() + 15_000;
    const runsDir = join(this.dir, "runs");
    const running = (): string[] => {
      if (!existsSync(runsDir)) return [];
      return readdirSync(runsDir).filter((name) => {
        const d = join(runsDir, name);
        if (!existsSync(join(d, "pid")) || existsSync(join(d, "rc"))) return false;
        // alive = the recorded pid is STILL that runner (its command line names this run's run.sh); a recycled pid or a spec that
        // wrote a foreign pid into the file is not ours to wait for
        const pid = readFileSync(join(d, "pid"), "utf8").trim();
        if (!/^[0-9]+$/.test(pid)) return false;
        const ps = spawnSync("ps", ["-o", "command=", "-p", pid], { encoding: "utf8" });
        return ps.status === 0 && ps.stdout.includes(join(d, "run.sh"));
      });
    };
    let alive = running();
    while (alive.length > 0 && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      alive = running();
    }
    if (alive.length > 0) throw new Error(`fake source host still has detached runners writing: ${alive.join(", ")}`);
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** A well-formed 64-hex id from a short seed (tests read better with `ctrId("a")`). */
export const ctrId = (seed: string): string => seed.repeat(64).slice(0, 64).replace(/[^0-9a-f]/g, "0");
