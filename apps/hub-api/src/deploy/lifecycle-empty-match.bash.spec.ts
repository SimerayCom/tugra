import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComposeRestartScript, buildComposeStartScript, buildComposeStopScript } from "./compose-script";
import type { AppSpec } from "./deploy-script";

// REAL bash + a fake docker. A legacy stack (no validated artifact) is started / restarted by its Compose labels: when the label
// lookup finds NOTHING, or the lookup itself fails, the command must fail - otherwise the API marks a missing stack RUNNING.
const app: AppSpec = { id: "abc", source: "COMPOSE", composeFile: "services:\n  web:\n    image: nginx\n", env: {}, hostPort: null, containerPort: null };

let tmp: string;
let bin: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tugra-empty-"));
  bin = join(tmp, "bin");
  mkdirSync(bin);
  mkdirSync(join(tmp, "etc-tugra", "compose", "abc"), { recursive: true });
  const sh = (n: string, b: string) => {
    writeFileSync(join(bin, n), `#!/bin/bash\n${b}\n`);
    chmodSync(join(bin, n), 0o755);
  };
  // `docker ps -a`: FAKE=none prints nothing, FAKE=fail exits 1 with an error, otherwise two containers of the stack and one of another app
  sh(
    "docker",
    [
      `echo "$@" >> "${tmp}/calls"`,
      `if [ "$1 $2" = "ps -a" ]; then`,
      `  case "$FAKE" in none) exit 0;; fail) echo "Cannot connect to the Docker daemon" >&2; exit 1;; *) printf 'c1 tugra_abc-web-1\\nc3 tugra_other\\nc2 own-name\\n';; esac`,
      `fi`,
      `exit 0`,
    ].join("\n"),
  );
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const run = (script: string, fake: string) =>
  spawnSync("/bin/bash", ["-c", script.replaceAll("/etc/tugra", join(tmp, "etc-tugra"))], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, FAKE: fake }, encoding: "utf8" });
const calls = () => (existsSync(join(tmp, "calls")) ? readFileSync(join(tmp, "calls"), "utf8") : "");

describe("a legacy (label-driven) start / restart never reports success for a stack it did not find", () => {
  it("start with an EMPTY label match fails and starts nothing", () => {
    const r = run(buildComposeStartScript(app), "none");
    expect(r.status).not.toBe(0);
    expect(calls()).not.toMatch(/^start /m);
  });
  it("restart with an EMPTY label match fails and restarts nothing", () => {
    const r = run(buildComposeRestartScript(app), "none");
    expect(r.status).not.toBe(0);
    expect(calls()).not.toMatch(/^restart /m);
  });
  it("a failing Docker lookup is propagated by start and restart (not read as 'nothing to do')", () => {
    expect(run(buildComposeStartScript(app), "fail").status).not.toBe(0);
    expect(run(buildComposeRestartScript(app), "fail").status).not.toBe(0);
  });
  it("with containers found they still start / restart them and exit 0", () => {
    expect(run(buildComposeStartScript(app), "two").status).toBe(0);
    expect(calls()).toContain("start c1 c2");
    expect(run(buildComposeRestartScript(app), "two").status).toBe(0);
    expect(calls()).toContain("restart c1 c2");
  });
  it("stop stays idempotent: nothing found is still a success", () => {
    expect(run(buildComposeStopScript(app), "none").status).toBe(0);
  });
});
