import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeDbNetworkSteps } from "./compose-db-network";

// REAL sh + a fake docker: the platform's attach step of a linked compose app. It creates the shared network once, joins every stack
// container (never a one-off `compose run`), treats an existing attachment as done, and stops the deploy on any other failure.
let tmp: string;
let bin: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tugra-dbnet-"));
  bin = join(tmp, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "docker"),
    [
      "#!/bin/bash",
      `echo "$@" >> "${tmp}/calls"`,
      `if [ "$1 $2" = "ps -a" ]; then`,
      `  case "$FAKE" in none) exit 0;; psfail) echo "Cannot connect to the Docker daemon" >&2; exit 1;; *) printf 'c1 tugra_abc-web-1\\nc3 tugra_other\\nc2 own-name\\n';; esac`,
      `elif [ "$1 $2" = "network connect" ]; then`,
      `  case "$FAKE" in`,
      `    already) echo "Error response from daemon: endpoint with name x already exists in network tugra-net" >&2; exit 1;;`,
      `    deny) echo "Error response from daemon: network tugra-net not found" >&2; exit 1;;`,
      `    mixed) [ "$3 $4" = "tugra-net c1" ] && { echo "endpoint with name x already exists in network tugra-net" >&2; exit 1; }; exit 0;;`,
      `  esac`,
      `fi`,
      "exit 0",
    ].join("\n"),
  );
  chmodSync(join(bin, "docker"), 0o755);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const run = (fake: string, app: { dbNetwork?: boolean | null } = { dbNetwork: true }) =>
  spawnSync("/bin/sh", ["-c", ["set -e", ...composeDbNetworkSteps(app, "tugra_abc"), "echo STEPS_DONE"].join("\n")], {
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, FAKE: fake },
    encoding: "utf8",
  });
const calls = () => (existsSync(join(tmp, "calls")) ? readFileSync(join(tmp, "calls"), "utf8") : "");

describe("composeDbNetworkSteps: the platform joins a linked compose app to the managed-DB network", () => {
  it("emits nothing for an app that is not linked (its deploy script stays as it was)", () => {
    expect(composeDbNetworkSteps({ dbNetwork: false }, "tugra_abc")).toEqual([]);
    expect(composeDbNetworkSteps({ dbNetwork: null }, "tugra_abc")).toEqual([]);
    expect(composeDbNetworkSteps({}, "tugra_abc")).toEqual([]);
  });
  it("creates the network, then joins every container of the project, and none of the one-off runs", () => {
    const r = run("ok");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("STEPS_DONE");
    const c = calls();
    expect(c).toContain("network create tugra-net");
    expect(c).toContain("ps -a --filter label=com.docker.compose.oneoff=False --filter label=com.docker.compose.project=tugra_abc");
    expect(c).toContain("network connect tugra-net c1");
    expect(c).toContain("network connect tugra-net c2");
    expect(c).not.toContain("tugra-net c3"); // another app's container, whose image has this project's labels
    // no alias is asked for: the only names on the shared network are Docker's own (the container name and id), never a name the tenant chose
    expect(c).not.toMatch(/--alias|--link/);
  });
  it("an attachment that already exists is done, not an error (every redeploy runs the step)", () => {
    expect(run("already").status).toBe(0);
    const r = run("mixed");
    expect(r.status).toBe(0);
    expect(calls()).toContain("network connect tugra-net c2");
  });
  it("any other failure stops the deploy and says which network", () => {
    const r = run("deny");
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain("STEPS_DONE");
    expect(r.stderr).toMatch(/could not attach a service container to tugra-net/);
  });
  it("a project with no container joins nothing and is no error", () => {
    const r = run("none");
    expect(r.status).toBe(0);
    expect(calls()).not.toContain("network connect");
  });
  it("an unreadable container list stops the deploy instead of passing for success", () => {
    const r = run("psfail");
    expect(r.status).not.toBe(0);
  });
});
