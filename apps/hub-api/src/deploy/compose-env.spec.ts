import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildComposeGitRenderScript, buildComposeGitUpScript, parseRenderedCompose } from "./compose-git";
import { composeHookPlan } from "./compose-hooks";
import { buildComposePreviewScript } from "./compose-preview";
import {
  buildComposeDownScript,
  buildComposeRestartScript,
  buildComposeStartScript,
  buildComposeStopScript,
  buildComposeUpScript,
  buildLogsScript,
} from "./compose-script";
import { composeEnv } from "./compose-env";
import type { AppSpec } from "./deploy-script";

// Every `docker compose` the hub generates runs under `env -i`: the agent's own environment (enrollment token, hub pin,
// cloud credentials...) must never reach compose, which would interpolate it into a tenant's container. REAL bash, a fake
// `docker` that records the environment each compose call saw, and a fake `git`.

const AGENT_SECRETS = {
  TUGRA_TOKEN: "enroll-token-SECRET",
  TUGRA_HUB: "wss://hub.example/agent",
  TUGRA_AGENT_IMAGE: "ghcr.io/x/agent:1",
  AWS_SECRET_ACCESS_KEY: "aws-SECRET",
  GITHUB_TOKEN: "ghp_SECRET",
};
// (the agent's own image name is legitimately an argument of the isolated render; it is not a secret, only a variable that must stay out of the environment)
const SECRET_VALUES = Object.entries(AGENT_SECRETS).filter(([k]) => k !== "TUGRA_AGENT_IMAGE").map(([, v]) => v);

let tmp: string;
let bin: string;
let fixture: string;
const RENDERED = "name: tugra_abc\\nservices:\\n  web:\\n    image: nginx\\n";

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tugra-cenv-"));
  bin = join(tmp, "bin");
  fixture = join(tmp, "fixture");
  mkdirSync(bin);
  mkdirSync(fixture);
  const sh = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  sh("git", `if [ "$1" = clone ]; then dest="\${@: -1}"; cp -R -P "${fixture}/." "$dest"; exit 0; fi\necho deadbeefdeadbeefdeadbeefdeadbeefdeadbeef`);
  sh("sha256sum", `exec shasum -a 256 "$@"`);
  // one record per compose call: the argv line, then every variable the process saw (sorted), then a separator
  sh(
    "docker",
    [
      // `docker run ... compose config` is the isolated render (a throwaway container); `docker compose ...` the rest
      `if [ "$1" = compose ] || { [ "$1" = run ] && case " $* " in *" compose "*) true;; *) false;; esac; }; then`,
      `  { echo "CALL $*"; env | sort; echo "ENDCALL"; } >> "${tmp}/compose.log"`,
      `  case " $* " in *" config --help "*) echo "      --no-interpolate";; *" config "*) printf '%b' "${RENDERED}";; *" ps -q "*) echo cid123;; esac`,
      `fi`,
      // the post-deploy hook waits for the container to be running and healthy
      `if [ "$1" = inspect ]; then echo "true healthy"; fi`,
      `exit 0`,
    ].join("\n"),
  );
  writeFileSync(join(fixture, "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

interface Call {
  argv: string;
  env: Record<string, string>;
}
function calls(): Call[] {
  const f = join(tmp, "compose.log");
  if (!existsSync(f)) return [];
  const out: Call[] = [];
  let cur: Call | null = null;
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (line.startsWith("CALL ")) cur = { argv: line.slice(5), env: {} };
    else if (line === "ENDCALL") {
      if (cur) out.push(cur);
      cur = null;
    } else if (cur) {
      const i = line.indexOf("=");
      if (i > 0) cur.env[line.slice(0, i)] = line.slice(i + 1);
    }
  }
  return out;
}

function run(script: string, extraEnv: Record<string, string> = {}) {
  const s = script.replaceAll("/etc/tugra", join(tmp, "etc-tugra"));
  return spawnSync("/bin/bash", ["-c", s], {
    env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: tmp, ...AGENT_SECRETS, ...extraEnv },
    encoding: "utf8",
  });
}

