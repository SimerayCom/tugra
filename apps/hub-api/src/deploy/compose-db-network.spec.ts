import { buildComposeUpScript, composeOverride } from "./compose-script";
import { buildComposeGitUpScript } from "./compose-git";
import { buildEffectiveCompose } from "./compose-effective";
import { assertSafeCompose } from "./compose-safety";
import { composeHookPlan } from "./compose-hooks";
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

describe("the pre-deploy hook of a linked compose app joins the managed-DB network for its own run (a migration reaches its database)", () => {
  const hooked = (over: Partial<AppSpec> = {}): AppSpec =>
    ({ ...store, dbNetwork: true, composeHookService: "web", preDeployCommand: "npm run migrate", postDeployCommand: "npm run warm", ...over }) as AppSpec;
  const runLine = (s: string) => s.split("\n").find((l) => l.includes(" run --rm -T "))!;
  const upLine = (s: string) => s.split("\n").find((l) => / up -d /.test(l))!;
  const hookFile = (s: string) => s.match(/base64 -d > '?(\S+hook-db\.yml)'?/)?.[1];

  it("stored compose: the network is created, the hook-only override is written, used on the `run` line only, and removed", () => {
    const s = buildComposeUpScript(hooked());
    const file = hookFile(s)!;
    expect(file).toBeTruthy();
    expect(s).toContain("docker network create tugra-net");
    expect(s.indexOf("docker network create tugra-net")).toBeLessThan(s.indexOf(" run --rm -T "));
    expect(runLine(s)).toContain(`-f '${file}'`);
    expect(upLine(s)).not.toContain("hook-db.yml");
    expect(s).toContain(`rm -f '${file}'`);
    const b64 = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > '?\S+hook-db\.yml/)![1];
    const o = Buffer.from(b64, "base64").toString();
    expect(o).toBe('services:\n  "web":\n    networks:\n      - default\n      - tugra-net\nnetworks:\n  tugra-net:\n    external: true\n');
  });
  it("the post-deploy hook runs in the service container, which the attach step has joined by then", () => {
    const s = buildComposeUpScript(hooked());
    expect(s.indexOf(STEP)).toBeLessThan(s.indexOf("TUGRA_POSTDEPLOY: running"));
  });
  it("an app that is not linked, or has no pre-deploy hook, gets no hook override (the line is as it was)", () => {
    expect(buildComposeUpScript(hooked({ dbNetwork: false }))).not.toContain("hook-db.yml");
    expect(buildComposeUpScript(hooked({ preDeployCommand: undefined }))).not.toContain("hook-db.yml");
  });
  it("a compose cloned from git decides from the rendered stack", () => {
    const rendered = "services:\n  web:\n    image: nginx\n";
    const g = { ...git, dbNetwork: true, composeHookService: "web", preDeployCommand: "npm run migrate" } as AppSpec;
    const plan = composeHookPlan(g, rendered);
    const s = buildComposeGitUpScript(g, "a".repeat(40), false, plan, rendered);
    expect(hookFile(s)).toBeTruthy();
    expect(runLine(s)).toContain("hook-db.yml");
    expect(upLine(s)).not.toContain("hook-db.yml");
    expect(buildComposeGitUpScript({ ...g, dbNetwork: false }, "a".repeat(40), false, plan, rendered)).not.toContain("hook-db.yml");
  });
});
