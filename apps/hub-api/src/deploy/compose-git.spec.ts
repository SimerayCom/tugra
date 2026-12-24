import { createHash } from "node:crypto";
import {
  buildComposeGitRenderScript,
  buildComposeGitUpScript,
  parseRenderedCompose,
  composeGitCloneDir,
  composeGitDir,
  COMPOSE_RENDERED_MARKER,
  COMPOSE_SHA_MARKER,
} from "./compose-git";
import type { AppSpec } from "./deploy-script";
import { composeEnv } from "./compose-env";

const base: AppSpec = {
  id: "abc",
  source: "COMPOSE",
  composePath: "docker-compose.yml",
  gitUrl: "https://github.com/u/r.git",
  gitBranch: "main",
  env: {},
  hostPort: null,
  containerPort: null,
};

const CLONE = "/etc/tugra/compose-git/abc/src";
const E = "/etc/tugra/compose-git/abc";

describe("compose-git — paths", () => {
  it("clones under a per-app dir and keeps .env OUTSIDE the clone root", () => {
    expect(composeGitDir(base)).toBe("/etc/tugra/compose-git/abc");
    expect(composeGitCloneDir(base)).toBe(CLONE);
    // the env file sibling is NOT under the clone (a bind inside the clone can never read it)
    expect(`${composeGitDir(base)}/.env`.startsWith(`${CLONE}/`)).toBe(false);
  });
});

describe("buildComposeGitRenderScript", () => {
  const s = buildComposeGitRenderScript(base);

  it("clones the repo, runs the symlink guard, and renders with `docker compose config`", () => {
    expect(s).toContain("set -e");
    expect(s).toContain(`CLONE=${CLONE}`);
    expect(s).toContain(`git clone --depth 1 --branch 'main' -- 'https://github.com/u/r.git' ${CLONE}`);
    expect(s).toContain("find \"$CLONE\" -type l"); // symlink-escape guard present
    expect(s).toContain("refusing to deploy a git compose stack");
    // the render is a THROWAWAY CONTAINER of the agent's own image: no network, no socket, read-only root, no capabilities,
    // only the checkout and the hub's dotenv mounted (read-only), run under a scrubbed docker CLI environment
    expect(s).toContain(`${composeEnv()}docker run --rm --pull never --network none --read-only`);
    expect(s).toContain("--cap-drop ALL --security-opt no-new-privileges");
    expect(s).toContain(`-v '${CLONE}:${CLONE}:ro' -v '/etc/tugra/compose-git/abc/.env:/etc/tugra/compose-git/abc/.env:ro' -w '${CLONE}'`);
    expect(s).toContain(`--entrypoint docker "$TUGRA_AGENT_IMAGE" compose --project-directory '${CLONE}' -p tugra_abc -f '${CLONE}/docker-compose.yml' --env-file '/etc/tugra/compose-git/abc/.env' config 2>/dev/null`);
    expect(s).not.toContain("docker.sock");
    expect(s).toContain('[ -n "$TUGRA_AGENT_IMAGE" ] ||'); // fails closed when the agent does not know its image
    // the static include / env_file pre-check (second line of defence) runs before the render
    expect(s.indexOf("tugra_render_guard \"$CLONE\"")).toBeLessThan(s.indexOf("docker run --rm --pull never --network none"));
  });

  it("emits the rendered-compose and sha markers", () => {
    expect(s).toContain(COMPOSE_RENDERED_MARKER);
    expect(s).toContain(COMPOSE_SHA_MARKER);
    expect(s).toContain("base64 | tr -d '\\n'");
    expect(s).toContain("sha256sum | cut -d' ' -f1");
  });

  it("renders from the repo-relative composePath (nested paths are joined + shell-quoted)", () => {
    const nested = buildComposeGitRenderScript({ ...base, composePath: "deploy/stack.yaml" });
    expect(nested).toContain(`-f '${CLONE}/deploy/stack.yaml' --env-file '/etc/tugra/compose-git/abc/.env' config`);
  });

  it("ALWAYS writes the hub's dotenv (outside the clone, empty when the app has no env) and passes it with --env-file", () => {
    expect(s).toContain("printf %s '' | base64 -d > /etc/tugra/compose-git/abc/.env");
    expect(s).toContain("--env-file '/etc/tugra/compose-git/abc/.env' config");
    const withEnv = buildComposeGitRenderScript({ ...base, env: { API: "x", COMPOSE_ENV_FILES: "/etc/shadow", DOCKER_HOST: "tcp://evil" } });
    const b64 = withEnv.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose-git\/abc\/\.env/)![1];
    expect(Buffer.from(b64, "base64").toString()).toBe("API=x"); // no COMPOSE_* / DOCKER_* control variable ever reaches the dotenv
  });
});

