/** The generated shell is EXECUTED (bash reading the script on stdin, like the agent runs it) against a fake `docker` on PATH. */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDatabaseRunScript } from "../databases/database-script";
import { isValidDbImage } from "../databases/databases.service";
import { buildComposeUpScript } from "./compose-script";
import { evaluateComposePolicy } from "./compose-safety";
import { assertSafeDockerOptions } from "./docker-options-safety";
import { foreignOwnedImage } from "./owned-image";
import { buildRunScript, registryImageRef, type AppSpec } from "./deploy-script";
import { foreignServiceImageScript } from "./service-script";
import { imageRepo, isForeignPrivate, loadForeignRepos } from "./private-images";

const REF = "ghcr.io/acme/api:1";
const REPOS = ["ghcr.io/acme/api", "acme/web"];

describe("the repository of a reference", () => {
  it.each([
    ["nginx", "nginx"],
    ["docker.io/library/nginx:1", "nginx"],
    ["index.docker.io/acme/web@sha256:" + "a".repeat(64), "acme/web"],
    ["ghcr.io/acme/api:1@sha256:" + "a".repeat(64), "ghcr.io/acme/api"],
    ["reg.example.com:5000/a/b", "reg.example.com:5000/a/b"],
    ["reg.example.com:5000/a/b:2", "reg.example.com:5000/a/b"],
    ["ghcr.io/acme/api:${TAG:-1}", "ghcr.io/acme/api"],
    ["ghcr.io/acme/api${SUFFIX}", null],
    ["${IMAGE}", null],
    ["a b", null],
    ["", null],
  ])("%s -> %s", (ref, repo) => expect(imageRepo(ref)).toBe(repo));

  it("matches a listed repository under every spelling, and nothing beside it", () => {
    for (const r of ["acme/web", "docker.io/acme/web:2", "registry-1.docker.io/acme/web"]) expect(isForeignPrivate(r, REPOS)).toBe(true);
    for (const r of ["acme/web2", "ghcr.io/acme/web", "nginx"]) expect(isForeignPrivate(r, REPOS)).toBe(false);
    expect(isForeignPrivate(REF, undefined)).toBe(false);
  });
});

