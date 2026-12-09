jest.mock("node:dns", () => ({ ...jest.requireActual("node:dns"), lookup: jest.fn() }));
import { lookup as mockedLookup } from "node:dns";
import { fetchErrorCode, publicOnlyLookup, realTransport, samplePageAt, type FetchTarget, type PageTransport } from "./preview-fetch";

const page = (body: string, status = 200) => ({ status, contentType: "text/html", location: null, body: Buffer.from(body), truncated: false });

describe("samplePageAt", () => {
  it("reads https first and passes the pinned address through", async () => {
    const seen: FetchTarget[] = [];
    const t: PageTransport = async (x) => { seen.push(x); return page("<title>A</title>"); };
    const s = await samplePageAt("app.example.com", "/", "203.0.113.7", t);
    expect(s.status).toBe(200);
    expect(s.title).toBe("A");
    expect(seen).toEqual([{ host: "app.example.com", path: "/", ip: "203.0.113.7", scheme: "https" }]);
  });
  it("falls back to http only when https did not connect", async () => {
    const t: PageTransport = async (x) => { if (x.scheme === "https") throw new Error("connect ECONNREFUSED"); return page("ok"); };
    expect((await samplePageAt("app.example.com", "/", undefined, t)).status).toBe(200);
  });
  it("never retries over http after a blocked address, and returns a fixed code, not the message", async () => {
    const calls: string[] = [];
    const t: PageTransport = async (x) => { calls.push(x.scheme); throw new Error("SSRF guard: app.example.com resolves to blocked address 127.0.0.1"); };
    const s = await samplePageAt("app.example.com", "/", undefined, t);
    expect(s.error).toBe("blocked-address");
    expect(JSON.stringify(s)).not.toContain("127.0.0.1");
    expect(calls).toEqual(["https"]);
  });
  it("maps a timeout and anything else to fixed codes", async () => {
    expect((await samplePageAt("a.example.com", "/", undefined, async () => { throw new Error("timeout"); })).error).toBe("timeout");
    expect(fetchErrorCode(new Error("ECONNRESET 10.0.0.1:443"))).toBe("unreachable");
  });
});

describe("realTransport guards", () => {
  it("refuses a loopback or link-local pinned address and a malformed host or path without connecting", async () => {
    await expect(realTransport({ host: "app.example.com", path: "/", ip: "127.0.0.1", scheme: "https" })).rejects.toThrow(/blocked-address/);
    await expect(realTransport({ host: "app.example.com", path: "/", ip: "169.254.169.254", scheme: "http" })).rejects.toThrow(/blocked-address/);
    await expect(realTransport({ host: "app.example.com", path: "/", ip: "not-an-ip", scheme: "http" })).rejects.toThrow(/blocked-address/);
    await expect(realTransport({ host: "bad host", path: "/", scheme: "https" })).rejects.toThrow(/invalid-target/);
    await expect(realTransport({ host: "app.example.com", path: "/a b", scheme: "https" })).rejects.toThrow(/invalid-target/);
  });
  it("refuses a literal loopback source host through the URL guard", async () => {
    await expect(realTransport({ host: "localhost", path: "/", scheme: "http" })).rejects.toThrow();
  });
});

describe("item 7: public-only probes (baseline and challenge address)", () => {
  it("the flag reaches the transport, and a private, loopback, link-local or CGNAT pinned address is refused before any connection", async () => {
    const seen: FetchTarget[] = [];
    await samplePageAt("app.example.com", "/", "203.0.113.7", async (x) => (seen.push(x), page("ok")), { publicOnly: true });
    expect(seen[0]).toMatchObject({ publicOnly: true });
    for (const ip of ["10.0.0.5", "192.168.1.9", "172.16.0.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "::1", "fd00::1"]) {
      await expect(realTransport({ host: "app.example.com", path: "/", ip, scheme: "http", publicOnly: true })).rejects.toThrow(/blocked-address/);
    }
  });

  it("publicOnlyLookup refuses a name whose answer holds ANY non-public address (DNS rebinding with one public and one private record)", async () => {
    const answer = (list: Array<{ address: string; family: number }>) => (mockedLookup as unknown as jest.Mock).mockImplementation((_h: string, _o: unknown, cb: (e: null, r: unknown) => void) => cb(null, list));
    answer([{ address: "203.0.113.7", family: 4 }, { address: "10.0.0.5", family: 4 }]);
    const err = await new Promise<Error | null>((res) => publicOnlyLookup("evil.example.com", { all: true }, (e) => res(e as Error | null)));
    expect(err?.message).toMatch(/non-public/);
    answer([{ address: "203.0.113.7", family: 4 }]);
    const ok = await new Promise<unknown>((res) => publicOnlyLookup("fine.example.com", { all: true }, ((e: unknown) => res(e)) as never));
    expect(ok).toBeNull();
  });
});
