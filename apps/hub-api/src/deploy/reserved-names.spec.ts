import { assertSafeCompose, evaluateComposePolicy } from "./compose-safety";
import { buildEffectiveCompose } from "./compose-effective";
import { decideViolations, NON_EXCUSABLE_RULES } from "./compose-policy-rules";
import { assertSafeDockerOptions } from "./docker-options-safety";
import { isReservedName, linkNames } from "./reserved-names";
import { PROXY_NAME, PROXY_NETWORK, containerName } from "./deploy-script";
import { RESERVED_NETWORK_NAMES, isUserNetworkNameAllowed } from "./network-names";
import { dbContainerName, isDbNetworkAlias } from "../databases/database-script";
import { hostOfRead, validRunSpec } from "../databases/db-run-spec";
import { SetNetworkAliasesSchema } from "../applications/dto";

const policy = { project: "tugra_abc", dataRoot: "/etc/tugra/compose/abc", allowHostBinds: false, hubNetworks: [] as string[] };
const compose = (svcBody: string, name = "web") => `services:\n  ${name}:\n    image: nginx\n${svcBody}\n`;
const REFUSED = /reserved name/;

describe("isReservedName", () => {
  it("is every tugra-/tugra_ name, however Docker's DNS would write it", () => {
    for (const n of ["tugra-proxy", "tugra_db_abc", "TUGRA-Proxy", "  tugra-proxy ", "tugra-proxy.", "tugra-proxy.example.com", "tugra-agent-1", "tugra_x"]) expect(isReservedName(n)).toBe(true);
  });
  it("is no ordinary name, empty or non-string value", () => {
    for (const n of ["web", "api", "tugra", "tugraproxy", "my-tugra-proxy", "proxy.tugra-proxy", "", "  ", ".", undefined, null, 5, {}]) expect(isReservedName(n)).toBe(false);
  });
  it("reads both halves of a link", () => {
    expect(linkNames("db:tugra-proxy")).toEqual(["db", "tugra-proxy"]);
    expect(linkNames(5)).toEqual([]);
  });
  it("covers every name Tugra itself gives its containers and networks (a new infra name that escapes the prefix fails here)", () => {
    for (const n of [PROXY_NAME, PROXY_NETWORK, containerName({ id: "abc123" }), dbContainerName({ id: "abc123" })]) expect(isReservedName(n)).toBe(true);
    for (const n of RESERVED_NETWORK_NAMES) if (n.startsWith("tugra")) expect(isReservedName(n)).toBe(true);
  });
});

describe("compose: no tenant service answers to a reserved name", () => {
  const paths: Array<[string, string]> = [
    ["the hostname", compose("    hostname: tugra-proxy")],
    ["the hostname, any case", compose("    hostname: Tugra-Proxy")],
    ["the hostname as an FQDN", compose("    hostname: tugra-proxy.example.com")],
    ["the service name", compose("", "tugra-proxy")],
    ["a service name with the underscore prefix", compose("", "tugra_db_abc")],
    ["an alias on a network (map form)", compose("    networks:\n      default:\n        aliases:\n          - api\n          - tugra-proxy")],
    ["a link target", compose("    links:\n      - tugra-proxy")],
    ["a link alias", compose("    links:\n      - other:tugra-proxy")],
  ];
  it.each(paths)("refuses %s", (_what, yaml) => {
    expect(() => assertSafeCompose(yaml)).toThrow(REFUSED);
    expect(() => assertSafeCompose(yaml, policy)).toThrow(REFUSED);
  });
  it("refuses it in a rendered git stack too (the same gate runs on the rendered config)", () => {
    expect(() => assertSafeCompose(compose("    hostname: tugra-proxy"), { gitCloneRoot: "/srv/clone", project: "tugra_abc" })).toThrow(REFUSED);
  });
  it("refuses a name that only a variable brings, on the model the hub resolves at deploy (and does not print the value)", () => {
    const yaml = compose("    hostname: ${H}\n    networks:\n      default:\n        aliases: ['${A:-api}']");
    expect(() => buildEffectiveCompose(yaml, { H: "tugra-proxy" }, policy)).toThrow(REFUSED);
    expect(() => buildEffectiveCompose(yaml, { H: "web", A: "tugra-proxy" }, policy)).toThrow(REFUSED);
    try {
      buildEffectiveCompose(yaml, { H: "tugra-proxy" }, policy);
    } catch (e) {
      expect(String((e as Error).message)).not.toContain("tugra-proxy");
    }
    expect(() => buildEffectiveCompose(yaml, { H: "web" }, policy)).not.toThrow();
  });
  it("is the reserved-name rule: critical, and no exception, grace window or old app excuses it", () => {
    const v = evaluateComposePolicy(compose("    hostname: tugra-proxy"), policy);
    expect(v.map((x) => x.rule)).toEqual(["reserved-name"]);
    expect(v[0].severity).toBe("critical");
    expect(NON_EXCUSABLE_RULES.has("reserved-name")).toBe(true);
    const legacy = { legacy: true, excusedRules: ["reserved-name", "container-name"], graceEndsAt: "2099-01-01T00:00:00Z", now: "2026-12-12T00:00:00Z" };
    expect(decideViolations(v, legacy).blocking).toHaveLength(1);
    expect(evaluateComposePolicy("services:\n  tugra-proxy:\n    image: nginx\n", policy).map((x) => x.rule)).toEqual(["reserved-name"]);
  });
  it("keeps every legitimate compose working", () => {
    const ok = [
      compose("    hostname: myapp"),
      compose("    hostname: web.internal.example.com"),
      compose("    networks:\n      default:\n        aliases:\n          - api\n          - web.internal"),
      compose("    links:\n      - db:database\n      - cache"),
      compose("    container_name: my-tugra-proxy-test"),
      compose("", "my-tugra"),
      compose("", "proxy"),
      compose("    domainname: tugra.example.com"),
      compose("    extra_hosts:\n      - 'tugra-proxy:10.0.0.9'"),
    ];
    for (const y of ok) expect(() => assertSafeCompose(y)).not.toThrow();
    expect(() => buildEffectiveCompose(compose("    hostname: myapp"), {}, policy)).not.toThrow();
  });
});

