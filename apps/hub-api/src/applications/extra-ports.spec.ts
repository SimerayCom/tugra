import { buildRunScript, type AppSpec } from "../deploy/deploy-script";
import { ApplicationsService } from "./applications.service";
import { SetExtraPortsSchema } from "./dto";
import { extraPortHostPorts, extraPortPublish, parseExtraPorts, storedExtraPorts } from "./extra-ports";
import { collectReservedPorts } from "../app-moves/move-preflight";

const base: AppSpec = { id: "abc", image: "nginx:1.27", env: {}, hostPort: null, containerPort: 80 };

describe("extra port binding", () => {
  it("renders a loopback port on 127.0.0.1 and a public one exactly as before", () => {
    expect(extraPortPublish({ hostPort: 9000, containerPort: 9000, protocol: "tcp", bind: "loopback" })).toBe("127.0.0.1:9000:9000");
    expect(extraPortPublish({ hostPort: 5353, containerPort: 53, protocol: "udp", bind: "loopback" })).toBe("127.0.0.1:5353:53/udp");
    expect(extraPortPublish({ hostPort: 9000, containerPort: 9000, protocol: "tcp" })).toBe("9000:9000");
    expect(extraPortPublish({ hostPort: 5353, containerPort: 53, protocol: "udp" })).toBe("5353:53/udp");
  });

  it("reaches the docker run line of a domain app and of a domainless one", () => {
    const ports = [
      { hostPort: 9000, containerPort: 9000, protocol: "tcp" as const, bind: "loopback" as const },
      { hostPort: 7777, containerPort: 7777, protocol: "udp" as const },
    ];
    for (const domain of ["x.com", null]) {
      const s = buildRunScript({ ...base, domain, extraPorts: ports }, "v1", false);
      expect(s).toContain("-p 127.0.0.1:9000:9000 -p 7777:7777/udp");
    }
  });

  it("stores a public port without a bind key (byte-identical column) and a loopback port with one", () => {
    expect(storedExtraPorts([{ hostPort: 1, containerPort: 2, protocol: "tcp" }, { hostPort: 3, containerPort: 4, protocol: "tcp", bind: "public" }])).toEqual([
      { hostPort: 1, containerPort: 2, protocol: "tcp" },
      { hostPort: 3, containerPort: 4, protocol: "tcp" },
    ]);
    expect(storedExtraPorts([{ hostPort: 1, containerPort: 2, protocol: "udp", bind: "loopback" }])).toEqual([{ hostPort: 1, containerPort: 2, protocol: "udp", bind: "loopback" }]);
  });

  it("reads stored rows back fail-safe: only an exact loopback is loopback, junk rows are dropped", () => {
    expect(
      parseExtraPorts([
        { hostPort: 1, containerPort: 2, protocol: "tcp", bind: "loopback" },
        { hostPort: 3, containerPort: 4, protocol: "udp", bind: "LOOPBACK" },
        { hostPort: 5, containerPort: 6 },
        { hostPort: "7", containerPort: 8 },
        null,
      ]),
    ).toEqual([
      { hostPort: 1, containerPort: 2, protocol: "tcp", bind: "loopback" },
      { hostPort: 3, containerPort: 4, protocol: "udp" },
      { hostPort: 5, containerPort: 6, protocol: "tcp" },
    ]);
    expect(parseExtraPorts(null)).toEqual([]);
  });

  it("the API takes public or loopback and refuses any other address", () => {
    const ok = (bind?: unknown) => SetExtraPortsSchema.safeParse({ ports: [{ hostPort: 9000, containerPort: 9000, ...(bind === undefined ? {} : { bind }) }] }).success;
    expect(ok()).toBe(true);
    expect(ok("public")).toBe(true);
    expect(ok("loopback")).toBe(true);
    for (const bad of ["127.0.0.1", "0.0.0.0", "10.0.0.5", "Loopback", ""]) expect(ok(bad)).toBe(false);
  });

  it("setExtraPorts persists the binding", async () => {
    const update = jest.fn().mockResolvedValue({});
    const s = Object.create(ApplicationsService.prototype) as ApplicationsService & Record<string, unknown>;
    Object.assign(s, {
      prisma: { application: { update } },
      audit: { log: jest.fn().mockResolvedValue(undefined) },
      requireMutate: jest.fn().mockResolvedValue({ id: "a1", source: "IMAGE" }),
    });
    await s.setExtraPorts("u1", "a1", [{ hostPort: 9000, containerPort: 9000, protocol: "tcp", bind: "loopback" }, { hostPort: 80, containerPort: 80, protocol: "tcp", bind: "public" }]);
    expect(update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { extraPorts: [{ hostPort: 9000, containerPort: 9000, protocol: "tcp", bind: "loopback" }, { hostPort: 80, containerPort: 80, protocol: "tcp" }] } });
  });

  it("binds a port to one host address (IPv4 or IPv6) and publishes a range of ports", () => {
    expect(extraPortPublish({ hostPort: 5432, containerPort: 5432, protocol: "tcp", hostIp: "100.64.0.7" })).toBe("100.64.0.7:5432:5432");
    expect(extraPortPublish({ hostPort: 8080, containerPort: 80, protocol: "tcp", hostIp: "fd00::7" })).toBe("[fd00::7]:8080:80");
    expect(extraPortPublish({ hostPort: 10000, hostPortEnd: 10009, containerPort: 20000, protocol: "udp" })).toBe("10000-10009:20000-20009/udp");
    expect(extraPortPublish({ hostPort: 10000, hostPortEnd: 10001, containerPort: 10000, protocol: "tcp", bind: "loopback" })).toBe("127.0.0.1:10000-10001:10000-10001");
    expect(extraPortHostPorts({ hostPort: 7000, hostPortEnd: 7002, containerPort: 7000, protocol: "tcp" })).toEqual([7000, 7001, 7002]);
  });

  it("stores and reads back an address and a range; a stored row with a bad address or range reads as the single public port it was", () => {
    const stored = storedExtraPorts([{ hostPort: 7000, hostPortEnd: 7002, containerPort: 7000, protocol: "tcp", hostIp: "10.0.0.5" }]);
    expect(stored).toEqual([{ hostPort: 7000, hostPortEnd: 7002, containerPort: 7000, protocol: "tcp", hostIp: "10.0.0.5" }]);
    expect(parseExtraPorts(stored)).toEqual(stored);
    expect(parseExtraPorts([{ hostPort: 7000, containerPort: 7000, hostIp: "not-an-ip", hostPortEnd: 6000 }])).toEqual([{ hostPort: 7000, containerPort: 7000, protocol: "tcp" }]);
  });

  it("the API takes a concrete address and a bounded range; it refuses the unspecified address, an address with loopback, and overlapping ranges", () => {
    const ok = (p: Record<string, unknown>, more: Record<string, unknown>[] = []) => SetExtraPortsSchema.safeParse({ ports: [{ hostPort: 9000, containerPort: 9000, ...p }, ...more] }).success;
    expect(ok({ hostIp: "10.0.0.5" })).toBe(true);
    expect(ok({ hostIp: "fd00::7" })).toBe(true);
    for (const bad of ["0.0.0.0", "::", "10.0.0", "example.com", "10.0.0.5 ", "::ffff:0.0.0.0", "fe80::1%eth0"]) expect(ok({ hostIp: bad })).toBe(false);
    expect(ok({ hostIp: "10.0.0.5", bind: "loopback" })).toBe(false);
    expect(ok({ hostPortEnd: 9010 })).toBe(true);
    expect(ok({ hostPortEnd: 8999 })).toBe(false);
    expect(ok({ hostPortEnd: 10000 })).toBe(false); // above the 1000-port cap
    expect(ok({ hostPortEnd: 9010, containerPort: 65530 })).toBe(false); // the container range would pass 65535
    expect(ok({ hostPortEnd: 9010 }, [{ hostPort: 9005, containerPort: 1 }])).toBe(false);
    expect(ok({ hostPortEnd: 9010 }, [{ hostPort: 9005, containerPort: 1, protocol: "udp" }])).toBe(true);
  });

  it("a move reserves every host port of a range", () => {
    const r = collectReservedPorts([{ id: "o", hostPort: null, portMappings: [], extraPorts: [{ hostPort: 7000, hostPortEnd: 7002, containerPort: 7000, protocol: "tcp" }] }], [], "x");
    expect([...r].sort()).toEqual([7000, 7001, 7002]);
  });

  it("quotes an IPv6-bound port on the run line (its brackets are a shell glob)", () => {
    const s = buildRunScript({ ...base, domain: null, extraPorts: [{ hostPort: 8080, containerPort: 80, protocol: "tcp", hostIp: "fd00::7" }] }, "v1", false);
    expect(s).toContain("-p '[fd00::7]:8080:80'");
  });
});
