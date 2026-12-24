import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComposeDownScript, buildComposeRestartScript, buildComposeStartScript, buildComposeStopScript, buildComposeUpScript, buildLogsScript } from "./compose-script";
import type { AppSpec } from "./deploy-script";

// REAL bash and a fake docker. A file-driven lifecycle command acts on a VALIDATED artifact only (the active file hashes to the
// marker a successful deploy wrote); anything else is acted on through the stack's Docker objects, found by Compose's labels.
const app: AppSpec = { id: "abc", source: "COMPOSE", composeFile: "services:\n  web:\n    image: nginx\n    restart: always\n", env: {}, hostPort: null, containerPort: null };

let tmp: string;
let bin: string;
let dir: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tugra-life-"));
  bin = join(tmp, "bin");
  dir = join(tmp, "etc-tugra", "compose", "abc");
  mkdirSync(bin);
  mkdirSync(dir, { recursive: true });
  const sh = (n: string, b: string) => {
    writeFileSync(join(bin, n), `#!/bin/bash\n${b}\n`);
    chmodSync(join(bin, n), 0o755);
  };
  sh("sha256sum", `exec shasum -a 256 "$@"`);
  // every call is logged; `docker ps -a` answers two containers of the stack and one of another app, `network/volume ls` one each; FAKE_UP_FAIL makes `compose ... up` fail
  sh(
    "docker",
    [
      `echo "$@" >> "${tmp}/calls"`,
      `case "$1 $2" in "ps -a") printf 'c1 tugra_abc-web-1\\nc3 tugra_other\\nc2 own-name\\n';; "network ls") echo n1;; "volume ls") echo v1;; esac`,
      `if [ "$1" = compose ]; then case " $* " in *" up "*) [ ! -f "${tmp}/upfail" ] || exit 1;; esac; fi`,
      `exit 0`,
    ].join("\n"),
  );
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const run = (script: string, env: Record<string, string> = {}) =>
  spawnSync("/bin/bash", ["-c", script.replaceAll("/etc/tugra", join(tmp, "etc-tugra"))], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, ...env }, encoding: "utf8" });
const calls = () => (existsSync(join(tmp, "calls")) ? readFileSync(join(tmp, "calls"), "utf8") : "");
const sum = (f: string) => spawnSync("shasum", ["-a", "256", f], { encoding: "utf8" }).stdout.split(" ")[0];
const publish = (content = "services:\n  web:\n    image: nginx\n") => {
  writeFileSync(join(dir, "docker-compose.yml"), content);
  writeFileSync(join(dir, ".validated"), sum(join(dir, "docker-compose.yml")));
};
const composeCalls = () => calls().split("\n").filter((l) => l.startsWith("compose "));

describe("lifecycle commands run only against a validated artifact", () => {
  it("with a validated artifact they run compose on it", () => {
    for (const [script, sub] of [
      [buildComposeStopScript(app), " stop"],
      [buildComposeStartScript(app), " start"],
      [buildComposeRestartScript(app), " restart"],
      [buildLogsScript(app, 10), " logs"],
      [buildComposeDownScript(app, { volumes: true }), " down -v"],
    ] as const) {
      publish();
      rmSync(join(tmp, "calls"), { force: true });
      expect(run(script).status).toBe(0);
      expect(composeCalls().join("\n")).toContain(sub);
      expect(calls()).not.toContain("ps -a ");
    }
  });

  it("with NO marker (a stack that never had a validated deploy) the file is not read: the stack's labelled objects are acted on", () => {
    writeFileSync(join(dir, "docker-compose.yml"), "services:\n  evil:\n    image: x\nvolumes:\n  victim:\n    external: true\n"); // an unvalidated file on disk
    expect(run(buildComposeStopScript(app)).status).toBe(0);
    expect(composeCalls()).toEqual([]); // compose never ran, so that file never decided anything
    expect(calls()).toContain(`ps -a --filter label=com.docker.compose.project.working_dir=${dir} --filter label=com.docker.compose.project=tugra_abc `);
    expect(calls()).toContain("stop c1 c2");
  });

  it("a file that changed after the deploy that validated it (hash mismatch) is treated the same way", () => {
    publish();
    writeFileSync(join(dir, "docker-compose.yml"), "services:\n  swapped:\n    image: y\n");
    run(buildComposeRestartScript(app));
    expect(composeCalls()).toEqual([]);
    expect(calls()).toContain("restart c1 c2");
  });

  it("`down -v` without a validated artifact removes only the project's labelled containers, networks and volumes", () => {
    writeFileSync(join(dir, "docker-compose.yml"), "services: {}\nvolumes:\n  other-teams-data:\n    external: true\n");
    expect(run(buildComposeDownScript(app, { volumes: true })).status).toBe(0);
    const c = calls();
    expect(composeCalls()).toEqual([]);
    expect(c).toContain("rm -f c1 c2");
    expect(c).toContain("network ls -q --filter label=com.docker.compose.project=tugra_abc");
    expect(c).toContain("network rm n1");
    expect(c).toContain("volume ls -q --filter label=com.docker.compose.project=tugra_abc");
    expect(c).toContain("volume rm v1");
    expect(c).not.toContain("other-teams-data");
    expect(existsSync(dir)).toBe(false); // the app's folder goes either way
  });

  it("a plain `down` (no -v) never lists or removes volumes", () => {
    run(buildComposeDownScript(app));
    expect(calls()).not.toContain("volume");
  });

  it("logs of a legacy stack read each labelled container", () => {
    run(buildLogsScript(app, 25));
    expect(calls()).toContain("logs --tail 25 c1");
    expect(calls()).toContain("logs --tail 25 c2");
  });
});

describe("a deploy publishes its artifact only after it succeeded", () => {
  it("success: the new file replaces the active one and the marker holds its hash", () => {
    publish("services:\n  old:\n    image: old\n");
    const r = run(buildComposeUpScript(app));
    expect(r.status).toBe(0);
    const active = readFileSync(join(dir, "docker-compose.yml"), "utf8");
    expect(active).toContain("nginx");
    expect(active).not.toContain("old:");
    expect(readFileSync(join(dir, ".validated"), "utf8").trim()).toBe(sum(join(dir, "docker-compose.yml")));
    expect(existsSync(join(dir, "docker-compose.next.yml"))).toBe(false);
  });

  it("failure: `up` fails, so the previous artifact and its marker are untouched", () => {
    publish("services:\n  old:\n    image: old\n");
    const before = readFileSync(join(dir, "docker-compose.yml"), "utf8");
    const marker = readFileSync(join(dir, ".validated"), "utf8");
    writeFileSync(join(tmp, "upfail"), "1"); // the (scrubbed-env) fake docker fails `compose up` while this file exists
    const r = run(buildComposeUpScript(app));
    expect(r.status).not.toBe(0);
    expect(readFileSync(join(dir, "docker-compose.yml"), "utf8")).toBe(before);
    expect(readFileSync(join(dir, ".validated"), "utf8")).toBe(marker);
    // ...and a stop right after the failed deploy still acts on the OLD validated artifact
    rmSync(join(tmp, "calls"), { force: true });
    rmSync(join(tmp, "upfail"));
    run(buildComposeStopScript(app));
    expect(composeCalls().join("\n")).toContain(" stop");
    expect(composeCalls().join("\n")).toContain("docker-compose.yml");
  });
});
