/**
 * The archive purge of a container a move kept (final review items 3 and 4), run for real: the script the hub builds is executed by bash against a
 * stub `docker` that holds containers as files (name + compose labels). Only the daemon is a stub; the shell logic is the real one.
 *
 * - A compose service with its own `container_name` (so no `tugra_<id>` name) is found by the labels Compose stamped on it.
 * - A Docker lookup that FAILS (daemon down) is never taken as "gone": the script says so, and the purge is retried.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMoveArchivePurgeScript } from "./app-move-scripts";

const bashOk = spawnSync("bash", ["-c", "true"]).status === 0;
const d = bashOk ? describe : describe.skip;
const APP = "ckappabcdefghijklmnopqrstu";

d("purging a kept container (real bash, stub docker)", () => {
  let dir: string;
  let state: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "purge-"));
    mkdirSync(join(dir, "bin"));
    state = join(dir, "state");
    // containers: one file each, "<name> <compose project or ->"; DOCKER_FAIL=1 makes every docker call fail; RM_FAILS=1 makes rm leave them
    writeFileSync(
      join(dir, "bin", "docker"),
      [
        "#!/bin/bash",
        '[ -n "$DOCKER_FAIL" ] && { echo "Cannot connect to the Docker daemon" >&2; exit 1; }',
        'case "$1" in',
        "  ps)",
        '    for a in "$@"; do case "$a" in name=*) n=${a#name=^/}; ;; label=com.docker.compose.project=*) p=${a#label=com.docker.compose.project=}; ;; esac; done',
        '    for f in "$STATE"/*; do [ -f "$f" ] || continue; read -r cn cp < "$f"; id=$(basename "$f")',
        '      if [ -n "$n" ] && case "$cn" in "$n"*) true;; *) false;; esac; then echo "$id $cn"; elif [ -n "$p" ] && [ "$cp" = "$p" ]; then echo "$id $cn"; fi',
        "    done ;;",
        '  rm) [ -n "$RM_FAILS" ] && exit 0; for a in "$@"; do case "$a" in -*|rm) ;; *) rm -f "$STATE/$a" ;; esac; done ;;',
        "esac",
        "exit 0",
      ].join("\n"),
    );
    chmodSync(join(dir, "bin", "docker"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    rmSync(state, { recursive: true, force: true });
    mkdirSync(state);
  });

  const put = (id: string, name: string, project = "-") => writeFileSync(join(state, id), `${name} ${project}\n`);
  const run = (script: string, env: Record<string, string> = {}) => {
    const r = spawnSync("bash", ["-c", script], { env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, STATE: state, ...env }, encoding: "utf8" });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const script = (project?: string) => buildMoveArchivePurgeScript([], { keptContainerOf: APP, ...(project ? { composeProject: project } : {}) });

  it("removes the app's own containers by name, and says so", () => {
    put("c1", `tugra_${APP}`);
    put("c2", `tugra_${APP}__rollout`);
    put("other", "tugra_someoneelse000000000000", `tugra_${APP}`); // its image has the labels of this app's stack
    const r = run(script());
    expect(r.out).toContain("TUGRA_VX_CONTAINER removed");
    expect(readdirSync(state)).toEqual(["other"]);
  });

  it("finds a compose service that has its own container_name by the labels Compose stamped on it", () => {
    put("svc1", "my-custom-web", `tugra_${APP}`);
    put("svc2", "my-custom-db", `tugra_${APP}`);
    put("foreign", "unrelated", "someone_elses_project");
    const r = run(script(`tugra_${APP}`));
    expect(r.out).toContain("TUGRA_VX_CONTAINER removed");
    expect(readdirSync(state)).toEqual(["foreign"]);
  });

  it("an adopted stack (its own compose project name) is found by that project", () => {
    put("a1", "web-1", "myproj");
    const r = run(script("myproj"));
    expect(r.out).toContain("TUGRA_VX_CONTAINER removed");
    expect(readdirSync(state)).toEqual([]);
  });

  it("a Docker lookup that fails is NOT 'nothing left': the script says lookup_failed, and never says removed", () => {
    put("c1", `tugra_${APP}`);
    const r = run(script(`tugra_${APP}`), { DOCKER_FAIL: "1" });
    expect(r.out).toContain("TUGRA_VX_CONTAINER lookup_failed");
    expect(r.out).not.toContain("TUGRA_VX_CONTAINER removed");
    expect(readdirSync(state)).toEqual(["c1"]);
  });

  it("a container that cannot be removed is reported kept", () => {
    put("c1", `tugra_${APP}`);
    const r = run(script(), { RM_FAILS: "1" });
    expect(r.out).toContain("TUGRA_VX_CONTAINER kept");
  });

  it("nothing there at all is removed (nothing to do) when the lookup itself worked", () => {
    expect(run(script(`tugra_${APP}`)).out).toContain("TUGRA_VX_CONTAINER removed");
  });

  it("refuses an app id or a compose project name a shell must never see", () => {
    expect(() => buildMoveArchivePurgeScript([], { keptContainerOf: "x; reboot" })).toThrow(/app id/);
    expect(() => buildMoveArchivePurgeScript([], { keptContainerOf: APP, composeProject: "p; reboot" })).toThrow(/project/);
  });

  it("the script text still ends with the cleanup marker the purge reads", () => {
    expect(readFileSync(join(__dirname, "app-move-scripts.ts"), "utf8")).toContain("TUGRA_VX_CLEANUP_DONE");
    expect(script()).toContain("TUGRA_VX_CLEANUP_DONE");
  });
});
