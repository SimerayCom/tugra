jest.mock("node:dns", () => ({ promises: { resolve4: jest.fn(), resolve6: jest.fn(), resolveCname: jest.fn(), resolveNs: jest.fn(), resolveCaa: jest.fn(), Resolver: jest.fn() } }));
import { promises as dns } from "node:dns";
import { DnsLookupService } from "./dns-lookup.service";

const mockDns = dns as jest.Mocked<typeof dns>;
const svc = new DnsLookupService();

function errno(code: string): NodeJS.ErrnoException {
  const e = new Error(code) as NodeJS.ErrnoException;
  e.code = code;
  return e;
}

describe("DnsLookupService", () => {
  afterEach(() => jest.resetAllMocks());

  it("returns the resolved A records", async () => {
    (mockDns.resolve4 as jest.Mock).mockResolvedValue(["203.0.113.7"]);
    await expect(svc.resolve4("example.com")).resolves.toEqual(["203.0.113.7"]);
  });

  it("treats a not-yet-propagated name (ENOTFOUND/ENODATA/NXDOMAIN) as an empty result, not an error", async () => {
    for (const code of ["ENOTFOUND", "ENODATA", "NXDOMAIN"]) {
      (mockDns.resolve6 as jest.Mock).mockRejectedValueOnce(errno(code));
      await expect(svc.resolve6("example.com")).resolves.toEqual([]);
    }
  });

  it("rethrows a real resolver failure (e.g. SERVFAIL)", async () => {
    (mockDns.resolve4 as jest.Mock).mockRejectedValue(errno("SERVFAIL"));
    await expect(svc.resolve4("example.com")).rejects.toThrow("SERVFAIL");
  });
});