function expectScrubbed(c: Call[]) {
  expect(c.length).toBeGreaterThan(0);
  for (const call of c) {
    for (const [k, v] of Object.entries(call.env)) {
      expect(`${call.argv} :: ${k}=${v}`).not.toMatch(new RegExp(SECRET_VALUES.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")));
    }
    for (const k of Object.keys(AGENT_SECRETS)) expect(call.env[k]).toBeUndefined();
    expect(call.env.PATH).toBeDefined(); // compose still finds its plugin
  }
}

const base: AppSpec = {
  id: "abc",
  source: "COMPOSE",
  composeFile: "services:\n  web:\n    image: nginx\n    restart: always\n  api:\n    image: app:1\n    restart: always\n",
  env: { PLAIN: "p", PEM_KEY: "l1\nl2\n", PW: "a$b" },
  envMeta: { PEM_KEY: { multiline: true }, PW: { literal: true } },
  hostPort: null,
  containerPort: null,
};
const hooked: AppSpec = { ...base, composeHookService: "api", preDeployCommand: "npm run migrate", postDeployCommand: "npm run warm" };

describe("every compose invocation runs without the agent's environment", () => {
  it("up (pasted compose), its trailing ps and BOTH hooks", () => {
    const r = run(buildComposeUpScript(hooked), { DOCKER_HOST: "unix:///var/run/docker.sock" });
    expect(r.status).toBe(0);
    const c = calls();
    const subs = c.map((x) => x.argv);
    for (const sub of [" config --images", " run --rm", " up -d", " ps -q", " exec -T"]) expect(subs.some((a) => a.includes(sub))).toBe(true);
    expectScrubbed(c);
    // the app's own multiline / literal variables DO reach compose (that is how they are transported)
    const up = c.find((x) => x.argv.includes(" up -d"))!;
    expect(up.env.PEM_KEY).toContain("l1");
    expect(up.env.PW).toBe("a$b");
    // docker client settings that are paths / switches survive
    expect(up.env.DOCKER_HOST).toBe("unix:///var/run/docker.sock");
  });

  // A validated artifact on the agent: the active file plus the marker holding its sha256 (what a successful deploy leaves).
  const publishValidated = () => {
    const d = join(tmp, "etc-tugra", "compose", "abc");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "docker-compose.yml"), "services:\n  web:\n    image: nginx\n");
    const sum = spawnSync("shasum", ["-a", "256", join(d, "docker-compose.yml")], { encoding: "utf8" }).stdout.split(" ")[0];
    writeFileSync(join(d, ".validated"), sum);
  };

  it("down, stop, start, restart and logs", () => {
    for (const script of [buildComposeDownScript(base, { volumes: true }), buildComposeStopScript(base), buildComposeStartScript(base), buildComposeRestartScript(base), buildLogsScript(base, 50)]) {
      publishValidated(); // (`down` removes the app's folder, artifact included)
      rmSync(join(tmp, "compose.log"), { force: true });
      expect(run(script).status).toBe(0);
      const c = calls();
      expectScrubbed(c);
      expect(c.some((x) => x.env.PW === "a$b")).toBe(true); // the app's own variables still travel
    }
  });

  it("a plain app (no multiline variables) is scrubbed too", () => {
    const plain: AppSpec = { ...base, env: { A: "1" }, envMeta: {} };
    for (const script of [buildComposeUpScript(plain), buildComposeDownScript(plain), buildComposeStopScript(plain)]) {
      publishValidated();
      rmSync(join(tmp, "compose.log"), { force: true });
      expect(run(script).status).toBe(0);
      expectScrubbed(calls());
    }
  });

  it("a private-registry deploy still sees its isolated DOCKER_CONFIG (and nothing else of the agent)", () => {
    const withReg = buildComposeUpScript({ ...base, registryAuth: { url: "ghcr.io", user: "bot", token: "tok" } });
    expect(run(withReg).status).toBe(0);
    const c = calls();
    expectScrubbed(c);
    const up = c.find((x) => x.argv.includes(" up -d"))!;
    expect(up.env.DOCKER_CONFIG).toBeDefined();
  });

  describe("git compose (render, up, ps and hooks)", () => {
    const git: AppSpec = { ...base, composeFile: null, composePath: "docker-compose.yml", gitUrl: "https://github.com/u/r.git", gitBranch: "main" };

    it("the render and the sha-locked up are scrubbed; the app's own variables still reach them", () => {
      const rr = run(buildComposeGitRenderScript(git));
      expect(rr.status).toBe(0);
      const rendered = parseRenderedCompose(rr.stdout)!;
      expectScrubbed(calls());
      rmSync(join(tmp, "compose.log"), { force: true });
      const hooks = composeHookPlan({ ...git, composeHookService: "web", preDeployCommand: "x", postDeployCommand: "y" }, rendered.compose);
      const ur = run(buildComposeGitUpScript({ ...git, composeHookService: "web", preDeployCommand: "x", postDeployCommand: "y" }, rendered.sha, false, hooks, rendered.compose));
      expect(ur.status).toBe(0);
      const c = calls();
      expect(c.some((x) => x.argv.includes(" up -d"))).toBe(true);
      expectScrubbed(c);
      expect(c.every((x) => x.env.PW === "a$b")).toBe(true);
    });

    it("the git preview and a stored preview are scrubbed", () => {
      for (const a of [git, { ...base, composeFile: "services:\n  web:\n    image: nginx\n" }]) {
        rmSync(join(tmp, "compose.log"), { force: true });
        expect(run(buildComposePreviewScript(a)).status).toBe(0);
        expectScrubbed(calls());
      }
    });
  });
});