describe("buildComposeGitUpScript", () => {
  const sha = "a".repeat(64);
  const s = buildComposeGitUpScript(base, sha);

  it("re-clones, re-renders and refuses to run unless the sha matches (TOCTOU lock)", () => {
    expect(s).toContain(`git clone --depth 1 --branch 'main'`);
    expect(s).toContain("TUGRA_SHA=$(printf %s \"$TUGRA_RENDERED\" | sha256sum | cut -d' ' -f1)");
    expect(s).toContain(`[ "$TUGRA_SHA" = '${sha}' ] ||`);
    expect(s).toContain("compose digest mismatch");
  });

  it("brings the stack up building from the clone, recreating, removing orphans", () => {
    // `up` runs against the hub-validated render stored in the agent-owned dir, NOT the repository's own compose file
    expect(s).toContain(`docker compose --progress plain -p tugra_abc -f '${E}/rendered.next.yml' --env-file ${E}/.env up -d --pull never --force-recreate --remove-orphans`);
    expect(s).toContain(`printf '%s\\n' "$TUGRA_RENDERED" > '${E}/rendered.next.yml'`);
    expect(s.indexOf("compose digest mismatch")).toBeLessThan(s.indexOf(`> '${E}/rendered.next.yml'`)); // stored only after the sha lock passed
    expect(s).not.toContain(`docker compose --progress plain -p tugra_abc -f '${CLONE}/docker-compose.yml'`);
    expect(s).toContain("ps");
  });

  it("force (noCache) adds --pull always --no-cache", () => {
    const forced = buildComposeGitUpScript(base, sha, true);
    expect(forced).toContain("build ${TUGRA_PULL:+--pull} --no-cache --build-arg ");
    expect(forced).toContain("up -d --pull never --force-recreate --remove-orphans");
    expect(forced).toContain('TUGRA_PULL="--pull always"');
    expect(s).not.toContain("--no-cache");
  });

  it("writes NO routing override when there are no per-service domains", () => {
    expect(s).not.toContain("override.yml");
    expect(s.replace("(traefik|(io\\.)?tugra)", "")).not.toContain("traefik"); // (the check of the images' labels names it)
  });

  it("layers a per-service routing override when the app has service domains", () => {
    const routed = buildComposeGitUpScript(
      { ...base, serviceDomains: [{ service: "web", hostname: "svc.example.com", port: 8080 }] },
      sha,
    );
    expect(routed).toContain("/etc/tugra/compose-git/abc/override.yml");
    expect(routed).toContain("-f /etc/tugra/compose-git/abc/override.yml --env-file /etc/tugra/compose-git/abc/.env up -d --pull never");
    // the override content is base64-encoded in the script; decode it and confirm it routes the service
    // (the raw script never contains the literal label text).
    const m = routed.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose-git\/abc\/override\.yml/);
    expect(m).toBeTruthy();
    const override = Buffer.from(m![1], "base64").toString();
    expect(override).toContain("web:");
    expect(override).toContain("svc.example.com");
    expect(override).toContain("traefik");
  });
});

describe("parseRenderedCompose", () => {
  const compose = "services:\n  web:\n    image: nginx\n";
  const sha = createHash("sha256").update(compose, "utf8").digest("hex");
  const good = `TUGRA_COMMIT=deadbeef\n${COMPOSE_RENDERED_MARKER}${Buffer.from(compose).toString("base64")}\n${COMPOSE_SHA_MARKER}${sha}\n`;

  it("decodes the rendered compose and its sha from the agent output", () => {
    expect(parseRenderedCompose(good)).toEqual({ compose, sha });
  });

  it("returns null when a marker is missing", () => {
    expect(parseRenderedCompose(`${COMPOSE_RENDERED_MARKER}${Buffer.from(compose).toString("base64")}\n`)).toBeNull();
    expect(parseRenderedCompose(`${COMPOSE_SHA_MARKER}${sha}\n`)).toBeNull();
    expect(parseRenderedCompose("no markers here")).toBeNull();
  });

  it("returns null when the sha is malformed or the base64 does not hash to it (tamper/truncation)", () => {
    expect(parseRenderedCompose(`${COMPOSE_RENDERED_MARKER}${Buffer.from(compose).toString("base64")}\n${COMPOSE_SHA_MARKER}not-a-sha\n`)).toBeNull();
    // right shape, wrong content → sha mismatch → rejected
    const tampered = `${COMPOSE_RENDERED_MARKER}${Buffer.from("services: {}\n").toString("base64")}\n${COMPOSE_SHA_MARKER}${sha}\n`;
    expect(parseRenderedCompose(tampered)).toBeNull();
  });
});

