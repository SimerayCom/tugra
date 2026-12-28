import { setCountedSink, type CountedEntry } from "../audit/counted-entries";
import { noteDenied, routeOf } from "./denied-attempts";
import { noteSecretRead } from "./secret-reads";

describe("what is kept of refused attempts and secret reads", () => {
  const seen: CountedEntry[] = [];
  beforeEach(() => {
    seen.length = 0;
    setCountedSink((e) => seen.push(e));
  });
  afterEach(() => setCountedSink(null));

  it("names the route by its pattern, never by the address that was asked for", () => {
    expect(routeOf({ method: "get", route: { path: "/api/v1/apps/:id/env" } })).toBe("GET /api/v1/apps/:id/env");
    expect(routeOf({ method: "GET" })).toBe("GET ?");
  });

  it("two refusals of one token fall on the same target and differ in the tally only", () => {
    noteDenied({ userId: "u1", tokenId: "tok", surface: "mcp", reason: "scope", what: "deploy_application", needs: ["deploy"], ip: "192.0.2.1" });
    noteDenied({ userId: "u1", tokenId: "tok", surface: "api", reason: "address", what: "GET /api/v1/apps" });
    expect(seen.map((e) => [e.action, e.target, e.tally])).toEqual([
      ["api_token.denied", "tok", { name: "attempts", key: "mcp deploy_application · scope (deploy)" }],
      ["api_token.denied", "tok", { name: "attempts", key: "api GET /api/v1/apps · address" }],
    ]);
    expect(seen[0].meta).toEqual({ ip: "192.0.2.1" });
  });

  it("a secret read says who, of what and how many, not which", () => {
    noteSecretRead({ userId: "u1", kind: "app.env", target: "app1", teamId: "t1", names: 3 });
    expect(seen[0]).toEqual({ actor: "u1", action: "secret.read.app.env", target: "app1", teamId: "t1", meta: { names: 3 } });
  });

  it("a log that fails does not fail the request", () => {
    setCountedSink(() => {
      throw new Error("down");
    });
    expect(() => noteSecretRead({ userId: "u1", kind: "variables", target: "t1" })).not.toThrow();
  });
});