describe("no compose invocation escapes the wrapper", () => {
  const bare = (script: string): string[] =>
    script
      .split("\n")
      // message text that merely names the command is not an invocation
      .filter((l) => /docker compose/.test(l) && !/^\s*echo /.test(l) && !/echo "TUGRA/.test(l))
      .filter((l) => !/env -i PATH="\$PATH"[^\n]*docker compose/.test(l));

  it("every generated script", () => {
    const git: AppSpec = { ...base, composeFile: null, composePath: "deploy/stack.yml", gitUrl: "https://github.com/u/r.git", gitBranch: "main" };
    const plan = composeHookPlan({ ...git, composeHookService: "web", preDeployCommand: "x", postDeployCommand: "y" }, "services:\n  web:\n    image: n\n");
    const scripts = [
      buildComposeUpScript(hooked),
      buildComposeUpScript(hooked, true),
      buildComposeUpScript({ ...hooked, env: { A: "1" }, envMeta: {} }),
      buildComposeUpScript({ ...base, domain: "x.example.com", composeWebService: "web" }),
      buildComposeDownScript(base),
      buildComposeDownScript(git),
      buildComposeStopScript(git),
      buildComposeStartScript(base),
      buildComposeRestartScript(base),
      buildLogsScript(base, 10),
      buildLogsScript(git, 10),
      buildComposeGitRenderScript(git),
      buildComposeGitUpScript(git, "a".repeat(64)),
      buildComposeGitUpScript(git, "a".repeat(64), true, plan, "services:\n  web:\n    image: n\n"),
      buildComposePreviewScript(git),
      buildComposePreviewScript({ ...base, composeFile: "services: {}\n" }),
    ];
    for (const s of scripts) expect(bare(s)).toEqual([]);
    expect(scripts[0]).toMatch(/env -i PATH="\$PATH" HOME="\$\{HOME:-\/root\}" .*docker compose/);
  });

  it("no source line under src/ builds a compose command without composeEnv()", () => {
    const root = join(__dirname, "..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          if (name !== "node_modules") walk(p);
        } else if (p.endsWith(".ts") && !p.endsWith(".spec.ts") && !p.endsWith(".cases.ts") && !p.endsWith("compose-env.ts")) {
          readFileSync(p, "utf8")
            .split("\n")
            .forEach((raw, i) => {
              const l = raw.replace(/\s\/\/ .*$/, ""); // a trailing comment is not code
              if (!/docker compose|docker-compose /.test(l) || /composeEnv/.test(l)) return;
              const t = l.trim();
              // comments, doc blocks, message text and file names are not invocations
              if (/^(\/\/|\*|\/\*)/.test(t) || /echo|message:|reason|return "docker compose|->|could not render|\.ya?ml|docker-compose-plugin|run: docker compose up|exec docker compose --env-file/.test(t)) return; // (the adopt helper's own `exec docker compose` runs inside a container that only sees what `docker run` gives it)
              // Tugra's own stack, in the update helper's container: the same function scripts/update.sh has, and no app's variables
              if (p.endsWith("release-check-script.ts") && t === `'compose() { docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"; }',`) return;
              offenders.push(`${p.slice(root.length + 1)}:${i + 1}: ${t.slice(0, 120)}`);
            });
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
