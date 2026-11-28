import { coolifyRouting, coolifyRuntimeEnv, mapApplication, mapDatabase } from "./coolify-map";
import { foreignAppToCreateInput, foreignAppToIngressPlan } from "../apply-map";
import { coolifyEffectiveRunOptions } from "./coolify-run-options";

const git = { uuid: "u1abc", name: "web", build_pack: "nixpacks", git_repository: "o/r", git_branch: "main", ports_exposes: "8080,9000" } as const;

describe("Coolify's injected runtime env (ApplicationDeploymentJob)", () => {
  it("adds PORT (first exposed port) and HOST=0.0.0.0 to a non-compose app that defines neither", () => {
    const app = mapApplication({ ...git }, { envs: [{ key: "API_KEY" }], volumes: [] });
    const input = foreignAppToCreateInput(app, { API_KEY: "k" }, { serverId: "s" });
    expect(input.env).toMatchObject({ API_KEY: "k", PORT: "8080", HOST: "0.0.0.0" });
  });

  it("never overrides a variable the user defined (Coolify checks the row, whatever its value)", () => {
    const app = mapApplication({ ...git }, { envs: [{ key: "PORT" }, { key: "HOST" }], volumes: [] });
    const input = foreignAppToCreateInput(app, { PORT: "3000", HOST: "127.0.0.1" }, { serverId: "s" });
    expect(input.env).toMatchObject({ PORT: "3000", HOST: "127.0.0.1" });
    // a row whose value could not be read is still the user's: Coolify's default is not slipped in
    const unread = foreignAppToCreateInput(app, {}, { serverId: "s" });
    expect(unread.env?.PORT).toBeUndefined();
    expect(unread.env?.HOST).toBeUndefined();
  });

  it("carries COOLIFY_URL / COOLIFY_FQDN the way the parsing version sets them, plus the branch and the resource uuid", () => {
    const v5 = coolifyRuntimeEnv({ ...git, fqdn: "https://a.example.com", compose_parsing_version: "5" }, "git", []);
    expect(Object.fromEntries(v5.map((e) => [e.key, e.value]))).toEqual({
      PORT: "8080",
      HOST: "0.0.0.0",
      COOLIFY_URL: "https://a.example.com",
      COOLIFY_FQDN: "a.example.com",
      COOLIFY_BRANCH: "main",
      COOLIFY_RESOURCE_UUID: "u1abc",
    });
    const v1 = coolifyRuntimeEnv({ ...git, fqdn: "https://a.example.com", compose_parsing_version: "1" }, "git", []);
    expect(Object.fromEntries(v1.map((e) => [e.key, e.value]))).toMatchObject({ COOLIFY_FQDN: "https://a.example.com", COOLIFY_URL: "a.example.com" });
    // an unknown parsing version: which name holds which value cannot be told, so neither is invented
    const unknown = coolifyRuntimeEnv({ ...git, fqdn: "https://a.example.com" }, "git", []);
    expect(unknown.map((e) => e.key)).not.toContain("COOLIFY_URL");
  });

  it("leaves a compose app alone (its variables come from Coolify's compose parser)", () => {
    expect(coolifyRuntimeEnv({ ...git }, "compose", [])).toEqual([]);
    const app = mapApplication({ ...git, build_pack: "dockercompose" }, { envs: [], volumes: [] });
    expect(app.runtimeEnv).toBeUndefined();
  });
});

