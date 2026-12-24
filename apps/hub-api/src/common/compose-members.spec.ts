import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubDumpCommand, hubPgPrelude } from "../hub-backup/hub-backup-script";
import { taskExecCommand } from "../scheduled-tasks/scheduled-task-runner.service";
import { composeMembersCmd } from "./compose-members";

// `docker ps` prints what the labels matched, newest first; the command decides which of them really are the stack's.
let d: string;
beforeEach(() => void (d = mkdtempSync(join(tmpdir(), "members-"))));
afterEach(() => rmSync(d, { recursive: true, force: true }));
const run = (cmd: string, names: string[]) => {
  writeFileSync(join(d, "docker"), `#!/bin/sh\necho "$*" >> ${d}/log\n[ "$1" = ps ] || { echo "RAN $*"; exit 0; }\nprintf '%s\\n' ${names.map((n) => `'id-${n} ${n}'`).join(" ")}\n`);
  chmodSync(join(d, "docker"), 0o755);
  const r = spawnSync("bash", ["-c", cmd], { encoding: "utf8", env: { ...process.env, PATH: `${d}:${process.env.PATH}` } });
  return { status: r.status, out: r.stdout.trim() };
};

describe("composeMembersCmd", () => {
  it("the hub's stack: its own containers, never an app's, a database's or a cluster task's", () => {
    const foreign = ["tugra_clx1", "tugra_db_x", "tugra_clx2.1.abc", "tugra_clx3-postgres-1", "tugra_x-probe-123-1766570000-x", "brave_curie", "my-postgres-1", "tugra-postgres-1x"];
    expect(run(composeMembersCmd("tugra", { service: "postgres" }), foreign).out).toBe("");
    // compose's name, the name while it is being recreated, and the `_` form of older installs
    const own = ["tugra-postgres-1", "0123abcdef45_tugra-postgres-1", "tugra_postgres_1"];
    expect(run(composeMembersCmd("tugra", { service: "postgres" }), [...foreign, ...own]).out.split("\n")).toEqual(own.map((n) => `id-${n}`));
    // the updater has a fixed name; older installs have compose's
    for (const n of ["tugra-updater", "0123abcdef45_tugra-updater", "tugra-tugra-updater-1"]) expect(run(composeMembersCmd("tugra", { service: "tugra-updater", all: true }), ["brave_curie", n]).out).toBe(`id-${n}`);
  });
  it("a short run of an app's or a database's image is never counted into an app's stack", () => {
    for (const p of ["tugra_abc", "tugra", "shop"]) expect(run(composeMembersCmd(p), ["tugra_x-probe-123-1766570000-x"]).out).toBe("");
    const src = join(__dirname, "..");
    // every `docker run` of an image that is not Tugra's own names its container
    for (const f of ["deploy/service-script.ts", "project-moves/pg-extensions-script.ts", "project-moves/db-move-preflight-other.ts", "backups/pitr-restore-script.ts", "backups/backup-script.ts"]) {
      const runs = readFileSync(join(src, f), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l)).join("\n").match(/docker run --rm(?! \$\{PROBE_NAME\})[^\n]{0,60}/g);
      expect([f, runs]).toEqual([f, null]);
    }
  });
  it("an app's stack: only its own prefix among the names Tugra gives, and any name it chose itself", () => {
    const names = ["tugra_other", "tugra_abcd-web-1", "tugra_abc-web-1", "tugra_abc_web_1", "my-web"];
    expect(run(composeMembersCmd("tugra_abc"), names).out.split("\n")).toEqual(["id-tugra_abc-web-1", "id-tugra_abc_web_1", "id-my-web"]);
    // an adopted stack keeps the project name it had
    expect(run(composeMembersCmd("shop", { all: true }), ["tugra_other", "shop-db-1"]).out).toBe("id-shop-db-1");
  });
  it("refuses a project or service that is not a plain name", () => {
    for (const bad of ["a b", "a'b", "", "A/", "a.*"]) expect(() => composeMembersCmd(bad)).toThrow();
    expect(() => composeMembersCmd("a", { service: "x;y" })).toThrow();
  });
});

describe("what runs inside a container found by its labels", () => {
  it("the hub's own backup dumps the hub's database, and stops when only an app's container claims to be it", () => {
    const target = { user: "tugra", db: "tugra", project: "tugra" };
    expect(run(hubDumpCommand(target), ["tugra_clx1", "tugra-postgres-1"]).out).toContain("RAN exec id-tugra-postgres-1 pg_dump");
    expect(run(hubPgPrelude("tugra"), ["tugra_clx1"]).status).toBe(3);
  });
  it("a stack's scheduled task runs in the stack, also while another container claims to be part of it", () => {
    const cmd = taskExecCommand({ id: "abc", source: "COMPOSE" }, { command: "date", container: "web" });
    expect(run(cmd, ["tugra_clx1", "tugra_abc-web-1"]).out).toContain("RAN exec id-tugra_abc-web-1 sh -c date");
    expect(run(cmd, ["tugra_clx1"]).status).toBe(125);
  });
});
