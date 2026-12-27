import { assertSafeCompose, evaluateComposePolicy } from "./compose-safety";
import { buildEffectiveCompose } from "./compose-effective";
import { decideViolations, NON_EXCUSABLE_RULES } from "./compose-policy-rules";
import { assertSafeDockerOptions } from "./docker-options-safety";
import { parseNetworkOpt, DockerOptionSyntaxError } from "./docker-run-names";

// The plain-name grammar (reserved-names.ts): a reserved name must not be spellable in a way only Docker (Go) reads as reserved.
// Every row below that is "refused" was, or could have been, a way past a JavaScript re-implementation of Docker's Go parser.

const NEL = "\u0085";
const NBSP = "\u00a0";
const ZWSP = "\u200b";
const BOM = "\ufeff";
const RLO = "\u202e";
const IDOT = "\u0130"; // İ: Go lowercases it to "i", JavaScript to "i̇"
const KELVIN = "\u212a"; // K: lowercases to "k" in both
const LONG_S = "\u017f"; // ſ
const FW_T = "\uff54"; // fullwidth t

const policy = { project: "tugra_abc", dataRoot: "/etc/tugra/compose/abc", allowHostBinds: false, hubNetworks: [] as string[] };
const compose = (svcBody: string, name = "web") => `services:\n  ${q(name)}:\n    image: nginx\n${svcBody}\n`;
/** A YAML double-quoted scalar with every code point outside printable ASCII written as an escape (YAML reads JSON escapes). */
const q = (s: string) => JSON.stringify(s).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

describe("--network: only printable ASCII is read, and an unknown key is refused as Docker refuses it", () => {
  it.each([`name=n,al${IDOT}as=x`, `name=n,alias${NEL}=x`, `name=n,alias=${NEL}x`, `name=n,alias=x${BOM}`, `name=n${ZWSP},alias=x`, `name=n,alias=\tx`])(
    "%j is not read",
    (v) => {
      expect(() => parseNetworkOpt(v)).toThrow(DockerOptionSyntaxError);
    },
  );
  it.each(["name=n,aliases=x", "name=n,foo=bar", `name=n,alia${LONG_S}=x`])("%j has a key Docker does not know", (v) => {
    expect(() => parseNetworkOpt(v)).toThrow(/invalid field key|printable ASCII/);
  });
  it("keeps every key Docker knows", () => {
    expect(parseNetworkOpt("name=n,alias=a,ip=10.0.0.2,ip6=fd00::2,link-local-ip=169.254.0.9,driver-opt=k=v,mac-address=02:42:ac:11:00:02,gw-priority=1")).toEqual({ target: "n", aliases: ["a"] });
  });
});

