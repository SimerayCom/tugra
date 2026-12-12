import { parse as parseYaml } from "yaml";
import { buildRunScript, buildRollingDeployScript, type AppSpec } from "./deploy-script";
import { buildComposeUpScript, composeOverride } from "./compose-script";
import { buildComposeGitUpScript } from "./compose-git";
import { buildServiceDeployScript, type ServiceDeployOpts } from "./service-script";
import { buildEffectiveCompose } from "./compose-effective";
import { assertSafeCompose, evaluateComposePolicy } from "./compose-safety";
import { assertSafeDockerOptions } from "./docker-options-safety";
import { composeNetRawDropServices, DROP_NET_RAW_FLAG, keepsNetRaw, netRawFlags } from "./net-raw";
import { buildDatabaseRunScript, type DbSpec } from "../databases/database-script";

// NET_RAW is dropped from every container that runs tenant code unless the instance owner opted the app in: a tenant that keeps raw sockets
// can forge source addresses and send ARP replies on the networks it shares with other tenants and the ingress proxy.
const FLAG = "--cap-drop NET_RAW";
const count = (s: string, t: string): number => s.split(t).length - 1;
const classic: AppSpec = { id: "abc", source: "IMAGE", image: "nginx:alpine", env: { A: "1" }, hostPort: null, containerPort: 80 } as AppSpec;
const owner = { allowPrivilegedDockerOptions: true };
const policy = { project: "tugra_abc", dataRoot: "/etc/tugra/compose/abc", allowHostBinds: false, hubNetworks: [] as string[] };

describe("the policy", () => {
  it("drops it unless the owner opted in", () => {
    expect(DROP_NET_RAW_FLAG).toBe(FLAG);
    expect(netRawFlags({})).toBe(FLAG);
    expect(netRawFlags({ allowPrivilegedDockerOptions: false })).toBe(FLAG);
    expect(netRawFlags({ allowPrivilegedDockerOptions: null })).toBe(FLAG);
    expect(netRawFlags(owner)).toBe("");
    expect(keepsNetRaw(owner)).toBe(true);
    expect(keepsNetRaw({})).toBe(false);
  });
});

describe("a classic app (image, git, preview, taken-over): the run line drops it", () => {
  const runLine = (s: string) => s.split("\n").find((l) => l.includes("docker run -d"))!;
  it("every deploy strategy shares the line", () => {
    expect(count(runLine(buildRunScript(classic, "v1")), FLAG)).toBe(1);
    expect(count(runLine(buildRunScript({ ...classic, domain: "a.example.com", dbNetwork: true }, "v1")), FLAG)).toBe(1);
    const rolling = buildRollingDeployScript({ ...classic, domain: "a.example.com" }, "v2", { probe: { kind: "httpExternal", port: 80, path: "/" }, retries: 10, intervalSec: 3, startPeriodSec: 5 });
    expect(rolling).toContain(FLAG);
  });
  it("a taken-over app (a run carry from the source) and an app with its own options get it once", () => {
    const carried = { ...classic, runCarry: { v: 1, host: { capDrop: ["MKNOD"] } }, dockerOptions: "--memory-reservation 64m" } as AppSpec;
    expect(count(runLine(buildRunScript(carried, "v1")), FLAG)).toBe(1);
    expect(runLine(buildRunScript(carried, "v1"))).toContain("--cap-drop 'MKNOD'");
  });
  it("the one-shot pre-deploy hook runs without it too", () => {
    const hooked = buildRunScript({ ...classic, preDeployCommand: "npm run migrate" }, "v1");
    const hook = hooked.split("\n").find((l) => l.includes("TUGRA_PREDEPLOY: ok"))!;
    expect(hook).toContain(FLAG);
  });
  it("an app whose owner opted in keeps Docker's default capabilities (the line is as it was)", () => {
    expect(buildRunScript({ ...classic, ...owner }, "v1")).not.toContain("NET_RAW");
    expect(buildRunScript({ ...classic, ...owner, preDeployCommand: "x" }, "v1")).not.toContain("NET_RAW");
  });
});

describe("a swarm service: every task drops it, on create and on update", () => {
  const o = (over: Partial<ServiceDeployOpts> = {}): ServiceDeployOpts => ({ serviceName: "tugra_abc", ref: "ghcr.io/org/tugra_abc:v1", replicas: 2, network: "tugra-swarm", env: {}, pollSec: 60, ...over });
  it("both the create and the update carry the flag", () => {
    const s = buildServiceDeployScript(o());
    expect(s).toMatch(/docker service create --detach [^\n]*--cap-drop NET_RAW/);
    expect(s).toMatch(/docker service update --detach [^\n]*--cap-drop NET_RAW/);
  });
  it("an owner's opt-in leaves it out", () => {
    expect(buildServiceDeployScript(o({ keepNetRaw: true }))).not.toContain("NET_RAW");
  });
});

describe("a managed database drops it (nothing a database runs needs raw sockets)", () => {
  const db = (over: Partial<DbSpec> = {}): DbSpec =>
    ({ id: "db1", engine: "POSTGRES", image: "postgres:16", port: 5432, hostPort: null, credentials: { username: "tugra", password: "p@ss", database: "appdb" }, ...over }) as DbSpec;
  it("Postgres, Redis and MariaDB", () => {
    for (const [engine, image] of [["POSTGRES", "postgres:16"], ["REDIS", "redis:7-alpine"], ["MARIADB", "mariadb:11"]] as const) {
      expect(count(buildDatabaseRunScript(db({ engine, image })), FLAG)).toBe(1);
    }
  });
  it("a database that the source ran WITH the capability keeps it (Docker refuses one that is added and dropped)", () => {
    const withCap = db({ runSpec: { v: 1, image: "postgres:16", env: [], host: { capAdd: ["NET_RAW"] } } } as Partial<DbSpec>);
    expect(buildDatabaseRunScript(withCap)).not.toContain(FLAG);
  });
});

