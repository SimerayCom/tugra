/** What a deploy says about the private images it used, and what the hub keeps of it. The generated shell is EXECUTED against a fake `docker` and engine API. */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildpackImageSteps, privateImageBuild } from "./build-isolation";
import { buildComposeUpScript } from "./compose-script";
import { buildBuildOnlyScript, buildRunScript, type AppSpec } from "./deploy-script";
import { composeImagesSteps } from "./image-label-guard";
import { loadForeignRepos, parseUsedImageLine, PRIVATE_IMAGES_PER_PROJECT, rememberUsedImage, usedImageReader, usedImageSteps, type UsedImage } from "./private-images";

const NONCE = "0123456789abcdef0123456789abcdef";
const AUTH = { url: "ghcr.io", user: "u", token: "t:v?>" };
const APP = { registryAuth: AUTH, markNonce: NONCE };

// `docker build` prints BUILD (a file) and ends with RC; compose answers with STACK.
const DOCKER = `#!/bin/bash
D=$(dirname "$0")
case "$*" in
  *" config --images"*) cat "$D/images";;
  *" config"*) cat "$D/stack";;
  *build*) cat "$D/build"; exit "$(cat "$D/rc")";;
  *pull*) echo "PULLS"; exit "$(cat "$D/rc")";;
esac
exit 0
`;
// The engine's registry lookup: OPEN is served to anybody, OWN only to the login u, LIMITED gives nobody without a login an answer.
const CURL = `#!/bin/bash
D=$(dirname "$0"); read -r _ auth; url="\${@: -1}"; ref="\${url#http://docker/distribution/}"; ref="\${ref%/json}"
who=$(printf %s "$auth" | tr '_-' '/+' | base64 -d); echo "$ref $who" >> "$D/asked"
if [ "$who" = "{}" ]; then
  case " $(cat "$D/open") " in *" $ref "*) printf '{"Descriptor":{}} 200'; exit 0;; esac
  case " $(cat "$D/limited") " in *" $ref "*) printf '{"message":"toomanyrequests: You have reached your unauthenticated pull rate limit"} 500'; exit 0;; esac
  printf '{"message":"unauthorized"} 401'; exit 0
fi
case " $(cat "$D/open") " in *" $ref "*) exit 0;; esac
case "$who" in *'"username":"u"'*) case " $(cat "$D/own") " in *" $ref "*) exit 0;; esac;; esac
exit 22
`;