describe("compose-git — git/build toggles (raw specs only)", () => {
  it("propagate through the shared clone steps when a spec carries them (toSpec sets only the submodules for COMPOSE)", () => {
    const s = buildComposeGitRenderScript({ ...base, gitShallowClone: false, gitSubmodules: true, gitLfs: false });
    expect(s).toContain(`git clone --branch 'main' -- 'https://github.com/u/r.git' ${CLONE}`);
    expect(s).toContain("submodule update --init --recursive");
    expect(s).toContain("export GIT_LFS_SKIP_SMUDGE=1");
  });
});

describe("compose-git — per-variable env flags", () => {
  const flagged: AppSpec = { ...base, env: { PLAIN: "p", PW: "a$b", PEM: "x\ny" }, envMeta: { PW: { literal: true }, PEM: { multiline: true } } };
  const composeLines = (s: string) => s.split("\n").flatMap((l) => l.match(/(?:env (?:-i |\$\{[A-Z_]+:\+[A-Z_]+="\$[A-Z_]+"\} |\S+="[^"]*" )+)?docker compose [^\n]*/g) ?? []);

  it("flag-free: identical to no meta", () => {
    expect(buildComposeGitRenderScript({ ...base, env: { A: "1" }, envMeta: {} })).toBe(buildComposeGitRenderScript({ ...base, env: { A: "1" } }));
  });

  it("render and up carry the SAME prelude and every `docker compose` that took --env-file carries the prefix", () => {
    const render = buildComposeGitRenderScript(flagged);
    const up = buildComposeGitUpScript(flagged, "a".repeat(64));
    const prelude = (s: string) => s.split("\n").filter((l) => l.startsWith("TUGRA_ML_") || l.startsWith("echo 'TUGRA_ENV_ML"));
    expect(prelude(render)).toHaveLength(3);
    expect(prelude(up)).toEqual(prelude(render));
    const prefix = 'env PEM="$TUGRA_ML_0" PW="$TUGRA_ML_1" ';
    // the isolated render receives the app's own multiline / literal variables BY NAME (-e KEY, taken from the scrubbed
    // docker CLI environment), and `up` carries them in its process environment
    expect(render).toContain(`${composeEnv(prefix)}docker run --rm --pull never --network none`);
    expect(up).toContain(`${composeEnv(prefix)}docker run --rm --pull never --network none`);
    for (const s of [render, up]) expect(s).toContain("-e PEM -e PW -e HOME=/tmp");
    expect(up).toContain(`${composeEnv(prefix)}docker compose --progress plain`);
    for (const s of [render, up]) {
      const withEnvFile = s.split("\n").filter((l) => /docker (compose|run) /.test(l) && l.includes("--env-file"));
      expect(withEnvFile.length).toBeGreaterThan(0);
      for (const l of withEnvFile) expect(l).toContain(prefix.trim().split(" ")[1]);
      expect(s).not.toContain("a$b");
    }
    const envBody = Buffer.from(up.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose-git\/abc\/\.env/)![1], "base64").toString();
    expect(envBody).toBe("PLAIN=p");
  });

  it("the trailing ps carries the prefix and the env file like up; flag-free ps is unchanged", () => {
    const up = buildComposeGitUpScript(flagged, "a".repeat(64));
    const ps = up.split("\n").filter((l) => l.includes(" ps") && l.includes("docker compose") && !l.includes("--progress"));
    expect(ps).toHaveLength(1);
    expect(ps[0]).toBe(`${composeEnv('env PEM="$TUGRA_ML_0" PW="$TUGRA_ML_1" ')}docker compose -p tugra_abc -f '${E}/rendered.next.yml' --env-file ${E}/.env ps`);
    const plain = buildComposeGitUpScript({ ...base, env: { A: "1" } }, "a".repeat(64));
    expect(plain).toContain(`docker compose -p tugra_abc -f '${E}/rendered.next.yml' --env-file ${E}/.env ps`);
  });

  it("when every variable moved out of .env the git-compose .env is rewritten EMPTY (never removed, always passed)", () => {
    const all = buildComposeGitUpScript({ ...base, env: { PEM: "x\ny" }, envMeta: { PEM: { multiline: true } } }, "a".repeat(64));
    expect(all).not.toMatch(/rm -f \S*\.env/);
    expect(all).toContain("printf %s '' | base64 -d > /etc/tugra/compose-git/abc/.env");
    expect(all).toContain("--env-file /etc/tugra/compose-git/abc/.env");
  });

  it("preflight applies when multiline transport is used", () => {
    expect(() => buildComposeGitRenderScript({ ...base, env: { A: "y".repeat(130 * 1024), PEM: "x\ny" }, envMeta: { PEM: { multiline: true } } })).toThrow(/limit 122880/);
  });
});
