import { buildBuildOnlyScript, buildRunScript, type AppSpec } from "./deploy-script";
import { buildPolicyWriteSteps, buildSourcePolicy, cacheNamespaceArg } from "./build-isolation";
import { composeEnv, trustedDotenv } from "./compose-env";
import { buildComposeGitUpScript } from "./compose-git";
import { isHostExportSafeKey } from "../common/env-key";

/** The rule the way BuildKit applies it: the last match decides, `*` is any run of characters. */
function allowed(appId: string, ref: string): boolean {
  let ok = true;
  for (const r of JSON.parse(buildSourcePolicy(appId)).rules as { action: string; selector: { identifier: string } }[]) {
    const re = new RegExp(`^${r.selector.identifier.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);
    if (re.test(`docker-image://${ref}`)) ok = r.action === "ALLOW";
  }
  return ok;
}

const git = { id: "clxaaa", name: "a", source: "GIT", gitUrl: "https://x/y.git", buildType: "DOCKERFILE", port: 80 } as unknown as AppSpec;

describe("what a build may read of other apps", () => {
  it("another app's image and the platform's own local names are refused; the app's own and public images are not", () => {
    for (const ref of ["docker.io/library/tugra_clxbbb:v1", "docker.io/library/tugra_clxbbb-web:latest", "docker.io/library/tugra_clxaaab:v1", "docker.io/library/tugra_clxbbb@sha256:aa", "ghcr.io/org/tugra_clxbbb:v1", "localhost/tugra-exact/app-clxbbb:v1"]) {
      expect([ref, allowed("clxaaa", ref)]).toEqual([ref, false]);
    }
    for (const ref of ["docker.io/library/tugra_clxaaa:v1", "docker.io/library/tugra_clxaaa-web:latest", "docker.io/library/tugra_clxaaa@sha256:aa", "ghcr.io/org/tugra_clxaaa:v1", "localhost/tugra-exact/app-clxaaa:v1", "docker.io/library/tugra-mine:1", "docker.io/library/nginx:alpine", "ghcr.io/simeraycom/tugra-agent:1"]) expect([ref, allowed("clxaaa", ref)]).toEqual([ref, true]);
    expect(() => buildSourcePolicy("a*")).toThrow();
  });

  it.each(["DOCKERFILE", "STATIC", "NIXPACKS"] as const)("%s: the policy is written and exported before the build, and removed after it", (buildType) => {
    const lines = buildRunScript({ ...git, buildType } as AppSpec, "v1").split("\n");
    const path = "/etc/tugra/builds/clxaaa.sources.json";
    const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
    const wrote = lines.indexOf(buildPolicyWriteSteps("clxaaa", path)[1]);
    const exported = lines.indexOf(`export EXPERIMENTAL_BUILDKIT_SOURCE_POLICY='${path}' DOCKER_BUILDKIT=1`);
    const built = at(/^(docker build|nixpacks build) /);
    expect(wrote).toBeGreaterThan(-1);
    expect(exported).toBeGreaterThan(wrote);
    expect(built).toBeGreaterThan(exported);
    expect(at(/^rm -rf \S+ \S+\.sources\.json$/)).toBeGreaterThan(built);
  });

  it("the cache namespace comes after an argument of the same name that the app sets", () => {
    for (const buildType of ["DOCKERFILE", "STATIC"] as const) {
      const s = buildBuildOnlyScript({ ...git, buildType, buildCommand: "npm run build", buildArgs: { BUILDKIT_CACHE_MOUNT_NS: "clxbbb" } } as AppSpec, "v1");
      const line = s.split("\n").find((l) => l.startsWith("docker build "))!;
      expect(line.lastIndexOf(cacheNamespaceArg({ id: "clxaaa" }))).toBeGreaterThan(line.indexOf("BUILDKIT_CACHE_MOUNT_NS=clxbbb"));
    }
  });

  it("the namespace is keyed: another app's cannot be worked out from its id", () => {
    const of = (id: string, buildCacheSalt: string) => cacheNamespaceArg({ id, buildCacheSalt });
    expect(of("clxaaa", "s1")).toMatch(/BUILDKIT_CACHE_MOUNT_NS=[0-9a-f]{32}'/);
    expect(of("clxaaa", "s1")).toBe(of("clxaaa", "s1"));
    expect(of("clxaaa", "s1")).not.toBe(of("clxbbb", "s2"));
    expect(buildRunScript({ ...git, buildCacheSalt: "s1" }, "v1")).toContain(of("clxaaa", "s1"));
  });

  it("a stack from a repository builds under the same rules, after its own variables; only the build gets them", () => {
    const app = { id: "clxaaa", name: "a", source: "COMPOSE_GIT", gitUrl: "https://x/y.git", composePath: "docker-compose.yml", env: { A: "x\ny" }, envMeta: { A: { multiline: true } } } as unknown as AppSpec;
    const lines = buildComposeGitUpScript(app, "0".repeat(64)).split("\n");
    const mine = lines.filter((l) => l.includes("EXPERIMENTAL_BUILDKIT_SOURCE_POLICY="));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatch(/ A="\$TUGRA_ML_0" EXPERIMENTAL_BUILDKIT_SOURCE_POLICY='[^']+\/build-sources\.json' docker compose .* build --build-arg 'BUILDKIT_CACHE_MOUNT_NS=clxaaa'$/);
    expect(mine[0].startsWith(composeEnv().trimEnd())).toBe(true);
  });

  it("an app cannot hand the builder settings of its own", () => {
    expect(trustedDotenv({ EXPERIMENTAL_BUILDKIT_SOURCE_POLICY: "/x", DOCKER_HOST: "h", BUILDKIT_HOST: "h", EXPERIMENTAL_UI: "1" })).toEqual({ BUILDKIT_HOST: "h", EXPERIMENTAL_UI: "1" });
    expect(isHostExportSafeKey("EXPERIMENTAL_BUILDKIT_SOURCE_POLICY")).toBe(false);
    expect(isHostExportSafeKey("EXPERIMENTAL_UI")).toBe(true);
  });
});
