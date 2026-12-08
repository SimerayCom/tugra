import { buildEffectiveCompose, composeContentHash, interpolateScalar, isTrustedTemplateCompose } from "./compose-effective";
import { buildComposeUpScript } from "./compose-script";
import type { AppSpec } from "./deploy-script";
import { parse } from "yaml";

const DATA = "/etc/tugra/compose/abc";
const policy = { project: "tugra_abc", dataRoot: DATA, allowHostBinds: false, hubNetworks: [] as string[] };
const svc = (body: string) => `services:\n  app:\n    image: nginx\n${body}\n`;
const eff = (compose: string, env: Record<string, string> = {}, p = policy) => buildEffectiveCompose(compose, env, p);

describe("interpolateScalar - Compose's grammar", () => {
  const env = { A: "alpha", E: "", B: "beta" };
  it("plain, braced, default, required and replacement forms", () => {
    expect(interpolateScalar("$A-${A}-${B}", env)).toBe("alpha-alpha-beta");
    expect(interpolateScalar("${MISSING:-d}|${E:-d}|${E-d}|${MISSING-d}|${A:-d}", env)).toBe("d|d||d|alpha");
    expect(interpolateScalar("${A:+r}|${E:+r}|${E+r}|${MISSING+r}", env)).toBe("r||r|");
    expect(interpolateScalar("${A:?no}|${E-?no}", env)).toBe("alpha|");
    expect(() => interpolateScalar("${MISSING:?need it}", env)).toThrow(/required variable MISSING.*need it/);
    expect(() => interpolateScalar("${E:?x}", env)).toThrow(/required variable E/);
    expect(() => interpolateScalar("${MISSING?x}", env)).toThrow(/required variable MISSING/);
  });
  it("nested defaults and the $$ escape", () => {
    expect(interpolateScalar("${MISSING:-${B}-x}", env)).toBe("beta-x");
    expect(interpolateScalar("${MISSING:-${ALSO:-deep}}", env)).toBe("deep");
    expect(interpolateScalar("price $$5 and $${A}", env)).toBe("price $5 and ${A}");
  });
  it("an unset variable is empty; a bare or malformed $ is an error", () => {
    expect(interpolateScalar("x${NOPE}y$NOPE2", env)).toBe("xy");
    expect(() => interpolateScalar("cost $5", env)).toThrow(/invalid "\$"/);
    expect(() => interpolateScalar("${A", env)).toThrow(/unterminated/);
    expect(() => interpolateScalar("${}", env)).toThrow(/invalid reference/);
    expect(() => interpolateScalar("${1A}", env)).toThrow(/invalid reference/);
  });
});

describe("the policy runs on what Docker would run, not on the text that was stored", () => {
  it("a long-syntax volume whose type or source is interpolated is judged after resolution", () => {
    const c = svc('    volumes:\n      - type: "${T:-bind}"\n        source: "${SRC:-/etc}"\n        target: /x');
    expect(() => eff(c)).toThrow(/sensitive host path \/etc/);
    expect(() => eff(c, { SRC: "/data/media" })).toThrow(/host bind \/data\/media/);
    expect(() => eff(c, { T: "volume", SRC: "named" })).not.toThrow();
  });

  it("a namespace, privilege or key hidden behind a variable", () => {
    expect(() => eff(svc("    network_mode: ${M:-host}"))).toThrow(/network_mode/);
    expect(() => eff(svc("    pid: ${P}"), { P: "host" })).toThrow(/pid host/);
    expect(() => eff(svc("    privileged: ${PRIV}"), { PRIV: "true" })).toThrow(/privileged/);
    expect(() => eff(svc("    use_api_socket: ${S}"), { S: "yes" })).toThrow(/use_api_socket/);
    expect(() => eff(svc("    cap_add:\n      - ${CAP:-SYS_ADMIN}"))).toThrow(/cap_add/);
    expect(() => eff(svc("    privileged: ${PRIV}"), { PRIV: "false" })).not.toThrow();
  });

  it("a docker.sock or sensitive bind assembled from variables", () => {
    expect(() => eff(svc('    volumes:\n      - "${A}${B}:/s"'), { A: "/var/run/", B: "docker.sock" })).toThrow(/docker socket/);
  });

  it("a missing required variable fails the deploy with its message", () => {
    expect(() => eff(svc("    command: ${CMD:?set CMD}"))).toThrow(/required variable CMD/);
  });
});

