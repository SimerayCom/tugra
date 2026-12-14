import { CLOUDFLARE_IP_RANGES, ORIGIN_LOCK_REMOVED_HEADERS } from "@tugra/shared";
import { buildRunScript, traefikLabels, type AppSpec } from "./deploy-script";
import { composeTugraLabels } from "./compose-script";
import { ipGateLabels, rateLimitSourceLabels } from "./origin-lock-labels";

const base: AppSpec = { id: "abc", image: "nginx:1.27", env: {}, hostPort: null, containerPort: 80 };
const R = "tugra_abc";
const chainOf = (labels: string[], router = R) => labels.find((l) => l.startsWith(`traefik.http.routers.${router}.middlewares=`))?.split("=")[1].split(",") ?? [];

describe("ipGateLabels", () => {
  it("emits nothing for an empty allowlist", () => {
    expect(ipGateLabels(R, [])).toEqual({ labels: [], middlewares: [] });
    expect(ipGateLabels(R, null)).toEqual({ labels: [], middlewares: [] });
  });

  it("emits exactly the single ipallowlist label an address allowlist always had", () => {
    expect(ipGateLabels(R, ["10.0.0.0/8", "1.2.3.4"])).toEqual({
      labels: [`traefik.http.middlewares.${R}-ip.ipallowlist.sourcerange=10.0.0.0/8,1.2.3.4`],
      middlewares: [`${R}-ip`],
    });
  });

  it("locks to Cloudflare's edge ranges and removes the pass-through client-address headers", () => {
    const g = ipGateLabels(R, ["cloudflare"]);
    expect(g.middlewares).toEqual([`${R}-ip`, `${R}-cfh`]);
    expect(g.labels[0]).toBe(`traefik.http.middlewares.${R}-ip.ipallowlist.sourcerange=${CLOUDFLARE_IP_RANGES.join(",")}`);
    // No ipStrategy: the gate judges the connecting hop, never a forwarded header a client could write.
    expect(g.labels.join("\n")).not.toContain("ipstrategy");
    for (const h of ORIGIN_LOCK_REMOVED_HEADERS) expect(g.labels).toContain(`traefik.http.middlewares.${R}-cfh.headers.customrequestheaders.${h}=`);
    // CF-Connecting-IP is what a locked app reads: it must never be removed.
    expect(g.labels.filter((l) => /\.customrequestheaders\.cf-connecting-ip=/i.test(l))).toEqual([]);
  });

  it("keeps an operator's own addresses next to the Cloudflare ranges", () => {
    const g = ipGateLabels(R, ["cloudflare", "203.0.113.7"]);
    expect(g.labels[0]).toBe(`traefik.http.middlewares.${R}-ip.ipallowlist.sourcerange=${[...CLOUDFLARE_IP_RANGES, "203.0.113.7"].join(",")}`);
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
    expect(chainOf(labels)).toEqual([`${R}-ip`, `${R}-cfh`, `${R}-rl`, `${R}-ba`, `${R}-fa`, `${R}-sec`]);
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
    expect(aliasChain.split("=")[1].split(",")).toEqual([`${R}-ip`, `${R}-cfh`]);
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
      expect(lines.some((l) => l.includes(".ipallowlist.sourcerange=") && l.includes(CLOUDFLARE_IP_RANGES[0]))).toBe(true);
      expect(lines.some((l) => l.includes(".headers.customrequestheaders.True-Client-IP="))).toBe(true);
    }
  });

  it("reaches the classic docker run line with an empty (removing) header value, shell-quoted", () => {
    const s = buildRunScript({ ...base, domain: "x.com", ipAllowlist: ["cloudflare"] }, "v1", false);
    expect(s).toContain(`--label 'traefik.http.middlewares.${R}-cfh.headers.customrequestheaders.Forwarded='`);
    expect(s).toContain(`--label 'traefik.http.middlewares.${R}-ip.ipallowlist.sourcerange=${CLOUDFLARE_IP_RANGES.join(",")}'`);
  });

  it("changes nothing for an app without the entry (byte-identical labels)", () => {
    const withList = traefikLabels({ ...base, domain: "x.com", ipAllowlist: ["10.0.0.0/8"], rateLimit: { average: 1, burst: 1, period: "1m" } });
    expect(withList.join("\n")).not.toContain("-cfh");
    expect(withList).toContain(`traefik.http.middlewares.${R}-ip.ipallowlist.sourcerange=10.0.0.0/8`);
    expect(chainOf(withList)).toEqual([`${R}-ip`, `${R}-rl`]);
  });
});
