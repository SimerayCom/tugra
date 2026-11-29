import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
    // fed on stdin, as the host runs it: a big script never rides as one argument
    const r = spawnSync("bash", ["-s"], { input: buildProxyConfigReadScript(ID), env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
    return { out: r.stdout, cfg: parseProxyConfig(r.stdout) };
  };
  const put = (name: string, body: string) => {
    mkdirSync(dirname(join(dir, "proxy", "dynamic", name)), { recursive: true });
    writeFileSync(join(dir, "proxy", "dynamic", name), body);
  };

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

  it("files Traefik does not load (Caddyfile, .caddy, .pem, README, an odd name) are never listed and never block; the loaded kinds are decided on the lower-cased extension", () => {
    put("default_redirect_503.yaml", CATCHALL_503);
    put("Caddyfile", "import /dynamic/*.caddy");
    put("site.caddy", "example.com {}\n");
    put("wild.pem", "-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----\n");
    put("README", "notes");
    put("notes (1).txt", "x");
    put("x.toml", "[http]\n");
    put("A.YML", "http:\n  routers:\n    up:\n      rule: Host(`up.example.com`)\n      service: s\n");
    const { out, cfg } = read();
    expect(out).not.toMatch(/Caddyfile|caddy|pem|README|notes|badname/);
    expect(cfg?.files.map((f) => f.file)).toEqual(["A.YML", "default_redirect_503.yaml", "x.toml"]);
    expect(cfg?.files.find((f) => f.file === "A.YML")).toMatchObject({ state: "not_carried", routers: [{ name: "up", hosts: ["up.example.com"] }] });
    expect(cfg?.files.find((f) => f.file === "x.toml")).toMatchObject({ state: "unreadable" });
    expect(blockingFiles(cfg).map((f) => f.file)).toEqual(["A.YML", "x.toml"]);
  });

  it("a box with only Caddyfile and Coolify's catch-all blocks nothing", () => {
    put("default_redirect_503.yaml", CATCHALL_503);
    put("Caddyfile", "import /dynamic/*.caddy");
    const { cfg } = read();
    expect(cfg?.files.map((f) => f.file)).toEqual(["default_redirect_503.yaml"]);
    expect(blockingFiles(cfg)).toEqual([]);
  });

  it("Traefik walks the directory recursively: a router in a sub-folder (or a dotfile) is seen, and named by its path", () => {
    put("default_redirect_503.yaml", CATCHALL_503);
    put("sub/r.yml", "http:\n  routers:\n    deep:\n      rule: Host(`deep.example.com`)\n      service: s\n");
    put("a/b/.hidden.yaml", "http:\n  routers:\n    dot:\n      rule: Host(`dot.example.com`)\n      service: s\n");
    put("sub/x.toml", "[http]\n");
    put("sub/Caddyfile", "x");
    const { cfg } = read();
    expect(cfg?.files.find((f) => f.file === "sub/r.yml")).toMatchObject({ state: "not_carried", routers: [{ name: "deep", hosts: ["deep.example.com"] }] });
    expect(cfg?.files.find((f) => f.file === "a/b/.hidden.yaml")).toMatchObject({ state: "not_carried", routers: [{ name: "dot", hosts: ["dot.example.com"] }] });
    expect(blockingFiles(cfg).map((f) => f.file)).toEqual(["a/b/.hidden.yaml", "sub/r.yml", "sub/x.toml"]);
  });

  it("a loaded kind with a name the host cannot report is still blocking, unnamed", () => {
    put("my router.yml", "http:\n");
    const { cfg } = read();
    expect(cfg?.files).toEqual([{ file: "(unnamed file)", state: "unreadable", routers: [], middlewares: [], certs: 0 }]);
  });

  it("a dynamic directory that is a symlink is still read, and a router in a folder deeper than any fixed limit is still seen", () => {
    put("default_redirect_503.yaml", CATCHALL_503);
    put("a/b/c/d/e/f/g/h/i/j/deep.yml", "http:\n  routers:\n    far:\n      rule: Host(`far.example.com`)\n      service: s\n");
    const real = join(dir, "proxy", "dynamic");
    renameSync(real, join(dir, "real-dynamic"));
    symlinkSync(join(dir, "real-dynamic"), real);
    const { cfg } = read();
    expect(cfg?.files.map((f) => f.file)).toEqual(["a/b/c/d/e/f/g/h/i/j/deep.yml", "default_redirect_503.yaml"]);
    expect(blockingFiles(cfg).map((f) => f.file)).toEqual(["a/b/c/d/e/f/g/h/i/j/deep.yml"]);
  });

  it("a loaded kind whose path holds a newline is blocking, unnamed; the same name without a loaded extension is ignored", () => {
    put("default_redirect_503.yaml", CATCHALL_503);
    put("odd\nname.txt", "x");
    expect(blockingFiles(read().cfg)).toEqual([]);
    put("odd\nname.yml", "http:\n");
    expect(read().cfg?.files.filter((f) => f.file === "(unnamed file)")).toHaveLength(1);
    expect(blockingFiles(read().cfg).map((f) => f.file)).toEqual(["(unnamed file)"]);
  });

  it("a loaded kind whose path is longer than the parser accepts is blocking, never silently carried with its lines dropped", () => {
    put("default_redirect_503.yaml", CATCHALL_503);
    put(`${"a".repeat(210)}.yml`, "http:\n  routers:\n    long:\n      rule: Host(`long.example.com`)\n      service: s\n");
    const { cfg } = read();
    expect(blockingFiles(cfg)).toHaveLength(1);
    expect(blockingFiles(cfg)[0].state).toBe("unreadable");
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

  it("Tugra's copy has a tls section, as Coolify's catch-all has (tls with its resolver on a real Coolify box): unknown hosts are answered over HTTPS", () => {
    for (const c of [{ kind: "503" }, { kind: "redirect", url: "https://www.example.com" }] as const) {
      const yml = Buffer.from(/printf %s '([A-Za-z0-9+/=]+)'/.exec(buildCatchallInstallScript(c))![1], "base64").toString("utf8");
      expect(yml).toContain("      tls: {}");
      expect(yml).toContain("entryPoints: [web, websecure]");
      expect(yml).toContain("priority: -1000");
      expect(yml).toContain("  services:");
      expect(yml.includes("  middlewares:\n    coolify-catchall-redirect:")).toBe(c.kind === "redirect");
    }
  });
});