describe("the repositories other projects have a login for", () => {
  const row = { id: "a1", image: null, composeFile: null, registryAuthEnc: null, pushToRegistry: false, pushImageName: null, registry: null };
  const load = async (rows: object[], layers: { team?: object[]; project?: object[]; environment?: object[]; used?: (string | { projectId: string; repo: string })[] } = {}) => {
    const findMany = jest.fn().mockResolvedValue(rows);
    const layer = (v: object[] = []) => ({ findMany: jest.fn().mockResolvedValue(v) });
    const team = layer(layers.team);
    const used = jest.fn().mockResolvedValue((layers.used ?? []).map((u) => (typeof u === "string" ? { projectId: null, repo: u } : u)));
    const crypto = { decrypt: (x: string) => { if (!x.startsWith("enc:")) throw new Error("unreadable"); return x.slice(4); } };
    const prisma = { application: { findMany }, sharedVariable: team, projectVariable: layer(layers.project), environmentVariable: layer(layers.environment), privateImage: { findMany: used } };
    return { used, repos: await loadForeignRepos(prisma as never, crypto, { environmentId: "e1" }), findMany, team };
  };

  it("lists the images run with a login, those of a stack, and the pushed ones; official images are everybody's", async () => {
    const reg = { url: "ghcr.io", imagePrefix: "acme", username: "u" };
    const { repos, findMany } = await load([
      { ...row, image: REF, registryAuthEnc: "x" },
      { ...row, image: "nginx:1", registryAuthEnc: "x" },
      { ...row, composeFile: 'services:\n  a:\n    image: "acme/web:${TAG}" # x\n  b:\n    image: postgres:16\n', registryAuthEnc: "x" },
      { ...row, id: "p1", pushToRegistry: true, pushImageName: "shop/api", registry: reg },
      { ...row, id: "p2", pushToRegistry: true, registry: { ...reg, url: null, imagePrefix: null } },
      { ...row, composeFile: "services: {a: {image: ghcr.io/acme/flow@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb}}", registryAuthEnc: "x" },
      { ...row, composeFile: "a: [", registryAuthEnc: "x" },
      { ...row, image: "other/public" },
    ]);
    expect(repos).toEqual(["acme/web", "ghcr.io/acme/api", "ghcr.io/acme/flow", "ghcr.io/acme/shop/api", "u/tugra_p2"]);
    expect(imageRepo(registryImageRef(reg, { id: "p1", pushImageName: "shop/api" }, "v"))).toBe("ghcr.io/acme/shop/api");
    expect(findMany.mock.calls[0][0].where.environment).toEqual({ project: { environments: { none: { id: "e1" } } } });
  });

  it("adds what deploys of other projects really used: the base image of a Git app, an image of a compose file in a repository", async () => {
    const git = { ...row, registryAuthEnc: "x" };
    const { repos, used } = await load([git], { used: ["ghcr.io/acme/base", "acme/web", "nginx"] });
    expect(repos).toEqual(["acme/web", "ghcr.io/acme/base"]);
    // of other projects, and of projects that are gone
    expect(used.mock.calls[0][0].where).toEqual({ OR: [{ projectId: null }, { project: { environments: { none: { id: "e1" } } } }] });
    // a long list keeps the script of the deploy within its limit, the latest seen first
    const many = await load([git], { used: Array.from({ length: 500 }, (_, i) => `ghcr.io/acme/${"x".repeat(80)}${i}`) });
    expect(many.used.mock.calls[0][0]).toMatchObject({ orderBy: { seenAt: "desc" } });
    expect(many.repos.join(" ").length).toBeLessThanOrEqual(16 * 1024);
    expect(many.repos).toContain(`ghcr.io/acme/${"x".repeat(80)}0`);
    // one project with many long names, all seen later, does not push out the names of another; a name two projects use counts once
    const greedy = Array.from({ length: 100 }, (_, i) => ({ projectId: "p9", repo: `reg.example/${"y".repeat(230)}${i}` }));
    const fair = await load([git], { used: [...greedy, { projectId: "p1", repo: "ghcr.io/acme/base" }, { projectId: "p1", repo: "acme/web" }, { projectId: "p2", repo: "acme/web" }] });
    expect(fair.repos).toEqual(expect.arrayContaining(["ghcr.io/acme/base", "acme/web"]));
    expect(fair.repos.filter((r) => r === "acme/web")).toHaveLength(1);
    // an app from before the records exist closes nothing new
    expect((await load([git])).repos).toEqual([]);
  });

  it("a name written with variables is read with the variables of that app, in the order a deploy uses", async () => {
    const stack = (image: string) => ({ ...row, registryAuthEnc: "x", composeFile: `services:\n  a:\n    image: "${image}"\n` });
    const env = (e: object) => ({ envEnc: `enc:${JSON.stringify(e)}` });
    const v = (key: string, value: string) => ({ key, valueEnc: `enc:${value}` });
    expect((await load([{ ...stack("${REG}/api:${TAG}"), ...env({ REG: "ghcr.io/acme", TAG: "1" }) }])).repos).toEqual(["ghcr.io/acme/api"]);
    expect((await load([stack("${REG:-ghcr.io/acme}/api"), { ...stack("acme/$NAME"), env: { NAME: "web" } }])).repos).toEqual(["acme/web", "ghcr.io/acme/api"]);
    const layers = { team: [v("REG", "team.example/x"), v("NAME", "one")], project: [v("REG", "project.example/x")], environment: [v("NAME", "two"), { key: "ORG", valueEnc: "broken" }] };
    expect((await load([stack("${REG}/${NAME}")], layers)).repos).toEqual(["project.example/x/two"]);
    expect((await load([{ ...stack("${REG}/${NAME}"), ...env({ NAME: "own" }) }], layers)).repos).toEqual(["project.example/x/own"]);
    // nothing to go by: no name, and no failed deploy of another project
    expect((await load([stack("${REG:?set it}/api"), stack("${REG}"), { ...stack("${REG}/api"), envEnc: "broken" }, stack("${REG")])).repos).toEqual([]);
    // read only for a name that needs them
    expect((await load([stack("ghcr.io/acme/api:${TAG}")])).team.findMany).not.toHaveBeenCalled();
  });
});

