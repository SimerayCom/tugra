import { mapApplication, mapDatabase } from "./coolify-map";
import { foreignAppToPostCreateConfig, foreignAppToIngressPlan } from "../apply-map";
import { buildCoverage } from "../coverage";

const ctx = { envs: [], volumes: [] };
const base = { uuid: "a1", name: "api", build_pack: "dockerimage", docker_registry_image_name: "ghcr.io/acme/api", docker_registry_image_tag: "2.1.0", ports_exposes: "3000" };

describe("what Coolify RUNS is carried by a move", () => {
  it("an app keeps its published ports, limits, health check, build target and gate user", () => {
    const a = mapApplication(
      {
        ...base,
        ports_mappings: "9000:9000,5353:53/udp",
        limits_memory: "1g",
        limits_cpus: "2",
        health_check_enabled: true,
        health_check_path: "/healthz",
        health_check_port: 3000,
        health_check_return_code: 200,
        health_check_interval: 15,
        dockerfile_target_build: "prod",
        is_http_basic_auth_enabled: true,
        http_basic_auth_username: "ops",
      },
      ctx,
    );
    expect(a.publishedPorts).toEqual([
      { hostPort: 9000, containerPort: 9000, protocol: "tcp" },
      { hostPort: 5353, containerPort: 53, protocol: "udp" },
    ]);
    expect(a.limits).toEqual({ memoryMb: 1024, cpus: 2 });
    expect(a.healthcheck).toEqual({ type: "http", path: "/healthz", port: 3000, expectedStatus: 200, interval: 15 });
    expect(a.dockerBuildTarget).toBe("prod");
    expect(a.basicAuth).toEqual({ users: ["ops"] });
    expect(a.notCarried).toBeUndefined(); // nothing is left over: the plan has nothing to excuse
    expect(JSON.stringify(a)).not.toMatch(/password/i);
  });

  it("an app with none of them maps as before (no new keys)", () => {
    const a = mapApplication({ ...base, ports_mappings: "", limits_memory: "0", limits_cpus: "0", health_check_enabled: false, is_http_basic_auth_enabled: false }, ctx);
    for (const k of ["publishedPorts", "limits", "healthcheck", "dockerBuildTarget", "basicAuth", "notCarried"]) expect(k in a).toBe(false);
  });

  it("the carried values reach the Tugra setters: limits, health check and published ports", () => {
    const a = mapApplication({ ...base, ports_mappings: "9000:9000", limits_memory: "512m", limits_memory_swap: "1g", health_check_enabled: true, health_check_path: "/up", health_check_method: "head", health_check_scheme: "https" }, ctx);
    const cfg = foreignAppToPostCreateConfig(a);
    expect(cfg.limits).toMatchObject({ memoryMb: 512, memorySwapMb: 1024 });
    expect(cfg.healthCheck).toMatchObject({ type: "HTTP", path: "/up", method: "HEAD", scheme: "https" });
    expect(cfg.unmapped).toEqual([]);
    expect(foreignAppToIngressPlan(a).extraPorts).toEqual([{ hostPort: 9000, containerPort: 9000, protocol: "tcp" }]);
  });

  it("a health check Tugra refuses is reported, not dropped silently", () => {
    const a = mapApplication({ ...base, health_check_enabled: true, health_check_path: "/up?x=1&y=2" }, ctx);
    const cfg = foreignAppToPostCreateConfig(a);
    expect(cfg.healthCheck).toBeUndefined();
    expect(cfg.unmapped.map((u) => u.field)).toEqual(["healthcheck"]);
  });

  it("run options and deploy hooks ride along from the re-read text; a compose app states that it cannot carry its hooks", () => {
    const a = mapApplication({ ...base, custom_docker_run_options: "--init --shm-size=1g", pre_deployment_command: "migrate" }, ctx);
    expect(a.sourceExtras).toEqual({ runOptions: true, hooks: true });
    expect(a.notCarried!.map((n) => `${n.level}:${n.field}`).sort()).toEqual(["info:deployHooks", "info:dockerOptions"]);
    const cfg = foreignAppToPostCreateConfig(a, { unmapped: [], runOptions: "--init --shm-size=1g", hooks: { before: "migrate" } });
    expect(cfg.dockerOptions).toBe("--init --shm-size=1g");
    expect(cfg.deployHooks).toEqual({ before: "migrate", after: null });
    const compose = mapApplication({ uuid: "c1", name: "stack", build_pack: "dockercompose", git_repository: "acme/stack", git_branch: "main", post_deployment_command: "x" }, ctx);
    expect(compose.notCarried!.find((n) => n.field === "deployHooks")).toMatchObject({ level: "warn", reasonCode: "coolify_deploy_hooks_compose" });
    expect(foreignAppToPostCreateConfig(compose, { unmapped: [], hooks: { after: "x" } }).deployHooks).toBeUndefined();
  });

  it("a restart policy other than unless-stopped is carried; the default and a compose app carry nothing", () => {
    const a = { ...mapApplication(base, ctx), restart: "always" };
    expect(foreignAppToPostCreateConfig(a).restartPolicy).toEqual({ restartPolicy: "always" });
    expect(foreignAppToPostCreateConfig({ ...a, restart: "on-failure:5" }).restartPolicy).toEqual({ restartPolicy: "on-failure", maxRetries: 5 });
    expect(foreignAppToPostCreateConfig({ ...a, restart: "unless-stopped" }).restartPolicy).toBeUndefined();
  });

  it("a database keeps its hard limits", () => {
    const d = mapDatabase({ uuid: "d1", name: "main", database_type: "standalone-postgresql", image: "postgres:17", limits_memory: "2g", limits_cpus: "1.5" }, { volumes: [] });
    expect(d.limits).toEqual({ memoryMb: 2048, cpus: 1.5 });
    const none = mapDatabase({ uuid: "d2", name: "x", database_type: "standalone-postgresql", image: "postgres:17", limits_memory: "0", limits_cpus: "0" }, { volumes: [] });
    expect("limits" in none).toBe(false);
  });

  it("a database's run options and init scripts have no Tugra target: they are named in the plan, not dropped quietly", () => {
    const d = mapDatabase({ uuid: "d3", name: "x", database_type: "standalone-postgresql", image: "postgres:17", presence: { custom_docker_run_options: true, init_scripts: true } }, { volumes: [] });
    expect(d.notCarried!.map((n) => `${n.level}:${n.field}`).sort()).toEqual(["warn:dockerOptions", "warn:initScripts"]);
  });

  it("the review shows what changes at the door of an app (an http-only host that becomes https) as a warning, not a footnote", () => {
    const a = mapApplication({ ...base, fqdn: "http://plain.example.test" }, ctx);
    const cov = buildCoverage({ servers: [], apps: [a], databases: [], services: [], volumes: [], sharedEnv: [], warnings: [] }, { sourceKind: "coolify" });
    const entry = cov!.apps.flatMap((x) => x.notCarried).find((n) => n.field.endsWith(" https"));
    expect(entry).toMatchObject({ level: "warn" });
  });
});