describe("dockerOptions: no flag takes a reserved name", () => {
  const refused = (s: string, allowPrivileged = false) => expect(() => assertSafeDockerOptions(s, { allowPrivileged })).toThrow(/reserved name|disallowed flag/);
  it.each([
    "--hostname tugra-proxy",
    "--hostname=tugra-proxy",
    "--hostname=TUGRA-Proxy",
    "-h tugra-proxy",
    "-h=tugra-proxy",
    "-htugra-proxy",
    "--network-alias tugra-proxy",
    "--network-alias=tugra-proxy",
    "--net-alias tugra-proxy",
    "--link other:tugra-proxy",
    "--link tugra-proxy",
    "--link=tugra-proxy:db",
    "--network name=mynet,alias=tugra-proxy",
    "--net name=mynet,alias=tugra_x,ip=10.0.0.2",
    "--network=\"name=mynet,alias=tugra-proxy\"",
    "--memory 1g --hostname tugra-proxy",
    "--network-alias api --network-alias tugra-proxy",
  ])("refuses %s, also for an owner who allowed privileged options", (opt) => {
    refused(opt);
    refused(opt, true);
  });
  it("refuses it with the reserved-name message", () => {
    expect(() => assertSafeDockerOptions("--hostname tugra-proxy")).toThrow(/names a reserved name/);
  });
  it("keeps every legitimate option working", () => {
    for (const o of ["--hostname myhost", "-h myhost", "--network-alias api", "--link db:database", "--network name=mynet,alias=api", "--network mynet", "--memory 1g", "--hostname my-tugra"]) {
      expect(() => assertSafeDockerOptions(o)).not.toThrow();
    }
  });
});

describe("the other places a tenant names something", () => {
  it("an app's network alias setting refuses a reserved name in any case and form", () => {
    for (const a of ["tugra-proxy", "TUGRA-proxy", "tugra_x"]) expect(SetNetworkAliasesSchema.safeParse({ aliases: [a] }).success).toBe(false);
    expect(SetNetworkAliasesSchema.safeParse({ aliases: ["api", "web"] }).success).toBe(true);
  });
  it("a database alias and an extra network name refuse it too", () => {
    expect(isDbNetworkAlias("tugra-proxy")).toBe(false);
    expect(isDbNetworkAlias("TUGRA_x")).toBe(false);
    expect(isDbNetworkAlias("db-main")).toBe(true);
    expect(isUserNetworkNameAllowed("tugra-proxy")).toBe(false);
    expect(isUserNetworkNameAllowed("tugra-apps")).toBe(true);
    expect(isUserNetworkNameAllowed("svc-mine")).toBe(true);
  });
  it("a hostname carried over from another container is never carried when reserved (the container is named unsupported, so it is not taken over)", () => {
    const top = { Id: "c".repeat(64), Hostname: "tugra-proxy", Host: { NetworkMode: "coolify", ShmSize: 67108864, LogConfig: { Type: "json-file", Config: {} } }, Networks: {} };
    const h = hostOfRead(top);
    expect(h?.unsupported).toContain("hostname");
    expect(h?.hostname).toBeUndefined();
    const fine = hostOfRead({ ...top, Hostname: "myhost" });
    expect(fine?.hostname).toBe("myhost");
    expect(fine?.unsupported).toBeUndefined();
  });
  it("a stored run spec or carry with a reserved hostname is not valid", () => {
    expect(validRunSpec({ v: 1, image: "x", env: [], host: { hostname: "tugra-proxy" } })).toBe(false);
    expect(validRunSpec({ v: 1, image: "x", env: [], host: { hostname: "Tugra_X" } })).toBe(false);
    expect(validRunSpec({ v: 1, image: "x", env: [], host: { hostname: "myhost" } })).toBe(true);
  });
});
