import { checkOrigin, judgeOrigin, ORIGIN_CHECK_MAX, pointsOnlyAtCloudflare, type OriginDomain } from "./origin-exposure";

const CF = "104.16.1.1"; // a Cloudflare edge address
const OWN = "203.0.113.10"; // the server itself

function fakeProbe(dns: Record<string, string[]>, answers: Record<string, number | null | "throw" | "noroute">) {
  const asked: string[] = [];
  const looked: string[] = [];
  return {
    asked,
    looked,
    addresses: async (host: string) => {
      looked.push(host);
      return dns[host] ?? [];
    },
    ask: async (address: string, host: string) => {
      asked.push(`${address}:${host}`);
      const a = answers[host];
      if (a === "throw") throw new Error("socket hang up");
      if (a === "noroute") return { status: 404, traefik404: true };
      return { status: a ?? null, traefik404: false };
    },
  };
}

describe("judgeOrigin: what a direct answer from a non-Cloudflare peer means", () => {
  it("no answer is closed; the lock's 403 is refused; anything else (an unlocked app's own 403 too) is open", () => {
    expect(judgeOrigin(true, { status: null })).toBe("closed");
    expect(judgeOrigin(true, { status: 403 })).toBe("refused");
    expect(judgeOrigin(true, { status: 200 })).toBe("open");
    expect(judgeOrigin(true, { status: 301 })).toBe("open");
    expect(judgeOrigin(false, { status: 403 })).toBe("open");
    expect(judgeOrigin(false, { status: null })).toBe("closed");
  });
});

describe("judgeOrigin: Traefik's own no-route answer", () => {
  it("a 404 from the proxy with no route for the host is closed (the app is not there), any other 404 an answer", () => {
    expect(judgeOrigin(false, { status: 404, traefik404: true })).toBe("closed");
    expect(judgeOrigin(true, { status: 404, traefik404: true })).toBe("closed");
    expect(judgeOrigin(false, { status: 404, traefik404: false })).toBe("open");
  });
});

describe("pointsOnlyAtCloudflare", () => {
  it("every address is a Cloudflare edge, and there is at least one", () => {
    expect(pointsOnlyAtCloudflare([CF, "2606:4700::6810:101"])).toBe(true);
    expect(pointsOnlyAtCloudflare([CF, OWN])).toBe(false);
    expect(pointsOnlyAtCloudflare([OWN])).toBe(false);
    expect(pointsOnlyAtCloudflare([])).toBe(false);
  });
});

describe("checkOrigin: the hub asks the server's address for the domains where the answer matters", () => {
  it("asks locked domains and domains that point only at Cloudflare; a domain that points at the server is not asked", async () => {
    const p = fakeProbe(
      { "proxied.example.com": [CF], "direct.example.com": [OWN], "locked.example.com": [OWN] },
      { "proxied.example.com": 200, "locked.example.com": 403, "leaky.example.com": 200 },
    );
    const domains: OriginDomain[] = [
      { host: "proxied.example.com", app: "web", locked: false },
      { host: "direct.example.com", app: "api", locked: false },
      { host: "locked.example.com", app: "shop", locked: true },
      { host: "Leaky.example.com", app: "admin", locked: true },
    ];
    const r = await checkOrigin(p, OWN, domains);
    expect(p.asked.sort()).toEqual([`${OWN}:leaky.example.com`, `${OWN}:locked.example.com`, `${OWN}:proxied.example.com`]);
    expect(r).toEqual({
      address: OWN,
      skipped: 0,
      checks: [
        // locked first, then by name: a lock that does not hold leads
        { host: "leaky.example.com", app: "admin", locked: true, outcome: "open", status: 200 },
        { host: "locked.example.com", app: "shop", locked: true, outcome: "refused", status: 403 },
        { host: "proxied.example.com", app: "web", locked: false, outcome: "open", status: 200 },
      ],
    });
  });

  it("a probe that fails is closed, never open; a domain listed twice is asked once", async () => {
    const p = fakeProbe({}, { "a.example.com": "throw" });
    const r = await checkOrigin(p, OWN, [
      { host: "a.example.com", app: "a", locked: true },
      { host: "A.EXAMPLE.COM ", app: "a", locked: true },
    ]);
    expect(p.asked).toHaveLength(1);
    expect(r.checks).toEqual([{ host: "a.example.com", app: "a", locked: true, outcome: "closed", status: null }]);
  });

  it(`asks at most ${ORIGIN_CHECK_MAX} domains and counts the rest`, async () => {
    const p = fakeProbe({}, {});
    const domains = Array.from({ length: ORIGIN_CHECK_MAX + 7 }, (_, i) => ({ host: `h${String(i).padStart(2, "0")}.example.com`, app: "x", locked: true }));
    const r = await checkOrigin(p, OWN, domains);
    expect(r.checks).toHaveLength(ORIGIN_CHECK_MAX);
    expect(r.skipped).toBe(7);
  });
});

describe("checkOrigin: the DNS lookups are bounded", () => {
  it("an unlocked domain with no route on the server is closed, and no more domains are looked up than could still be asked", async () => {
    const dns: Record<string, string[]> = {};
    const domains = Array.from({ length: 200 }, (_, i) => {
      const host = `u${String(i).padStart(3, "0")}.example.com`;
      dns[host] = [CF];
      return { host, app: "x", locked: false };
    });
    const p = fakeProbe(dns, { "u000.example.com": "noroute" });
    const r = await checkOrigin(p, OWN, domains);
    expect(p.looked.length).toBeLessThanOrEqual(ORIGIN_CHECK_MAX * 2);
    expect(r.checks.find((c) => c.host === "u000.example.com")).toMatchObject({ outcome: "closed", status: null });
    expect(r.checks).toHaveLength(ORIGIN_CHECK_MAX);
    expect(r.skipped).toBe(200 - ORIGIN_CHECK_MAX); // every domain not asked is counted, looked up or not
  });
});
