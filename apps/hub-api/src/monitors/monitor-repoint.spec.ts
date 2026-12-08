import { repointTarget } from "./monitor-repoint";

describe("repointTarget: a monitor that names the old server's address follows the app to the new one", () => {
  const from = ["1.2.3.4", "2001:db8::1"];
  it("HTTP and keyword monitors keep their scheme, port and path", () => {
    expect(repointTarget("HTTP", "http://1.2.3.4:8080/health?x=1", from, "5.6.7.8")).toBe("http://5.6.7.8:8080/health?x=1");
    expect(repointTarget("KEYWORD", "https://1.2.3.4/", from, "5.6.7.8")).toBe("https://5.6.7.8/");
    expect(repointTarget("HTTP", "http://[2001:db8::1]:3000/x", from, "2001:db8::2")).toBe("http://[2001:db8::2]:3000/x");
  });

  it("TCP monitors (host:port), ping and DNS-free targets are rewritten the same way", () => {
    expect(repointTarget("TCP", "1.2.3.4:5432", from, "5.6.7.8")).toBe("5.6.7.8:5432");
    expect(repointTarget("PING", "1.2.3.4", from, "5.6.7.8")).toBe("5.6.7.8");
  });

  it("a target that names something else is left alone (null = nothing to change)", () => {
    expect(repointTarget("HTTP", "https://web.example.com/", from, "5.6.7.8")).toBeNull();
    expect(repointTarget("HTTP", "http://11.2.3.45:80/", from, "5.6.7.8")).toBeNull(); // a longer address is not the old one
    expect(repointTarget("TCP", "db.internal:5432", from, "5.6.7.8")).toBeNull();
    expect(repointTarget("METRIC", "disk", from, "5.6.7.8")).toBeNull();
    expect(repointTarget("DNS", "1.2.3.4", from, "5.6.7.8")).toBeNull(); // a DNS monitor's target is a name to resolve, not a server
  });

  it("an unparsable target or a missing new address changes nothing", () => {
    expect(repointTarget("HTTP", "not a url", from, "5.6.7.8")).toBeNull();
    expect(repointTarget("HTTP", "http://1.2.3.4/", from, "")).toBeNull();
    expect(repointTarget("HTTP", "http://1.2.3.4/", [], "5.6.7.8")).toBeNull();
  });
});
