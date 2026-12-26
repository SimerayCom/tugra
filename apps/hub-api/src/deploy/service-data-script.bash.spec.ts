import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServiceDeployScript } from "./service-script";
import { buildOwnContainerScript, buildServiceNodesScript, buildServiceRetireScript, buildStandDownScript, buildStandUpScript, buildVolumesExistScript, hasVolume, parseServiceNodes, stoodDown } from "./service-data-script";

// REAL bash + a fake docker whose answers come from FAKE_* variables. Each script decides whether two writers can meet on one volume, so an
// unanswered question must fail, never read as "nothing there".
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tugra-svcdata-"));
  const sh = (n: string, b: string) => {
    writeFileSync(join(tmp, n), `#!/bin/bash\n${b}\n`);
    chmodSync(join(tmp, n), 0o755);
  };
  sh("sleep", "exit 0");
  sh(
    "docker",
    [
      `echo "$@" >> "${tmp}/calls"`,
      `[ "$FAKE_DOWN" = 1 ] && exit 1`,
      `case "$1 $2" in`,
      `  "volume inspect") [ "$3" = "$FAKE_VOLUME" ];;`,
      `  "service inspect") case "$*" in *Mounts*) printf '%b' "$FAKE_MOUNTS"; exit 0;; esac; if [ -f "${tmp}/removed" ]; then exit 1; fi; [ "$FAKE_SERVICE" = 1 ];;`,
      `  "service ps") printf '%s' "$FAKE_TASKS"; exit "\${FAKE_PS_EXIT:-0}";;`,
      `  "service rm") [ "$FAKE_STUCK" = 1 ] || touch "${tmp}/removed";;`,
      `  "inspect --type") case "$3" in task) printf '%b' "$FAKE_TASK_LINES";; *) [ -n "$FAKE_RUNNING" ] && echo "$FAKE_RUNNING";; esac;;`,
      `  "ps -q") printf '%s' "$FAKE_LEFT"; exit "\${FAKE_LEFT_EXIT:-0}";;`,
      `  stop*) exit "\${FAKE_STOP_EXIT:-0}";;`,
      `  *) exit 0;;`,
      `esac`,
    ].join("\n"),
  );
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const run = (script: string, env: Record<string, string> = {}) => spawnSync("/bin/bash", ["-c", script], { env: { PATH: `${tmp}:/usr/bin:/bin`, HOME: tmp, ...env }, encoding: "utf8" });
const calls = () => (existsSync(join(tmp, "calls")) ? readFileSync(join(tmp, "calls"), "utf8") : "");

describe("where a service's tasks are", () => {
  it("names the nodes, the running ones apart", () => {
    const r = run(buildServiceNodesScript("tugra_abc"), { FAKE_SERVICE: "1", FAKE_TASKS: "t1 t2", FAKE_TASK_LINES: "TUGRA_TASK_NODE n1 shutdown\\nTUGRA_TASK_NODE n2 running\\n" });
    expect(r.status).toBe(0);
    expect(parseServiceNodes(r.stdout)).toEqual({ exists: true, running: ["n2"], seen: ["n1", "n2"] });
  });
  it("says that there is no service, or no task", () => {
    expect(parseServiceNodes(run(buildServiceNodesScript("tugra_abc")).stdout)).toEqual({ exists: false, running: [], seen: [] });
    expect(parseServiceNodes(run(buildServiceNodesScript("tugra_abc"), { FAKE_SERVICE: "1" }).stdout)).toEqual({ exists: true, running: [], seen: [] });
  });
  it("fails when Docker does not answer, instead of saying that there is no service", () => {
    expect(run(buildServiceNodesScript("tugra_abc"), { FAKE_DOWN: "1" }).status).not.toBe(0);
    expect(run(buildServiceNodesScript("tugra_abc"), { FAKE_SERVICE: "1", FAKE_PS_EXIT: "1" }).status).not.toBe(0);
  });
});

