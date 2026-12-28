import { isDns01Provider, isDnsProvider, nameServersMatch } from "./dns-provider";

describe("dns provider helpers", () => {
  it("knows the providers it can write to", () => {
    expect(isDnsProvider("cloudflare")).toBe(true);
    expect(isDnsProvider("digitalocean")).toBe(true);
    expect(isDnsProvider("contabo")).toBe(true);
    expect(isDnsProvider("route53")).toBe(false);
    expect(["cloudflare", "digitalocean", "contabo", "route53"].map(isDns01Provider)).toEqual([true, true, false, false]);
  });

  it("nameServersMatch: every published nameserver has to be the zone's own, case and closing dot aside", () => {
    expect(nameServersMatch(["ns1.example.net", "ns2.example.net"], ["NS2.example.net.", "ns1.example.net"])).toBe(true);
    expect(nameServersMatch(["ns1.example.net"], ["ns1.example.net", "ns1.elsewhere.net"])).toBe(false);
    expect(nameServersMatch([], [])).toBe(false);
    expect(nameServersMatch(["ns1.example.net"], [])).toBe(false);
  });
});
