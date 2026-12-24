import { buildRunScript, type AppSpec } from "../deploy/deploy-script";
import { mapApplication } from "../importer/sources/coolify-map";
import { planImport } from "../importer/import-planner";
import { foreignAppToCreateInput, foreignAppToPostCreateConfig } from "../importer/apply-map";
import { CreateAppSchema, INLINE_DOCKERFILE_MAX } from "./dto";
import { isGitSourced, movePrebuildEligible } from "./move-build";

// A Dockerfile app: source GIT, the Dockerfile text on the app, no repository.
const text = "FROM alpine:3.20\nCOPY --from=busybox /bin/busybox /bb\n";
const spec: AppSpec = { id: "abc", source: "GIT", image: null, gitUrl: null, gitBranch: null, buildType: "DOCKERFILE", inlineDockerfile: text, containerPort: 80 } as AppSpec;

describe("Dockerfile app: create input", () => {
  const ok = { name: "df", serverId: "s1", source: "GIT", inlineDockerfile: text };

  it("accepts source GIT with the text and no repository", () => {
    expect(CreateAppSchema.safeParse(ok).success).toBe(true);
    expect(CreateAppSchema.safeParse({ ...ok, buildType: "DOCKERFILE" }).success).toBe(true);
  });

  it.each([
    ["gitUrl", { gitUrl: "https://github.com/o/r.git" }],
    ["gitBranch", { gitBranch: "main" }],
    ["gitToken", { gitToken: "t" }],
    ["baseDirectory", { baseDirectory: "apps/api" }],
    ["dockerfilePath", { dockerfilePath: "Dockerfile" }],
    ["image", { image: "nginx" }],
    ["another build type", { buildType: "NIXPACKS" }],
    ["source IMAGE", { source: "IMAGE", image: "nginx" }],
    ["no FROM", { inlineDockerfile: "RUN x\n" }],
    ["over 48 KiB", { inlineDockerfile: "FROM a\n#" + "x".repeat(INLINE_DOCKERFILE_MAX) }],
  ])("refuses it with %s", (_name, extra) => {
    expect(CreateAppSchema.safeParse({ ...ok, ...extra }).success).toBe(false);
  });
});

describe("Dockerfile app: deploy script", () => {
  const BD = "/etc/tugra/builds/abc";

  it("builds in a new empty directory, with no git command and no commit marker", () => {
    const s = buildRunScript({ ...spec, baseDirectory: "apps/api", buildArgs: { A: "1" } } as AppSpec, "v1");
    expect(s).toContain(`rm -rf ${BD} && mkdir -p ${BD}\n`);
    expect(s).toContain(`( umask 077; printf %s`);
    expect(s).toMatch(new RegExp(`docker build .*--build-arg 'A=1' --build-arg 'BUILDKIT_CACHE_MOUNT_NS=abc' -t tugra_abc:v1 -f '${BD}\\.args\\.Dockerfile' ${BD}(\\s|;|$)`, "m"));
    expect(s).not.toMatch(/\bgit (clone|checkout|log|rev-parse|fetch|submodule)\b/);
    expect(s).not.toContain("TUGRA_COMMIT");
    expect(s).not.toContain("apps/api");
  });
});

describe("Dockerfile app: app moves", () => {
  it("has no commit to pin and nothing to pre-build", () => {
    expect(isGitSourced(spec as never)).toBe(false);
    expect(movePrebuildEligible(spec as never)).toBe(false);
  });
});

describe("Dockerfile app: Coolify import", () => {
  const row = { uuid: "d", name: "df", build_pack: "dockerfile", git_repository: "coollabsio/coolify", git_branch: "main", dockerfile: text, ports_exposes: "3000" };
  const ctx = { envs: [], volumes: [] };
  const fleet = (apps: ReturnType<typeof mapApplication>[]) => ({ servers: [], apps, databases: [], services: [], volumes: [], sharedEnv: [], warnings: [] });

  it("is not blocked and not warned about when the text can be read", () => {
    const a = mapApplication(row, ctx);
    expect(a.notCarried).toBeUndefined();
    expect(planImport(fleet([a]), { sourceKind: "coolify" }).items[0].risks.filter((r) => r.level === "blocker")).toEqual([]);
  });

  it("stays blocked with a reason when the text cannot be read", () => {
    const a = mapApplication({ ...row, dockerfile: undefined }, ctx);
    expect(a.notCarried).toEqual([expect.objectContaining({ field: "inlineDockerfile", level: "warn" })]);
    expect(planImport(fleet([a]), { sourceKind: "coolify" }).items[0].risks).toEqual([expect.objectContaining({ level: "blocker", code: "app.git.missing" })]);
  });

  it("is created with the text and no repository, and push-to-deploy is left alone", () => {
    const a = { ...mapApplication(row, ctx), autoDeploy: true };
    const input = foreignAppToCreateInput(a, {}, { serverId: "s1", inlineDockerfile: text });
    expect(input).toMatchObject({ source: "GIT", buildType: "DOCKERFILE", inlineDockerfile: text, containerPort: 3000 });
    for (const k of ["gitUrl", "gitBranch", "dockerfilePath", "baseDirectory"]) expect(input).not.toHaveProperty(k);
    expect(CreateAppSchema.safeParse(input).success).toBe(true);
    expect(foreignAppToPostCreateConfig(a).autoDeploy).toBeUndefined();
  });
});
