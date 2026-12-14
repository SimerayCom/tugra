import { MAX_COMPOSE_OPEN_PORTS, composeOpenPorts } from "./compose-open-ports";

describe("composeOpenPorts", () => {
  it("lists the ports published on every address, short and long syntax, with what was written", () => {
    const yml = [
      "services:",
      "  web:",
      "    image: nginx",
      "    ports:",
      '      - "8080:80"',
      '      - "0.0.0.0:8443:443"',
      '      - "5353:53/udp"',
      '      - "9000-9001:9000-9001"',
      '      - "3000"',
      "      - 7000",
      "  api:",
      "    image: api",
      "    ports:",
      "      - target: 8080",
      "        published: 18080",
      "      - target: 53",
      "        published: \"1053\"",
      "        protocol: udp",
      "      - target: 9090",
      '        host_ip: "203.0.113.7"',
    ].join("\n");
    expect(composeOpenPorts(yml)).toEqual([
      { service: "web", published: "8080", target: "80" },
      { service: "web", published: "8443", target: "443" },
      { service: "web", published: "5353", target: "53/udp" },
      { service: "web", published: "9000-9001", target: "9000-9001" },
      { service: "web", published: "", target: "3000" },
      { service: "web", published: "", target: "7000" },
      { service: "api", published: "18080", target: "8080" },
      { service: "api", published: "1053", target: "53/udp" },
      { service: "api", published: "", target: "9090" },
    ]);
  });

  it("leaves out ports kept on the server itself, expose, and services that publish nothing", () => {
    const yml = [
      "services:",
      "  db:",
      "    image: postgres",
      "    expose: ['5432']",
      "  web:",
      "    image: nginx",
      "    ports:",
      '      - "127.0.0.1:8080:80"',
      '      - "[::1]:8081:80"',
      '      - "localhost:8082:80"',
      "      - target: 80",
      "        published: 8083",
      "        host_ip: 127.0.0.1",
    ].join("\n");
    expect(composeOpenPorts(yml)).toEqual([]);
  });

  it("reports a variable as written (Tugra cannot judge it), and an IPv6 wildcard as open", () => {
    expect(composeOpenPorts('services:\n  w:\n    ports: ["${PORT}:80", "[::]:8080:80", "${BIND}:9090:90"]\n')).toEqual([
      { service: "w", published: "${PORT}", target: "80" },
      { service: "w", published: "8080", target: "80" },
      { service: "w", published: "9090", target: "90" },
    ]);
  });

  it("never throws: no file, a broken file, odd shapes", () => {
    for (const bad of [null, undefined, "", ":::", "services: [1, 2]", "services:\n  w: 3\n", "services:\n  w:\n    ports: 8080\n", "- a\n- b\n"]) expect(composeOpenPorts(bad)).toEqual([]);
  });

  it("caps the list", () => {
    const many = ["services:", "  w:", "    ports:", ...Array.from({ length: 80 }, (_, i) => `      - "${20000 + i}:80"`)].join("\n");
    expect(composeOpenPorts(many)).toHaveLength(MAX_COMPOSE_OPEN_PORTS);
  });
});
