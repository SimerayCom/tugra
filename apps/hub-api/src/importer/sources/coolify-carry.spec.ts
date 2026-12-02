import { coolifyAppLimits, coolifyBasicAuthUsers, coolifyDbLimits, coolifyHealthcheck, coolifyMemoryMb, coolifyPublishedPorts, coolifySwapMb } from "./coolify-carry";

describe("coolifyMemoryMb", () => {
  it("reads docker memory text, rounded up to whole MB", () => {
    expect(coolifyMemoryMb("512m")).toBe(512);
    expect(coolifyMemoryMb("1g")).toBe(1024);
    expect(coolifyMemoryMb("1.5GB")).toBe(1536);
    expect(coolifyMemoryMb("2048M")).toBe(2048);
    expect(coolifyMemoryMb("1048576k")).toBe(1024);
    expect(coolifyMemoryMb(536870912)).toBe(512); // bytes
  });
  it("0, empty, garbage and values below what Tugra stores are no limit", () => {
    for (const v of ["0", "", "  ", "abc", "-1", "8m", null, undefined, 0]) expect(coolifyMemoryMb(v)).toBeUndefined();
  });
  it("swap keeps docker's -1 (unlimited)", () => {
    expect(coolifySwapMb("-1")).toBe(-1);
    expect(coolifySwapMb("1g")).toBe(1024);
    expect(coolifySwapMb("0")).toBeUndefined();
  });
});

describe("coolifyAppLimits", () => {
  it("keeps Coolify's deploy timeout of the server, within Tugra's 30..3600 s", () => {
    expect(coolifyAppLimits({ deploy_timeout: 3600 }).limits).toEqual({ deployTimeoutSec: 3600 });
    expect(coolifyAppLimits({ deploy_timeout: 7200 }).limits).toEqual({ deployTimeoutSec: 3600 });
    expect(coolifyAppLimits({ deploy_timeout: 10 }).limits).toEqual({ deployTimeoutSec: 30 });
    expect(coolifyAppLimits({}).limits).toBeUndefined();
  });
  it("carries memory, cpus, swap, cpu weight and cpu pinning, and names what has no Tugra equivalent", () => {
    const r = coolifyAppLimits({ limits_memory: "512m", limits_cpus: "1.5", limits_memory_swap: "1g", limits_cpu_shares: 512, limits_cpuset: "0-1", limits_memory_reservation: "256m", limits_memory_swappiness: 10 });
    expect(r.limits).toEqual({ memoryMb: 512, cpus: 1.5, memorySwapMb: 1024, cpuShares: 512, cpusetCpus: "0-1" });
    expect(r.leftover).toEqual(["memory reservation", "memory swappiness"]);
  });
  it("Coolify's defaults carry nothing and say nothing", () => {
    expect(coolifyAppLimits({ limits_memory: "0", limits_cpus: "0", limits_memory_swap: "0", limits_memory_reservation: "0", limits_memory_swappiness: 60, limits_cpu_shares: 1024, limits_cpuset: null })).toEqual({ leftover: [] });
  });
  it("a swap without a memory limit is not carried (docker refuses it) and is named", () => {
    expect(coolifyAppLimits({ limits_memory: "0", limits_memory_swap: "1g" })).toEqual({ leftover: ["memory swap"] });
    expect(coolifyAppLimits({ limits_memory: "1g", limits_memory_swap: "512m" }).leftover).toEqual(["memory swap"]);
  });
  it("an unusable value is named, not dropped silently", () => {
    expect(coolifyAppLimits({ limits_memory: "lots", limits_cpus: "x", limits_cpuset: "a-b" }).leftover).toEqual(["memory", "cpus", "cpu set"]);
  });
});

describe("coolifyDbLimits", () => {
  it("carries memory and cpus", () => {
    expect(coolifyDbLimits({ limits_memory: "2g", limits_cpus: "2" })).toEqual({ limits: { memoryMb: 2048, cpus: 2 }, leftover: [] });
    expect(coolifyDbLimits({ limits_memory: "0", limits_cpus: "0" })).toEqual({ leftover: [] });
  });
});

describe("coolifyPublishedPorts", () => {
  it("reads host:container pairs with an optional protocol", () => {
    expect(coolifyPublishedPorts("8080:80, 9000:9000/udp,8080:80").ports).toEqual([
      { hostPort: 8080, containerPort: 80, protocol: "tcp" },
      { hostPort: 9000, containerPort: 9000, protocol: "udp" },
    ]);
  });
  it("names a part that is not a plain pair", () => {
    const r = coolifyPublishedPorts("127.0.0.1:8080:80,70000:80,3000-3010:3000-3010,5432:5432");
    expect(r.ports).toEqual([{ hostPort: 5432, containerPort: 5432, protocol: "tcp" }]);
    expect(r.leftover).toEqual(["127.0.0.1:8080:80", "70000:80", "3000-3010:3000-3010"]);
  });
  it("empty and non-string carry nothing", () => {
    expect(coolifyPublishedPorts("")).toEqual({ ports: [], leftover: [] });
    expect(coolifyPublishedPorts(null)).toEqual({ ports: [], leftover: [] });
  });
});

describe("coolifyHealthcheck", () => {
  it("is only carried for a check the source switched on", () => {
    expect(coolifyHealthcheck({ health_check_enabled: false, health_check_path: "/up" })).toBeUndefined();
    expect(coolifyHealthcheck({})).toBeUndefined();
  });
  it("maps an HTTP check with its timings", () => {
    expect(
      coolifyHealthcheck({ health_check_enabled: true, health_check_path: "up", health_check_port: "8080", health_check_method: "get", health_check_scheme: "HTTPS", health_check_return_code: 204, health_check_response_text: "ok", health_check_interval: 10, health_check_timeout: 3, health_check_retries: "5", health_check_start_period: 20 }),
    ).toEqual({ type: "http", path: "/up", port: 8080, method: "GET", scheme: "https", expectedStatus: 204, responseText: "ok", interval: 10, timeout: 3, retries: 5, startPeriod: 20 });
  });
  it("a custom command makes it a command check", () => {
    expect(coolifyHealthcheck({ health_check_enabled: true, health_check_command: " pg_isready ", health_check_path: "/x" })).toEqual({ type: "cmd", command: "pg_isready" });
  });
});

describe("coolifyBasicAuthUsers", () => {
  it("returns the user of a gate that is on, and nothing for a gate that is off or has no user", () => {
    expect(coolifyBasicAuthUsers({ is_http_basic_auth_enabled: true, http_basic_auth_username: " admin " })).toEqual(["admin"]);
    expect(coolifyBasicAuthUsers({ is_http_basic_auth_enabled: false, http_basic_auth_username: "admin" })).toBeUndefined();
    expect(coolifyBasicAuthUsers({ is_http_basic_auth_enabled: true })).toBeUndefined();
  });
});
