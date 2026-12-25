import { labelGate, namesGate, ownLoginMiddlewares } from "./label-gate";

const L = (o: Record<string, string>) => Object.entries(o).map(([key, value]) => ({ key, value }));
const R = "traefik.http.routers.";
const M = "traefik.http.middlewares.";
/** What Coolify writes for a domain with https: a redirecting http router and the https one. */
const own = { "traefik.enable": "true", [`${M}gzip.compress`]: "true", [`${M}redirect-to-https.redirectscheme.scheme`]: "https", [`${R}http-0-u.rule`]: "Host(`a.example.com`)", [`${R}http-0-u.middlewares`]: "redirect-to-https", [`${R}https-0-u.rule`]: "Host(`a.example.com`)", [`${R}https-0-u.middlewares`]: "gzip" };
const with_ = (mw: string, more: Record<string, string> = {}) => L({ ...own, [`${R}https-0-u.middlewares`]: `gzip,${mw}`, ...more });

describe("labelGate", () => {
  it("Coolify's own labels are no gate, nor is the basic auth it wrote for a gate that is carried", () => {
    expect(labelGate(L(own))).toEqual({});
    const basic = with_("http-basic-auth-u", { [`${M}http-basic-auth-u.basicauth.users`]: "a:$2y$HASH" });
    expect(labelGate(basic, true)).toEqual({});
    expect(labelGate(basic, false)).toEqual({ lost: "gate" });
  });

  it("an IP list and a forward auth on every router that serves the app are carried", () => {
    expect(labelGate(with_("office", { [`${M}office.ipallowlist.sourcerange`]: "10.0.0.0/8, 1.2.3.4" }))).toEqual({ ipAllowlist: ["10.0.0.0/8", "1.2.3.4"] });
    expect(labelGate(with_("office@docker", { [`${M}Office.ipWhiteList.sourceRange`]: "10.0.0.0/8" }))).toEqual({ ipAllowlist: ["10.0.0.0/8"] });
    const fa = { [`${M}authelia.forwardauth.address`]: "http://authelia:9091/api/verify?rd=https://auth.example.com", [`${M}authelia.forwardauth.trustForwardHeader`]: "true" };
    expect(labelGate(with_("authelia", fa))).toEqual({ forwardAuth: "http://authelia:9091/api/verify?rd=https://auth.example.com" });
    expect(labelGate(with_("authelia,office", { ...fa, [`${M}office.ipallowlist.sourcerange`]: "10.0.0.0/8" }))).toEqual({ ipAllowlist: ["10.0.0.0/8"], forwardAuth: "http://authelia:9091/api/verify?rd=https://auth.example.com" });
  });

  it("a gate Tugra cannot set as it is counts as lost: another kind, a part of the routes, options, a second list, a bad value", () => {
    const ip = { [`${M}office.ipallowlist.sourcerange`]: "10.0.0.0/8" };
    for (const labels of [
      with_("me", { [`${M}me.basicauth.users`]: "a:$apr1$x" }),
      with_("me", { [`${M}me.digestauth.users`]: "a:b:c" }),
      with_("office", { ...ip, [`${R}admin.rule`]: "PathPrefix(`/open`)" }),
      with_("office", { ...ip, [`${M}office.ipallowlist.ipstrategy.depth`]: "1" }),
      with_("office,other", { ...ip, [`${M}other.ipallowlist.sourcerange`]: "1.2.3.4" }),
      with_("office", { [`${M}office.ipallowlist.sourcerange`]: "everyone" }),
      with_("fa", { [`${M}fa.forwardauth.address`]: "not a url" }),
      with_("fa", { [`${M}fa.forwardauth.tls.insecureskipverify`]: "true" }),
      L({ caddy_0: "a.example.com", "caddy_0.basic_auth.admin": "HASH" }),
      L({ caddy_0: "a.example.com", "caddy_0.forward_auth": "authelia:9091" }),
    ]) expect([labels.at(-1), labelGate(labels)]).toEqual([labels.at(-1), { lost: "gate" }]);
  });

  it("a Caddy snippet is defined elsewhere too: a gate when it is named like one, and unknown otherwise", () => {
    for (const [key, value] of [["caddy_0.import", "office_auth"], ["caddy.1_import", "Authelia /app"], ["caddy_0.handle_path.0_import", "vpn-only"]]) {
      expect([value, labelGate(L({ caddy_0: "a.example.com", [key]: value }), true)]).toEqual([value, { lost: "gate" }]);
    }
    expect(labelGate(L({ "caddy_0.import": "common" }))).toEqual({ lost: "unknown" });
    expect(labelGate(L({ "caddy_0.encode": "zstd gzip", "caddy_0.header": "-Server", "caddy_0.important": "auth" }))).toEqual({});
  });

  it("an IP list on a TCP route is a gate no setting can say", () => {
    for (const type of ["ipallowlist", "IPWhiteList"]) {
      expect(labelGate(L({ "traefik.tcp.routers.db.middlewares": "lan", [`traefik.tcp.middlewares.lan.${type}.sourcerange`]: "10.0.0.0/8" }))).toEqual({ lost: "gate" });
    }
    expect(labelGate(L({ "traefik.tcp.routers.db.rule": "HostSNI(`*`)", "traefik.tcp.middlewares.few.inflightconn.amount": "10" }))).toEqual({});
  });

  it("a middleware defined elsewhere is a gate when it is named like one, and unknown otherwise", () => {
    for (const n of ["authelia@docker", "auth@file", "office-allowlist@file", "ip-whitelist@file", "sso@file", "authentik"]) expect([n, labelGate(with_(n))]).toEqual([n, { lost: "gate" }]);
    for (const n of ["secure-headers@file", "crowdsec@docker"]) expect([n, labelGate(with_(n))]).toEqual([n, { lost: "unknown" }]);
    // a known gate next to it is still carried
    expect(labelGate(with_("office,headers@file", { [`${M}office.ipallowlist.sourcerange`]: "10.0.0.0/8" }))).toEqual({ ipAllowlist: ["10.0.0.0/8"], lost: "unknown" });
  });

  it("a middleware defined for other apps to use is not a gate of this one: the login server itself stays reachable", () => {
    expect(labelGate(L({ ...own, [`${M}authelia.forwardauth.address`]: "http://authelia:9091/api/verify", [`${M}me.basicauth.users`]: "a:b" }))).toEqual({});
  });

  it("a name that says both cors and allow counts as a gate; cors alone does not", () => {
    for (const n of ["cors-allow@file", "allow-cors@file", "office-cors-allow"]) expect([n, namesGate(n), labelGate(with_(n))]).toEqual([n, true, { lost: "gate" }]);
    expect(labelGate(with_("cors@file"))).toEqual({ lost: "unknown" });
    // what the labels define is judged by what it does, not by its name
    expect(labelGate(with_("cors-allow", { [`${M}cors-allow.headers.accesscontrolalloworiginlist`]: "*" }))).toEqual({});
  });

  it("ownLoginMiddlewares: only a forward auth of a known login server that asks this very server", () => {
    const own = (labels: Record<string, string>, image: unknown = "authelia/authelia:4.39") => [...ownLoginMiddlewares(L(labels), image, new Set(["authelia", "authelia-svc1"]))];
    const at = (address: string, more: Record<string, string> = {}) => ({ [`${M}Login.forwardAuth.address`]: address, [`${M}login.forwardauth.trustForwardHeader`]: "true", ...more });
    for (const a of ["http://authelia:9091/api/verify?rd=https://auth.example.com", "https://Authelia-svc1/api", "http://authelia"]) expect([a, own(at(a))]).toEqual([a, ["login"]]);
    for (const image of ["ghcr.io/goauthentik/server:${TAG:-2026.1}", "ghcr.io/goauthentik/proxy", "quay.io/oauth2-proxy/oauth2-proxy@sha256:0", "docker.io/authelia/authelia", "thomseddon/traefik-forward-auth:2"]) {
      expect([image, own(at("http://authelia:9000/x"), image)]).toEqual([image, ["login"]]);
    }
    // anything less certain stays a gate
    for (const image of [undefined, 7, "nginx:1", "evil/authelia/authelia", "authelia/authelia-x", "registry.example.com/authelia/authelia", "${IMAGE}"]) expect([image, own(at("http://authelia:9091"), image ?? null)]).toEqual([image, []]);
    for (const a of ["http://other:9091/", "https://auth.example.com/api/verify", "http://authelia.example.com/", "http://user@authelia/", "http://${HOST}:9091", "authelia:9091", ""]) expect([a, own(at(a))]).toEqual([a, []]);
    expect(own(at("http://authelia:9091", { [`${M}login.ipallowlist.sourcerange`]: "10.0.0.0/8" }))).toEqual([]);
    expect(own({ [`${M}login.forwardauth.trustforwardheader`]: "true" })).toEqual([]);
    expect(own({ [`${M}login.basicauth.users`]: "a:b" })).toEqual([]);
  });

  it("a gate inside a chain or a plugin is found", () => {
    const chain = (members: string, more: Record<string, string> = {}) => with_("c", { [`${M}c.chain.middlewares`]: members, ...more });
    expect(labelGate(chain("gzip, authelia@docker"))).toEqual({ lost: "gate" });
    expect(labelGate(chain("office", { [`${M}office.ipallowlist.sourcerange`]: "10.0.0.0/8" }))).toEqual({ ipAllowlist: ["10.0.0.0/8"] });
    expect(labelGate(chain("c"))).toEqual({}); // a chain of itself ends
    // each link names the next one twice: read once, not 2^18 times
    const links = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`${M}k${i}.chain.middlewares`, `k${i + 1},k${i + 1}`]));
    const from = Date.now();
    expect(labelGate(chain("k0", { ...links, [`${M}k18.compress`]: "true" }))).toEqual({});
    expect(Date.now() - from).toBeLessThan(100);
    expect(labelGate(with_("p", { [`${M}p.plugin.traefik-oidc-auth.provider.url`]: "x" }))).toEqual({ lost: "gate" });
    expect(labelGate(with_("p", { [`${M}p.plugin.cache.ttl`]: "1" }))).toEqual({ lost: "unknown" });
  });
});
