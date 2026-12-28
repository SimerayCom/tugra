import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isPublicIp } from "../../common/public-ip";
import { pointsProblem, probeArgs, readAnswer, type ProbeSubject } from "./target";

const http = (over: Partial<ProbeSubject> = {}): ProbeSubject => ({ type: "HTTP", target: "https://shop.example.com/health", method: null, httpOptionsEnc: null, timeoutMs: 10_000, maxRedirects: 10, ignoreTls: false, acceptedStatus: [], auto: false, appId: null, ...over });

describe("what servers may be asked to look at", () => {
  it("a public address over HTTP or TCP", () => {
    for (const m of [http(), http({ method: "HEAD" }), http({ target: "http://93.184.216.34:8080/" }), http({ type: "TCP", target: "db.example.com:5432" })]) expect(pointsProblem(m)).toBeNull();
  });

  it.each([
    ["another type", http({ type: "KEYWORD" }), "type"],
    ["a ping", http({ type: "PING", target: "example.com" }), "type"],
    ["a changing method", http({ method: "POST" }), "method"],
    ["headers, a login or a body", http({ httpOptionsEnc: "enc" }), "request_options"],
    ["a login in the address", http({ target: "https://user:secret@example.com/" }), "target"],
    ["another scheme", http({ target: "ftp://example.com/" }), "target"],
    ["no address", http({ target: "example" }), "target"],
    ["a private address", http({ target: "http://10.0.0.5/" }), "target"],
    ["the metadata address", http({ target: "http://169.254.169.254/" }), "target"],
    ["a loopback address in another form", http({ target: "http://2130706433/" }), "target"],
    ["a mapped IPv6 address", http({ target: "http://[::ffff:127.0.0.1]/" }), "target"],
    ["localhost", http({ target: "http://localhost:3000/" }), "target"],
    ["a name of the container network", http({ target: "http://redis:6379/" }), "target"],
    ["an internal domain", http({ target: "http://db.internal./" }), "target"],
    ["a port that is none", http({ type: "TCP", target: "example.com:70000" }), "target"],
    ["a private address over TCP", http({ type: "TCP", target: "192.168.1.1:22" }), "target"],
  ])("not %s", (_name, m, problem) => expect(pointsProblem(m)).toBe(problem));
});

describe("what a public address is", () => {
  // the agent's test reads the same file (agent/internal/probe): both sides have to agree
  const list = JSON.parse(readFileSync(join(__dirname, "../../../../../packages/shared/fixtures/public-addresses.json"), "utf8")) as { public: string[]; notPublic: string[] };
  it.each(list.public)("%s is one", (a) => expect(isPublicIp(a)).toBe(true));
  it.each(list.notPublic)("%s is none", (a) => expect(isPublicIp(a)).toBe(false));
});

describe("the arguments", () => {
  it("are what the agent's rule takes, within its limits", () => {
    expect(probeArgs(http({ timeoutMs: 600_000, maxRedirects: 3, ignoreTls: true }), ["93.184.216.34", null, "not an address", "2606:2800:220:1::1"])).toEqual({
      kind: "http", target: "https://shop.example.com/health", method: "GET", timeoutMs: "60000", redirects: "3", insecure: "true", own: "93.184.216.34,2606:2800:220:1::1",
    });
    expect(probeArgs(http({ type: "TCP", target: "db.example.com:5432" }), [])).toMatchObject({ kind: "tcp", target: "db.example.com:5432", method: "", own: "" });
  });
});

describe("an agent's answer", () => {
  const read = (a: object, over: Partial<ProbeSubject> = {}, exit = 0) => {
    const { state, reason, msg } = readAnswer("s1", http(over), exit, JSON.stringify(a));
    return [state, reason ?? msg];
  };

  it("is judged by the monitor's own rule", () => {
    expect(read({ code: "ok", status: 200, ms: 12 })).toEqual(["up", "HTTP 200"]);
    expect(read({ code: "ok", status: 503, ms: 12 })).toEqual(["down", "HTTP 503"]);
    expect(read({ code: "ok", status: 401, ms: 12 }, { acceptedStatus: ["401"] })).toEqual(["up", "HTTP 401"]);
    expect(read({ code: "timeout", ms: 10_000 })).toEqual(["down", "timeout"]);
    expect(read({ code: "ok", ms: 3 }, { type: "TCP", target: "db.example.com:5432" })).toEqual(["up", "connected"]);
  });

  it("for the monitor of an app every answer of the app counts, and the proxy's own page does not", () => {
    const own = { auto: true, appId: "a1" };
    expect(read({ code: "ok", status: 404, ms: 1 }, own)).toEqual(["up", "HTTP 404"]);
    expect(read({ code: "ok", status: 404, ms: 1, noRoute: true }, own)).toEqual(["down", "HTTP 404"]);
    expect(read({ code: "ok", status: 502, ms: 1 }, own)).toEqual(["down", "HTTP 502"]);
  });

  it("that says nothing about the target is no vote", () => {
    for (const code of ["blocked", "own_address", "busy"]) expect(read({ code, ms: 0 })).toEqual(["unknown", code]);
    expect(read({ code: "something new" })).toEqual(["unknown", "no_answer"]);
    expect(read({ code: "constructor" })).toEqual(["unknown", "no_answer"]);
    expect(read({ code: "ok", status: "200" })).toEqual(["unknown", "no_answer"]);
    expect(read({ code: "ok", status: 200 }, {}, 126)).toEqual(["unknown", "no_answer"]);
    expect(readAnswer("s1", http(), 0, "not json")).toMatchObject({ state: "unknown", reason: "no_answer" });
    expect(readAnswer("s1", http(), 0, "null")).toMatchObject({ state: "unknown", reason: "no_answer" });
  });
});