describe("a compose stack: every service is stamped, and the stamp never conflicts with a capability a service adds", () => {
  const yaml = "services:\n  web:\n    image: nginx\n  worker:\n    image: nginx\n    cap_drop: [MKNOD]\n  net:\n    image: nginx\n    cap_add: [NET_RAW]\n  all:\n    image: nginx\n    cap_add: [ALL]\n  priv:\n    image: nginx\n    privileged: true\n";
  it("the services that get it: all but the ones that add it (or ALL) or run privileged", () => {
    expect(composeNetRawDropServices(yaml, {})).toEqual(["web", "worker"]);
    expect(composeNetRawDropServices(yaml, owner)).toEqual([]);
    expect(composeNetRawDropServices("", {})).toEqual([]);
    expect(composeNetRawDropServices("services: [", {})).toEqual([]);
    expect(composeNetRawDropServices("services:\n  'bad key!':\n    image: x\n", {})).toEqual([]);
  });
  it("the override carries a cap_drop per service, merged over the tenant's own", () => {
    const app = { id: "abc", source: "COMPOSE", composeFile: "services:\n  web:\n    image: nginx\n    restart: always\n  worker:\n    image: nginx\n    restart: always\n", env: {}, hostPort: null, containerPort: null } as AppSpec;
    const doc = parseYaml(composeOverride(app)) as { services: Record<string, { cap_drop: string[] }> };
    expect(doc.services.web.cap_drop).toEqual(["NET_RAW"]);
    expect(doc.services.worker.cap_drop).toEqual(["NET_RAW"]);
    expect(composeOverride({ ...app, ...owner })).toBe("services:\n");
  });
  it("a stored compose deploy writes it and layers it on up (hooks run on the same layered files)", () => {
    const app = { id: "abc", source: "COMPOSE", composeFile: "services:\n  web:\n    image: nginx\n    restart: always\n", env: {}, hostPort: null, containerPort: null } as AppSpec;
    const s = buildComposeUpScript(app);
    expect(s).toMatch(/base64 -d > \S*docker-compose\.tugra\.yml/);
    expect(s).toMatch(/-f \S*docker-compose\.tugra\.yml [^\n]*up -d/);
    const o = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \S*docker-compose\.tugra\.yml/);
    expect(Buffer.from(o![1], "base64").toString()).toContain("NET_RAW");
    expect(buildComposeUpScript({ ...app, ...owner })).not.toMatch(/docker-compose\.tugra\.yml/);
  });
  it("a compose cloned from git decides from the rendered stack the hub validated", () => {
    const git = { id: "abc", source: "COMPOSE", composePath: "docker-compose.yml", gitUrl: "https://github.com/u/r.git", gitBranch: "main", env: {}, hostPort: null, containerPort: null } as AppSpec;
    const rendered = "services:\n  web:\n    image: nginx\n    restart: always\n";
    const s = buildComposeGitUpScript(git, "a".repeat(40), false, null, rendered);
    const o = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \S*override\.yml/);
    expect(o).toBeTruthy();
    expect(Buffer.from(o![1], "base64").toString()).toContain("NET_RAW");
    expect(buildComposeGitUpScript({ ...git, ...owner }, "a".repeat(40), false, null, rendered)).not.toMatch(/override\.yml/);
  });
});

describe("nobody but the owner can bring it back", () => {
  it("cap_add NET_RAW is refused in a compose, with the reason", () => {
    const yaml = "services:\n  web:\n    image: nginx\n    cap_add: [NET_RAW]\n";
    expect(() => assertSafeCompose(yaml)).toThrow(/NET_RAW .*only the instance owner/);
    expect(() => assertSafeCompose(yaml.replace("NET_RAW", "CAP_NET_RAW"))).toThrow(/NET_RAW/);
    expect(() => buildEffectiveCompose(yaml, {}, policy)).toThrow(/NET_RAW/);
    expect(evaluateComposePolicy(yaml).map((v) => v.rule)).toEqual(["dangerous-cap"]);
  });
  it("the owner's opt-in (carried as allowHostBinds) accepts it; a reviewed template exception accepts it", () => {
    const yaml = "services:\n  web:\n    image: nginx\n    cap_add: [NET_RAW]\n";
    expect(() => assertSafeCompose(yaml, { allowHostBinds: true })).not.toThrow();
    expect(() => assertSafeCompose(yaml, { exceptions: new Set(["web|cap_add:NET_RAW"]) })).not.toThrow();
  });
  it("other capabilities are as before: NET_ADMIN stays refused, the harmless ones stay allowed", () => {
    expect(() => assertSafeCompose("services:\n  web:\n    image: nginx\n    cap_add: [NET_ADMIN]\n")).toThrow(/non-allowlisted/);
    expect(() => assertSafeCompose("services:\n  web:\n    image: nginx\n    cap_add: [CHOWN, SYS_NICE, NET_BIND_SERVICE]\n")).not.toThrow();
  });
  it("--cap-add NET_RAW is refused in docker options, with the reason, unless the owner opted in", () => {
    for (const o of ["--cap-add NET_RAW", "--cap-add=NET_RAW", "--cap-add CAP_NET_RAW"]) {
      expect(() => assertSafeDockerOptions(o)).toThrow(/NET_RAW .*only the instance owner/);
      expect(() => assertSafeDockerOptions(o, { allowPrivileged: true })).not.toThrow();
    }
    expect(() => assertSafeDockerOptions("--cap-add SYS_NICE")).not.toThrow();
    expect(() => assertSafeDockerOptions("--cap-add NET_ADMIN")).toThrow(/non-allowlisted/);
  });
});