describe("what the agent is sent: the resolved model, escaped so Compose cannot interpolate it again", () => {
  it("every literal $ becomes $$, values come from the app's variables", () => {
    const out = eff(svc('    environment:\n      PW: "${PW}"\n      PRICE: "$$5"\n    command: ["sh", "-c", "echo $${HOME} ${NAME:-x}"]'), { PW: "pa$$w${X}", NAME: "n" });
    const doc = parse(out) as { services: { app: { environment: Record<string, string>; command: string[] } } };
    expect(doc.services.app.environment.PW).toBe("pa$$$$w$${X}");
    expect(doc.services.app.environment.PRICE).toBe("$$5"); // the original $$ (= a literal $) round-trips to $$
    expect(doc.services.app.command[2]).toBe("echo $${HOME} n");
    // nothing is left that Compose would treat as a reference
    expect(out.replace(/\$\$/g, "")).not.toContain("$");
  });

  it("a value that is a variable reference after resolution is data, not a second interpolation", () => {
    const out = eff(svc('    environment:\n      X: "${V}"'), { V: "${MALICIOUS:-/etc}" });
    expect((parse(out) as { services: { app: { environment: { X: string } } } }).services.app.environment.X).toBe("$${MALICIOUS:-/etc}");
  });

  it("merge keys and anchors are expanded, x- extension fields kept", () => {
    const out = eff("x-base: &b\n  restart: always\nservices:\n  app:\n    <<: *b\n    image: nginx\n");
    const doc = parse(out) as { services: { app: { restart: string; image: string } }; "x-base": unknown };
    expect(doc.services.app.restart).toBe("always");
    expect(doc["x-base"]).toBeDefined();
  });
});

describe("volume and network ownership: resources belong to the app", () => {
  const top = (body: string) => `services:\n  app:\n    image: nginx\n${body}\n`;
  it("external volumes, explicit engine names and driver / driver_opts are refused", () => {
    expect(() => eff(top("volumes:\n  state:\n    external: true\n    name: tugra-agent-state"))).toThrow(/external volume/);
    expect(() => eff(top("volumes:\n  v:\n    name: tugra_other_data"))).toThrow(/Tugra-managed volume/);
    expect(() => eff(top("volumes:\n  v:\n    name: shared-media"))).toThrow(/explicit name/);
    expect(() => eff(top("volumes:\n  v:\n    driver: nfs"))).toThrow(/driver "nfs"/);
    expect(() => eff(top("volumes:\n  v:\n    driver_opts:\n      type: none\n      o: bind\n      device: /srv"))).toThrow(/driver_opts/);
    expect(() => eff(top("volumes:\n  v: {}\n  w:\n"))).not.toThrow();
    expect(() => eff(top("volumes:\n  v:\n    driver: local\n    labels:\n      a: b"))).not.toThrow();
  });
  it("networks: no external / name / driver settings, except a granted hub network under its own name", () => {
    expect(() => eff(top("networks:\n  n:\n    external: true"))).toThrow(/only networks granted/);
    expect(() => eff(top("networks:\n  n:\n    name: other_default"))).toThrow(/explicit name/);
    expect(() => eff(top("networks:\n  n:\n    driver: macvlan"))).toThrow(/driver/);
    expect(() => eff(top("networks:\n  svc-db:\n    external: true"), {}, { ...policy, hubNetworks: ["svc-db"] })).not.toThrow();
    expect(() => eff(top("networks:\n  svc-other:\n    external: true"), {}, { ...policy, hubNetworks: ["svc-db"] })).toThrow(/only networks granted/);
    expect(() => eff(top("networks:\n  tugra-proxy:\n    external: true"), {}, { ...policy, hubNetworks: ["tugra-proxy"] })).toThrow(/Tugra-managed network/);
    expect(() => eff(top("networks:\n  back:\n    internal: true\n    ipam:\n      config:\n        - subnet: 10.9.0.0/24"))).not.toThrow();
  });
  it("network_mode may not name an existing network", () => {
    expect(() => eff(svc("    network_mode: tugra-proxy"))).toThrow(/network_mode "tugra-proxy"/);
    expect(() => eff(svc("    network_mode: bridge"))).not.toThrow();
    expect(() => eff(svc("    network_mode: none"))).not.toThrow();
  });
});

