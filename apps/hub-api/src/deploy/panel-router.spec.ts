import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as yamlParse } from "yaml";
import {
  buildPanelRouterYaml,
  validatePanelDomain,
  validateAcmeEmail,
  optionalAcmeEmail,
  dnsProviderEnvCreds,
  PANEL_HUB_PATHS,
  PANEL_HUB_EXACT_PATHS,
  PANEL_HUB_ALIAS,
  PANEL_WEB_ALIAS,
} from "./panel-router";

describe("panel upstreams resolve on exactly one network", () => {
  // hub-api / web sit on `default` AND `tugra-panel`; Traefik is on tugra-proxy + tugra-panel (never `default`).
  // The file provider must therefore address them by an alias that exists ONLY on tugra-panel, never by service /
  // container name (which resolves on both networks and could hand Traefik an unreachable IP).
  const compose = yamlParse(readFileSync(join(__dirname, "../../../../deploy/docker-compose.yml"), "utf8"));
  const urls = Object.values(
    (yamlParse(buildPanelRouterYaml({ domain: "app.example.com", resolver: "le" })).http.services as Record<string, { loadBalancer: { servers: { url: string }[] } }>),
  ).flatMap((svc) => svc.loadBalancer.servers.map((x) => new URL(x.url).hostname));

  it("every panel upstream host is an alias declared only on the tugra-panel network", () => {
    expect(urls.sort()).toEqual([PANEL_HUB_ALIAS, PANEL_WEB_ALIAS].sort());
    for (const [svc, alias] of [["hub-api", PANEL_HUB_ALIAS], ["web", PANEL_WEB_ALIAS]] as const) {
      const nets = compose.services[svc].networks;
      expect(nets["tugra-panel"].aliases).toEqual([alias]);
      expect(nets.default?.aliases ?? []).not.toContain(alias);
      expect(nets["tugra-proxy"]).toBeUndefined();
    }
  });

  it("the upstream hosts are not the compose service names (those resolve on the default network too)", () => {
    for (const host of urls) expect(Object.keys(compose.services)).not.toContain(host);
  });
});

