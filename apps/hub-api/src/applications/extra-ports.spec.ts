import { buildRunScript, type AppSpec } from "../deploy/deploy-script";
import { ApplicationsService } from "./applications.service";
import { SetExtraPortsSchema } from "./dto";
import { extraPortPublish, parseExtraPorts, storedExtraPorts } from "./extra-ports";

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
});