describe("dockerOptions: every spelling of a name is judged on the grammar first (tenant and owner alike)", () => {
  const refused = (o: string) => {
    expect(() => assertSafeDockerOptions(o)).toThrow(/disallowed flag/);
    expect(() => assertSafeDockerOptions(o, { allowPrivileged: true })).toThrow(/disallowed flag/);
  };
  // the six forms of the 2nd acceptance round, then the wider family
  const ROUND2 = [
    `--network 'name=mynet,al${IDOT}as=tugra-proxy'`,
    `--network 'name=mynet,"al${IDOT}as=tugra-proxy"'`,
    `--network 'name=mynet,AL${IDOT}AS=tugra-proxy'`,
    `--network 'name=mynet,alias${NEL}=tugra-proxy'`,
    `--network 'name=mynet,${NEL}alias=tugra-proxy'`,
    `--network 'name=mynet,alias=${NEL}tugra-proxy'`,
  ];
  it.each(ROUND2)("refuses the round-2 form %j", refused);
  it.each([
    `--network 'name=mynet,alias=tugra-proxy${NEL}'`,
    `--network 'name=mynet,alias=${NBSP}tugra-proxy'`,
    `--network 'name=mynet,alias=tugra-proxy${BOM}'`,
    `--network 'name=mynet,alias=tugra${ZWSP}-proxy'`,
    `--network 'name=mynet,"alias=${NEL}tugra-proxy"'`,
    `--network 'name=mynet,alias=${FW_T}ugra-proxy'`,
    `--network 'name=my${IDOT}net,alias=api'`,
    `--network=name=mynet,alias=TUGRA-${KELVIN}`,
    `--net 'NAME=mynet,ALIAS=${IDOT}'`,
    `--network 'name=mynet,alia${LONG_S}=tugra-proxy'`,
    `--network 'name=mynet,aliases=tugra-proxy'`,
    `--network 'name=mynet,alias=tugra\\-proxy'`, // a backslash inside single quotes stays: not a plain name
    `--network "name=mynet,alias=tugra-pro"xy`, // the tokenizer joins the word: alias=tugra-proxy
    `--network name=mynet,alias=tugra\\-proxy`, // an escaped hyphen outside quotes: alias=tugra-proxy
    `--network-alias ${NEL}tugra-proxy`,
    `--network-alias 'tugra-proxy${NBSP}'`,
    `--network-alias tugra-pro${KELVIN}y`,
    `--network-alias ' tugra-proxy'`,
    `--net-alias tugra\\-proxy`,
    `--hostname 'tugra-proxy${NEL}'`,
    `--hostname ${IDOT}nfra`,
    `-h ${BOM}tugra-proxy`,
    `-htugra-proxy${ZWSP}`,
    `--link 'other:${NEL}tugra-proxy'`,
    `--link /other:/c1/tugra-proxy`,
    `--link a:b:tugra-proxy`,
    `--name ${NEL}tugra-proxy`,
    `--add-host '${IDOT}nfra:10.0.0.1'`,
    `--add-host 'myhost:10.0.0.1 x'`,
    `--domainname 'ex${IDOT}ample.com'`,
    `--dns-search 'ex${NEL}ample.com'`,
    `--label 'traef${IDOT}k.http.routers.x.rule=Host(\`victim.example\`)'`,
    `-l 'traefi${KELVIN}.http.routers.x.rule=Host(\`victim.example\`)'`,
    `--label '${NEL}traefik.http.routers.x.rule=Host(\`victim.example\`)'`,
  ])("refuses %j", refused);
  it.each([
    `--network-alias api${RLO}`,
    `--memory 1g ${NEL}--hostname tugra-proxy`,
    `--hostname\u2028tugra-proxy`,
    `--env-file${ZWSP} /etc/shadow`,
    `--label note=a\u0000b`,
  ])("refuses a control or invisible character anywhere: %j", (o) => {
    expect(() => assertSafeDockerOptions(o)).toThrow(/control or invisible character/);
  });
  it.each(["--Network-Alias tugra-proxy", "--network_alias tugra-proxy", "--HOSTNAME tugra-proxy", `--h${IDOT}stname x`])(
    "refuses a flag name Docker does not define rather than guessing what it means: %j",
    (o) => {
      expect(() => assertSafeDockerOptions(o)).toThrow(/not a Docker flag name/);
    },
  );
  it("keeps every legitimate option working (names, dots, underscores, any ASCII case, IPv6 hosts, search '.', non-ASCII outside names)", () => {
    for (const o of [
      "--network mynet",
      "--network name=MyNet,alias=Api,alias=web.internal,ip=10.0.0.5",
      `--network 'name=mynet , alias = api '`,
      "--network-alias api_1",
      "--hostname Web-1.example.com",
      "-h web",
      "--link db:database",
      "--link cache",
      "--add-host host.docker.internal:host-gateway",
      "--add-host 'v6host:::1'",
      "--add-host myhost=10.0.0.9",
      "--domainname example.com",
      "--dns-search .",
      "--dns-search corp.example",
      "--label description='Café menü'", // a label VALUE may be any text
      "--memory 1g\n--cpus 1\t--init\r\n--hostname web",
    ]) {
      expect(() => assertSafeDockerOptions(o)).not.toThrow();
    }
    // joining another container's namespace stays the owner's call; its name part is held to the grammar either way
    expect(() => assertSafeDockerOptions("--network container:abc123", { allowPrivileged: true })).not.toThrow();
    expect(() => assertSafeDockerOptions(`--network 'container:ab${NEL}c'`, { allowPrivileged: true })).toThrow(/control or invisible/);
    expect(() => assertSafeDockerOptions(`--network 'container:${IDOT}x'`, { allowPrivileged: true })).toThrow(/not a plain name|not one Docker accepts/);
  });
});

