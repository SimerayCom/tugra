/**
 * The deploy hooks of a compose app linked to a managed MariaDB, on a REAL Docker daemon (the broken case: the pre-deploy hook is a migration
 * and runs in a one-off container BEFORE `up`, where the platform's attach step has not run yet, so the migration could not reach its database
 * and every deploy stopped there). Runs the very steps Tugra generates (composeHookPreSteps / composeDbNetworkSteps / composeHookPostSteps).
 * Skipped when there is no docker daemon, no `docker compose`, or the image is not already on the machine (never pulled by a test).
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeDbNetworkSteps } from "./compose-db-network";
import { composeHookDbNetworkOverride, composeHookPlan, composeHookPostSteps, composeHookPreSteps } from "./compose-hooks";
import type { AppSpec } from "./deploy-script";

const IMAGE = "mariadb:11";
const docker = (...a: string[]) => spawnSync("docker", a, { encoding: "utf8", timeout: 180_000 });
const have = docker("image", "inspect", IMAGE).status === 0 && docker("compose", "version").status === 0;
const d = have ? describe : describe.skip;

d("deploy hooks of a compose app linked to a managed MariaDB (real Docker)", () => {
  const tag = Math.random().toString(36).slice(2, 8);
  const id = `ithk${tag}`;
  const proj = `tugra_${id}`;
  const dbName = `tugra_db_${id}`;
  let work = "";
  let file = "";
  let createdNet = false;
  const sql = (q: string) => docker("exec", dbName, "mariadb", "-uroot", "-ppw", "-N", "-e", q);
  const sh = (lines: string[]) => spawnSync("/bin/sh", ["-c", ["set -e", ...lines].join("\n")], { encoding: "utf8", timeout: 240_000 });

  const composeYaml = (extra = "") =>
    `services:\n  app:\n    image: ${IMAGE}\n    pull_policy: never\n    command: ["sleep", "3600"]\n${extra}`;
  const migrate = "mariadb -h " + dbName + ' -uroot -ppw -e "create database if not exists m; create table if not exists m.t (i int); insert into m.t values (1)"';
  const appSpec = (over: Partial<AppSpec> = {}): AppSpec =>
    ({ id, source: "COMPOSE", composeFile: composeYaml(), env: {}, hostPort: null, containerPort: null, dbNetwork: true, composeHookService: "app", preDeployCommand: migrate, postDeployCommand: migrate.replace("(1)", "(2)"), ...over }) as AppSpec;

  const steps = (app: AppSpec, yaml: string, withAttach = true) => {
    const plan = composeHookPlan(app, yaml)!;
    const hookYaml = composeHookDbNetworkOverride(app, plan.service, yaml);
    const opts = { proj, files: `-f ${file} `, envArg: "", prefix: "", noCache: false, dbNet: hookYaml ? { yaml: hookYaml, file: join(work, "hook-db.yml") } : null };
    const up = `docker compose --progress plain -p ${proj} -f ${file} up -d`;
    return [
      ...composeHookPreSteps(app, plan, opts),
      up,
      ...(withAttach ? composeDbNetworkSteps(app, proj) : []),
      ...composeHookPostSteps(app, plan, opts),
    ];
  };

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "tugra-hk-"));
    file = join(work, "compose.yml");
    writeFileSync(file, composeYaml());
    createdNet = docker("network", "inspect", "tugra-net").status !== 0;
    docker("network", "create", "tugra-net");
    expect(docker("run", "-d", "--name", dbName, "--network", "tugra-net", "-e", "MARIADB_ROOT_PASSWORD=pw", IMAGE).status).toBe(0);
    for (let i = 0; i < 60; i++) {
      if (sql("select 1").status === 0) return;
      spawnSync("sleep", ["2"]);
    }
    throw new Error("the database did not come up");
  }, 240_000);
  afterAll(() => {
    if (!have) return;
    docker("compose", "-p", proj, "-f", file, "down", "-v", "--remove-orphans");
    docker("rm", "-f", dbName);
    if (createdNet) docker("network", "rm", "tugra-net");
    if (work) rmSync(work, { recursive: true, force: true });
  }, 120_000);

  it("the override is the hub's, never the tenant's: it adds the network and keeps what the service has", () => {
    const app = appSpec();
    expect(composeHookDbNetworkOverride(app, "app", composeYaml())).toBe('services:\n  "app":\n    networks:\n      - default\n      - tugra-net\nnetworks:\n  tugra-net:\n    external: true\n');
    // a service that names its own networks keeps them: only the DB network is added (the lists merge)
    const own = composeYaml("    networks: [back]\nnetworks:\n  back: {}\n");
    expect(composeHookDbNetworkOverride(app, "app", own)).toContain("      - tugra-net");
    expect(composeHookDbNetworkOverride(app, "app", own)).not.toContain("default");
    expect(composeHookDbNetworkOverride({ dbNetwork: false }, "app", composeYaml())).toBeNull();
    expect(composeHookDbNetworkOverride(app, "app", composeYaml("    network_mode: none\n"))).toBeNull();
  });

  it("without the hook's attachment the migration cannot reach the database (the bug)", () => {
    const app = appSpec({ postDeployCommand: undefined });
    const plan = composeHookPlan(app, composeYaml())!;
    const r = sh(composeHookPreSteps(app, plan, { proj, files: `-f ${file} `, envArg: "", prefix: "", noCache: false, dbNet: null }));
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("TUGRA_PREDEPLOY: failed");
  }, 240_000);

  it("a FIRST deploy: the pre-deploy hook writes to the database before `up`, the post-deploy hook after it", () => {
    const app = appSpec();
    const r = sh(steps(app, composeYaml()));
    expect(r.stderr + r.stdout).toContain("TUGRA_PREDEPLOY: ok");
    expect(r.stdout).toContain("TUGRA_POSTDEPLOY: ok");
    expect(sql("select i from m.t order by i").stdout.trim().split("\n")).toEqual(["1", "2"]);
  }, 300_000);

  it("a redeploy that recreates the containers works again; the hook's file is gone afterwards", () => {
    const app = appSpec();
    expect(sh([`docker compose -p ${proj} -f ${file} up -d --force-recreate`, ...steps(app, composeYaml())]).status).toBe(0);
    expect(spawnSync("test", ["-e", join(work, "hook-db.yml")]).status).not.toBe(0);
  }, 300_000);

  it("while it runs the hook answers only to its own container name on the shared network, never to the service name", async () => {
    const app = appSpec({ preDeployCommand: "sleep 12", postDeployCommand: undefined });
    const plan = composeHookPlan(app, composeYaml())!;
    const script = ["set -e", ...composeHookPreSteps(app, plan, { proj, files: `-f ${file} `, envArg: "", prefix: "", noCache: false, dbNet: { yaml: composeHookDbNetworkOverride(app, "app", composeYaml())!, file: join(work, "hook-db.yml") } })].join("\n");
    const child = spawn("/bin/sh", ["-c", script], { stdio: "ignore" });
    const hook = `tugra_${id}_hook`;
    let own = false;
    for (let i = 0; i < 30 && !own; i++) {
      await new Promise((r) => setTimeout(r, 400));
      own = docker("exec", dbName, "getent", "hosts", hook).status === 0;
    }
    expect(own).toBe(true);
    expect(docker("exec", dbName, "getent", "hosts", "app").status).not.toBe(0);
    await new Promise<void>((r) => child.on("exit", () => r()));
  }, 120_000);
});
