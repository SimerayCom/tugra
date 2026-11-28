import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockingFiles, buildCatchallInstallScript, buildProxyConfigReadScript, parseProxyConfig, ruleHosts } from "./proxy-dynamic";

const ID = "a".repeat(64);

// Coolify's own unknown-host file (Server::setupDefaultRedirect, Yaml::dump with 2-space indent)
const CATCHALL_503 = `http:
  routers:
    catchall:
      entryPoints:
        - http
        - https
      service: noop
      rule: PathPrefix(\`/\`)
      tls:
        certResolver: letsencrypt
      priority: -1000
  services:
    noop:
      loadBalancer:
        servers: {  }
`;
const CATCHALL_REDIRECT = `http:
  routers:
    catchall:
      entryPoints:
        - http
        - https
      service: noop
      rule: PathPrefix(\`/\`)
      tls:
        certResolver: letsencrypt
      priority: -1000
      middlewares:
        - redirect-regexp
  services:
    noop:
      loadBalancer:
        servers:
          -
            url: ''
  middlewares:
    redirect-regexp:
      redirectRegex:
        regex: '(.*)'
        replacement: 'https://www.example.com'
        permanent: false
`;
// what an owner adds: a router to a service on another box, a basic-auth middleware with a hash, and an uploaded wildcard certificate
const USER_ROUTES = `http:
  routers:
    nas:
      rule: "Host(\`nas.example.com\`) || Host(\`files.example.com\`)"
      service: nas
      entryPoints: [https]
      middlewares:
        - auth
  middlewares:
    auth:
      basicAuth:
        users:
          - "admin:$apr1$Q9xyz$secrethash"
  services:
    nas:
      loadBalancer:
        servers:
          - url: "http://admin:s3cret@10.0.0.9:5000"
tls:
  certificates:
    - certFile: /traefik/certs/wild.crt
      keyFile: /traefik/certs/wild.key
`;
const INLINE_KEY = `tls:
  certificates:
    - certFile: |
        -----BEGIN CERTIFICATE-----
        MIIBszCCAVmgAwIBAgIU
        -----END CERTIFICATE-----
      keyFile: |
        -----BEGIN PRIVATE KEY-----
        MIGHAgEAMBMGByqGSM49AgEGCCqGSM49
        -----END PRIVATE KEY-----
`;

describe("what Coolify's proxy serves from its own files", () => {
  let dir: string;
  let bin: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pxcfg-"));
    bin = join(dir, "bin");
    mkdirSync(bin);
    mkdirSync(join(dir, "proxy", "dynamic"), { recursive: true });
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh\ncase "$3" in *Mounts*) echo "${join(dir, "proxy")}";; *Config.Cmd*) printf '%s\\n' --ping=true --entrypoints.http.address=:80 --providers.file.directory=/traefik/dynamic/ --certificatesresolvers.letsencrypt.acme.storage=/traefik/acme.json --entrypoints.https.forwardedheaders.trustedips=173.245.48.0/20 ;; esac\n`,
    );
    chmodSync(join(bin, "docker"), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const read = () => {
    const r = spawnSync("/bin/sh", ["-c", buildProxyConfigReadScript(ID)], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
    return { out: r.stdout, cfg: parseProxyConfig(r.stdout) };
  };
  const put = (name: string, body: string) => writeFileSync(join(dir, "proxy", "dynamic", name), body);

  it("Coolify's 503 catch-all is recognised as its own (carried), and a box with only it blocks nothing", () => {
    put("default_redirect_503.yaml", CATCHALL_503);
    const { cfg } = read();
    expect(cfg?.catchall).toEqual({ kind: "503" });
    expect(cfg?.files).toEqual([{ file: "default_redirect_503.yaml", state: "catchall", routers: [{ name: "catchall", hosts: ["*"] }], middlewares: [], certs: 0 }]);
    expect(blockingFiles(cfg)).toEqual([]);
  });

  it("the redirect form keeps Coolify's redirect URL", () => {
    put("default_redirect_503.yaml", CATCHALL_REDIRECT);
    expect(read().cfg?.catchall).toEqual({ kind: "redirect", url: "https://www.example.com" });
  });

  it("an owner's file that routes hosts or holds a certificate is named with its routers and hosts and keeps the swap from starting; no secret leaves the box", () => {
    put("default_redirect_503.yaml", CATCHALL_503);
    put("nas.yaml", USER_ROUTES);
    put("middlewares-only.yml", "http:\n  middlewares:\n    gzip2:\n      compress: {}\n");
    put("legacy.toml", "[http]\n");
    const { out, cfg } = read();
    expect(out).not.toMatch(/apr1|secrethash|s3cret|admin:/);
    expect(cfg?.files.find((f) => f.file === "nas.yaml")).toEqual({ file: "nas.yaml", state: "not_carried", routers: [{ name: "nas", hosts: ["files.example.com", "nas.example.com"] }], middlewares: ["auth"], certs: 1 });
    expect(cfg?.files.find((f) => f.file === "middlewares-only.yml")).toMatchObject({ state: "carried", middlewares: ["gzip2"] });
    expect(cfg?.files.find((f) => f.file === "legacy.toml")).toMatchObject({ state: "unreadable" });
    expect(blockingFiles(cfg).map((f) => f.file)).toEqual(["legacy.toml", "nas.yaml"]);
    // the option the owner added to Coolify's proxy is named (not its value), Coolify's own are not
    expect(cfg?.extraFlags).toEqual(["--entrypoints.https.forwardedheaders.trustedips"]);
  });

  it("an inline certificate and key never leave the box: only that a certificate is there", () => {
    put("cert.yaml", INLINE_KEY);
    const { out, cfg } = read();
    expect(out).not.toMatch(/BEGIN|MII|PRIVATE/);
    expect(cfg?.files[0]).toMatchObject({ state: "not_carried", certs: 1 });
  });

  it("a cut read is never a pass", () => {
    expect(parseProxyConfig("TUGRA_IP_PXCFG|file|a.yaml|yaml")).toBeNull();
    expect(() => buildProxyConfigReadScript("short")).toThrow();
  });

  it("rule hosts: named hosts, and `*` for a rule that can match more", () => {
    expect(ruleHosts("Host(`a.example.com`)")).toEqual(["a.example.com"]);
    expect(ruleHosts("Host(`a.example.com`) && PathPrefix(`/x`)")).toEqual(["a.example.com"]);
    expect(ruleHosts("HostRegexp(`{sub:[a-z]+}.example.com`)")).toEqual(["*"]);
    expect(ruleHosts("PathPrefix(`/`)")).toEqual(["*"]);
  });

  it("Tugra's copy of the catch-all is a lowest-priority router on Tugra's entry points", () => {
    const s = buildCatchallInstallScript({ kind: "redirect", url: "https://www.example.com" });
    const yml = Buffer.from(/printf %s '([A-Za-z0-9+/=]+)'/.exec(s)![1], "base64").toString("utf8");
    expect(yml).toContain("entryPoints: [web, websecure]");
    expect(yml).toContain("priority: -1000");
    expect(yml).toContain('replacement: "https://www.example.com"');
    expect(() => buildCatchallInstallScript({ kind: "redirect", url: "javascript:x" })).toThrow();
  });
});