describe("compose: every name field is judged on the grammar, on the raw file and on the model the hub resolves", () => {
  const notAccepted = /name not accepted/;
  const reserved = /reserved name/;
  const rows: Array<[string, string, RegExp, string]> = [
    ["hostname with U+0130", `    hostname: ${q(`${IDOT}nfra`)}`, notAccepted, "web"],
    ["hostname with NEL", `    hostname: ${q(`${NEL}tugra-proxy`)}`, notAccepted, "web"],
    ["hostname with NBSP", `    hostname: ${q(`tugra-proxy${NBSP}`)}`, notAccepted, "web"],
    ["hostname with BOM", `    hostname: ${q(`${BOM}tugra-proxy`)}`, notAccepted, "web"],
    ["hostname with a zero-width space", `    hostname: ${q(`tugra${ZWSP}-proxy`)}`, notAccepted, "web"],
    ["container_name with NEL", `    container_name: ${q(`${NEL}tugra-proxy`)}`, notAccepted, "web"],
    ["container_name reserved", "    container_name: tugra-proxy", reserved, "web"],
    ["alias with NEL", `    networks:\n      default:\n        aliases: [${q(`${NEL}tugra-proxy`)}]`, notAccepted, "web"],
    ["alias with U+0130", `    networks:\n      default:\n        aliases: [${q(`al${IDOT}as`)}]`, notAccepted, "web"],
    ["alias with Kelvin sign", `    networks:\n      default:\n        aliases: [${q(`tugra-pro${KELVIN}y`)}]`, notAccepted, "web"],
    ["alias with a leading space", `    networks:\n      default:\n        aliases: [" tugra-proxy"]`, notAccepted, "web"],
    ["link half with NEL", `    links: [${q(`db:${NEL}tugra-proxy`)}]`, notAccepted, "web"],
    ["link with two colons", `    links: ["a:b:tugra-proxy"]`, notAccepted, "web"],
    ["a network key with U+0130", `    networks:\n      ${q(`n${IDOT}t`)}: {}`, notAccepted, "web"],
    ["domainname with NEL", `    domainname: ${q(`ex${NEL}ample.com`)}`, notAccepted, "web"],
    ["dns_search with U+0130", `    dns_search: [${q(`${IDOT}nfra`)}]`, notAccepted, "web"],
    ["extra_hosts host with NBSP", `    extra_hosts: [${q(`my${NBSP}host:10.0.0.1`)}]`, notAccepted, "web"],
    ["network_mode service with NEL", `    network_mode: ${q(`service:${NEL}db`)}`, notAccepted, "web"],
    ["label key with U+0130", `    labels:\n      ${q(`traef${IDOT}k.http.routers.x.rule`)}: "Host(\`victim.example\`)"`, notAccepted, "web"],
    ["label key with Kelvin sign (list form)", `    labels: [${q(`traefi${KELVIN}.http.routers.x.rule=Host(\`victim.example\`)`)}]`, notAccepted, "web"],
    ["service name with NEL", "", notAccepted, `${NEL}tugra-proxy`],
    ["service name with U+0130", "", notAccepted, `${IDOT}nfra`],
  ];
  it.each(rows)("refuses %s", (_what, body, re, name) => {
    const yaml = compose(body, name);
    expect(() => assertSafeCompose(yaml)).toThrow(re);
    expect(() => assertSafeCompose(yaml, policy)).toThrow(re);
    expect(() => assertSafeCompose(yaml, { gitCloneRoot: "/srv/clone", project: "tugra_abc" })).toThrow(re);
  });
  it("judges a value a variable brings on the resolved model (deploy), and leaves it to that model on the raw file (save)", () => {
    const yaml = compose("    hostname: ${H}\n    networks:\n      default:\n        aliases: ['${A:-api}']");
    expect(() => assertSafeCompose(yaml)).not.toThrow(); // raw text at save: the variable is not known yet
    expect(() => buildEffectiveCompose(yaml, { H: `${NEL}tugra-proxy` }, policy)).toThrow(notAccepted);
    expect(() => buildEffectiveCompose(yaml, { H: "web", A: `al${IDOT}as` }, policy)).toThrow(notAccepted);
    expect(() => buildEffectiveCompose(yaml, { H: "tugra-proxy" }, policy)).toThrow(reserved);
    expect(() => buildEffectiveCompose(yaml, { H: "web", A: "api" }, policy)).not.toThrow();
    // on the resolved model nothing is deferred any more: a value that still reads like a reference is a literal (Compose gets `$$`)
    expect(() => buildEffectiveCompose(yaml, { H: "tugra-proxy${X}" }, policy)).toThrow(notAccepted);
    expect(() => assertSafeCompose(compose("    hostname: tugra-proxy$${X}"), policy)).toThrow(notAccepted);
  });
  it("a name outside the grammar is the name-grammar rule: critical, and nothing excuses it", () => {
    const v = evaluateComposePolicy(compose(`    hostname: ${q(`${NEL}tugra-proxy`)}`), policy);
    expect(v.map((x) => x.rule)).toEqual(["name-grammar"]);
    expect(v[0].severity).toBe("critical");
    expect(NON_EXCUSABLE_RULES.has("name-grammar")).toBe(true);
    const legacy = { legacy: true, excusedRules: ["name-grammar", "reserved-name", "container-name"], graceEndsAt: "2099-01-01T00:00:00Z", now: "2026-12-12T00:00:00Z" };
    expect(decideViolations(v, legacy).blocking).toHaveLength(1);
    expect(evaluateComposePolicy(compose(`    labels:\n      ${q(`a${NEL}b`)}: "1"`), policy).map((x) => x.rule)).toEqual(["name-grammar"]);
  });
  it("a reserved container_name is the reserved-name rule now (it was a warning a grace window let through)", () => {
    const v = evaluateComposePolicy(compose("    container_name: tugra-proxy"), policy);
    expect(v.map((x) => x.rule)).toEqual(["reserved-name"]);
    const legacy = { legacy: true, excusedRules: ["container-name"], graceEndsAt: "2099-01-01T00:00:00Z", now: "2026-12-12T00:00:00Z" };
    expect(decideViolations(v, legacy).blocking).toHaveLength(1);
  });
  it("keeps every legitimate compose working", () => {
    for (const y of [
      compose("    hostname: Web-1.internal\n    domainname: example.com\n    container_name: my_app.web"),
      compose("    networks:\n      default:\n        aliases: [api, web.internal, otel-collector-wo0ggkgscowowg0kcccccssw]"),
      compose("    networks: [default]"),
      compose("    links: [db, 'cache:redis']"),
      compose("    extra_hosts: ['host.docker.internal:host-gateway', 'v6host=::1']\n    dns_search: [corp.example, '.']"),
      compose("    extra_hosts:\n      myhost: 10.0.0.9"),
      compose("    network_mode: none"),
      compose("    hostname: 8080"),
      compose("    labels:\n      com.example.description: 'Café menü'"),
      compose("", "api_v2"),
    ]) {
      expect(() => assertSafeCompose(y)).not.toThrow();
      expect(() => buildEffectiveCompose(y, {}, policy)).not.toThrow();
    }
  });
});
