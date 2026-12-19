import { CLOUDFLARE_IP_RANGES, ORIGIN_LOCK_REMOVED_HEADERS } from "@tugra/shared";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOriginLockFilesScript, buildProxySetupScript, buildRunScript, originLockWriteSteps, proxyConfigHash, traefikLabels, type AppSpec } from "./deploy-script";
import { composeTugraLabels } from "./compose-script";
import { CLOUDFLARE_AOP_TLS_OPTION, normalizeAopCa, ipGateLabels, originLockAppAopOption, originLockFiles, rateLimitSourceLabels } from "./origin-lock-labels";
import { CLOUDFLARE_ORIGIN_PULL_CA, CLOUDFLARE_ORIGIN_PULL_CA_SHA256 } from "./cloudflare-origin-pull-ca";
import { X509Certificate } from "node:crypto";

const base: AppSpec = { id: "abc", image: "nginx:1.27", env: {}, hostPort: null, containerPort: 80 };
const R = "tugra_abc";
const chainOf = (labels: string[], router = R) => labels.find((l) => l.startsWith(`traefik.http.routers.${router}.middlewares=`))?.split("=")[1].split(",") ?? [];

describe("ipGateLabels", () => {
  it("emits nothing for an empty allowlist", () => {
    expect(ipGateLabels(R, [], "abc")).toEqual({ labels: [], middlewares: [] });
    expect(ipGateLabels(R, null, "abc")).toEqual({ labels: [], middlewares: [] });
  });

  it("emits exactly the single ipallowlist label an address allowlist always had", () => {
    expect(ipGateLabels(R, ["10.0.0.0/8", "1.2.3.4"], "abc")).toEqual({
      labels: [`traefik.http.middlewares.${R}-ip.ipallowlist.sourcerange=10.0.0.0/8,1.2.3.4`],
      middlewares: [`${R}-ip`],
    });
  });

  it("locks to Cloudflare through the proxy's file middlewares: no range in the labels (a range change never needs a redeploy)", () => {
    const g = ipGateLabels(R, ["cloudflare"], "abc");
    expect(g).toEqual({ labels: [], middlewares: ["tugra-cloudflare-ip@file", "tugra-cloudflare-headers@file"] });
  });

  it("an app that also admits the operator's own addresses gets its own file allowlist over both (one list: a chain would intersect them)", () => {
    expect(ipGateLabels(R, ["cloudflare", "203.0.113.7"], "abc")).toEqual({ labels: [], middlewares: ["tugra-origin-abc-ip@file", "tugra-cloudflare-headers@file"] });
  });
});

describe("originLockFiles", () => {
  const files = originLockFiles([
    { id: "b2", ipAllowlist: ["cloudflare", "203.0.113.7", "203.0.113.7", "2001:db8::/32"] },
    { id: "a1", ipAllowlist: ["cloudflare"] },
    { id: "c3", ipAllowlist: ["10.0.0.0/8"] },
  ]);
  const listOf = (yaml: string, mw: string) => {
    const lines = yaml.split("\n");
    const at = lines.indexOf(`    ${mw}:`);
    const out: string[] = [];
    for (let i = at + 3; i < lines.length && lines[i].startsWith("          - "); i++) out.push(JSON.parse(lines[i].slice(12)));
    return out;
  };

  it("the shared file admits exactly Cloudflare's edge ranges, with no ipStrategy (the connecting hop is judged, never a header)", () => {
    expect(listOf(files.shared, "tugra-cloudflare-ip")).toEqual([...CLOUDFLARE_IP_RANGES]);
    expect(files.shared).toContain("      ipAllowList:\n        sourceRange:");
    expect(files.shared.toLowerCase()).not.toContain("ipstrategy");
  });

  it("the shared file removes every pass-through client-address header and never CF-Connecting-IP", () => {
    for (const h of ORIGIN_LOCK_REMOVED_HEADERS) expect(files.shared).toContain(`          ${JSON.stringify(h)}: ""`);
    expect(files.shared).not.toMatch(/"cf-connecting-ip":/i);
  });

  it("writes a per-app file only for a locked app with operator addresses: Cloudflare's ranges plus its own, once each", () => {
    expect(files.apps.map((f) => f.name)).toEqual(["tugra-origin-b2.yml"]);
    expect(listOf(files.apps[0].body, "tugra-origin-b2-ip")).toEqual([...CLOUDFLARE_IP_RANGES, "203.0.113.7", "2001:db8::/32"]);
  });

  it("is the same text for the same input in another order (an unchanged file is never rewritten)", () => {
    const again = originLockFiles([{ id: "a1", ipAllowlist: ["cloudflare"] }, { id: "b2", ipAllowlist: ["cloudflare", "203.0.113.7", "2001:db8::/32"] }]);
    expect(again).toEqual(files);
  });

  it("follows the ranges it is given: a release with other ranges changes the files and nothing else", () => {
    const next = originLockFiles([{ id: "b2", ipAllowlist: ["cloudflare", "203.0.113.7"] }], ["198.51.100.0/24"]);
    expect(listOf(next.shared, "tugra-cloudflare-ip")).toEqual(["198.51.100.0/24"]);
    expect(listOf(next.apps[0].body, "tugra-origin-b2-ip")).toEqual(["198.51.100.0/24", "203.0.113.7"]);
  });
});

