import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustedDotenv } from "./compose-env";
import { buildComposeGitRenderScript, buildComposeGitUpScript } from "./compose-git";
import { buildComposePreviewScript } from "./compose-preview";
import { parseProfiles, profiledServices, profileSteps } from "./compose-profiles";
import { buildComposeDownScript, buildComposeRestartScript, buildComposeStartScript, buildComposeStopScript, buildComposeUpScript, buildLogsScript } from "./compose-script";
import type { AppSpec } from "./deploy-script";

const YAML = [
  "services:",
  "  web:", "    image: nginx:1", "    restart: always",
  "  worker:", "    image: app:1", "    restart: always", "    profiles: [jobs, all]",
  "  tools:", "    image: app:1", "    restart: always", "    profiles: [debug]",
  "",
].join("\n");
const app = (over: Partial<AppSpec> = {}): AppSpec => ({ id: "abc", source: "COMPOSE", composeFile: YAML, env: {}, hostPort: null, containerPort: null, allowPrivilegedDockerOptions: true, ...over }) as AppSpec;
const git = (over: Partial<AppSpec> = {}): AppSpec => app({ composeFile: null, composePath: "docker-compose.yml", gitUrl: "https://github.com/u/r.git", gitBranch: "main", ...over } as Partial<AppSpec>);
/** The dotenv a deploy script writes to `path`. */
const dotenvOf = (script: string, path: string): string => {
  const m = new RegExp(`printf %s '([^']*)' \\| base64 -d > ${path.replaceAll(".", "\\.")}`).exec(script);
  if (!m) throw new Error("the script writes no dotenv there");
  return Buffer.from(m[1], "base64").toString("utf8");
};

describe("the value of COMPOSE_PROFILES", () => {
  it("is a comma separated list, as Compose reads it", () => {
    expect(parseProfiles(undefined)).toEqual([]);
    expect(parseProfiles(" , ")).toEqual([]);
    expect(parseProfiles("jobs, debug,jobs")).toEqual(["jobs", "debug"]);
    expect(parseProfiles("*")).toEqual(["*"]);
  });

  it.each(["a b", "$HOME", "${X}", "a\nCOMPOSE_FILE=/etc/x", "-x", "*a", "a;b", "a'b", "a=b", "#a", "ş", "x".repeat(64)])("is refused when a name is not one: %j", (v) => {
    expect(() => parseProfiles(`ok,${v}`)).toThrow(/is not a profile name/);
    expect(() => buildComposeUpScript(app({ env: { COMPOSE_PROFILES: v } }))).toThrow();
    expect(() => buildComposeGitRenderScript(git({ env: { COMPOSE_PROFILES: v } }))).toThrow();
  });

  it("is refused past fifty names", () => {
    expect(() => parseProfiles(Array.from({ length: 51 }, (_, i) => `p${i}`).join(","))).toThrow(/at most 50/);
  });
});

describe("the hub's dotenv", () => {
  it("lets the profiles through and no other COMPOSE_* or DOCKER_* setting, in any spelling", () => {
    const control = { COMPOSE_FILE: "/etc/x", COMPOSE_PROJECT_NAME: "tugra", COMPOSE_ENV_FILES: "/etc/shadow", COMPOSE_PATH_SEPARATOR: ",", COMPOSE_REMOVE_ORPHANS: "1", DOCKER_HOST: "tcp://x", compose_profiles: "x", COMPOSE_PROFILES_X: "x" };
    expect(trustedDotenv({ ...control, A: "1", COMPOSE_PROFILES: " jobs, debug " })).toEqual({ A: "1", COMPOSE_PROFILES: "jobs,debug" });
    expect(trustedDotenv({ ...control, A: "1", COMPOSE_PROFILES: "" })).toEqual({ A: "1" });
  });

  it("is the same for the render that is checked and the run, and for a stored file", () => {
    const env = { COMPOSE_PROFILES: "jobs", COMPOSE_FILE: "x" };
    const path = "/etc/tugra/compose-git/abc/.env";
    expect(dotenvOf(buildComposeGitRenderScript(git({ env })), path).trim()).toBe("COMPOSE_PROFILES=jobs");
    expect(dotenvOf(buildComposeGitUpScript(git({ env }), "a".repeat(64)), path).trim()).toBe("COMPOSE_PROFILES=jobs");
    expect(dotenvOf(buildComposeUpScript(app({ env })), "/etc/tugra/compose/abc/.env").trim()).toBe("COMPOSE_PROFILES=jobs");
  });

  it("gives the preview the profiles and no other variable", () => {
    for (const a of [app, git]) {
      const s = buildComposePreviewScript(a({ env: { COMPOSE_PROFILES: "jobs,debug", SECRET: "hunter2" } }));
      expect(s).toContain(`printf '%s\\n' 'COMPOSE_PROFILES=jobs,debug' > "$PV/env"`);
      expect(s).not.toContain("hunter2");
      expect(buildComposePreviewScript(a())).toContain(`: > "$PV/env"`);
    }
  });
});