describe("the images a deploy used with its own login (real bash + fake docker)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tugra-used-"));
    writeFileSync(join(dir, "docker"), DOCKER);
    writeFileSync(join(dir, "curl"), CURL);
    for (const f of ["docker", "curl"]) chmodSync(join(dir, f), 0o755);
    writeFileSync(join(dir, "p.json"), '{"rules":[]}'); // buildPolicyWriteSteps writes it before every build
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = (script: string, o: { build?: string; rc?: number; own?: string; open?: string; limited?: string; stack?: string; images?: string } = {}) => {
    for (const [f, v] of Object.entries({ build: o.build ?? "", rc: String(o.rc ?? 0), own: o.own ?? "", open: o.open ?? "", limited: o.limited ?? "", stack: o.stack ?? "", images: o.images ?? "", asked: "" })) writeFileSync(join(dir, f), v);
    const r = spawnSync("bash", ["-s"], { input: `set -e\n${script}\necho after`, encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir } });
    const used: UsedImage[] = [];
    usedImageReader(NONCE, (u) => used.push(u))(r.stdout);
    return { status: r.status, out: `${r.stdout}${r.stderr}`, used, asked: spawnSync("cat", [join(dir, "asked")], { encoding: "utf8" }).stdout.split("\n").filter(Boolean) };
  };
  const build = (o: Parameters<typeof run>[1], foreignRepos: string[] = []) => run(privateImageBuild("docker build .", { appId: "a1", policy: join(dir, "p.json"), foreignRepos, used: APP }), o);
  const META = (ref: string, stage = "internal") => `#3 [${stage}] load metadata for ${ref}\n#3 DONE 0.4s\n`;

  it("a private base image is named; a public one is named as public; the rest is not the app's to claim", () => {
    const digest = `ghcr.io/acme/tools@sha256:${"a".repeat(64)}`;
    const r = build({
      build: META("ghcr.io/acme/base:1") + META(digest, "web internal") + META("ghcr.io/acme/extra:2", "context extra") + META("ghcr.io/open/lib:1") + META("ghcr.io/other/secret:1") + META("docker.io/acme/base:1") + META("docker.io/library/node:22"),
      own: `ghcr.io/acme/base:1 ${digest} ghcr.io/acme/extra:2 docker.io/acme/base:1`,
      open: "ghcr.io/open/lib:1",
    });
    expect(r.status).toBe(0);
    expect(r.out).toContain("after");
    expect([...r.used].sort((a, b) => a.repo.localeCompare(b.repo))).toEqual([
      { repo: "ghcr.io/acme/base", isPrivate: true },
      { repo: "ghcr.io/acme/extra", isPrivate: true },
      { repo: "ghcr.io/acme/tools", isPrivate: true },
      { repo: "ghcr.io/open/lib", isPrivate: false },
    ]);
    // the login goes to its own registry only, and never into the output
    expect(r.asked.filter((l) => !l.startsWith("ghcr.io/"))).toEqual([]);
    expect(r.asked).toContain(`ghcr.io/acme/base:1 ${JSON.stringify({ username: "u", password: AUTH.token, serveraddress: "ghcr.io" })}`);
    expect(r.out).not.toContain(AUTH.token);
  });

  it("what a step of the build prints is not taken for BuildKit's own line", () => {
    const r = build({ build: "#7 0.311 #3 [internal] load metadata for ghcr.io/acme/base:1\n#7 0.312 load metadata for ghcr.io/acme/base:1\n", own: "ghcr.io/acme/base:1" });
    expect([r.status, r.used, r.asked]).toEqual([0, [], []]);
  });

  it("a build that fails still says it, and keeps its exit code, with and without repositories of other projects", () => {
    for (const repos of [[], ["ghcr.io/x/y"]]) {
      const r = build({ build: META("ghcr.io/acme/base:1"), own: "ghcr.io/acme/base:1", rc: 7 }, repos);
      expect([r.status, r.out.includes("after"), r.used]).toEqual([7, false, [{ repo: "ghcr.io/acme/base", isPrivate: true }]]);
    }
  });

  it("a public image is not taken for a private one when the registry gives strangers no answer", () => {
    const r = build({ build: META("ghcr.io/open/lib:1"), own: "ghcr.io/open/lib:1", limited: "ghcr.io/open/lib:1" });
    expect([r.status, r.used]).toEqual([0, []]);
    // a private one whose name reads like such an answer is still recorded: only the answer's status counts
    const named = build({ build: META("ghcr.io/acme/session-timeout:1"), own: "ghcr.io/acme/session-timeout:1" });
    expect(named.used).toEqual([{ repo: "ghcr.io/acme/session-timeout", isPrivate: true }]);
  });

  it("a build is not failed by its log: one that cannot be written loses the names only", () => {
    const script = privateImageBuild("docker build .", { appId: "a1", policy: join(dir, "no-such-folder", "p.json"), used: APP });
    expect(run(script, { build: "built\n" }).status).toBe(0);
    expect(run(script, { rc: 7 }).status).toBe(7);
  });

  it("a login for Docker Hub answers for its names, under every spelling; official images are everybody's", () => {
    for (const url of [undefined, "docker.io", "https://index.docker.io/v1/"]) {
      const steps = usedImageSteps({ ...APP, registryAuth: { ...AUTH, url } }, "printf '%s\\n' docker.io/acme/base:1 acme/base:1 node:22 docker.io/library/node:22 ghcr.io/acme/base:1 localhost/x/y:1 '../x' acme/../y").join("\n");
      const r = run(steps, { own: "acme/base:1 docker.io/acme/base:1 ghcr.io/acme/base:1 localhost/x/y:1" });
      expect([url, r.status, r.used]).toEqual([url, 0, [{ repo: "acme/base", isPrivate: true }]]);
      expect(r.asked.every((l) => /^(docker\.io\/)?acme\/base:1 /.test(l))).toBe(true);
    }
  });

  it("buildpacks a repository names by image", () => {
    const file = join(dir, "project.toml");
    writeFileSync(file, '[[io.buildpacks.group]]\nuri = "docker://ghcr.io/acme/pack:1"\n[[io.buildpacks.group]]\nid = "heroku/nodejs"\n');
    const r = run(buildpackImageSteps(file, [], [], APP).join("\n"), { own: "ghcr.io/acme/pack:1" });
    expect([r.status, r.used]).toEqual([0, [{ repo: "ghcr.io/acme/pack", isPrivate: true }]]);
  });

  it("a stack: the images it pulls, said before the pull, and the bases of what it builds", () => {
    const stack = "services:\n  api:\n    image: ghcr.io/acme/api:1\n  web:\n    build:\n      context: .\n    image: ghcr.io/acme/web:1\n";
    const steps = (withBuild: boolean) =>
      composeImagesSteps((g = "") => `docker compose ${g}`, { forced: false, build: withBuild ? { app: { id: "a1", markNonce: NONCE }, policy: join(dir, "c.json"), cmd: (g = "") => `docker compose ${g}` } : null, foreign: { project: "tugra_a1" }, used: APP }).join("\n");
    const own = "ghcr.io/acme/api:1 ghcr.io/acme/base:1";
    const r = run(steps(true), { stack, own, build: META("ghcr.io/acme/base:1", "web internal") });
    expect([r.status, r.used.map((u) => u.repo)]).toEqual([0, ["ghcr.io/acme/api", "ghcr.io/acme/base"]]);
    expect(steps(false).indexOf("TUGRA_USED_IMAGE")).toBeGreaterThan(0);
    expect(steps(false).indexOf("TUGRA_USED_IMAGE")).toBeLessThan(steps(false).indexOf("pull $TUGRA_NEED"));
  });

  const app = (o: Partial<AppSpec>): AppSpec => ({ id: "a1", name: "web", source: "IMAGE", image: "ghcr.io/acme/api:1", containerPort: 80, env: {}, ...o }) as AppSpec;
  it("every kind of deploy with a login says it; without one, or without a nonce, the script is the old one", () => {
    const compose = { source: "COMPOSE", image: undefined, composeFile: "services:\n  web:\n    image: ghcr.io/acme/api:1\n" } as Partial<AppSpec>;
    const adopt = { v: 1, project: "shop", workingDir: "/srv/shop", files: [{ path: "/srv/shop/docker-compose.yml", sha256: "a".repeat(64), bytes: 120 }], services: [{ name: "web", image: "ghcr.io/acme/api:1", ports: [], volumes: [] }], adoptedAt: "2026-12-05T10:00:00.000Z" };
    const git = { source: "GIT", image: undefined, gitUrl: "https://git.example/x.git" } as Partial<AppSpec>;
    const kinds: [string, (o: Partial<AppSpec>) => string][] = [
      ["image", (o) => buildRunScript(app(o), "v1")],
      ["pasted compose", (o) => buildComposeUpScript(app({ ...compose, ...o }))],
      ["adopted compose", (o) => buildComposeUpScript(app({ ...compose, composeAdopt: adopt, ...o } as Partial<AppSpec>))],
      ...(["DOCKERFILE", "NIXPACKS", "HEROKU"] as const).map((buildType): [string, (o: Partial<AppSpec>) => string] => [buildType, (o) => buildBuildOnlyScript(app({ ...git, buildType, ...o }), "v1")]),
    ];
    for (const [kind, script] of kinds) {
      expect([kind, script(APP).includes(`TUGRA_USED_IMAGE=${NONCE}:`)]).toEqual([kind, true]);
      for (const o of [{ markNonce: NONCE }, { registryAuth: AUTH }]) expect([kind, script(o).includes("TUGRA_USED_IMAGE")]).toEqual([kind, false]);
    }
    // the repository a team pushes to is the project's too, with the login of that registry
    const push = { registryPush: { tag: "ghcr.io/acme/shop:v1", auth: AUTH } } as Partial<AppSpec>;
    expect(buildBuildOnlyScript(app({ ...git, buildType: "DOCKERFILE", markNonce: NONCE, ...push }), "v1")).toMatch(/ghcr\.io\/acme\/shop:v1[\s\S]*TUGRA_USED_IMAGE=/);
  });
});

