import { ALL_RULES, CRITICAL_RULES, decideViolations, violationOf, type ComposePolicyStance } from "./compose-policy-rules";
import { evaluateComposePolicy } from "./compose-safety";
import { buildComposeUpScript } from "./compose-script";
import type { AppSpec } from "./deploy-script";

// An existing (legacy) app keeps a grace window for WARNINGS and can have an admin exception for a critical rule. Neither may ever
// let a directive through that makes Compose read a host file or reach another container's mounts / network: those are blocking in
// EVERY stance, so what Compose runs is exactly the text the policy validated.
const NOW = "2027-01-10T00:00:00.000Z";
const GRACE: ComposePolicyStance = { legacy: true, excusedRules: [], graceEndsAt: "2027-02-01T00:00:00.000Z", now: NOW };
/** The most permissive stance there is: inside the grace window AND an (even forged) exception naming every rule there is. */
const EVERYTHING_EXCUSED: ComposePolicyStance = { ...GRACE, excusedRules: [...ALL_RULES] };
const DEPLOY = { project: "tugra_abc", dataRoot: "/etc/tugra/compose/abc", allowHostBinds: false, hubNetworks: [] as string[] };

const CASES: [string, string][] = [
  ["include", "include:\n  - ./other.yml\nservices:\n  web:\n    image: nginx\n"],
  ["extends", "services:\n  web:\n    image: nginx\n    extends:\n      file: ./common.yml\n      service: base\n"],
  ["volumes_from", "services:\n  web:\n    image: nginx\n    volumes_from:\n      - db\n"],
  ["service secrets", "services:\n  web:\n    image: nginx\n    secrets:\n      - s\n"],
  ["top-level secrets", "services:\n  web:\n    image: nginx\nsecrets:\n  s:\n    file: /etc/shadow\n"],
  ["service configs", "services:\n  web:\n    image: nginx\n    configs:\n      - c\n"],
  ["top-level configs", "services:\n  web:\n    image: nginx\nconfigs:\n  c:\n    file: /root/.ssh/id_rsa\n"],
  ["external_links", "services:\n  web:\n    image: nginx\n    external_links:\n      - otherapp_db_1:db\n"],
  ["build (a stored compose builds nothing)", "services:\n  web:\n    build: .\n"],
];

describe("host reads and cross-container references block in every stance, grace and exceptions included", () => {
  it.each(CASES)("%s is critical", (_n, compose) => {
    const v = evaluateComposePolicy(compose, DEPLOY);
    expect(v.length).toBeGreaterThan(0);
    expect(v.map((x) => x.severity)).toEqual(v.map(() => "critical"));
  });

  it.each(CASES)("%s still blocks inside the grace window, even with an exception naming every rule", (_n, compose) => {
    const v = evaluateComposePolicy(compose, DEPLOY);
    for (const stance of [GRACE, EVERYTHING_EXCUSED]) {
      const d = decideViolations(v, stance);
      expect(d.allowed).toEqual([]);
      expect(d.blocking).toHaveLength(v.length);
    }
  });

  it.each(CASES)("%s fails the deploy of an existing app (the script is never built)", (_n, compose) => {
    const app: AppSpec = { id: "abc", source: "COMPOSE", composeFile: compose, env: {}, hostPort: null, containerPort: null, composePolicy: EVERYTHING_EXCUSED };
    expect(() => buildComposeUpScript(app)).toThrow(/compose policy blocks this deploy/);
  });

  it("a violation without a rule of its own is critical too (it is not a warning)", () => {
    const [v] = evaluateComposePolicy("services:\n  web:\n    image: nginx\nnetworks:\n  n:\n    some_future_key: 1\n", DEPLOY);
    expect(v).toEqual(violationOf("other", v.message));
    expect(v.severity).toBe("critical");
    expect(decideViolations([v], EVERYTHING_EXCUSED).blocking).toHaveLength(1);
  });

  it("an admin exception can never name these: they are not in the list a time-boxed exception may carry", () => {
    const named = CASES.flatMap(([, c]) => evaluateComposePolicy(c, DEPLOY).map((x) => x.rule));
    for (const r of new Set(named)) expect(CRITICAL_RULES).not.toContain(r);
    expect(CRITICAL_RULES).not.toContain("other");
  });

  it("the excusable critical rules still work exactly as before (a recorded exception excuses that very rule)", () => {
    const sock = evaluateComposePolicy("services:\n  web:\n    image: nginx\n    volumes:\n      - /var/run/docker.sock:/s\n", DEPLOY);
    expect(decideViolations(sock, { ...GRACE, excusedRules: ["docker-socket"] }).blocking).toEqual([]);
    expect(CRITICAL_RULES).toContain("docker-socket");
  });
});