describe("a service behind a profile is judged like any other", () => {
  it.each([[undefined], ["debug"], ["other"]])("a stored file that breaks the policy is refused with COMPOSE_PROFILES=%s", (on) => {
    const bad = YAML.replace("    profiles: [debug]", "    profiles: [debug]\n    privileged: true");
    expect(() => buildComposeUpScript(app({ composeFile: bad, env: on ? { COMPOSE_PROFILES: on } : {} }))).toThrow(/privileged/);
  });
});

it("an app may not mount the files its profiles are kept in", () => {
  for (const f of ["./.profiles", "./.profiled", "/etc/tugra/compose/abc/.profiles", "/etc/tugra/compose/abc/.profiled"]) expect(() => buildComposeUpScript(app({ composeFile: YAML.replace("    image: nginx:1", `    image: nginx:1\n    volumes: ["${f}:/x"]`) }))).toThrow(/managed files|sensitive host path/);
});

describe("lifecycle commands", () => {
  it("reach the services of every profile when they end something or read logs, and follow the deployed ones when they start", () => {
    for (const a of [app(), git()]) {
      for (const s of [buildComposeStopScript(a), buildLogsScript(a), buildComposeDownScript(a, { volumes: true }), buildComposeDownScript(a, { volumes: true, keepVolumeNames: ["kept"] })]) {
        for (const line of s.split("\n").filter((l) => l.includes("docker compose "))) for (const cmd of line.split(";").filter((c) => c.includes("docker compose "))) expect(cmd).toContain(`--env-file "$TUGRA_ENVF" --profile '*' `);
      }
    }
    for (const build of [buildComposeStartScript, buildComposeRestartScript]) {
      // a stored file has every service: only those of the last successful deploy; a repository's rendered one has just those
      expect(build(app())).not.toContain("--profile");
      expect(build(app())).toContain('--env-file "$TUGRA_ENVF" --env-file "$TUGRA_PROF" ');
      expect(build(git())).toContain(`--env-file "$TUGRA_ENVF" --profile '*' `);
    }
  });
});

