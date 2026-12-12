/**
 * A compose app and a managed MariaDB, on a REAL Docker daemon (the scenario that was broken: a compose stack could not reach its managed
 * database, because the only way offered was to write `tugra-net` into the compose, which the policy refuses). Runs the platform's own attach
 * step (composeDbNetworkSteps) against a real Compose project and a real MariaDB container. Skipped when there is no docker daemon, no
 * `docker compose`, or the image is not already on the machine (never pulled by a test).
 *
 * What it proves:
 *  - before the step the stack cannot resolve the database's name; after it, the stack's container really talks to MariaDB;
 *  - a redeploy that recreates the container joins it again; running the step twice is no error;
 *  - no name the tenant chose (a service name) is answered on the shared network: only the container's own names are;
 *  - the same stack that tries to take `tugra-proxy` is refused by the compose policy.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeDbNetworkSteps } from "./compose-db-network";
import { assertSafeCompose } from "./compose-safety";

const IMAGE = "mariadb:11";
const docker = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8", timeout: 180_000 });
const have = docker("image", "inspect", IMAGE).status === 0 && docker("compose", "version").status === 0;
const d = have ? describe : describe.skip;

d("a compose app reaches its managed MariaDB (real Docker)", () => {
  const tag = Math.random().toString(36).slice(2, 10);
  const project = `tugra_it${tag}`;
  const dbName = `tugra_db_it${tag}`;
  let work = "";
  let createdNet = false;
  const compose = (...a: string[]) => docker("compose", "-p", project, "-f", join(work, "compose.yml"), ...a);
  const attach = () => spawnSync("/bin/sh", ["-c", ["set -e", ...composeDbNetworkSteps({ dbNetwork: true }, project)].join("\n")], { encoding: "utf8", timeout: 120_000 });
  const exec = (svc: string, ...cmd: string[]) => compose("exec", "-T", svc, ...cmd);
  const ping = () => exec("app", "mariadb-admin", "ping", "-h", dbName, "-uroot", "-ppw", "--connect-timeout=2");

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "tugra-dbnet-"));
    mkdirSync(work, { recursive: true });
    writeFileSync(
      join(work, "compose.yml"),
      `services:\n  app:\n    image: ${IMAGE}\n    command: ["sleep", "3600"]\n  api:\n    image: ${IMAGE}\n    command: ["sleep", "3600"]\n`,
    );
    createdNet = docker("network", "inspect", "tugra-net").status !== 0;
    expect(docker("network", "create", "tugra-net").status === 0 || !createdNet).toBe(true);
    // the managed database, as the platform runs it: its own name, on the managed-DB network
    const run = docker("run", "-d", "--name", dbName, "--network", "tugra-net", "-e", "MARIADB_ROOT_PASSWORD=pw", IMAGE);
    expect(run.status).toBe(0);
    expect(compose("up", "-d").status).toBe(0);
  }, 240_000);

  afterAll(() => {
    if (!have) return;
    compose("down", "-v", "--remove-orphans");
    docker("rm", "-f", dbName);
    if (createdNet) docker("network", "rm", "tugra-net");
    if (work) rmSync(work, { recursive: true, force: true });
  }, 120_000);

  it("before the platform's step the stack cannot see the database (the bug)", () => {
    expect(ping().status).not.toBe(0);
  });

  it("after the step the stack's container talks to MariaDB over the managed-DB network", async () => {
    const r = attach();
    expect(r.status).toBe(0);
    let alive = false;
    for (let i = 0; i < 40 && !alive; i++) {
      const p = ping();
      alive = p.status === 0 && /alive/i.test(p.stdout);
      if (!alive) await new Promise((res) => setTimeout(res, 2000));
    }
    expect(alive).toBe(true);
  }, 120_000);

  it("every container of the stack is on it, and running the step again is no error", () => {
    expect(attach().status).toBe(0);
    const members = docker("network", "inspect", "-f", "{{range .Containers}}{{.Name}} {{end}}", "tugra-net").stdout;
    expect(members).toContain(`${project}-app-1`);
    expect(members).toContain(`${project}-api-1`);
  });

  it("no name the tenant chose is answered on the shared network: not a service name, only the container's own", () => {
    const own = docker("exec", dbName, "getent", "hosts", `${project}-api-1`);
    expect(own.status).toBe(0);
    const service = docker("exec", dbName, "getent", "hosts", "api");
    expect(service.status).not.toBe(0);
  });

  it("a redeploy that recreates the containers joins the network again", async () => {
    expect(compose("up", "-d", "--force-recreate").status).toBe(0);
    expect(ping().status).not.toBe(0); // the recreated container has lost the attachment until the step runs
    expect(attach().status).toBe(0);
    let alive = false;
    for (let i = 0; i < 20 && !alive; i++) {
      alive = ping().status === 0;
      if (!alive) await new Promise((res) => setTimeout(res, 1500));
    }
    expect(alive).toBe(true);
  }, 180_000);

  it("the same stack cannot take the proxy's name, linked or not", () => {
    expect(() => assertSafeCompose("services:\n  app:\n    image: mariadb:11\n    hostname: tugra-proxy\n")).toThrow(/reserved name/);
  });
});
