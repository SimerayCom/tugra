import { markPorts, portsInUse, publishedPortsOf } from "./target-ports";

const app = (over: Record<string, unknown>) => ({ serverId: "s1", name: "app", hostPort: null, extraPorts: null, portMappings: null, composeFile: null, ...over });

const prismaOf = (apps: unknown[], databases: unknown[] = []) => ({
  server: { findMany: jest.fn(async ({ where }: { where: { id: { in: string[] }; teamId: { in: string[] } } }) => [{ id: "s1", teamId: "t1" }, { id: "s9", teamId: "t9" }].filter((s) => where.id.in.includes(s.id) && where.teamId.in.includes(s.teamId))) },
  application: { findMany: jest.fn(async () => apps) },
  database: { findMany: jest.fn(async () => databases) },
});

describe("publishedPortsOf", () => {
  it("reads short, long, ranged, udp and variable entries, and skips an entry with no host port", () => {
    const compose = "services:\n  web:\n    ports: ['8080:80', '127.0.0.1:9000-9002:9000-9002', '53:53/udp', '${PORT}:80', '80', {target: 443, published: '8443', protocol: tcp}]\n";
    expect(publishedPortsOf(compose, { PORT: "7000" })).toEqual([
      { service: "web", hostPort: 8080, protocol: "tcp" },
      { service: "web", hostPort: 9000, hostPortEnd: 9002, protocol: "tcp" },
      { service: "web", hostPort: 53, protocol: "udp" },
      { service: "web", hostPort: 7000, protocol: "tcp" },
      { service: "web", hostPort: 8443, protocol: "tcp" },
    ]);
  });

  it("a text that is not compose publishes nothing", () => {
    expect(publishedPortsOf("a: [")).toEqual([]);
    expect(publishedPortsOf("- x")).toEqual([]);
  });
});

describe("portsInUse", () => {
  it("collects every place a port is recorded: app port, extra ports, mappings, compose text, database", async () => {
    const p = prismaOf(
      [
        app({ name: "one", hostPort: 8080 }),
        app({ name: "two", portMappings: [{ hostPort: 8081 }] }),
        app({ name: "three", composeFile: "services:\n  a:\n    ports: ['8082:80']\n" }),
      ],
      [{ serverId: "s1", name: "pg", hostPort: 5432 }],
    );
    const used = (await portsInUse(p as never, ["s1"], ["t1"])).get("s1")!;
    expect(used.map((u) => [u.name, u.hostPort])).toEqual([["one", 8080], ["two", 8081], ["three", 8082], ["pg", 5432]]);
  });

  it("a server of a team the caller may not import into tells nothing, and no app is read", async () => {
    const p = prismaOf([app({ serverId: "s9", hostPort: 443 })]);
    expect((await portsInUse(p as never, ["s9"], ["t1"])).size).toBe(0);
    expect(p.application.findMany).not.toHaveBeenCalled();
  });
});

describe("markPorts", () => {
  const port = (hostPort: number, over: Record<string, unknown> = {}) => ({ service: "web", hostPort, protocol: "tcp" as const, ...over });
  it("marks an overlap inside a range, and names what holds it", () => {
    expect(markPorts([port(9001)], [{ hostPort: 9000, hostPortEnd: 9002, protocol: "tcp", name: "one" }])).toEqual([{ ...port(9001), inUse: true, usedBy: "one" }]);
  });
  it("the same number on another protocol is free", () => {
    expect(markPorts([port(53)], [{ hostPort: 53, protocol: "udp", name: "dns" }])).toEqual([port(53)]);
  });
});