describe("the other ways to name an image that is on the server", () => {
  it("a bare image ID of any length is refused, for a database too; with a tag it is a name", () => {
    for (const id of ["3f", "abc123", `sha256:${"a".repeat(64)}`, "sha256:3f", "3F"]) expect([id, foreignOwnedImage(id, "a1"), isValidDbImage(id)]).toEqual([id, true, false]);
    for (const n of ["cafe:1", "acme/cafe", "postgres:16", "nginx", "redis"]) expect([n, foreignOwnedImage(n, "a1"), isValidDbImage(n)]).toEqual([n, false, true]);
  });
  it("the files of an image of such a repository are not mounted", () => {
    const file = (src: string) => `services:\n  web:\n    image: nginx\n    volumes:\n      - {type: image, source: "${src}", target: /x}\n`;
    const bad = evaluateComposePolicy(file(REF), { project: "tugra_a1", foreignImageRepos: REPOS });
    expect(bad).toEqual([expect.objectContaining({ rule: "owned-image", severity: "critical" })]);
    expect(evaluateComposePolicy(file(REF), { project: "tugra_a1" })).toEqual([]);
    expect(evaluateComposePolicy(file("acme/other:1"), { project: "tugra_a1", foreignImageRepos: REPOS })).toEqual([]);
    const opt = `--mount type=image,source=${REF},target=/x`;
    expect(() => assertSafeDockerOptions(opt, { appId: "a1", foreignImageRepos: REPOS })).toThrow(/uses a registry login for/);
    expect(() => assertSafeDockerOptions(opt, { appId: "a1" })).not.toThrow();
  });
});

// Fake docker. LOCAL: "ref=id ..." on the server. TAGS: ids the app's own tags have. RUNS: the image id of its containers. SERVICE: the swarm service's image.
const FAKE = `#!/bin/bash
D=$(dirname "$0"); IMG=$(cat "$D/img") # compose runs with a clean environment
echo "$*" >> "$D/log"
ref="\${@: -1}"
case "$1" in
  pull) case "$ref" in *@*) exit 0;; esac # a digest that is on the server: the engine does not ask the registry
    [ -z "$PULL_FAIL" ] || { echo unauthorized >&2; exit 1; }; exit 0;;
  image) for l in $LOCAL; do if [ "\${l%%=*}" = "$ref" ]; then case "$*" in *'{{.Id}}'*) echo "\${l#*=}";; esac; exit 0; fi; done; exit 1;;
  images) for i in $TAGS; do echo "$i"; done; exit 0;;
  ps) [ -z "$RUNS" ] || echo "c1 \${NAME:-tugra_a1-web-1}"; exit 0;;
  inspect) case "$*" in *'{{.Image}}'*) [ -n "$RUNS" ] || exit 1; echo "$RUNS";; esac; exit 0;;
  service) [ -n "$SERVICE" ] || exit 1; echo "$SERVICE"; exit 0;;
  run) case " $* " in *" config --images"*) tr ' ' '\n' < "$D/img"; echo;; *" config "*) printf 'services:\n'; n=0; for i in $IMG; do n=$((n+1)); printf '  s%s:\n    image: %s\n' "$n" "$i"; done;; esac; exit 0;; # the helper that runs compose for a stack taken over in place
  login) cat >/dev/null; exit 0;;
  compose) case " $* " in *" config --images "*) echo "$IMG";; *" config "*) printf 'services:\\n  web:\\n    image: %s\\n' "$IMG";; esac; exit 0;;
esac
exit 0
`;