describe("one writer per volume", () => {
  it("stops the app's own container only when it runs, and says so", () => {
    const up = run(buildStandDownScript("tugra_abc"), { FAKE_RUNNING: "true" });
    expect([up.status, stoodDown(up.stdout)]).toEqual([0, true]);
    expect(calls()).toContain("stop tugra_abc");
    rmSync(join(tmp, "calls"));
    for (const state of ["", "false"]) {
      const r = run(buildStandDownScript("tugra_abc"), { FAKE_RUNNING: state });
      expect([r.status, stoodDown(r.stdout)]).toEqual([0, false]);
    }
    expect(calls()).not.toContain("stop ");
  });
  it("fails when the container does not stop or Docker does not answer", () => {
    expect(run(buildStandDownScript("tugra_abc"), { FAKE_RUNNING: "true", FAKE_STOP_EXIT: "1" }).status).toBe(1);
    expect(run(buildStandDownScript("tugra_abc"), { FAKE_DOWN: "1" }).status).toBe(1);
  });
  it("starts it again only when no task of the service is left on the server", () => {
    expect(run(buildStandUpScript("tugra_abc")).status).toBe(0);
    expect(calls()).toContain("start tugra_abc");
    rmSync(join(tmp, "calls"));
    expect(run(buildStandUpScript("tugra_abc"), { FAKE_LEFT: "c1" }).status).not.toBe(0);
    expect(run(buildStandUpScript("tugra_abc"), { FAKE_LEFT_EXIT: "1" }).status).not.toBe(0);
    expect(calls()).not.toContain("start ");
  });
});

describe("what is on a server already", () => {
  it("finds a volume that a migration filled before the app ever ran", () => {
    const s = buildVolumesExistScript(["tugra_appv_a_data", "tugra_appv_a_more"]);
    expect(hasVolume(run(s, { FAKE_VOLUME: "tugra_appv_a_more" }).stdout)).toBe(true);
    const none = run(s, { FAKE_VOLUME: "someone_else" });
    expect([none.status, hasVolume(none.stdout)]).toEqual([0, false]);
    expect(run(s, { FAKE_DOWN: "1" }).status).toBe(1);
  });
  it("says whether the app's own container runs", () => {
    expect(run(buildOwnContainerScript("tugra_abc"), { FAKE_RUNNING: "true" }).stdout.trim()).toBe("true");
    expect(run(buildOwnContainerScript("tugra_abc")).stdout.trim()).toBe("");
  });
});

describe("a volume the app does not have any more", () => {
  it("leaves the service at the next update; the ones it has stay", () => {
    const update = (mounts: { source: string; target: string }[]) => {
      rmSync(join(tmp, "calls"), { force: true });
      run(buildServiceDeployScript({ serviceName: "tugra_abc", ref: "nginx:1", replicas: 1, network: "net", env: {}, registryAuth: null, pollSec: 3, mounts } as Parameters<typeof buildServiceDeployScript>[0]), { FAKE_SERVICE: "1", FAKE_MOUNTS: "/data\\n/old dir\\n\\n" });
      return calls().split("\n").find((l) => l.startsWith("service update")) ?? "";
    };
    const kept = update([{ source: "v", target: "/data" }]);
    expect(kept).toContain("--mount-rm /old dir");
    expect(kept).not.toContain("--mount-rm /data");
    expect(update([])).toMatch(/--mount-rm \/data .*--mount-rm \/old dir/);
  });
});

describe("taking a service away for good", () => {
  it("is done only when the service is gone", () => {
    expect(run(buildServiceRetireScript("tugra_abc"), { FAKE_SERVICE: "1" }).status).toBe(0);
    rmSync(join(tmp, "removed"));
    expect(run(buildServiceRetireScript("tugra_abc"), { FAKE_SERVICE: "1", FAKE_STUCK: "1" }).status).toBe(1);
    expect(run(buildServiceRetireScript("tugra_abc"), { FAKE_DOWN: "1" }).status).toBe(1);
  });
});