describe("profiles that are off", () => {
  it("are told from the file", () => {
    expect(profiledServices(YAML, [])).toEqual({ on: [], off: ["worker", "tools"] });
    expect(profiledServices(YAML, ["all"])).toEqual({ on: ["worker"], off: ["tools"] });
    expect(profiledServices(YAML, ["*"])).toEqual({ on: ["worker", "tools"], off: [] });
    expect(profiledServices("services:\n  a:\n    image: x\n    profiles: []\n", [])).toEqual({ on: [], off: [] });
    expect(profiledServices("not: [valid", ["x"])).toEqual({ on: [], off: [] });
  });

  it("add nothing to the deploy of a stack without profiles", () => {
    const plain = YAML.replace(/ {4}profiles:.*\n/g, "");
    expect(profileSteps({ project: "tugra_abc", dir: "/d", compose: plain, profiles: ["jobs"] })).toEqual({ first: [], before: [], publish: [] });
    expect(buildComposeUpScript(app({ composeFile: plain }))).not.toContain(".profile");
  });

  describe("run for real with a stand-in for docker", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "tugra-prof-"));
      mkdirSync(join(dir, "bin"));
      // `ps` lists the containers in the file `running` (their id is the service), `inspect` names the service, `rm` takes one off
      writeFileSync(join(dir, "bin", "docker"), `#!/bin/bash\ncase "$1" in ps) while read -r s; do echo "$s tugra_abc-$s-1"; done < "${dir}/running";; inspect) [ ! -e "${dir}/stuck" ] || [ "$2" = -f ] || exit 0; [ "$2" = -f ] && echo "\${@: -1}" || exit 1;; rm) echo "$*" >> "${dir}/log"; [ ! -e "${dir}/stuck" ];; *) echo "$*" >> "${dir}/log";; esac\n`);
      chmodSync(join(dir, "bin", "docker"), 0o755);
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const deploy = (profiles: string[], running: string[], upFails = false) => {
      writeFileSync(join(dir, "running"), running.map((r) => `${r}\n`).join(""));
      rmSync(join(dir, "log"), { force: true });
      const s = profileSteps({ project: "tugra_abc", dir, compose: YAML, profiles });
      const r = spawnSync("/bin/bash", ["-c", ["set -e", ...s.first, ...s.before, `echo up >> ${dir}/log`, ...(upFails ? ["false"] : []), ...s.publish, "echo END"].join("\n")], { env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin` }, encoding: "utf8" });
      return { ok: r.stdout.trimEnd().endsWith("END"), out: r.stdout, log: existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : [] };
    };
    const note = () => (existsSync(join(dir, ".profiled")) ? readFileSync(join(dir, ".profiled"), "utf8").trim().split("\n") : null);

    const published = () => readFileSync(join(dir, ".profiles"), "utf8").trim();

    it("stops and removes what an earlier deploy turned on, once its profile is off, before the new ones start", () => {
      expect(deploy(["jobs", "debug"], ["web", "worker", "tools"])).toMatchObject({ ok: true, log: ["up"] });
      expect(note()).toEqual(["worker", "tools"]);
      const r = deploy(["jobs"], ["web", "worker", "tools"]);
      expect(r).toMatchObject({ ok: true, log: ["stop tools", "rm -f tools", "up"] });
      expect(r.out).toContain("the profile of service tools is off now");
      expect(deploy([], ["web", "worker"]).log).toEqual(["stop worker", "rm -f worker", "up"]);
      expect(note()).toBeNull();
    });

    it("never touches a container no deploy turned on by profile", () => {
      expect(deploy([], ["web", "worker", "tools"])).toMatchObject({ ok: true, log: ["up"] });
      expect(deploy(["jobs"], ["web", "worker", "tools"])).toMatchObject({ ok: true, log: ["up"] });
    });

    it("remembers what a deploy that failed half way may have started", () => {
      deploy(["jobs"], ["web", "worker"]);
      expect(deploy(["debug"], ["web", "worker", "tools"], true)).toMatchObject({ ok: false, log: ["stop worker", "rm -f worker", "up"] });
      expect(deploy([], ["web", "worker", "tools"]).log).toEqual(["stop worker", "rm -f worker", "stop tools", "rm -f tools", "up"]);
    });

    it("publishes the profiles of a deploy that succeeded, never those of one that failed", () => {
      deploy(["debug"], ["web"], true);
      expect(published()).toBe("COMPOSE_PROFILES=");
      deploy(["jobs", "debug"], ["web"]);
      expect(published()).toBe("COMPOSE_PROFILES=jobs,debug");
      deploy([], ["web", "worker", "tools"], true);
      expect(published()).toBe("COMPOSE_PROFILES=jobs,debug");
    });

    it("stops the deploy, and says so, when a container cannot be removed", () => {
      deploy(["jobs"], ["web", "worker"]);
      writeFileSync(join(dir, "stuck"), "");
      const r = deploy([], ["web", "worker"]);
      expect(r).toMatchObject({ ok: false, log: ["stop worker", "rm -f worker"] });
      expect(r.out).toContain("the container of service worker could not be removed");
      expect(note()).toEqual(["worker"]);
    });
  });
});