describe("a copy on the server that another project got with its login (real bash + fake docker)", () => {
  let dir: string;
  let log: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-priv-"));
    log = join(dir, "log");
    writeFileSync(join(dir, "docker"), FAKE);
    writeFileSync(join(dir, "curl"), '#!/bin/bash\ncat >/dev/null; echo "curl ${@: -1}" >> "$(dirname "$0")/log"; [ -z "$PULL_FAIL" ]\n'); // the engine\'s registry lookup
    for (const f of ["docker", "curl"]) chmodSync(join(dir, f), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (script: string, env: Record<string, string>) => {
    writeFileSync(log, "");
    writeFileSync(join(dir, "img"), env.IMG ?? "");
    const r = spawnSync("bash", ["-s"], { input: script, env: { PATH: `${dir}:${process.env.PATH}`, ...env }, encoding: "utf8" });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, log: readFileSync(log, "utf8") };
  };
  const NO = "Another project uses a login for it";

  const app = (o: Partial<AppSpec> = {}): AppSpec => ({ id: "a1", name: "web", source: "IMAGE", image: REF, containerPort: 80, env: {}, foreignImageRepos: REPOS, ...o }) as AppSpec;
  // up to the tag the container is started from
  const classic = (a: AppSpec) => {
    const s = buildRunScript(a, "v1").split("\n");
    return ["set -e", ...s.slice(s.findIndex((l) => /^if (docker pull|\( case)/.test(l)), s.findIndex((l) => l.startsWith("docker tag")) + 1)].join("\n");
  };

  it("app: refused when the registry refuses it, before anything is tagged", () => {
    const r = run(classic(app()), { PULL_FAIL: "1", LOCAL: `${REF}=sha256:x`, TAGS: "sha256:other" });
    expect(r.status).toBe(1);
    expect(r.out).toContain(NO);
    expect(r.log).not.toMatch(/^tag /m);
  });
  it("app: runs when the registry serves it, and when it is the image the app already has", () => {
    expect(run(classic(app()), { LOCAL: `${REF}=sha256:x` }).status).toBe(0);
    const had = run(classic(app()), { PULL_FAIL: "1", LOCAL: `${REF}=sha256:x`, TAGS: "sha256:x" });
    expect(had.status).toBe(0);
    expect(had.log).toMatch(/^tag /m);
    // taken over: no version of its own yet, its container runs the image
    expect(run(classic(app()), { PULL_FAIL: "1", LOCAL: `${REF}=sha256:x`, RUNS: "sha256:x" }).status).toBe(0);
  });
  it("app: an image no other project has a login for keeps the old rule, with the old script", () => {
    expect(run(classic(app({ foreignImageRepos: ["x/y"] })), { PULL_FAIL: "1", LOCAL: `${REF}=sha256:x` }).status).toBe(0);
    expect(buildRunScript(app({ foreignImageRepos: ["x/y"] }), "v1")).toBe(buildRunScript(app({ foreignImageRepos: undefined }), "v1"));
  });

  const stack = (img: string, o: Partial<AppSpec> = {}, force = false) => buildComposeUpScript(app({ source: "COMPOSE", image: undefined, composeFile: `services:\n  web:\n    image: ${img}\n`, ...o }), force);
  // no file is written outside the temp folder: only the image steps run
  const steps = (s: string) => {
    const l = s.split("\n");
    return ["set -e", 'TUGRA_PULL=""; TUGRA_MISSING=""', ...l.slice(l.indexOf('TUGRA_NEED=""'), l.findIndex((x) => x.includes(" up -d ")))].join("\n");
  };
  it.each([REF, "docker.io/acme/web:3", "acme/web", `ghcr.io/acme/api@sha256:${"a".repeat(64)}`])("stack: %s is refused, forced or not, whatever the pull policy", (img) => {
    for (const force of [false, true]) {
      const r = run(steps(stack(img, {}, force)), { PULL_FAIL: "1", IMG: img, LOCAL: `${img}=sha256:x`, RUNS: "sha256:other" });
      expect(r.status).toBe(1);
      expect(r.out).toContain(NO);
    }
  });
  it("stack: runs when the registry serves it; what it runs already is not asked for again", () => {
    const ok = run(steps(stack(REF)), { IMG: REF, LOCAL: `${REF}=sha256:x` });
    expect(ok.status).toBe(0);
    expect(ok.log).toContain(`pull -q ${REF}`);
    const had = run(steps(stack(REF)), { PULL_FAIL: "1", IMG: REF, LOCAL: `${REF}=sha256:x`, RUNS: "sha256:x" });
    expect(had.status).toBe(0);
    expect(had.log).not.toMatch(/^pull /m);
  });
  it("stack: another image is left alone, and a hub without such repositories writes the old script", () => {
    expect(run(steps(stack("acme/web2:1")), { PULL_FAIL: "1", IMG: "acme/web2:1", LOCAL: "acme/web2:1=sha256:x" }).status).toBe(0);
    expect(stack(REF, { foreignImageRepos: [] })).toBe(stack(REF, { foreignImageRepos: undefined }));
  });

  describe("a stack taken over in place", () => {
    const adopt = { v: 1, project: "shop", workingDir: "/srv/shop", files: [{ path: "/srv/shop/docker-compose.yml", sha256: "a".repeat(64), bytes: 120 }], services: [{ name: "web", image: REF, ports: [], volumes: [] }], adoptedAt: "2026-12-05T10:00:00.000Z" };
    const up = (o: Partial<AppSpec> = {}, force = false) => buildComposeUpScript(app({ source: "COMPOSE", image: undefined, composeAdopt: adopt, ...o } as Partial<AppSpec>), force).replaceAll("/etc/tugra/builds", dir);
    const HELPER = { TUGRA_AGENT_IMAGE: "agent", NAME: "shop-web-1" };
    const ups = (l: string) => l.split("\n").filter((x) => / up -d/.test(x)).length;
    it.each([false, true])("(forced: %s) does not get another project's copy, whether a service runs it or builds under its name", (force) => {
      for (const IMG of [REF, `nginx:1 docker.io/acme/web:3`]) {
        const no = run(up({}, force), { ...HELPER, IMG, PULL_FAIL: "1", LOCAL: `${REF}=sha256:x docker.io/acme/web:3=sha256:x`, RUNS: "sha256:other" });
        expect([IMG, no.status, no.out.includes(NO), ups(no.log)]).toEqual([IMG, 1, true, 0]);
      }
    });
    it("starts when the registry serves it to the app, when it runs that image already, and with other images", () => {
      const ok = run(up({ registryAuth: { url: "ghcr.io", user: "u", token: "t" } } as Partial<AppSpec>), { ...HELPER, IMG: REF, LOCAL: `${REF}=sha256:x` });
      expect([ok.status, ups(ok.log)]).toEqual([0, 1]);
      expect(ok.log).toMatch(/login ghcr[.]io[\s\S]*pull -q ghcr[.]io[/]acme[/]api:1/);
      const had = run(up({ registryAuth: { url: "ghcr.io", user: "u", token: "t" } } as Partial<AppSpec>), { ...HELPER, IMG: REF, PULL_FAIL: "1", LOCAL: `${REF}=sha256:x`, RUNS: "sha256:x" });
      expect([had.status, ups(had.log)]).toEqual([0, 1]);
      expect(had.log).not.toMatch(/login|^pull /m);
      expect(run(up(), { ...HELPER, IMG: "acme/web2:1", PULL_FAIL: "1", LOCAL: "acme/web2:1=sha256:x" }).status).toBe(0);
      expect(up({ foreignImageRepos: [] })).toBe(up({ foreignImageRepos: undefined }));
    });
  });

  it("database: a tag and a digest are both asked for, unless its container has that image", () => {
    for (const image of ["acme/web:16", `acme/web@sha256:${"a".repeat(64)}`]) {
      const db = { id: "d1", name: "db", engine: "POSTGRES", version: "16", image, port: 5432, hostPort: null, credentials: { user: "u", password: "p", database: "d" }, foreignImageRepos: REPOS };
      const s = buildDatabaseRunScript(db as never).split("\n");
      const script = ["set -e", ...s.slice(s.findIndex((l) => /^if (!|docker pull|\( case)/.test(l)), s.findIndex((l) => l.startsWith("docker rm -f")))].join("\n");
      const no = run(script, { PULL_FAIL: "1", LOCAL: `${image}=sha256:x`, RUNS: "sha256:other" });
      expect([no.status, no.out.includes(NO)]).toEqual([1, true]);
      expect(run(script, { PULL_FAIL: "1", LOCAL: `${image}=sha256:x`, RUNS: "sha256:x" }).status).toBe(0);
      expect(run(script, { LOCAL: `${image}=sha256:x` }).status).toBe(0);
    }
  });

  it("a digest that is on the server is still asked of the registry: app, stack, swarm", () => {
    const D = `ghcr.io/acme/api@sha256:${"a".repeat(64)}`;
    const LOCAL = `${D}=sha256:x`;
    const all = [classic(app({ image: D })), steps(stack(D)), foreignServiceImageScript("tugra_a1", D)];
    for (const [i, script] of all.entries()) {
      const no = run(script, { PULL_FAIL: "1", IMG: D, LOCAL, TAGS: "sha256:other" });
      expect([i, no.status, no.out.includes(NO)]).toEqual([i, 1, true]);
      expect(no.log).toContain(`curl http://docker/distribution/${D}/json`);
      expect(no.log).not.toMatch(/^(pull|tag) /m);
      expect([i, run(script, { IMG: D, LOCAL, TAGS: "sha256:other" }).status]).toEqual([i, 0]);
    }
  });

  it("swarm: the manager asks the registry, unless the service runs that reference already", () => {
    const s = foreignServiceImageScript("tugra_a1", REF);
    expect(run(s, { PULL_FAIL: "1", LOCAL: `${REF}=sha256:x` })).toMatchObject({ status: 1, out: expect.stringContaining(NO) });
    expect(run(s, { PULL_FAIL: "1", SERVICE: "ghcr.io/acme/api:12" }).status).toBe(1);
    for (const SERVICE of [REF, `${REF}@sha256:abc`]) expect(run(s, { PULL_FAIL: "1", SERVICE }).status).toBe(0);
    expect(run(s, {}).status).toBe(0);
    for (const ref of ["acme/web", "docker.io/acme/web:latest"]) expect(run(foreignServiceImageScript("tugra_a1", ref), { PULL_FAIL: "1", SERVICE: "acme/web:latest@sha256:abc" }).status).toBe(0);
  });
});
