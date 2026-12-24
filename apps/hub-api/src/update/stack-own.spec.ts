/** The scripts of a server tell the stack's own containers from an app's whose image carries the stack's labels (real bash, docker is a PATH shim). */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LIB = join(__dirname, "../../../../scripts/lib/snapshot.sh");
// NAMES: "id=name ..." of what `compose ps -q` lists, in that order
const SHIM = `#!/bin/bash
echo "$*" >> "$LOG"
case "$1 $2" in
  "compose ps") for n in $NAMES; do echo "\${n%%=*}"; done;;
  "compose exec") cat; echo by-compose;;
  "exec -i") cat; echo "in $3";;
  inspect*) for n in $NAMES; do [ "\${n%%=*}" = "\${@: -1}" ] && [ -n "\${n#*=}" ] && echo "\${n#*=}"; done;;
esac
exit 0
`;

describe("the stack's own container", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-own-"));
    writeFileSync(join(dir, "docker"), SHIM);
    chmodSync(join(dir, "docker"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (cmd: string, NAMES: string, env: Record<string, string> = {}) => {
    writeFileSync(join(dir, "log"), "");
    const script = `set -euo pipefail; log() { echo "log: $*"; }; compose() { docker compose "$@"; }; . "${LIB}"; ${cmd}`;
    const r = spawnSync("bash", ["-c", script], { input: "stdin\n", encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, LOG: join(dir, "log"), NAMES, ...env } });
    return { status: r.status, out: r.stdout.trim().split("\n").filter(Boolean), err: r.stderr, log: readFileSync(join(dir, "log"), "utf8") };
  };
  const own = (svc: string, names: string) => run(`compose ps -q ${svc} | stack_own ${svc}`, names).out;

  it("keeps the names compose gives, and drops an app's", () => {
    for (const [svc, name] of [["postgres", "/tugra-postgres-1"], ["postgres", "/tugra_postgres_1"], ["hub-api", "/0a1b2c_tugra-hub-api-1"], ["tugra-updater", "/tugra-updater"], ["agent", "/tugra-agent-1"], ["web", "/my-hub-web-2"], ["web", ""]])
      expect([name, own(svc, `a=${name}`)]).toEqual([name, ["a"]]);
    for (const name of ["/tugra_cm1x2y3z", "/tugra_db_cm1x2y3z", "/tugra_cm1x2y3z.1.abc", "/tugra-postgres-1x", "/tugra-redis-1"]) expect([name, own("postgres", `a=${name}`)]).toEqual([name, []]);
    expect(own("postgres", "x=/tugra_cm1 a=/tugra-postgres-1")).toEqual(["a"]);
  });

  it("a command goes through compose as before when only the stack's containers are listed", () => {
    for (const names of ["a=/tugra-postgres-1", "a=", ""]) {
      const r = run("stack_exec postgres psql -c x", names);
      expect(r.out).toEqual(["stdin", "by-compose"]);
      expect(r.log).toContain("compose exec -T postgres psql -c x");
    }
    expect(run("stack_exec postgres psql", "x=/tugra_cm1", { DRY: "1" }).status).not.toBe(0); // only the updater's own switch
    expect(run("stack_exec postgres psql", "x=/tugra_cm1", { TUGRA_SNAPSHOT_DRY: "1" }).log).toBe("compose exec -T postgres psql\n");
  });

  it("with an app's container in the list it goes to the stack's own, with its input; without one it fails and runs nothing", () => {
    const r = run("stack_exec postgres pg_restore -l", "x=/tugra_cm1 a=/tugra-postgres-1");
    expect(r.out).toEqual(["stdin", "in a"]);
    expect(r.log).toContain("exec -i a pg_restore -l");
    const none = run("stack_exec postgres pg_dump", "x=/tugra_cm1");
    expect(none.status).not.toBe(0);
    expect(none.log).not.toMatch(/exec/);
    expect(none.err).toContain("the postgres container of this stack is not running");
  });

  it("no script picks a container of the stack by its labels alone", () => {
    for (const f of ["update.sh", "install.sh", "hub-migrate.sh", "lib/images.sh", "lib/snapshot.sh"]) {
      const bad = readFileSync(join(LIB, "../..", f), "utf8").split("\n").filter((l) => /compose .*\bps -a?q /.test(l) && !/^\s*#/.test(l) && !/stack_own|all="\$\(compose ps/.test(l));
      expect([f, bad]).toEqual([f, []]);
      const exec = readFileSync(join(LIB, "../..", f), "utf8").split("\n").filter((l) => /compose exec -T/.test(l) && !/^\s*#/.test(l));
      // stack_exec itself, its stand-in without the lib folder, and the two lines a dry run prints
      expect([f, exec.filter((l) => !/"\$svc" "\$@"|exec -T "\$@"|^ {4}compose exec -T postgres pg_(dump|restore)/.test(l))]).toEqual([f, []]);
    }
  });
});
