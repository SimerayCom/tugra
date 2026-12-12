import { buildComposeUpScript, composeOverride } from "./compose-script";
import { buildComposeGitUpScript } from "./compose-git";
import { buildEffectiveCompose } from "./compose-effective";
import { assertSafeCompose } from "./compose-safety";
import type { AppSpec } from "./deploy-script";

// A compose app linked to a managed database (Redis, MariaDB, Postgres: the network is the same for every engine): the PLATFORM joins its
// containers to the managed-DB network; the tenant's own compose never names it, and every name a tenant may not take stays refused.
const STEP = "docker network connect tugra-net";
const store: AppSpec = { id: "abc", source: "COMPOSE", composeFile: "services:\n  web:\n    image: nginx\n  worker:\n    image: nginx\n", env: {}, hostPort: null, containerPort: null };
const git: AppSpec = { id: "abc", source: "COMPOSE", composePath: "docker-compose.yml", gitUrl: "https://github.com/u/r.git", gitBranch: "main", env: {}, hostPort: null, containerPort: null };
const policy = { project: "tugra_abc", dataRoot: "/etc/tugra/compose/abc", allowHostBinds: false, hubNetworks: [] as string[] };

describe("the deploy of a linked compose app joins the managed-DB network after `up`", () => {
  it("a stored compose: the step comes after up and ps, before the artifact is published, once", () => {
    const s = buildComposeUpScript({ ...store, dbNetwork: true });
    expect(s.split(STEP).length - 1).toBe(1);
    expect(s.indexOf(STEP)).toBeGreaterThan(s.indexOf(" up -d "));
    expect(s.indexOf(STEP)).toBeGreaterThan(s.indexOf(" ps\n"));
    expect(s).toContain("label=com.docker.compose.project=tugra_abc");
    expect(s).toContain("com.docker.compose.oneoff=False");
  });
  it("a forced deploy (--pull always) joins it too", () => {
    expect(buildComposeUpScript({ ...store, dbNetwork: true }, true)).toContain(STEP);
  });
  it("a compose cloned from git: the same step, after up", () => {
    const s = buildComposeGitUpScript({ ...git, dbNetwork: true }, "a".repeat(40));
    expect(s.split(STEP).length - 1).toBe(1);
    expect(s.indexOf(STEP)).toBeGreaterThan(s.indexOf(" up -d "));
  });
  it("an app that is not linked: the scripts carry no trace of it", () => {
    for (const s of [buildComposeUpScript(store), buildComposeUpScript({ ...store, dbNetwork: false }), buildComposeGitUpScript(git, "a".repeat(40))]) {
      expect(s).not.toContain("tugra-net");
    }
  });
  it("the Tugra override never lists the network (a service-name alias on the shared network would be a name the tenant chose)", () => {
    const o = composeOverride({ ...store, dbNetwork: true, domain: "app.example.com", composeWebService: "web" });
    expect(o).not.toContain("tugra-net");
    expect(composeOverride({ ...git, dbNetwork: true, serviceDomains: [{ service: "web", hostname: "a.example.com", port: 80 }] })).not.toContain("tugra-net");
  });
});

describe("the tenant still cannot name a Tugra network or a reserved name, linked or not", () => {
  const yaml = (body: string) => `services:\n  web:\n    image: nginx\n${body}\nnetworks:\n  tugra-net:\n    external: true\n`;
  it("a compose that declares tugra-net itself is refused (the platform attaches it, the tenant does not)", () => {
    const withNet = "services:\n  web:\n    image: nginx\n    networks: [tugra-net]\nnetworks:\n  tugra-net:\n    external: true\n";
    expect(() => assertSafeCompose(withNet, policy)).toThrow(/Tugra-managed network|external network/);
    expect(() => buildEffectiveCompose(withNet, {}, policy)).toThrow();
    expect(() => assertSafeCompose(yaml(""), { ...policy, hubNetworks: ["tugra-net"] })).toThrow(/Tugra-managed network/);
  });
  it("the proxy name stays out of reach on the same app: hostname, service name, alias and link", () => {
    for (const body of ["    hostname: tugra-proxy", "    networks:\n      default:\n        aliases: [tugra-proxy]", "    links: ['x:tugra-proxy']"]) {
      expect(() => buildEffectiveCompose(`services:\n  web:\n    image: nginx\n${body}\n`, {}, policy)).toThrow(/reserved name/);
    }
    expect(() => buildEffectiveCompose("services:\n  tugra-proxy:\n    image: nginx\n", {}, policy)).toThrow(/reserved name/);
  });
  it("a legitimate stack that reaches its database by the injected URI is accepted unchanged", () => {
    const ok = "services:\n  web:\n    image: nginx\n    environment:\n      DATABASE_URL: ${DATABASE_URL}\n      REDIS_URL: ${REDIS_URL}\n  worker:\n    image: nginx\n";
    expect(() => buildEffectiveCompose(ok, { DATABASE_URL: "mysql://u:p@tugra_db_x:3306/d", REDIS_URL: "redis://:p@tugra_db_y:6379" }, policy)).not.toThrow();
  });
});
