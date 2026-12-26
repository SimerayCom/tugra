/**
 * Matrix row 59, run for real: a worker app (no port, no domain) is judged running or stopped by its PROCESS, never by an HTTP request.
 * The scripts the move actually uses are executed by bash:
 *   - the source side: buildMoveVerifyStoppedScript (nothing of the app may still run before its data is read);
 *   - the target side: the deploy the move submits (buildRecreateDeployScript, the path of an app with no domain / host port) with the health
 *     probe the app resolves to (resolveHealthProbe), whose gate is the container's `State.Running`.
 * Only `docker` is a stateful stub (containers as files, `docker run -d` obeys $WORKER_BEHAVIOUR); every conditional is real bash.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRecreateDeployScript, resolveHealthProbe, type AppSpec } from "../deploy/deploy-script";
import { buildMoveVerifyStoppedScript } from "./app-move-scripts";

const bashOk = spawnSync("bash", ["-c", "echo ok"]).stdout?.toString().trim() === "ok";
const d = bashOk ? describe : describe.skip;

const ID = "cmworker0000000000000001";
const NAME = `tugra_${ID}`;
const worker: AppSpec = { id: ID, source: "IMAGE", image: "acme/worker:1", env: {}, hostPort: null, containerPort: null, domain: null };
const gate = { retries: 3, intervalSec: 0, startPeriodSec: 0 };

d("a worker app with no port (row 59)", () => {
  let dir: string;
  let bin: string;
  let state: string;
  let log: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "worker-"));
    bin = join(dir, "bin");
    state = join(dir, "state");
    log = join(dir, "docker.log");
    mkdirSync(bin);
    mkdirSync(state);
    // containers are files: <state>/<name> holds "running" or "exited"
    writeFileSync(
      join(bin, "docker"),
      [
        "#!/bin/bash",
        'echo "$*" >> "$LOG"',
        'case "$1" in',
        "  run) name=; for ((i=1;i<=$#;i++)); do [ \"${!i}\" = --name ] && { j=$((i+1)); name=${!j}; }; done",
        '       [ -n "$name" ] && { if [ "$WORKER_BEHAVIOUR" = crash ]; then echo exited > "$STATE/$name"; else echo running > "$STATE/$name"; fi; }; echo cid ;;',
        "  inspect) name=${@: -1}; f=\"$STATE/$name\"; [ -f \"$f\" ] || exit 1; case \"$*\" in *State.Running*) [ \"$(cat \"$f\")\" = running ] && echo true || echo false ;; esac ;;",
        "  rm) for a in \"$@\"; do case \"$a\" in -*|rm) ;; *) rm -f \"$STATE/$a\" ;; esac; done ;;",
        "  stop) rm -f \"$STATE/${@: -1}\"; ;;",
        "  ps) for f in \"$STATE\"/*; do [ -f \"$f\" ] || continue; [ \"$(cat \"$f\")\" = running ] || continue; n=$(basename \"$f\"); case \"$*\" in *\"name=^/tugra_${n#tugra_}\"*|*\"name=^/${n}\"*) echo \"id-$n\" ;; esac; done ;;",
        "  image) exit 0 ;;",
        "esac",
        "exit 0",
      ].join("\n"),
    );
    chmodSync(join(bin, "docker"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    rmSync(state, { recursive: true, force: true });
    mkdirSync(state);
    writeFileSync(log, "");
  });

  const run = (script: string, env: Record<string, string> = {}) => {
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${bin}:${process.env.PATH}`, STATE: state, LOG: log, ...env }, encoding: "utf8" });
    return { code: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
  };

  it("the app's own settings resolve to a process check, not an HTTP one", () => {
    expect(resolveHealthProbe(worker)).toEqual({ kind: "stableWait" });
    expect(resolveHealthProbe({ ...worker, healthCheckType: "HTTP" })).toEqual({ kind: "stableWait" }); // HTTP asked for, nothing reachable: still the process
  });

  it("target: a worker whose process stays up passes the move's deploy gate, with no HTTP probe, no published port and no router", () => {
    const r = run(buildRecreateDeployScript(worker, "mv1", { build: false, probe: resolveHealthProbe(worker), prevVersion: null, ...gate }), { WORKER_BEHAVIOUR: "up" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("TUGRA_ROLLOUT: unverified");
    expect(readFileSync(join(state, NAME), "utf8").trim()).toBe("running");
    expect(r.calls.some((c) => /^run --rm .*(curl|-w)/.test(c) || c.includes("%{http_code}"))).toBe(false); // nothing was asked over HTTP
    const started = r.calls.find((c) => c.startsWith("run -d") || c.startsWith("run ") && c.includes("--name"))!;
    expect(started).not.toMatch(/ -p |--publish|traefik\.http/);
    expect(r.calls).toContain(`inspect --format {{.State.Running}} ${NAME}`);
  });

  it("target: a worker whose process dies is not accepted: the gate fails, the new container is removed, the deploy exits non-zero", () => {
    const r = run(buildRecreateDeployScript(worker, "mv1", { build: false, probe: resolveHealthProbe(worker), prevVersion: null, ...gate }), { WORKER_BEHAVIOUR: "crash" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("TUGRA_ROLLOUT: failed");
    expect(existsSync(join(state, NAME))).toBe(false);
  });

  it("source: the verify-stopped script says QUIESCED when no process of the app runs, and RUNNING (exit 1) while one does", () => {
    const quiet = run(buildMoveVerifyStoppedScript(ID));
    expect(quiet.code).toBe(0);
    expect(quiet.out).toContain("TUGRA_VX_QUIESCED");
    writeFileSync(join(state, NAME), "running\n");
    const busy = run(buildMoveVerifyStoppedScript(ID));
    expect(busy.code).toBe(1);
    expect(busy.out).toContain("TUGRA_VX_RUNNING");
    writeFileSync(join(state, NAME), "exited\n");
    expect(run(buildMoveVerifyStoppedScript(ID)).out).toContain("TUGRA_VX_QUIESCED");
  });
});
