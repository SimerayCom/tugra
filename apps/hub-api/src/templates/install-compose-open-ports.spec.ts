import { rewriteHostPorts } from "./install-compose";
import { composeOpenPorts } from "../deploy/compose-open-ports";

describe("a template installed without a domain: its published host port is named as open (T004)", () => {
  // the shape the catalog's importer bakes: one published "<host>:<container>" line per exposure, on every address
  const compose = ["services:", "  app:", "    image: ghost:5", "    ports:", '      - "2368:2368"', "    environment:", "      url: http://localhost:2368", ""].join("\n");

  it("the install keeps the port on every address, and the app's view names it, so the open-port warning shows", () => {
    const r = rewriteHostPorts(compose, [{ serviceName: "app", containerPort: 2368, defaultMode: "hostPort", public: true }], [20084]);
    expect(r.compose).toContain('"20084:2368"');
    expect(composeOpenPorts(r.compose)).toEqual([{ service: "app", published: "20084", target: "2368" }]);
  });

  it("a port the compose binds to loopback is not named (nothing to warn about)", () => {
    expect(composeOpenPorts(compose.replace('"2368:2368"', '"127.0.0.1:2368:2368"'))).toEqual([]);
  });
});