describe("DnsLookupService cutover lookups", () => {
  afterEach(() => jest.resetAllMocks());

  /** A fake Resolver class: each instance remembers the servers it was pointed at and answers from `answers`. */
  function fakeResolvers(answers: Record<string, string[] | Error>, ttl = 300) {
    const made: Array<{ servers: string[] }> = [];
    (mockDns.Resolver as unknown as jest.Mock).mockImplementation(() => {
      const inst = { servers: [] as string[], setServers(s: string[]) { this.servers = s; }, resolve4: jest.fn(), resolve6: jest.fn() };
      const answer = async (_h: string, o?: { ttl?: boolean }) => {
        const a = answers[inst.servers[0]];
        if (a instanceof Error) throw a;
        const list = a ?? [];
        return o?.ttl ? list.map((address) => ({ address, ttl })) : list;
      };
      inst.resolve4.mockImplementation(answer);
      inst.resolve6.mockImplementation(async () => []);
      made.push(inst);
      return inst;
    });
    return made;
  }

  it("resolveWithTtl returns addresses with the system resolver's TTL", async () => {
    (mockDns.resolve4 as jest.Mock).mockResolvedValue([{ address: "1.1.1.1", ttl: 17 }]);
    await expect(svc.resolveWithTtl("a.com", "A")).resolves.toEqual([{ address: "1.1.1.1", ttl: 17 }]);
    expect(mockDns.resolve4).toHaveBeenCalledWith("a.com", { ttl: true });
  });

  it("resolveAuthoritative walks the labels up to the NS set, then asks the nameservers themselves", async () => {
    (mockDns.resolveNs as jest.Mock).mockImplementation(async (name: string) => {
      if (name === "example.com") return ["ns1.cf.net"];
      throw errno("ENODATA");
    });
    (mockDns.resolve4 as jest.Mock).mockImplementation(async (name: string) => (name === "ns1.cf.net" ? ["173.245.58.1"] : []));
    fakeResolvers({ "173.245.58.1": ["203.0.113.7"] }, 120);
    const r = await svc.resolveAuthoritative("deep.app.example.com", "A");
    expect(r).toEqual({ addresses: ["203.0.113.7"], ttl: 120, ns: ["ns1.cf.net"] });
    expect((mockDns.resolveNs as jest.Mock).mock.calls.map((c) => c[0])).toEqual(["deep.app.example.com", "app.example.com", "example.com"]);
  });

  it("resolveAuthoritative reports nothing when no NS set exists", async () => {
    (mockDns.resolveNs as jest.Mock).mockRejectedValue(errno("ENODATA"));
    await expect(svc.resolveAuthoritative("a.example.com", "A")).resolves.toEqual({ addresses: [], ttl: null, ns: [] });
  });

  it("resolvePublic asks 1.1.1.1, 8.8.8.8 and 9.9.9.9; a resolver that fails counts as 'not seen yet'", async () => {
    fakeResolvers({ "1.1.1.1": ["203.0.113.7"], "8.8.8.8": errno("ETIMEOUT"), "9.9.9.9": ["198.51.100.1"] });
    await expect(svc.resolvePublic("a.com", "A")).resolves.toEqual({ "1.1.1.1": ["203.0.113.7"], "8.8.8.8": [], "9.9.9.9": ["198.51.100.1"] });
  });

  it("resolveCaa reads the nearest name that has any CAA record, in the form the CAA check understands", async () => {
    (mockDns.resolveCaa as jest.Mock).mockRejectedValueOnce(errno("ENODATA")).mockResolvedValueOnce([{ critical: 0, issue: "letsencrypt.org" }]);
    await expect(svc.resolveCaa("app.example.com")).resolves.toEqual(['0 issue "letsencrypt.org"']);
    expect(mockDns.resolveCaa).toHaveBeenNthCalledWith(1, "app.example.com");
    expect(mockDns.resolveCaa).toHaveBeenNthCalledWith(2, "example.com");
    (mockDns.resolveCaa as jest.Mock).mockRejectedValue(errno("ENOTFOUND"));
    await expect(svc.resolveCaa("a.example.com")).resolves.toEqual([]);
    (mockDns.resolveCaa as jest.Mock).mockRejectedValue(errno("SERVFAIL"));
    await expect(svc.resolveCaa("a.example.com")).rejects.toThrow();
  });

  it("item 6/7: observe keeps unknown apart from absent, asks both public resolvers and the zone's nameservers, and never asks a non-public nameserver", async () => {
    (mockDns.resolveNs as jest.Mock).mockResolvedValue(["ns1.cf.net", "ns2.evil.net"]);
    (mockDns.resolve4 as jest.Mock).mockImplementation(async (name: string) => (name === "ns1.cf.net" ? ["173.245.58.1"] : name === "ns2.evil.net" ? ["10.0.0.9"] : []));
    const asked: string[] = [];
    (mockDns.Resolver as unknown as jest.Mock).mockImplementation(() => {
      const inst = { servers: [] as string[], setServers(s: string[]) { this.servers = s; asked.push(s[0]); }, resolve4: jest.fn(), resolve6: jest.fn() };
      const answer = async () => {
        const who = inst.servers[0];
        if (who === "8.8.8.8") throw errno("ETIMEOUT"); // a timeout is not an empty answer
        if (who === "9.9.9.9") throw errno("ENODATA"); // no such record: an empty answer
        return ["203.0.113.7"];
      };
      inst.resolve4.mockImplementation(answer);
      inst.resolve6.mockImplementation(async () => []);
      return inst;
    });
    const r = await svc.observe("a.example.com", "A");
    expect(r.public).toEqual({ "1.1.1.1": { ok: true, addresses: ["203.0.113.7"] }, "8.8.8.8": { ok: false }, "9.9.9.9": { ok: true, addresses: [] } });
    expect(r.authoritative).toEqual({ ok: true, addresses: ["203.0.113.7"], ns: ["ns1.cf.net", "ns2.evil.net"] });
    expect(asked).toContain("173.245.58.1");
    expect(asked).not.toContain("10.0.0.9");
  });

  it("observe: no usable nameserver or every nameserver failing is an authoritative answer of unknown", async () => {
    (mockDns.resolveNs as jest.Mock).mockResolvedValue(["ns1.cf.net"]);
    (mockDns.resolve4 as jest.Mock).mockImplementation(async (name: string) => (name === "ns1.cf.net" ? ["10.1.1.1"] : []));
    fakeResolvers({ "1.1.1.1": [], "8.8.8.8": [], "9.9.9.9": [] });
    expect((await svc.observe("a.example.com", "A")).authoritative).toMatchObject({ ok: false });
  });

  it("resolveAuthoritative also refuses non-public nameserver addresses", async () => {
    (mockDns.resolveNs as jest.Mock).mockResolvedValue(["ns1.cf.net"]);
    (mockDns.resolve4 as jest.Mock).mockImplementation(async (name: string) => (name === "ns1.cf.net" ? ["127.0.0.1", "169.254.169.254"] : []));
    (mockDns.resolve6 as jest.Mock).mockResolvedValue(["::1", "fd00::1"]);
    await expect(svc.resolveAuthoritative("a.example.com", "A")).resolves.toEqual({ addresses: [], ttl: null, ns: ["ns1.cf.net"] });
  });

  it("asks a nameserver that has only IPv6 there, and gives every public resolver its IPv6 address to fall back on", async () => {
    (mockDns.resolveNs as jest.Mock).mockResolvedValue(["ns1.v6.net"]);
    (mockDns.resolve4 as jest.Mock).mockRejectedValue(errno("ENODATA"));
    (mockDns.resolve6 as jest.Mock).mockImplementation(async (name: string) => (name === "ns1.v6.net" ? ["2606:4700:50::1"] : []));
    const made = fakeResolvers({ "2606:4700:50::1": ["203.0.113.7"] }, 120);
    await expect(svc.resolveAuthoritative("a.example.com", "A")).resolves.toEqual({ addresses: ["203.0.113.7"], ttl: 120, ns: ["ns1.v6.net"] });
    made.length = 0;
    await svc.resolvePublic("a.example.com", "A");
    expect(made.map((r) => r.servers)).toEqual([["1.1.1.1", "2606:4700:4700::1111"], ["8.8.8.8", "2001:4860:4860::8888"], ["9.9.9.9", "2620:fe::fe"]]);
  });

  it("r2: an authoritative answer that failed is not dropped from the aggregation: one silent nameserver makes the whole answer unknown", async () => {
    (mockDns.resolveNs as jest.Mock).mockResolvedValue(["ns1.cf.net", "ns2.cf.net"]);
    (mockDns.resolve4 as jest.Mock).mockImplementation(async (name: string) => (name === "ns1.cf.net" ? ["173.245.58.1"] : name === "ns2.cf.net" ? ["173.245.59.2"] : []));
    (mockDns.Resolver as unknown as jest.Mock).mockImplementation(() => {
      const inst = { servers: [] as string[], setServers(s: string[]) { this.servers = s; }, resolve4: jest.fn(), resolve6: jest.fn() };
      inst.resolve4.mockImplementation(async () => {
        if (inst.servers[0] === "173.245.59.2") throw errno("ETIMEOUT");
        return ["203.0.113.7"];
      });
      inst.resolve6.mockImplementation(async () => []);
      return inst;
    });
    expect((await svc.observe("a.example.com", "A")).authoritative).toMatchObject({ ok: false });
  });

  it("r2: delegation is the nearest ancestor with an NS set in public DNS, unknown (not 'none') when a resolver fails", async () => {
    (mockDns.resolveNs as jest.Mock).mockImplementation(async (name: string) => {
      if (name === "example.com") return ["NS1.cf.net.", "ns2.cf.net"];
      throw errno("ENODATA");
    });
    await expect(svc.delegation("deep.app.example.com")).resolves.toEqual({ ok: true, apex: "example.com", ns: ["ns1.cf.net", "ns2.cf.net"] });
    (mockDns.resolveNs as jest.Mock).mockRejectedValue(errno("ETIMEOUT"));
    await expect(svc.delegation("a.example.com")).resolves.toEqual({ ok: false });
    (mockDns.resolveNs as jest.Mock).mockRejectedValue(errno("ENODATA"));
    await expect(svc.delegation("a.example.com")).resolves.toEqual({ ok: false });
  });
});