describe("Coolify's routing switches", () => {
  it("strips a path domain's prefix by default (is_stripprefix_enabled is on unless turned off)", () => {
    const app = mapApplication({ ...git, fqdn: "https://example.com/api" }, { envs: [], volumes: [] });
    expect(app.domains?.[0]).toMatchObject({ host: "example.com", path: "/api", stripPath: true });
    expect(foreignAppToIngressPlan(app).domainOptions).toMatchObject({ pathPrefix: "/api", stripPrefix: true });
    const off = mapApplication({ ...git, fqdn: "https://example.com/api", settings: { is_stripprefix_enabled: false } }, { envs: [], volumes: [] });
    expect(foreignAppToIngressPlan(off).domainOptions).toMatchObject({ pathPrefix: "/api", stripPrefix: false });
  });

  it("never strips for a Ghost image (Coolify does not)", () => {
    expect(coolifyRouting({ docker_registry_image_name: "ghost", settings: null }).stripPrefix).toBe(false);
  });

  it("carries gzip (on by default) as the app's compress option", () => {
    const app = mapApplication({ ...git, fqdn: "https://example.com" }, { envs: [], volumes: [] });
    expect(foreignAppToIngressPlan(app).domainOptions).toMatchObject({ gzip: true });
    const off = mapApplication({ ...git, fqdn: "https://example.com", settings: { is_gzip_enabled: false } }, { envs: [], volumes: [] });
    expect(foreignAppToIngressPlan(off).domainOptions?.gzip).toBeUndefined();
  });

  it("says out loud that an app served on plain http too (Force HTTPS off) will be redirected", () => {
    const app = mapApplication({ ...git, fqdn: "https://example.com", settings: { is_force_https_enabled: false } }, { envs: [], volumes: [] });
    expect(app.notCarried).toEqual(expect.arrayContaining([expect.objectContaining({ field: "forceHttps", level: "warn", reasonCode: "coolify_force_https_off" })]));
    const on = mapApplication({ ...git, fqdn: "https://example.com" }, { envs: [], volumes: [] });
    expect((on.notCarried ?? []).some((n) => n.field === "forceHttps")).toBe(false);
  });
});

describe("database TLS on a copy", () => {
  it("names the engine and what its clients see when a copy cannot keep Coolify's TLS (Redis family, MySQL, MariaDB, Mongo)", () => {
    const r = mapDatabase({ uuid: "d1", name: "cache", database_type: "standalone-redis", image: "redis:7.2", enable_ssl: true }, { volumes: [] });
    expect(r.notCarried).toEqual(expect.arrayContaining([expect.objectContaining({ field: "tls", level: "warn", reasonCode: "coolify_db_tls", reasonParams: { engine: "REDIS", impact: "rediss:// clients on port 6380 cannot connect" } })]));
    const m = mapDatabase({ uuid: "d2", name: "db", database_type: "standalone-mysql", image: "mysql:8", enable_ssl: true }, { volumes: [] });
    expect(m.notCarried).toEqual(expect.arrayContaining([expect.objectContaining({ field: "tls", reasonCode: "coolify_db_tls" })]));
  });
  it("a Postgres copy says its certificate is a new one (clients that verify Coolify's CA reject it); no TLS, no line", () => {
    const p = mapDatabase({ uuid: "d3", name: "pg", database_type: "standalone-postgresql", image: "postgres:16", enable_ssl: true }, { volumes: [] });
    expect(p.notCarried).toEqual(expect.arrayContaining([expect.objectContaining({ field: "tls", reasonCode: "coolify_db_tls_cert" })]));
    const off = mapDatabase({ uuid: "d4", name: "pg", database_type: "standalone-postgresql", image: "postgres:16" }, { volumes: [] });
    expect((off.notCarried ?? []).some((n) => n.field === "tls")).toBe(false);
  });
});

describe("Coolify's custom Docker run options, as Coolify applies them", () => {
  it("keeps the options Coolify honours and drops the ones it never applied (-e, -v, --network, --memory, --label, --add-host, ...)", () => {
    const r = coolifyEffectiveRunOptions("--cap-add=NET_ADMIN --cap-add SYS_NICE --ulimit nofile=262144:262144 --init --privileged --shm-size 1g -e SECRET=x -v /a:/b --network host --memory 512m --label a=b --add-host x:1.2.3.4 --restart always");
    expect(r.flags).toBe("--cap-add NET_ADMIN --cap-add SYS_NICE --ulimit nofile=262144:262144 --init --privileged --shm-size 1g");
    expect(r.ignored).toEqual(["--add-host", "--label", "--memory", "--network", "--restart"]);
    expect(r.flags).not.toContain("SECRET");
  });
  it("a value is cut at its first '-' the way Coolify's expression cuts it (that is what ran on Coolify)", () => {
    expect(coolifyEffectiveRunOptions("--security-opt apparmor=docker-default").flags).toBe("--security-opt apparmor=docker");
  });
  it("gpus, hostname and a one-word entrypoint come along; an entrypoint of several words is named instead", () => {
    expect(coolifyEffectiveRunOptions("--gpus device=0,1 --hostname box1").flags).toBe("--gpus device=0,1 --hostname box1");
    expect(coolifyEffectiveRunOptions("--entrypoint /start.sh").flags).toBe("--entrypoint /start.sh");
    expect(coolifyEffectiveRunOptions('--entrypoint "python -c run"')).toMatchObject({ flags: "", unsupported: ["--entrypoint"] });
  });
});