describe("origin-lock files on the server (real sh)", () => {
  /** Runs the steps with the proxy's dynamic dir pointed at a temp dir. `labels`: what `docker ps` lists (one line per container); null: docker fails. */
  function run(script: string, dir: string, labels: string[] | null = []) {
    const bin = mkdtempSync(join(tmpdir(), "olk-bin-"));
    writeFileSync(join(bin, "labels"), (labels ?? []).map((l) => `${l}\n`).join(""));
    writeFileSync(join(bin, "docker"), `#!/bin/sh\n[ "$*" = "ps -a --no-trunc --format {{.Labels}}" ] || exit 9\n${labels ? `cat "${join(bin, "labels")}"` : "echo partial; exit 1"}\n`, { mode: 0o755 });
    execFileSync("sh", ["-c", script.split("/etc/tugra/proxy-dynamic").join(dir)], { stdio: "pipe", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  }

  it("keeps a per-app file for as long as a container names it: after a settings change the old container still routes through it", () => {
    const dir = mkdtempSync(join(tmpdir(), "olk-"));
    const script = buildOriginLockFilesScript(originLockFiles([])); // the operator's address was removed from a1's settings
    const file = join(dir, "tugra-origin-a1.yml");
    const middlewares = `${ipGateLabels("r", ["cloudflare", "203.0.113.7"], "a1").middlewares.join(",")},r-rl`;
    writeFileSync(file, "in use");
    run(script, dir, ["traefik.enable=true", `traefik.enable=true,traefik.http.routers.r.middlewares=${middlewares},x=y`]);
    expect(readFileSync(file, "utf8")).toBe("in use");
    run(script, dir, null); // the containers cannot be listed: nothing is removed on a guess
    expect(readFileSync(file, "utf8")).toBe("in use");
    run(script, dir, ["traefik.http.routers.r.middlewares=tugra-origin-a12-ip@file", "traefik.http.routers.r.middlewares=tugra-cloudflare-ip@file"]); // replaced by a deploy
    expect(readdirSync(dir).filter((f) => f.startsWith("tugra-origin-"))).toEqual([]);
  });

  it("keeps a per-app file a container names only by its TLS option (the own certificate was cleared from the settings)", () => {
    const dir = mkdtempSync(join(tmpdir(), "olk-"));
    const file = join(dir, "tugra-origin-a1.yml");
    writeFileSync(file, "in use");
    const script = buildOriginLockFilesScript(originLockFiles([]));
    run(script, dir, [`traefik.http.routers.r.tls.options=${originLockAppAopOption("a1")}@file,traefik.http.routers.r.middlewares=tugra-cloudflare-ip@file`]);
    expect(readFileSync(file, "utf8")).toBe("in use");
    run(script, dir, ["traefik.http.routers.r.tls.options=tugra-cloudflare-aop@file"]); // redeployed onto the shared option
    expect(readdirSync(dir).filter((f) => f.startsWith("tugra-origin-"))).toEqual([]);
  });

  it("writes the files in place, rewrites only what changed, and removes per-app files no locked app needs (keeping other servers' apps)", () => {
    const dir = mkdtempSync(join(tmpdir(), "olk-"));
    writeFileSync(join(dir, "tugra-origin-gone.yml"), "old");
    writeFileSync(join(dir, "tugra-origin-elsewhere.yml"), "kept");
    writeFileSync(join(dir, "user-mine.yml"), "operator");
    const files = { ...originLockFiles([{ id: "b2", ipAllowlist: ["cloudflare", "203.0.113.7"] }]), keep: ["tugra-origin-elsewhere.yml"] };
    run(buildOriginLockFilesScript(files), dir);
    expect(readdirSync(dir).sort()).toEqual(["tugra-cloudflare.yml", "tugra-origin-b2.yml", "tugra-origin-elsewhere.yml", "user-mine.yml"]);
    expect(readFileSync(join(dir, "tugra-cloudflare.yml"), "utf8")).toBe(files.shared);
    expect(readFileSync(join(dir, "tugra-origin-b2.yml"), "utf8")).toBe(files.apps[0].body);
    expect(readFileSync(join(dir, "tugra-origin-elsewhere.yml"), "utf8")).toBe("kept");
    const before = readFileSync(join(dir, "tugra-cloudflare.yml"));
    const inode = execFileSync("ls", ["-i", join(dir, "tugra-cloudflare.yml")]).toString().split(" ")[0];
    run(buildOriginLockFilesScript(files), dir); // unchanged: not rewritten (the watcher sees no event)
    expect(execFileSync("ls", ["-i", join(dir, "tugra-cloudflare.yml")]).toString().split(" ")[0]).toBe(inode);
    run(buildOriginLockFilesScript(originLockFiles([], ["198.51.100.0/24"])), dir); // new ranges; b2's lock gone
    expect(readFileSync(join(dir, "tugra-cloudflare.yml"), "utf8")).not.toBe(before.toString());
    expect(readFileSync(join(dir, "tugra-cloudflare.yml"), "utf8")).toContain('- "198.51.100.0/24"');
    expect(readdirSync(dir).filter((f) => !f.startsWith(".")).sort()).toEqual(["tugra-cloudflare.yml", "user-mine.yml"]);
  });

  it("never writes a per-app file whose name is not a plain app id", () => {
    const steps = originLockWriteSteps({ shared: "x", apps: [{ name: "tugra-origin-../../etc/x.yml", body: "y" }, { name: "tugra-origin-$(id).yml", body: "y" }] });
    expect(steps.join("\n")).not.toContain("etc/x");
    expect(steps.join("\n")).not.toContain("$(id)");
  });

  it("the proxy setup writes them before its gate, so they are current whether or not the proxy is recreated, and they never change its hash", () => {
    const files = originLockFiles([]);
    const s = buildProxySetupScript({ originLock: files });
    expect(s.indexOf("tugra-cloudflare.yml")).toBeGreaterThan(-1);
    expect(s.indexOf("tugra-cloudflare.yml")).toBeLessThan(s.indexOf("DESIRED="));
    expect(proxyConfigHash({ originLock: files })).toBe(proxyConfigHash({}));
    expect(buildProxySetupScript({})).not.toContain("tugra-cloudflare"); // a caller that passes none leaves the files alone
  });
});

describe("traefikLabels with the Cloudflare lock", () => {
  it("puts the gate and the header removal at the front of the chain, before rate limit and auth", () => {
    const labels = traefikLabels({
      ...base,
      domain: "x.com",
      ipAllowlist: ["cloudflare"],
      rateLimit: { average: 10, burst: 5, period: "1s" },
      basicAuthUsers: [{ user: "u", hash: "$2b$x" }],
      forwardAuth: "https://a/v",
      securityHeaders: true,
    });
    expect(chainOf(labels)).toEqual(["tugra-cloudflare-ip@file", "tugra-cloudflare-headers@file", `${R}-rl`, `${R}-ba`, `${R}-fa`, `${R}-sec`]);
  });

  it("keys the rate limit on CF-Connecting-IP only behind the lock", () => {
    const rl = { average: 10, burst: 5, period: "1s" as const };
    const locked = traefikLabels({ ...base, domain: "x.com", ipAllowlist: ["cloudflare"], rateLimit: rl });
    expect(locked).toContain(`traefik.http.middlewares.${R}-rl.ratelimit.sourcecriterion.requestheadername=CF-Connecting-IP`);
    for (const ipAllowlist of [[], ["10.0.0.0/8"]]) {
      expect(traefikLabels({ ...base, domain: "x.com", ipAllowlist, rateLimit: rl }).join("\n")).not.toContain("sourcecriterion");
    }
    expect(rateLimitSourceLabels(R, ["10.0.0.0/8"])).toEqual([]);
  });

  it("covers every extra domain of the app, so an alias host is never an unlocked way in", () => {
    const labels = traefikLabels({ ...base, domain: "x.com", extraDomains: ["y.com"], ipAllowlist: ["cloudflare"] });
    const aliasChain = labels.find((l) => /routers\.tugra_abc-d[0-9a-f]{8}\.middlewares=/.test(l))!;
    expect(aliasChain.split("=")[1].split(",")).toEqual(["tugra-cloudflare-ip@file", "tugra-cloudflare-headers@file"]);
  });

  it("covers the compose web service and each per-service domain", () => {
    const app = {
      ...base,
      source: "COMPOSE" as const,
      domain: "x.com",
      composeWebService: "web",
      serviceDomains: [{ service: "api", hostname: "api.x.com", port: 3000 }],
      ipAllowlist: ["cloudflare"],
    };
    const bySvc = composeTugraLabels(app, { dollarEscape: true });
    for (const svc of ["web", "api"]) {
      const lines = bySvc.get(svc)!.map((l) => l.line);
      expect(lines.some((l) => /\.middlewares=tugra-cloudflare-ip@file,tugra-cloudflare-headers@file(,|$)/.test(l))).toBe(true);
      expect(lines.some((l) => l.includes(CLOUDFLARE_IP_RANGES[0]))).toBe(false);
    }
  });

  it("reaches the classic docker run line as the router's chain, with no range or header label", () => {
    const s = buildRunScript({ ...base, domain: "x.com", ipAllowlist: ["cloudflare"] }, "v1", false);
    expect(s).toMatch(/--label 'traefik\.http\.routers\.tugra_abc\.middlewares=tugra-cloudflare-ip@file,tugra-cloudflare-headers@file[,']/);
    expect(s).not.toContain(CLOUDFLARE_IP_RANGES[0]);
    expect(s).not.toContain("customrequestheaders");
  });

  it("changes nothing for an app without the entry (byte-identical labels)", () => {
    const withList = traefikLabels({ ...base, domain: "x.com", ipAllowlist: ["10.0.0.0/8"], rateLimit: { average: 1, burst: 1, period: "1m" } });
    expect(withList.join("\n")).not.toContain("-cfh");
    expect(withList).toContain(`traefik.http.middlewares.${R}-ip.ipallowlist.sourcerange=10.0.0.0/8`);
    expect(chainOf(withList)).toEqual([`${R}-ip`, `${R}-rl`]);
  });
});

describe("Authenticated Origin Pulls: only Cloudflare's own TLS client certificate gets through", () => {
  it("the CA is Cloudflare's origin-pull certificate, pinned by its fingerprint", () => {
    const c = new X509Certificate(CLOUDFLARE_ORIGIN_PULL_CA);
    expect(c.fingerprint256).toBe(CLOUDFLARE_ORIGIN_PULL_CA_SHA256);
    expect(c.subject).toContain("CN=origin-pull.cloudflare.net");
  });

  it("the shared file defines the TLS option: a client certificate is required and verified against that CA", () => {
    const { shared } = originLockFiles([]);
    expect(shared).toContain(`tls:\n  options:\n    ${CLOUDFLARE_AOP_TLS_OPTION}:\n      clientAuth:\n        clientAuthType: RequireAndVerifyClientCert\n        caFiles:\n          - |\n            -----BEGIN CERTIFICATE-----`);
    // the whole certificate, each line indented under the YAML block scalar
    for (const line of CLOUDFLARE_ORIGIN_PULL_CA.trim().split("\n")) expect(shared).toContain(`            ${line}\n`);
  });

  it("an app with the lock and the option puts it on its HTTPS router and every alias; without the lock, or without the option, nothing", () => {
    const opt = `tls.options=${CLOUDFLARE_AOP_TLS_OPTION}@file`;
    const on = traefikLabels({ ...base, domain: "x.com", extraDomains: ["y.com"], ipAllowlist: ["cloudflare"], cloudflareAop: true });
    const withOpt = on.filter((l) => l.endsWith(opt));
    expect(withOpt).toHaveLength(2);
    expect(withOpt[0]).toBe(`traefik.http.routers.${R}.${opt}`);
    expect(traefikLabels({ ...base, domain: "x.com", ipAllowlist: ["10.0.0.0/8"], cloudflareAop: true }).join("\n")).not.toContain("tls.options");
    expect(traefikLabels({ ...base, domain: "x.com", ipAllowlist: ["cloudflare"] }).join("\n")).not.toContain("tls.options");
  });
});

describe("Authenticated Origin Pulls with the owner's own certificate", () => {
  // a self-signed certificate, as the owner uploads to Cloudflare for the zone (public data; generated for this test)
  const OWN = CLOUDFLARE_ORIGIN_PULL_CA; // any real certificate parses the same way; the content is what is checked below

  it("normalizes a pasted bundle: whitespace and text around the blocks go, every certificate is parsed again, a key is refused", () => {
    expect(normalizeAopCa(`\n  junk before\n${OWN}\n\n`)).toBe(new X509Certificate(OWN).toString().trim());
    expect(normalizeAopCa(`${OWN}${OWN}`)?.match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
    expect(normalizeAopCa("")).toBeNull();
    expect(normalizeAopCa("-----BEGIN CERTIFICATE-----\nnot base64\n-----END CERTIFICATE-----")).toBeNull();
    expect(normalizeAopCa(`${OWN}\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----`)).toBeNull();
    expect(normalizeAopCa(Array(6).fill(OWN).join("\n"))).toBeNull();
  });

  it("an app with its own certificate gets its own TLS option in its own file; the shared option stays for the others", () => {
    const ca = normalizeAopCa(OWN) as string;
    const f = originLockFiles([
      { id: "a1", ipAllowlist: ["cloudflare"], cloudflareAop: true, cloudflareAopCa: ca },
      { id: "b2", ipAllowlist: ["cloudflare"], cloudflareAop: true },
      { id: "c3", ipAllowlist: ["cloudflare"], cloudflareAop: false, cloudflareAopCa: ca },
      { id: "d4", ipAllowlist: ["10.0.0.0/8"], cloudflareAop: true, cloudflareAopCa: ca },
    ]);
    expect(f.apps.map((x) => x.name)).toEqual(["tugra-origin-a1.yml"]);
    const body = f.apps[0].body;
    expect(body).toContain(`tls:\n  options:\n    ${originLockAppAopOption("a1")}:\n      clientAuth:\n        clientAuthType: RequireAndVerifyClientCert\n        caFiles:\n          - |\n`);
    for (const line of ca.split("\n")) expect(body).toContain(`            ${line}\n`);
    // the file defines its allowlist too (Cloudflare's ranges only here): a container deployed with either name keeps it defined
    expect(body).toContain("    tugra-origin-a1-ip:");
  });

  it("every per-app file defines both its names: an app with operator addresses and no own certificate gets the TLS option on Cloudflare's CA", () => {
    const f = originLockFiles([{ id: "b2", ipAllowlist: ["cloudflare", "203.0.113.7"], cloudflareAop: false }]);
    expect(f.apps[0].body).toContain("    tugra-origin-b2-ip:");
    expect(f.apps[0].body).toContain(`    ${originLockAppAopOption("b2")}:`);
    for (const line of CLOUDFLARE_ORIGIN_PULL_CA.trim().split("\n")) expect(f.apps[0].body).toContain(`            ${line}\n`);
  });

  it("an app with operator addresses and its own certificate keeps both in its one file", () => {
    const ca = normalizeAopCa(OWN) as string;
    const f = originLockFiles([{ id: "a1", ipAllowlist: ["cloudflare", "203.0.113.7"], cloudflareAop: true, cloudflareAopCa: ca }]);
    expect(f.apps).toHaveLength(1);
    expect(f.apps[0].body).toContain("    tugra-origin-a1-ip:");
    expect(f.apps[0].body).toContain(`    ${originLockAppAopOption("a1")}:`);
  });

  it("the routers name the app's own option when it has a certificate, the shared one otherwise", () => {
    const own = traefikLabels({ ...base, domain: "x.com", ipAllowlist: ["cloudflare"], cloudflareAop: true, cloudflareAopCa: "x" });
    expect(own).toContain(`traefik.http.routers.${R}.tls.options=${originLockAppAopOption("abc")}@file`);
    expect(own.join("\n")).not.toContain(`${CLOUDFLARE_AOP_TLS_OPTION}@file`);
    const shared = traefikLabels({ ...base, domain: "x.com", ipAllowlist: ["cloudflare"], cloudflareAop: true, cloudflareAopCa: null });
    expect(shared).toContain(`traefik.http.routers.${R}.tls.options=${CLOUDFLARE_AOP_TLS_OPTION}@file`);
  });
});