describe("reading those lines", () => {
  const line = (o: { nonce?: string; kind?: string; repo?: string } = {}) => `TUGRA_USED_IMAGE=${o.nonce ?? NONCE}:${o.kind ?? "private"}:${o.repo ?? "ghcr.io/acme/base"}`;
  it("only a whole line with the deploy's own nonce and a plain repository counts", () => {
    expect(parseUsedImageLine(line(), NONCE)).toEqual({ repo: "ghcr.io/acme/base", isPrivate: true });
    expect(parseUsedImageLine(`${line({ kind: "public", repo: "reg.io:5000/a/b" })}\r`, NONCE)).toEqual({ repo: "reg.io:5000/a/b", isPrivate: false });
    for (const [l, n] of [[line({ nonce: "f".repeat(32) }), NONCE], [`echo ${line()}`, NONCE], [line({ kind: "x" }), NONCE], [line({ repo: "nginx" }), NONCE], [line({ repo: "a/b:1" }), NONCE], [line({ repo: "a/../b" }), NONCE], [line({ repo: "a/b*" }), NONCE], [line(), null]] as const)
      expect([l, parseUsedImageLine(l, n)]).toEqual([l, null]);
  });
  it("however the chunks are cut", () => {
    const seen: string[] = [];
    const read = usedImageReader(NONCE, (u) => seen.push(u.repo));
    for (const c of `x\n${line()}\n${"y".repeat(9000)}${line({ repo: "a/late" })}\n${line({ repo: "a/b" })}\n`.match(/[\s\S]{1,7}/g)!) read(c);
    expect(seen).toEqual(["ghcr.io/acme/base", "a/b"]);
  });
});