describe("panel-router", () => {
  describe("buildPanelRouterYaml (TLS)", () => {
    const doc = () => yamlParse(buildPanelRouterYaml({ domain: "app.example.com", resolver: "le" }));

    it("hub router: all hub prefixes + exact health/version paths, priority 200, websecure, hub service", () => {
      const r = doc().http.routers["tugra-panel-hub"];
      for (const p of PANEL_HUB_PATHS) expect(r.rule).toContain(`PathPrefix(\`${p}\`)`);
      for (const p of PANEL_HUB_EXACT_PATHS) expect(r.rule).toContain(`Path(\`${p}\`)`);
      expect(r.rule).toContain("Host(`app.example.com`)");
      expect(r.priority).toBe(200);
      expect(r.entryPoints).toEqual(["websecure"]);
      expect(r.service).toBe("tugra-panel-hub");
    });

    it("web catch-all: Host-only, priority 100 (below hub), websecure, web service", () => {
      const routers = doc().http.routers;
      expect(routers["tugra-panel-web"].rule).toBe("Host(`app.example.com`)");
      expect(routers["tugra-panel-web"].priority).toBe(100);
      expect(routers["tugra-panel-web"].priority).toBeLessThan(routers["tugra-panel-hub"].priority);
      expect(routers["tugra-panel-web"].entryPoints).toEqual(["websecure"]);
      expect(routers["tugra-panel-web"].service).toBe("tugra-panel-web");
    });

    it("services point at the unique panel-network aliases on 3000/3001 with passHostHeader", () => {
      const svc = doc().http.services;
      expect(svc["tugra-panel-hub"].loadBalancer.servers[0].url).toBe(`http://${PANEL_HUB_ALIAS}:3000`);
      expect(svc["tugra-panel-web"].loadBalancer.servers[0].url).toBe(`http://${PANEL_WEB_ALIAS}:3001`);
      expect(svc["tugra-panel-hub"].loadBalancer.passHostHeader).toBe(true);
    });

    it("resolver le vs le-dns sets tls.certResolver on both TLS routers", () => {
      const le = yamlParse(buildPanelRouterYaml({ domain: "app.example.com", resolver: "le" })).http.routers;
      expect(le["tugra-panel-hub"].tls.certResolver).toBe("le");
      expect(le["tugra-panel-web"].tls.certResolver).toBe("le");
      const dns = yamlParse(buildPanelRouterYaml({ domain: "app.example.com", resolver: "le-dns" })).http.routers;
      expect(dns["tugra-panel-hub"].tls.certResolver).toBe("le-dns");
      expect(dns["tugra-panel-web"].tls.certResolver).toBe("le-dns");
    });

    it("http->https redirect router on entryPoint web only, permanent redirectScheme", () => {
      const d = doc();
      const redirect = d.http.routers["tugra-panel-redirect"];
      expect(redirect.entryPoints).toEqual(["web"]);
      expect(redirect.rule).toBe("Host(`app.example.com`)");
      expect(redirect.middlewares).toEqual(["tugra-panel-https"]);
      expect(d.http.middlewares["tugra-panel-https"].redirectScheme).toEqual({ scheme: "https", permanent: true });
    });

    it("YAML round-trips (valid structure/indentation)", () => {
      const d = doc();
      expect(d.http.routers).toBeDefined();
      expect(d.http.services).toBeDefined();
      expect(Object.keys(d.http.routers)).toEqual(
        expect.arrayContaining(["tugra-panel-hub", "tugra-panel-web", "tugra-panel-redirect"]),
      );
    });
  });

  describe("buildPanelRouterYaml (httpOnly / Cloudflare tunnel)", () => {
    const doc = () => yamlParse(buildPanelRouterYaml({ domain: "app.example.com", httpOnly: true }));

    it("routers on entryPoint web, no tls block, no redirect router, no middlewares", () => {
      const d = doc();
      expect(d.http.routers["tugra-panel-hub"].entryPoints).toEqual(["web"]);
      expect(d.http.routers["tugra-panel-hub"].tls).toBeUndefined();
      expect(d.http.routers["tugra-panel-web"].tls).toBeUndefined();
      expect(d.http.routers["tugra-panel-redirect"]).toBeUndefined();
      expect(d.http.middlewares).toBeUndefined();
    });
  });

  describe("validatePanelDomain", () => {
    it("accepts a normal domain and normalizes uppercase", () => {
      expect(validatePanelDomain("App.Example.COM")).toBe("app.example.com");
      expect(validatePanelDomain("  hub.my-co.io ")).toBe("hub.my-co.io");
    });

    it.each([
      ["wildcard", "*.example.com"],
      ["scheme", "https://app.example.com"],
      ["path", "app.example.com/panel"],
      ["port", "app.example.com:443"],
      ["ipv4", "203.0.113.10"],
      ["whitespace", "app .example.com"],
      ["backtick", "a`)||Host(`evil.com"],
      ["quote", 'app".example.com'],
      ["empty", ""],
      ["single-label", "localhost"],
      ["too-long", "a".repeat(250) + ".example.com"],
    ])("rejects %s", (_label, bad) => {
      expect(() => validatePanelDomain(bad)).toThrow();
    });

    it("a hostile injection string never yields a rule — it throws", () => {
      for (const bad of ["a`) || Host(`evil", "a.com\nhttp:", "a.com;rm -rf /"]) {
        expect(() => validatePanelDomain(bad)).toThrow();
        expect(() => buildPanelRouterYaml({ domain: bad, resolver: "le" })).toThrow();
      }
    });
  });

  describe("validateAcmeEmail", () => {
    it("accepts a real address", () => {
      expect(validateAcmeEmail("ops@tugra.io")).toBe("ops@tugra.io");
      expect(validateAcmeEmail("  admin@my-co.com ")).toBe("admin@my-co.com");
    });

    it.each(["", "not-an-email", "x@localhost", "admin@example.com", "a@example.org", "a@example.net", "a@foo.test", "a@foo.invalid"])(
      "rejects %s",
      (bad) => {
        expect(() => validateAcmeEmail(bad)).toThrow();
      },
    );
  });

  describe("IP route + several hosts (a plain install, and a domain change in flight)", () => {
    it("ipRoute with no domain: host-less http routers, hub paths above the web catch-all, both BELOW every app router", () => {
      const routers = yamlParse(buildPanelRouterYaml({ domain: null, ipRoute: true })).http.routers;
      expect(Object.keys(routers).sort()).toEqual(["tugra-panel-ip-hub", "tugra-panel-ip-web"]);
      const hub = routers["tugra-panel-ip-hub"];
      const web = routers["tugra-panel-ip-web"];
      for (const p of PANEL_HUB_PATHS) expect(hub.rule).toContain(`PathPrefix(\`${p}\`)`);
      for (const p of PANEL_HUB_EXACT_PATHS) expect(hub.rule).toContain(`Path(\`${p}\`)`);
      expect(hub.rule).not.toContain("Host(");
      expect(web.rule).toBe("PathPrefix(`/`)");
      expect(hub.entryPoints).toEqual(["web"]);
      expect(web.entryPoints).toEqual(["web"]);
      expect(hub.tls).toBeUndefined();
      // Traefik's default priority is the rule length: an app's Host(`a.io`) is 12+ and must always win over these.
      expect(hub.priority).toBe(2);
      expect(web.priority).toBe(1);
      expect(hub.priority).toBeGreaterThan(web.priority);
      expect(yamlParse(buildPanelRouterYaml({ domain: null, ipRoute: true })).http.middlewares).toBeUndefined();
    });

    it("a new host next to the current one: separate routers (and so separate certificates) per host; the first keeps its names", () => {
      const routers = yamlParse(buildPanelRouterYaml({ domain: "new.example.com", also: ["old.example.com", "new.example.com"], ipRoute: true })).http.routers;
      expect(routers["tugra-panel-web"].rule).toBe("Host(`new.example.com`)");
      expect(routers["tugra-panel-web-2"].rule).toBe("Host(`old.example.com`)");
      expect(routers["tugra-panel-hub-2"].rule).toContain("Host(`old.example.com`)");
      expect(routers["tugra-panel-redirect-2"].rule).toBe("Host(`old.example.com`)");
      expect(routers["tugra-panel-web-3"]).toBeUndefined(); // a duplicate host is collapsed
      expect(routers["tugra-panel-ip-web"]).toBeDefined();
      for (const k of ["tugra-panel-hub", "tugra-panel-hub-2"]) expect(routers[k].tls.certResolver).toBe("le");
    });

    it("needs a domain or the IP route, and validates every host", () => {
      expect(() => buildPanelRouterYaml({ domain: null })).toThrow();
      expect(() => buildPanelRouterYaml({ domain: "a.example.com", also: ["bad host"] })).toThrow();
    });

    it("a single domain without the IP route renders exactly what it always did", () => {
      const routers = yamlParse(buildPanelRouterYaml({ domain: "app.example.com" })).http.routers;
      expect(Object.keys(routers)).toEqual(["tugra-panel-hub", "tugra-panel-web", "tugra-panel-redirect"]);
    });
  });

  describe("IP mode over TLS (agents on wss://<ip>/agent) and the agent grace routes", () => {
    const CERT = { certPem: "CERT", keyPem: "KEY" };

    it("ipTls: the host-less routes ALSO answer on websecure with the default certificate (no certResolver, no Host)", () => {
      const doc = yamlParse(buildPanelRouterYaml({ domain: null, ipRoute: true, ipTls: CERT }));
      const r = doc.http.routers;
      expect(Object.keys(r).sort()).toEqual(["tugra-panel-ip-hub", "tugra-panel-ip-hub-tls", "tugra-panel-ip-web", "tugra-panel-ip-web-tls"]);
      for (const k of ["tugra-panel-ip-hub-tls", "tugra-panel-ip-web-tls"]) {
        expect(r[k].entryPoints).toEqual(["websecure"]);
        expect(r[k].tls).toEqual({}); // the store's default certificate: stable, unlike Traefik's regenerating built-in one
        expect(r[k].rule).not.toContain("Host(");
      }
      expect(r["tugra-panel-ip-hub-tls"].priority).toBe(2); // still BELOW every app router
      expect(r["tugra-panel-ip-web-tls"].priority).toBe(1);
      expect(doc.tls.stores.default.defaultCertificate).toEqual({ certFile: "/dynamic/iptls/cert.pem", keyFile: "/dynamic/iptls/key.pem" });
    });

    it("without ipTls nothing about TLS is rendered (the plain IP install is unchanged)", () => {
      const doc = yamlParse(buildPanelRouterYaml({ domain: null, ipRoute: true }));
      expect(doc.tls).toBeUndefined();
      expect(Object.keys(doc.http.routers)).toEqual(["tugra-panel-ip-hub", "tugra-panel-ip-web"]);
    });

    it("httpOnly (a tunnel terminates TLS, no :443 published): ipTls is ignored", () => {
      const doc = yamlParse(buildPanelRouterYaml({ domain: null, ipRoute: true, ipTls: CERT, httpOnly: true }));
      expect(doc.tls).toBeUndefined();
      expect(Object.keys(doc.http.routers)).toEqual(["tugra-panel-ip-hub", "tugra-panel-ip-web"]);
    });

    it("an OLD host keeps ONLY the agent path (+ the file-transfer relay) after the panel moved: hub service, no web catch-all, no redirect", () => {
      const doc = yamlParse(buildPanelRouterYaml({ domain: "new.example.com", agentHosts: ["old.example.com"] }));
      const r = doc.http.routers;
      const old = r["tugra-panel-agent-host-1"];
      expect(old.rule).toBe("Host(`old.example.com`) && (PathPrefix(`/agent`) || PathPrefix(`/api/v1/agent-fs/t/`))");
      expect(old.service).toBe("tugra-panel-hub");
      expect(old.entryPoints).toEqual(["websecure"]);
      expect(old.tls.certResolver).toBe("le"); // its certificate is still in the ACME store: wss keeps verifying
      expect(old.priority).toBe(200);
      // the panel itself is NOT served on the old host any more
      expect(JSON.stringify(r)).not.toContain("Host(`old.example.com`)\"");
      expect(Object.keys(r).filter((k) => r[k].rule === "Host(`old.example.com`)")).toEqual([]);
    });

    it("the IP keeps the agent path after the panel moved to a domain: http + (with a certificate) https, hub only", () => {
      const doc = yamlParse(buildPanelRouterYaml({ domain: "new.example.com", agentIp: true, ipTls: CERT }));
      const r = doc.http.routers;
      expect(r["tugra-panel-agent-ip"].rule).toBe("PathPrefix(`/agent`) || PathPrefix(`/api/v1/agent-fs/t/`)");
      expect(r["tugra-panel-agent-ip"].entryPoints).toEqual(["web"]);
      expect(r["tugra-panel-agent-ip-tls"].entryPoints).toEqual(["websecure"]);
      expect(r["tugra-panel-agent-ip-tls"].tls).toEqual({});
      expect(r["tugra-panel-ip-web"]).toBeUndefined(); // the panel is not served on the IP any more
      expect(r["tugra-panel-ip-web-tls"]).toBeUndefined();
      expect(doc.tls.stores.default.defaultCertificate.certFile).toBe("/dynamic/iptls/cert.pem");
      // both are BELOW every app router
      expect(r["tugra-panel-agent-ip"].priority).toBeLessThanOrEqual(2);
    });

    it("grace-only (no panel host left, e.g. the IP route is off and the old host remains) still renders; a host already served is not duplicated", () => {
      const y = yamlParse(buildPanelRouterYaml({ domain: null, agentHosts: ["old.example.com"] }));
      expect(Object.keys(y.http.routers)).toEqual(["tugra-panel-agent-host-1"]);
      const dup = yamlParse(buildPanelRouterYaml({ domain: "a.example.com", also: ["b.example.com"], agentHosts: ["a.example.com", "b.example.com", "c.example.com"] }));
      expect(Object.keys(dup.http.routers).filter((k) => k.startsWith("tugra-panel-agent-host"))).toEqual(["tugra-panel-agent-host-1"]);
      expect(dup.http.routers["tugra-panel-agent-host-1"].rule).toContain("c.example.com");
    });

    it("agentIp is moot while the full IP route is on (it already contains the agent path)", () => {
      const r = yamlParse(buildPanelRouterYaml({ domain: null, ipRoute: true, agentIp: true })).http.routers;
      expect(r["tugra-panel-agent-ip"]).toBeUndefined();
    });

    it("every old host is validated before it reaches a rule", () => {
      expect(() => buildPanelRouterYaml({ domain: "a.example.com", agentHosts: ["bad host`)"] })).toThrow();
    });

    it("an agent route never shadows an app: its priority is the panel's own (hub 200 for a host, 2 for the IP)", () => {
      const r = yamlParse(buildPanelRouterYaml({ domain: "a.example.com", agentHosts: ["old.example.com"], agentIp: true })).http.routers;
      expect(r["tugra-panel-agent-host-1"].priority).toBe(200); // Host(...) && ... : only that host's /agent
      expect(r["tugra-panel-agent-ip"].priority).toBe(2);
    });
  });

  it("optionalAcmeEmail: blank is fine, a given one must be real", () => {
    expect(optionalAcmeEmail(undefined)).toBeUndefined();
    expect(optionalAcmeEmail("  ")).toBeUndefined();
    expect(optionalAcmeEmail("ops@real-domain.io")).toBe("ops@real-domain.io");
    expect(() => optionalAcmeEmail("admin@example.com")).toThrow();
    expect(() => optionalAcmeEmail("nope")).toThrow();
  });

  it("PANEL_HUB_PATHS matches the single-origin routing table in docs/install.md", () => {
    // Pinned here so a drift between code and docs is caught (docs-links spec cross-checks the doc side).
    expect([...PANEL_HUB_PATHS]).toEqual(["/agent", "/terminal", "/install", "/webhooks", "/auth/oauth", "/auth/oidc"]);
    expect([...PANEL_HUB_EXACT_PATHS]).toEqual(["/health", "/version"]);
  });

  describe("dnsProviderEnvCreds", () => {
    it("maps a Cloudflare token to CF_DNS_API_TOKEN (trimmed)", () => {
      expect(dnsProviderEnvCreds("cloudflare", "  tok123 ")).toEqual({ CF_DNS_API_TOKEN: "tok123" });
      expect(dnsProviderEnvCreds("CLOUDFLARE", "tok123")).toEqual({ CF_DNS_API_TOKEN: "tok123" });
    });
    it("maps a DigitalOcean token to DO_AUTH_TOKEN", () => {
      expect(dnsProviderEnvCreds("digitalocean", "tok123")).toEqual({ DO_AUTH_TOKEN: "tok123" });
    });
    it("throws on an unsupported provider or an empty token", () => {
      expect(() => dnsProviderEnvCreds("route53", "tok")).toThrow(/unsupported/i);
      expect(() => dnsProviderEnvCreds("cloudflare", "")).toThrow(/token/i);
    });
  });
});