describe("an image in a Tugra-owned namespace is another app's private image: a tenant may not declare it (critical, never excusable)", () => {
  const img = (ref: string) => `services:\n  web:\n    image: ${ref}\n`;
  const rules = (ref: string) => evaluateComposePolicy(img(ref), DEPLOY).map((v) => `${v.severity}:${v.rule}`);
  const FOREIGN = [
    "localhost/tugra-exact/app-other:aaaaaaaaaaaa",
    "localhost/tugra-exact/service-other:aaaaaaaaaaaa",
    "localhost/tugra-exact/database-other:aaaaaaaaaaaa",
    "tugra_other:v1",
    "localhost/tugra_other:v1",
    // the same locally cached image under every spelling Docker resolves to it (default registry and `library/` namespace)
    "docker.io/library/tugra_other:v1",
    "docker.io/tugra_other:v1",
    "index.docker.io/library/tugra_other:v1",
    "index.docker.io/tugra_other:v1",
    "registry-1.docker.io/library/tugra_other:v1",
    "library/tugra_other:v1",
    "docker.io/library/tugra_other@sha256:" + "a".repeat(64),
    "docker.io/localhost/tugra-exact/app-other:aaaaaaaaaaaa",
    // a bare local image ID names whatever the shared daemon cached, whoever's it is (Codex r4)
    "sha256:" + "b".repeat(64),
    "b".repeat(64),
    "0123456789ab",
  ];
  it.each(FOREIGN)("%s is refused", (ref) => {
    const v = evaluateComposePolicy(img(ref), DEPLOY);
    expect(v.map((x) => x.severity)).toEqual(["critical"]);
    expect(decideViolations(v, EVERYTHING_EXCUSED).blocking).toHaveLength(1); // not even an exception for every rule there is
    expect(CRITICAL_RULES).not.toContain(v[0].rule);
  });
  it("the app's OWN refs, and ordinary images (an org that merely starts with tugra), are fine", () => {
    for (const ref of ["localhost/tugra-exact/app-abc:aaaaaaaaaaaa", "tugra_abc:v1", "docker.io/library/tugra_abc:v1", "nginx:1.25", "tugra-labs/web:1", "ghcr.io/tugra-io/thing:2", "registry.example.com/tugra_x/y:1"]) expect(rules(ref)).toEqual([]);
  });
  it("an operator's own image that merely starts with tugra- is NOT reserved: the hub names only tugra_<app id>:<version> and localhost/tugra-exact/* locally (its tugra-proxy / tugra-patch / tugra-cfd are container names, its agent and updater images live at ghcr.io)", () => {
    for (const ref of ["tugra-proxy:latest", "tugra-patch", "tugra-dashboard:2", "docker.io/library/tugra-tool:1", "ghcr.io/simeraycom/tugra-agent:1.0"]) expect(rules(ref)).toEqual([]);
  });
  it("the hub's own carry override (generated after the check) still passes", () => {
    const app: AppSpec = { id: "abc", source: "COMPOSE", composeFile: img("nginx:1.25"), env: {}, hostPort: null, containerPort: null, composeCarry: { web: { exact: "localhost/tugra-exact/app-abc:aaaaaaaaaaaa", original: "nginx:1.25" } } };
    expect(() => buildComposeUpScript(app)).not.toThrow();
  });
  it("a stored compose of an existing app declaring another app's image fails its deploy", () => {
    const app: AppSpec = { id: "abc", source: "COMPOSE", composeFile: img("localhost/tugra-exact/app-other:aaaaaaaaaaaa"), env: {}, hostPort: null, containerPort: null, composePolicy: EVERYTHING_EXCUSED };
    expect(() => buildComposeUpScript(app)).toThrow(/compose policy blocks this deploy/);
  });
});
