import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    expect(profileSteps({ project: "tugra_abc", dir: "/d", compose: plain, profiles: ["jobs"] })).toEqual({ first: [], before: [], publish: [], done: [] });
    expect(buildComposeUpScript(app({ composeFile: plain }))).not.toContain(".profile");
  });

  describe("run for real with a stand-in for docker", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "tugra-prof-"));
      mkdirSync(join(dir, "bin"));
      mkdirSync(join(dir, "c"));
      // One folder per container, its id is the service: `name` and `running` say the rest. With `stuck` nothing can be stopped or removed.
      writeFileSync(
        join(dir, "bin", "docker"),
        [
          "#!/bin/bash",
          `C="${dir}/c"; L="${dir}/log"; last="\${@: -1}"`,
          '[ "$1" = ps ] || [ "$1" = inspect ] || echo "$*" >> "$L"',
          'case "$1" in',
          '  ps) for d in "$C"/*/; do [ -d "$d" ] && echo "$(basename "$d") $(cat "$d/name")"; done; exit 0;;',
          '  inspect) [ -d "$C/$last" ] || exit 1; case "$3" in *Name*) echo "/$(cat "$C/$last/name")";; *Running*) cat "$C/$last/running";; *) echo "$last";; esac;;',
          `  stop) [ ! -e "${dir}/stuck" ] && [ -d "$C/$2" ] && echo false > "$C/$2/running";;`,
          '  start) [ -d "$C/$2" ] && echo true > "$C/$2/running";;',
          '  rename) [ -d "$C/$2" ] && ! grep -Fxq -- "$3" "$C"/*/name && echo "$3" > "$C/$2/name";;',
          `  rm) [ ! -e "${dir}/stuck" ] && rm -r "$C/$last";;`,
          "esac",
          "",
        ].join("\n"),
      );
      chmodSync(join(dir, "bin", "docker"), 0o755);
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const put = (id: string, name = `tugra_abc-${id}-1`, running = true) => {
      mkdirSync(join(dir, "c", id), { recursive: true });
      writeFileSync(join(dir, "c", id, "name"), `${name}\n`);
      writeFileSync(join(dir, "c", id, "running"), `${running}\n`);
    };
    const read = (id: string, f: string) => readFileSync(join(dir, "c", id, f), "utf8").trim();
    /** Every container there is: its name, and whether it runs. */
    const now = () => Object.fromEntries(readdirSync(join(dir, "c")).sort().map((id) => [id, `${read(id, "name")} ${read(id, "running") === "true" ? "up" : "down"}`]));
    const up = (...ids: string[]) => Object.fromEntries([...ids].sort().map((id) => [id, `tugra_abc-${id}-1 up`]));
    /** `during`: shell lines that stand for `up` and what follows it. */
    const deploy = (profiles: string[], during = ":") => {
      rmSync(join(dir, "log"), { force: true });
      const s = profileSteps({ project: "tugra_abc", dir, compose: YAML, profiles });
      const r = spawnSync("/bin/sh", ["-c", ["set -e", ...s.first, ...s.before, `echo up >> ${dir}/log`, during, ...s.publish, ...s.done, "echo END"].join("\n")], { env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin` }, encoding: "utf8" });
      return { ok: r.status === 0 && r.stdout.trimEnd().endsWith("END"), out: `${r.stdout}${r.stderr}`, log: existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : [] };
    };
    const note = () => (existsSync(join(dir, ".profiled")) ? readFileSync(join(dir, ".profiled"), "utf8").trim().split("\n") : null);
    const published = () => readFileSync(join(dir, ".profiles"), "utf8").trim();

    it("takes what an earlier deploy turned on out of the way once its profile is off, and removes it after the new ones run", () => {
      for (const id of ["web", "worker", "tools"]) put(id);
      expect(deploy(["jobs", "debug"])).toMatchObject({ ok: true, log: ["up"] });
      expect(note()).toEqual(["worker", "tools"]);
      const r = deploy(["jobs"]);
      expect(r).toMatchObject({ ok: true, log: ["stop tools", "rename tools tugra_abc-tools-1.tugra-off", "up", "rm -f tools"] });
      expect(r.out).toContain("the profile of service tools is off now");
      expect(now()).toEqual(up("web", "worker"));
      expect(deploy([]).ok).toBe(true);
      expect(now()).toEqual(up("web"));
      expect(note()).toBeNull();
    });

    it("frees the name for a replacement that has the same one", () => {
      put("worker", "same");
      deploy(["jobs"]);
      expect(deploy(["debug"], `if grep -Fxq same ${dir}/c/*/name; then exit 1; fi`)).toMatchObject({ ok: true });
      expect(now()).toEqual({});
    });

    it("never touches a container no deploy turned on by profile", () => {
      for (const id of ["web", "worker", "tools"]) put(id);
      expect(deploy([])).toMatchObject({ ok: true, log: ["up"] });
      expect(deploy(["jobs"])).toMatchObject({ ok: true, log: ["up"] });
      expect(now()).toEqual(up("web", "worker", "tools"));
    });

    it.each([["the start of the new ones", "false"], ["a step that ends the script itself", "exit 3"]])("gives the containers back as they were when %s fails", (_, during) => {
      put("web");
      put("worker");
      put("tools", undefined, false);
      deploy(["jobs", "debug"]);
      const r = deploy([], during);
      expect(r.ok).toBe(false);
      expect(now()).toEqual({ ...up("web", "worker"), tools: "tugra_abc-tools-1 down" }); // it did not run before either
      expect(r.log.filter((l) => l.startsWith("rm"))).toEqual([]);
      expect(note()).toEqual(["worker", "tools"]);
      expect(published()).toBe("COMPOSE_PROFILES=jobs,debug");
    });

    it("remembers what a deploy that failed half way may have started", () => {
      put("worker");
      deploy(["jobs"]);
      expect(deploy(["debug"], "false").ok).toBe(false);
      put("tools"); // the failed deploy had started it
      expect(deploy([]).ok).toBe(true);
      expect(now()).toEqual({});
    });

    it("finishes what a deploy that was killed left aside", () => {
      for (const id of ["worker", "tools"]) put(id);
      deploy(["jobs", "debug"]);
      for (const id of ["worker", "tools"]) put(id, `tugra_abc-${id}-1.tugra-off`, false);
      const r = deploy(["jobs"]);
      expect(r).toMatchObject({ ok: true });
      expect(now()).toEqual({ worker: "tugra_abc-worker-1 down" }); // back under its name, `up` starts it; the other one is gone
    });

    it("publishes the profiles of a deploy that succeeded, never those of one that failed", () => {
      deploy(["debug"], "false");
      expect(published()).toBe("COMPOSE_PROFILES=");
      deploy(["jobs", "debug"]);
      expect(published()).toBe("COMPOSE_PROFILES=jobs,debug");
      deploy([], "false");
      expect(published()).toBe("COMPOSE_PROFILES=jobs,debug");
    });

    it("stops the deploy, and says so, when a container cannot be stopped", () => {
      put("worker");
      deploy(["jobs"]);
      writeFileSync(join(dir, "stuck"), "");
      const r = deploy([]);
      expect(r.ok).toBe(false);
      expect(r.log).not.toContain("up");
      expect(r.out).toContain("the container of service worker could not be stopped");
      expect(now()).toEqual(up("worker"));
      expect(note()).toEqual(["worker"]);
    });

    it("tries again at the next deploy when the old container could not be removed", () => {
      put("worker");
      deploy(["jobs"]);
      const r = deploy([], `touch ${dir}/stuck`);
      expect(r).toMatchObject({ ok: true });
      expect(r.out).toContain("the next deploy tries again");
      expect(note()).toEqual(["worker"]);
      rmSync(join(dir, "stuck"));
      expect(deploy([]).ok).toBe(true);
      expect(now()).toEqual({});
      expect(note()).toBeNull();
    });
  });

  it("leave the removal for the very end of the deploy, after the new file is in place", () => {
    const s = buildComposeUpScript(app({ env: { COMPOSE_PROFILES: "jobs" } }));
    expect(s.indexOf("TUGRA_GONE=$TUGRA_ASIDE")).toBeGreaterThan(s.indexOf("mv -f '/etc/tugra/compose/abc/docker-compose.next.yml'"));
    expect(s.indexOf("up -d --pull never")).toBeGreaterThan(s.indexOf("tugra_profiles_back()"));
  });
});

it("a repository's stack that cannot be rendered says so instead of ending without a word", () => {
  for (const s of [buildComposeGitRenderScript(git()), buildComposeGitUpScript(git(), "a".repeat(64))]) {
    const line = s.split("\n").find((l) => l.includes("TUGRA_RENDERED=$("))!;
    const r = spawnSync("/bin/sh", ["-c", ["set -e", "docker() { return 125; }", line.replace(/env -i.*?docker run/s, "docker run"), s.split("\n").find((l) => l.startsWith('[ -n "$TUGRA_RENDERED" ]')) ?? ":"].join("\n")], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("docker compose could not render");
  }
});