describe("host binds are confined to the app's own data folder (owner override lifts it)", () => {
  const bind = (src: string) => svc(`    volumes:\n      - "${src}:/data"`);
  it("allows named volumes, relative binds and absolute binds inside the data folder", () => {
    expect(() => eff(bind("data"))).not.toThrow();
    expect(() => eff(bind("./data"))).not.toThrow();
    expect(() => eff(bind(`${DATA}/data`))).not.toThrow();
  });
  it("refuses any other host path, naming it, unless the instance owner granted the app the override", () => {
    expect(() => eff(bind("/data/media"))).toThrow(/host bind \/data\/media \(outside the app's data folder/);
    expect(() => eff(bind("/mnt/disk1"))).toThrow(/host bind \/mnt\/disk1/);
    expect(() => eff(bind("/mnt/disk1"), {}, { ...policy, allowHostBinds: true })).not.toThrow();
    // /srv, /var, /opt ... were already refused as system paths: unchanged
    expect(() => eff(bind("/srv/media"))).toThrow(/sensitive host path/);
    // the override never opens the sensitive prefixes or the socket
    expect(() => eff(bind("/etc"), {}, { ...policy, allowHostBinds: true })).toThrow(/sensitive host path/);
    expect(() => eff(bind("/var/run/docker.sock"), {}, { ...policy, allowHostBinds: true })).toThrow(/docker socket/);
  });
  it("the app's managed files stay out of reach even inside the data folder; ~ is never a bind", () => {
    expect(() => eff(bind(`${DATA}/.env`))).toThrow(/managed files|sensitive/);
    expect(() => eff(bind(`${DATA}/mounts`))).toThrow(/managed files|sensitive/);
    expect(() => eff(bind(DATA))).toThrow(/managed files/);
    expect(() => eff(bind("~/.docker"))).toThrow(/home-relative/);
  });
  it("a long-syntax bind is judged the same way", () => {
    expect(() => eff(svc("    volumes:\n      - type: bind\n        source: /data/media\n        target: /m"))).toThrow(/host bind \/data\/media/);
  });
});

describe("security_opt is an allowlist", () => {
  const so = (v: string) => svc(`    security_opt:\n      - "${v}"`);
  it("accepts no-new-privileges, SELinux label values and the default AppArmor profile", () => {
    for (const v of ["no-new-privileges", "no-new-privileges:true", "no-new-privileges=true", "no-new-privileges:false", "label:type:svirt_apache_t", "label=level:s0:c100,c200".replace(",c200", ""), "apparmor:docker-default"]) {
      expect(() => eff(so(v))).not.toThrow();
    }
  });
  it("rejects file-backed profiles, unconfined and anything unknown", () => {
    for (const v of ["seccomp=/etc/tugra/profile.json", "seccomp:/root/p.json", "seccomp=unconfined", "apparmor=unconfined", "apparmor:my-profile", "label:disable", "systempaths=unconfined", "mask=/proc/kcore"]) {
      expect(() => eff(so(v))).toThrow(/security_opt/);
    }
  });
});

describe("git: Dockerfile and checkout confinement", () => {
  const root = "/etc/tugra/compose-git/abc/src";
  const { assertSafeCompose } = jest.requireActual("./compose-safety") as typeof import("./compose-safety");
  const g = (b: string) => () => assertSafeCompose(`services:\n  app:\n    build:\n      context: ${root}\n${b}`, { gitCloneRoot: root, project: "tugra_abc" });
  it("a dockerfile outside the checkout (absolute, or escaping via the context) is refused", () => {
    expect(g("      dockerfile: Dockerfile")).not.toThrow();
    expect(g("      dockerfile: docker/prod.Dockerfile")).not.toThrow();
    expect(g("      dockerfile: /etc/shadow")).toThrow(/build\.dockerfile outside/);
    expect(g("      dockerfile: ../../../../etc/shadow")).toThrow(/build\.dockerfile outside/);
    expect(g(`      dockerfile: ${root}/Dockerfile`)).not.toThrow();
  });
});

describe("template provenance: the exceptions hang on the hub's own record, never on the file", () => {
  const compose = "services:\n  portainer:\n    image: portainer/portainer-ce:2\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n";
  const row = { templateSlug: "portainer", composeFile: compose };
  it("a stored compose is trusted only when its slug is set AND its exact content hash was recorded by the hub", () => {
    expect(isTrustedTemplateCompose({ ...row, templateComposeHashes: [composeContentHash(compose)] })).toBe(true);
    expect(isTrustedTemplateCompose({ ...row, templateComposeHashes: [] })).toBe(false);
    expect(isTrustedTemplateCompose({ ...row, templateComposeHashes: [composeContentHash(compose + " ")] })).toBe(false); // edited
    expect(isTrustedTemplateCompose({ composeFile: compose, templateSlug: null, templateComposeHashes: [composeContentHash(compose)] })).toBe(false);
    expect(isTrustedTemplateCompose({ ...row })).toBe(false); // a client-supplied templateSlug proves nothing
  });

  const app = (extra: Partial<AppSpec>): AppSpec => ({ id: "abc", source: "COMPOSE", composeFile: compose, env: {}, hostPort: null, containerPort: null, ...extra });
  it("the deploy script builder refuses a docker.sock bind in a tenant compose, even one that CLAIMS a template", () => {
    expect(() => buildComposeUpScript(app({}))).toThrow(/docker socket/);
    expect(() => buildComposeUpScript(app({ composeTrusted: false }))).toThrow(/docker socket/);
  });
  it("...and keeps it for a hub-generated template compose (the key allowlist still applies)", () => {
    expect(() => buildComposeUpScript(app({ composeTrusted: true }))).not.toThrow();
    expect(() => buildComposeUpScript(app({ composeTrusted: true, composeFile: compose + "    use_api_socket: true\n" }))).toThrow(/use_api_socket/);
  });
  it("the script carries the resolved model of a tenant compose, with its own variables applied", () => {
    const s = buildComposeUpScript(app({ composeFile: "services:\n  web:\n    image: nginx:${TAG:-1}\n    environment:\n      A: \"${A}\"\n", env: { TAG: "2", A: "x$y" } }));
    const b64 = s.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/compose\/abc\/docker-compose\.yml/)![1];
    const doc = parse(Buffer.from(b64, "base64").toString()) as { services: { web: { image: string; environment: { A: string } } } };
    expect(doc.services.web.image).toBe("nginx:2");
    expect(doc.services.web.environment.A).toBe("x$$y");
  });
});
