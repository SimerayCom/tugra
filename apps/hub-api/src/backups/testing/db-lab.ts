/**
 * "Database lab": the REAL scripts of the dump / restore builders run by bash against a fake `docker` and fake engine clients, one
 * directory tree per run. There is no docker in CI, so this is what proves the glue (ordering, quoting, what reaches a command line,
 * exit codes). The fakes log every call so a test can assert what a script did and what it never showed.
 *
 * `docker exec` runs its command locally with the container's own environment (the root passwords the images read); every other docker
 * subcommand is a file in `docker.d/` the test writes (exit 0 when there is none).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DOCKER = `#!/bin/bash
echo "$*" >> "$LAB/docker.log"
sub="$1"; shift
if [ -x "$LAB/docker.d/$sub" ]; then exec "$LAB/docker.d/$sub" "$@"; fi
case "$sub" in
  exec)
    envs=()
    while [ $# -gt 0 ]; do
      case "$1" in
        -i|-t|-it) shift ;;
        -e) if [[ "$2" == *=* ]]; then envs+=("$2"); fi; shift 2 ;;
        -u|-w) shift 2 ;;
        *) break ;;
      esac
    done
    ctr="$1"; shift
    args=()
    for a in "$@"; do args+=("\${a//\\/data\\//$LAB/data/}"); done
    exec env "\${envs[@]}" TUGRA_CTR="$ctr" MYSQL_ROOT_PASSWORD=rootpw MARIADB_ROOT_PASSWORD=rootpw PATH="$LAB/bin:$PATH" "\${args[@]}" ;;
esac
exit 0
`;

export interface Lab {
  dir: string;
  /** Write an executable into the fake PATH (`bin/`). */
  bin(name: string, body: string): void;
  /** Write a docker subcommand handler (`docker.d/<sub>`). */
  docker(sub: string, body: string): void;
  write(rel: string, content: string | Buffer): void;
  read(rel: string): string;
  exists(rel: string): boolean;
  /** Run a script (stdin of bash); the LOCAL backup directory is redirected into the lab. */
  run(script: string, env?: Record<string, string>): { status: number | null; stdout: string; stderr: string };
  /** Every `docker …` call made so far, one line each. */
  dockerCalls(): string;
  cleanup(): void;
}

/**
 * A hub script with every host path it writes to moved into the lab's own directory. The scripts use fixed names under /tmp (one restore per
 * container on a real host), and jest runs spec files side by side: two labs with a container of the same name would delete each other's files.
 */
export const intoLab = (script: string, dir: string): string =>
  script.replaceAll("/etc/tugra/backups", join(dir, "backups")).replaceAll("/tmp/tugra-xfer.", join(dir, "xfer.")).replaceAll("/tmp/tugra_db_", join(dir, "tugra_db_"));

export function makeLab(): Lab {
  const dir = mkdtempSync(join(tmpdir(), "dblab-"));
  for (const d of ["bin", "docker.d", "backups"]) mkdirSync(join(dir, d), { recursive: true });
  const bin = (name: string, body: string) => {
    writeFileSync(join(dir, "bin", name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(dir, "bin", name), 0o755);
  };
  writeFileSync(join(dir, "bin", "docker"), DOCKER);
  chmodSync(join(dir, "bin", "docker"), 0o755);
  // the scripts run on Linux hosts (GNU stat / find -printf); the lab may run on a Mac
  bin("stat", `if [ "$1" = "-c" ] && [ "$2" = "%s" ]; then wc -c < "$3" | tr -d ' '; else exec /usr/bin/stat "$@"; fi`);
  bin("find", `case "$*" in *-printf*) /usr/bin/find "$1" -type f -exec wc -c {} + | grep -v ' total$' | awk '{print $1}' ;; *) exec /usr/bin/find "$@" ;; esac`);
  return {
    dir,
    bin,
    docker: (sub, body) => {
      writeFileSync(join(dir, "docker.d", sub), `#!/bin/bash\n${body}\n`);
      chmodSync(join(dir, "docker.d", sub), 0o755);
    },
    write: (rel, content) => {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), content);
    },
    read: (rel) => readFileSync(join(dir, rel), "utf8"),
    exists: (rel) => existsSync(join(dir, rel)),
    run: (script, env = {}) => {
      const r = spawnSync("bash", ["-s"], {
        input: intoLab(script, dir),
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, LAB: dir, PATH: `${join(dir, "bin")}:${process.env.PATH}`, ...env },
      });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    },
    dockerCalls: () => (existsSync(join(dir, "docker.log")) ? readFileSync(join(dir, "docker.log"), "utf8") : ""),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