describe("what the hub keeps of it", () => {
  /** Two projects (p1: env e1, app a1; p2: env e2) and the table, as the queries see them. */
  const store = () => {
    const projects: Record<string, string> = { e1: "p1", e2: "p2" };
    const apps = new Map([["a1", "e1"]]);
    let rows: { projectId: string | null; repo: string }[] = [];
    const same = (w: { projectId: string; repo?: string }) => (r: (typeof rows)[number]) => r.projectId === w.projectId && (w.repo === undefined || r.repo === w.repo);
    const prisma = {
      application: {
        findUnique: async ({ where }: { where: { id: string } }) => (apps.has(where.id) ? { environment: { projectId: projects[apps.get(where.id)!] } } : null),
        // the settings of a Git app with a login: no image name in them
        findMany: async ({ where }: { where: { environment: { project: { environments: { none: { id: string } } } } } }) =>
          [...apps].filter(([, e]) => projects[e] !== projects[where.environment.project.environments.none.id]).map(([id]) => ({ id, image: null, composeFile: null, registryAuthEnc: "enc", pushToRegistry: false, registry: null })),
      },
      privateImage: {
        findMany: async ({ where }: { where: { OR: [unknown, { project: { environments: { none: { id: string } } } }] } }) => rows.filter((r) => r.projectId === null || r.projectId !== projects[where.OR[1].project.environments.none.id]),
        deleteMany: async ({ where }: { where: { projectId: string; repo: string } }) => { rows = rows.filter((r) => !same(where)(r)); },
        updateMany: async ({ where }: { where: { projectId: string; repo: string } }) => ({ count: rows.filter(same(where)).length }),
        count: async ({ where }: { where: { projectId: string } }) => rows.filter(same(where)).length,
        createMany: async ({ data }: { data: { projectId: string; repo: string }[] }) => { rows.push(...data); },
      },
    };
    const repos = (environmentId: string) => loadForeignRepos(prisma as never, { decrypt: (x: string) => x }, { environmentId });
    return { prisma: prisma as never, apps, repos, rows: () => rows, orphan: () => { rows = rows.map((r) => ({ ...r, projectId: null })); } };
  };
  const base: UsedImage = { repo: "ghcr.io/acme/base", isPrivate: true };

  it("the image is closed to other projects, not to the app's own, and stays so when the app or its project is gone", async () => {
    const s = store();
    expect(await s.repos("e2")).toEqual([]); // an app with no record: nothing is closed
    await rememberUsedImage(s.prisma, "a1", base);
    await rememberUsedImage(s.prisma, "a1", base);
    expect(s.rows()).toHaveLength(1);
    expect([await s.repos("e2"), await s.repos("e1")]).toEqual([[base.repo], []]);
    s.apps.delete("a1");
    expect(await s.repos("e2")).toEqual([base.repo]);
    s.orphan();
    expect([await s.repos("e2"), await s.repos("e1")]).toEqual([[base.repo], [base.repo]]);
  });
  it("a public image closes nothing, and one that turned public is forgotten", async () => {
    const s = store();
    await rememberUsedImage(s.prisma, "a1", { repo: "acme/open", isPrivate: false });
    expect(await s.repos("e2")).toEqual([]);
    await rememberUsedImage(s.prisma, "a1", base);
    await rememberUsedImage(s.prisma, "a1", { ...base, isPrivate: false });
    expect(await s.repos("e2")).toEqual([]);
  });
  it("an app that is gone records nothing, and a project has a limit", async () => {
    const s = store();
    await rememberUsedImage(s.prisma, "gone", base);
    expect(s.rows()).toEqual([]);
    for (let i = 0; i < PRIVATE_IMAGES_PER_PROJECT; i += 1) s.rows().push({ projectId: "p1", repo: `acme/x${i}` });
    await rememberUsedImage(s.prisma, "a1", base);
    expect(s.rows()).toHaveLength(PRIVATE_IMAGES_PER_PROJECT);
  });
});
